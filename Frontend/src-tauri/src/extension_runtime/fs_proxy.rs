//! Scoped Filesystem Proxy (`fs_proxy`) & safe desktop helpers for WebUI plugins.
//!
//! Security invariants:
//! - Every `bf.fs.*` operation requires explicit `fs.read` or `fs.write` permission in
//!   `boomflow-plugin.json` AND explicit inclusion of the requested scope token
//!   (`$designDir`, `$pluginData`, or `$tempDir`) in that permission's `scope` array.
//! - Rejects absolute paths, drive letters, backslashes, NUL/control chars, `.` / `..` segments,
//!   and Windows reparse points / symlinks / junctions along every path segment.
//! - Enforces canonical containment inside the resolved scope root, 16 MiB per-file read/write
//!   bounds, 1,000-entry directory listing bounds, and per-plugin disk quota on `$pluginData`.

use std::{
    fs,
    path::{Component, Path, PathBuf},
    time::UNIX_EPOCH,
};

use base64::{engine::general_purpose::STANDARD as BASE64_STANDARD, Engine as _};
use serde::{Deserialize, Serialize};

use crate::error::{CommandError, CommandResult};

use super::{
    journal::atomic_write_bytes,
    paths::{
        compute_dir_usage_bytes, is_reparse_point, PluginStoragePaths,
        DEFAULT_PLUGIN_DATA_QUOTA_BYTES,
    },
    registry::InstalledPluginRecord,
};

pub const MAX_FS_READ_BYTES: usize = 16 * 1024 * 1024; // 16 MiB
pub const MAX_FS_WRITE_BYTES: usize = 16 * 1024 * 1024; // 16 MiB
pub const MAX_FS_LIST_ENTRIES: usize = 1_000;
pub const MAX_DIALOG_READ_BYTES: usize = 16 * 1024 * 1024; // 16 MiB
pub const MAX_DIALOG_WRITE_BYTES: usize = 32 * 1024 * 1024; // 32 MiB
pub const MAX_CLIPBOARD_TEXT_BYTES: usize = 2 * 1024 * 1024; // 2 MiB
pub const MAX_EXTERNAL_URL_BYTES: usize = 2_048;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum FsAccessMode {
    Read,
    Write,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ScopedFsEntryDto {
    pub name: String,
    pub path: String,
    pub is_dir: bool,
    pub size_bytes: u64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub modified_at_ms: Option<u64>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ScopedFsStatDto {
    pub exists: bool,
    pub is_file: bool,
    pub is_dir: bool,
    pub size_bytes: u64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub modified_at_ms: Option<u64>,
    pub scoped_path: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ScopedFsReadResultDto {
    pub scoped_path: String,
    pub content: String,
    pub encoding: String,
    pub size_bytes: usize,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ScopedFsWriteResultDto {
    pub scoped_path: String,
    pub resolved_path: String,
    pub bytes_written: usize,
}

/// Parses either a combined scoped path (`"$pluginData/reports/out.csv"`) or explicit
/// `(scope_opt, path)` into `(scope_token, relative_subpath)`.
pub fn parse_scope_and_subpath(
    scope_opt: Option<&str>,
    raw_path: &str,
) -> CommandResult<(String, String)> {
    let trimmed_path = raw_path.trim();
    if let Some(scope_raw) = scope_opt.map(str::trim).filter(|s| !s.is_empty()) {
        let sub = trimmed_path
            .strip_prefix(scope_raw)
            .map(|rest| rest.trim_start_matches('/'))
            .unwrap_or(trimmed_path);
        return Ok((scope_raw.to_string(), sub.to_string()));
    }

    for token in ["$designDir", "$pluginData", "$tempDir"] {
        if trimmed_path == token {
            return Ok((token.to_string(), String::new()));
        }
        if let Some(rest) = trimmed_path.strip_prefix(&format!("{token}/")) {
            return Ok((token.to_string(), rest.to_string()));
        }
    }

    Err(CommandError::new(
        "FS_SCOPE_REQUIRED",
        "Filesystem path must start with a valid scope token ($designDir, $pluginData, or $tempDir).",
        trimmed_path.to_string(),
    ))
}

/// Validates a relative path under a scope root (allowing empty string only when `allow_empty` is true).
fn validate_subpath(subpath: &str, allow_empty: bool) -> CommandResult<Vec<String>> {
    let trimmed = subpath.trim();
    if trimmed.is_empty() {
        if allow_empty {
            return Ok(Vec::new());
        }
        return Err(CommandError::new(
            "FS_INVALID_PATH",
            "Target file path inside scope must not be empty.",
            "",
        ));
    }
    if trimmed.starts_with('/')
        || trimmed.contains('\\')
        || trimmed.contains('\0')
        || trimmed.contains(':')
        || trimmed.bytes().any(|b| b < 0x20 || b == 0x7f)
    {
        return Err(CommandError::new(
            "FS_INVALID_PATH",
            "Filesystem path contains forbidden characters or absolute path syntax.",
            trimmed.to_string(),
        ));
    }

    let mut segments = Vec::new();
    for seg in trimmed.split('/') {
        if seg.is_empty() || seg == "." || seg == ".." {
            return Err(CommandError::new(
                "FS_PATH_TRAVERSAL",
                "Filesystem path must not contain empty, '.', or '..' segments.",
                trimmed.to_string(),
            ));
        }
        segments.push(seg.to_string());
    }
    Ok(segments)
}

fn check_scope_permission(
    record: &InstalledPluginRecord,
    scope: &str,
    mode: FsAccessMode,
) -> CommandResult<()> {
    let perm_name = match mode {
        FsAccessMode::Read => "fs.read",
        FsAccessMode::Write => "fs.write",
    };
    let Some(grant) = record.manifest.permissions.get(perm_name) else {
        return Err(CommandError::new(
            "PLUGIN_PERMISSION_DENIED",
            format!("Plugin requires '{perm_name}' permission for scope '{scope}'."),
            format!("plugin={} scope={scope}", record.plugin_id),
        ));
    };
    if !grant.is_granted() {
        return Err(CommandError::new(
            "PLUGIN_PERMISSION_DENIED",
            format!("Plugin '{perm_name}' permission is not granted."),
            format!("plugin={} scope={scope}", record.plugin_id),
        ));
    }
    let allowed_scopes = grant.scopes().unwrap_or(&[]);
    if !allowed_scopes.iter().any(|s| s == scope) {
        return Err(CommandError::new(
            "FS_SCOPE_NOT_ALLOWED",
            format!(
                "Scope '{scope}' is not declared in plugin's '{perm_name}' permission scopes."
            ),
            format!("plugin={} scope={scope}", record.plugin_id),
        ));
    }
    Ok(())
}

fn plugin_temp_dir(
    paths: &PluginStoragePaths,
    source_id: &str,
    plugin_id: &str,
) -> CommandResult<PathBuf> {
    // Reuse `plugin_data_dir`'s strict segment validation, then map sibling under `plugin-temp`.
    let data_dir = paths.plugin_data_dir(source_id, plugin_id)?;
    let rel = data_dir
        .strip_prefix(&paths.data_dir)
        .map_err(|err| {
            CommandError::new(
                "FS_TEMP_DIR_INVALID",
                "Failed to resolve plugin temp directory.",
                err.to_string(),
            )
        })?;
    Ok(paths.root_dir.join("plugin-temp").join(rel))
}

fn resolve_scope_root(
    paths: &PluginStoragePaths,
    record: &InstalledPluginRecord,
    scope: &str,
    design_dir_hint: Option<&Path>,
    create_if_missing: bool,
) -> CommandResult<PathBuf> {
    let root = match scope {
        "$pluginData" => paths.plugin_data_dir(&record.source_id, &record.plugin_id)?,
        "$tempDir" => plugin_temp_dir(paths, &record.source_id, &record.plugin_id)?,
        "$designDir" => {
            let dir = design_dir_hint
                .filter(|p| !p.as_os_str().is_empty())
                .ok_or_else(|| {
                    CommandError::new(
                        "FS_DESIGN_DIR_UNAVAILABLE",
                        "No active EDA design directory is available for '$designDir' scope.",
                        record.plugin_id.clone(),
                    )
                })?;
            if !dir.is_dir() {
                return Err(CommandError::new(
                    "FS_DESIGN_DIR_UNAVAILABLE",
                    "Active EDA design directory does not exist on disk.",
                    dir.to_string_lossy().to_string(),
                ));
            }
            dir.to_path_buf()
        }
        other => {
            return Err(CommandError::new(
                "FS_SCOPE_INVALID",
                "Unsupported filesystem scope token.",
                other.to_string(),
            ));
        }
    };

    if create_if_missing && matches!(scope, "$pluginData" | "$tempDir") {
        fs::create_dir_all(&root).map_err(|err| {
            CommandError::new(
                "FS_ROOT_CREATE_FAILED",
                "Failed to initialize scoped plugin directory.",
                err.to_string(),
            )
        })?;
    }

    if !root.exists() {
        return Err(CommandError::new(
            "FS_ROOT_NOT_FOUND",
            "Scoped root directory does not exist.",
            scope.to_string(),
        ));
    }

    if is_reparse_point(&root) {
        return Err(CommandError::new(
            "FS_REPARSE_BLOCKED",
            "Refused to access a symlink or reparse-point scope root.",
            scope.to_string(),
        ));
    }

    let canon_root = fs::canonicalize(&root).map_err(|err| {
        CommandError::new(
            "FS_ROOT_RESOLVE_FAILED",
            "Failed to canonicalize scoped root directory.",
            err.to_string(),
        )
    })?;
    Ok(canon_root)
}

/// Resolves and verifies a target path strictly confined inside the authorized scope root.
pub fn resolve_scoped_path(
    paths: &PluginStoragePaths,
    record: &InstalledPluginRecord,
    scope_opt: Option<&str>,
    raw_path: &str,
    mode: FsAccessMode,
    design_dir_hint: Option<&Path>,
    allow_root: bool,
) -> CommandResult<(String, String, PathBuf, PathBuf)> {
    let (scope, subpath) = parse_scope_and_subpath(scope_opt, raw_path)?;
    check_scope_permission(record, &scope, mode)?;
    let segments = validate_subpath(&subpath, allow_root)?;
    let canon_root = resolve_scope_root(
        paths,
        record,
        &scope,
        design_dir_hint,
        mode == FsAccessMode::Write || matches!(scope.as_str(), "$pluginData" | "$tempDir"),
    )?;

    let mut cur = canon_root.clone();
    for seg in &segments {
        cur.push(seg);
        if cur.exists() && is_reparse_point(&cur) {
            return Err(CommandError::new(
                "FS_REPARSE_BLOCKED",
                "Refused to traverse symlink or junction inside plugin filesystem scope.",
                format!("{scope}/{subpath}"),
            ));
        }
    }

    // Verify canonical containment for existing targets or existing nearest parent.
    if cur.exists() {
        let canon_target = fs::canonicalize(&cur).map_err(|err| {
            CommandError::new(
                "FS_PATH_RESOLVE_FAILED",
                "Failed to resolve scoped filesystem path.",
                err.to_string(),
            )
        })?;
        if !canon_target.starts_with(&canon_root) {
            return Err(CommandError::new(
                "FS_PATH_ESCAPE",
                "Resolved filesystem path escaped its authorized scope.",
                format!("{scope}/{subpath}"),
            ));
        }
        cur = canon_target;
    } else if let Some(parent) = cur.parent() {
        let mut ancestor = parent;
        while !ancestor.exists() {
            let Some(next) = ancestor.parent() else {
                break;
            };
            ancestor = next;
        }
        if ancestor.exists() {
            let canon_anc = fs::canonicalize(ancestor).map_err(|err| {
                CommandError::new(
                    "FS_PATH_RESOLVE_FAILED",
                    "Failed to resolve parent directory within scope.",
                    err.to_string(),
                )
            })?;
            if !canon_anc.starts_with(&canon_root) {
                return Err(CommandError::new(
                    "FS_PATH_ESCAPE",
                    "Target parent directory escaped authorized filesystem scope.",
                    format!("{scope}/{subpath}"),
                ));
            }
        }
    }

    let canonical_scoped = if subpath.is_empty() {
        scope.clone()
    } else {
        format!("{scope}/{}", segments.join("/"))
    };
    Ok((scope, canonical_scoped, canon_root, cur))
}

pub fn scoped_read_file(
    paths: &PluginStoragePaths,
    record: &InstalledPluginRecord,
    scope_opt: Option<&str>,
    raw_path: &str,
    encoding: &str,
    design_dir_hint: Option<&Path>,
) -> CommandResult<ScopedFsReadResultDto> {
    let (_scope, scoped_path, _root, target) = resolve_scoped_path(
        paths,
        record,
        scope_opt,
        raw_path,
        FsAccessMode::Read,
        design_dir_hint,
        false,
    )?;

    if !target.is_file() {
        return Err(CommandError::new(
            "FS_FILE_NOT_FOUND",
            "Requested file does not exist in scoped directory.",
            scoped_path,
        ));
    }

    let meta = fs::metadata(&target).map_err(|err| {
        CommandError::new(
            "FS_STAT_FAILED",
            "Failed to inspect scoped file metadata.",
            err.to_string(),
        )
    })?;
    if meta.len() as usize > MAX_FS_READ_BYTES {
        return Err(CommandError::new(
            "FS_FILE_TOO_LARGE",
            "Requested file exceeds the 16 MiB scoped read limit.",
            format!("{} bytes", meta.len()),
        ));
    }

    let bytes = fs::read(&target).map_err(|err| {
        CommandError::new(
            "FS_READ_FAILED",
            "Failed to read scoped file.",
            err.to_string(),
        )
    })?;
    if bytes.len() > MAX_FS_READ_BYTES {
        return Err(CommandError::new(
            "FS_FILE_TOO_LARGE",
            "Requested file exceeds the 16 MiB scoped read limit.",
            format!("{} bytes", bytes.len()),
        ));
    }

    let norm_enc = encoding.trim().to_ascii_lowercase();
    let (content, out_enc) = if norm_enc == "base64" {
        (BASE64_STANDARD.encode(&bytes), "base64".to_string())
    } else {
        let text = String::from_utf8(bytes.clone()).map_err(|err| {
            CommandError::new(
                "FS_INVALID_UTF8",
                "File is not valid UTF-8 text; pass encoding='base64' for binary files.",
                err.to_string(),
            )
        })?;
        (text, "utf8".to_string())
    };

    Ok(ScopedFsReadResultDto {
        scoped_path,
        content,
        encoding: out_enc,
        size_bytes: bytes.len(),
    })
}

pub fn scoped_write_file(
    paths: &PluginStoragePaths,
    record: &InstalledPluginRecord,
    scope_opt: Option<&str>,
    raw_path: &str,
    content: &str,
    encoding: &str,
    design_dir_hint: Option<&Path>,
) -> CommandResult<ScopedFsWriteResultDto> {
    let (scope, scoped_path, canon_root, target) = resolve_scoped_path(
        paths,
        record,
        scope_opt,
        raw_path,
        FsAccessMode::Write,
        design_dir_hint,
        false,
    )?;

    let norm_enc = encoding.trim().to_ascii_lowercase();
    let bytes = if norm_enc == "base64" {
        BASE64_STANDARD.decode(content.trim()).map_err(|err| {
            CommandError::new(
                "FS_INVALID_BASE64",
                "Failed to decode base64 file content.",
                err.to_string(),
            )
        })?
    } else {
        content.as_bytes().to_vec()
    };

    if bytes.len() > MAX_FS_WRITE_BYTES {
        return Err(CommandError::new(
            "FS_FILE_TOO_LARGE",
            "Write payload exceeds the 16 MiB scoped write limit.",
            format!("{} bytes", bytes.len()),
        ));
    }

    if scope == "$pluginData" {
        let existing_target_len = target.metadata().map(|m| m.len()).unwrap_or(0);
        let used = compute_dir_usage_bytes(&canon_root);
        let projected = used
            .saturating_sub(existing_target_len)
            .saturating_add(bytes.len() as u64);
        if projected > DEFAULT_PLUGIN_DATA_QUOTA_BYTES {
            return Err(CommandError::new(
                "PLUGIN_STORAGE_QUOTA_EXCEEDED",
                "Writing this file would exceed the plugin data directory quota.",
                format!(
                    "projected={} quota={}",
                    projected, DEFAULT_PLUGIN_DATA_QUOTA_BYTES
                ),
            ));
        }
    }

    if let Some(parent) = target.parent() {
        fs::create_dir_all(parent).map_err(|err| {
            CommandError::new(
                "FS_DIR_CREATE_FAILED",
                "Failed to create parent directory inside scope.",
                err.to_string(),
            )
        })?;
        // Re-verify canonical containment after parent creation.
        let canon_parent = fs::canonicalize(parent).map_err(|err| {
            CommandError::new(
                "FS_PATH_RESOLVE_FAILED",
                "Failed to verify parent directory containment.",
                err.to_string(),
            )
        })?;
        if !canon_parent.starts_with(&canon_root) || is_reparse_point(parent) {
            return Err(CommandError::new(
                "FS_PATH_ESCAPE",
                "Target parent directory escaped authorized scope.",
                scoped_path,
            ));
        }
    }

    atomic_write_bytes(&target, &bytes)?;

    let resolved_path = target.to_string_lossy().replace('\\', "/");
    let resolved_clean = resolved_path
        .strip_prefix("//?/")
        .unwrap_or(&resolved_path)
        .to_string();

    Ok(ScopedFsWriteResultDto {
        scoped_path,
        resolved_path: resolved_clean,
        bytes_written: bytes.len(),
    })
}

pub fn scoped_list_dir(
    paths: &PluginStoragePaths,
    record: &InstalledPluginRecord,
    scope_opt: Option<&str>,
    raw_path: &str,
    design_dir_hint: Option<&Path>,
) -> CommandResult<Vec<ScopedFsEntryDto>> {
    let (_scope, scoped_prefix, _root, target) = resolve_scoped_path(
        paths,
        record,
        scope_opt,
        raw_path,
        FsAccessMode::Read,
        design_dir_hint,
        true,
    )?;

    if !target.is_dir() {
        return Err(CommandError::new(
            "FS_DIR_NOT_FOUND",
            "Requested directory does not exist in scope.",
            scoped_prefix,
        ));
    }

    let entries = fs::read_dir(&target).map_err(|err| {
        CommandError::new(
            "FS_LIST_FAILED",
            "Failed to enumerate scoped directory.",
            err.to_string(),
        )
    })?;

    let mut out = Vec::new();
    for entry in entries.flatten() {
        if out.len() >= MAX_FS_LIST_ENTRIES {
            break;
        }
        let path = entry.path();
        if is_reparse_point(&path) {
            continue;
        }
        let name = entry.file_name().to_string_lossy().to_string();
        let meta = entry.metadata().ok();
        let is_dir = meta.as_ref().map(|m| m.is_dir()).unwrap_or(false);
        let size_bytes = meta.as_ref().map(|m| m.len()).unwrap_or(0);
        let modified_at_ms = meta
            .as_ref()
            .and_then(|m| m.modified().ok())
            .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
            .map(|d| d.as_millis() as u64);
        out.push(ScopedFsEntryDto {
            path: format!("{scoped_prefix}/{name}"),
            name,
            is_dir,
            size_bytes,
            modified_at_ms,
        });
    }
    out.sort_by(|a, b| a.is_dir.cmp(&b.is_dir).reverse().then_with(|| a.name.cmp(&b.name)));
    Ok(out)
}

pub fn scoped_stat(
    paths: &PluginStoragePaths,
    record: &InstalledPluginRecord,
    scope_opt: Option<&str>,
    raw_path: &str,
    design_dir_hint: Option<&Path>,
) -> CommandResult<ScopedFsStatDto> {
    let (_scope, scoped_path, _root, target) = resolve_scoped_path(
        paths,
        record,
        scope_opt,
        raw_path,
        FsAccessMode::Read,
        design_dir_hint,
        true,
    )?;

    if !target.exists() {
        return Ok(ScopedFsStatDto {
            exists: false,
            is_file: false,
            is_dir: false,
            size_bytes: 0,
            modified_at_ms: None,
            scoped_path,
        });
    }
    let meta = fs::metadata(&target).map_err(|err| {
        CommandError::new(
            "FS_STAT_FAILED",
            "Failed to inspect scoped path metadata.",
            err.to_string(),
        )
    })?;
    let modified_at_ms = meta
        .modified()
        .ok()
        .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
        .map(|d| d.as_millis() as u64);

    Ok(ScopedFsStatDto {
        exists: true,
        is_file: meta.is_file(),
        is_dir: meta.is_dir(),
        size_bytes: meta.len(),
        modified_at_ms,
        scoped_path,
    })
}

/// Validates an external URL strictly allowing `https://` with a non-empty host and no control chars.
pub fn validate_external_https_url(raw: &str) -> CommandResult<String> {
    let trimmed = raw.trim();
    if trimmed.is_empty()
        || trimmed.len() > MAX_EXTERNAL_URL_BYTES
        || trimmed.bytes().any(|b| b < 0x20 || b == 0x7f)
    {
        return Err(CommandError::new(
            "EXTERNAL_URL_INVALID",
            "External URL is empty, too long, or contains control characters.",
            "",
        ));
    }
    let parsed = reqwest::Url::parse(trimmed).map_err(|err| {
        CommandError::new(
            "EXTERNAL_URL_INVALID",
            "Failed to parse external URL.",
            err.to_string(),
        )
    })?;
    if !parsed.scheme().eq_ignore_ascii_case("https") {
        return Err(CommandError::new(
            "EXTERNAL_URL_SCHEME_FORBIDDEN",
            "Only https:// URLs may be opened via bf.host.openExternal.",
            parsed.scheme().to_string(),
        ));
    }
    if parsed.host_str().map(str::trim).unwrap_or("").is_empty() {
        return Err(CommandError::new(
            "EXTERNAL_URL_INVALID",
            "External URL must specify a valid host.",
            trimmed.to_string(),
        ));
    }
    if !parsed.username().is_empty() || parsed.password().is_some() {
        return Err(CommandError::new(
            "EXTERNAL_URL_INVALID",
            "External URL must not contain embedded credentials.",
            "",
        ));
    }
    Ok(parsed.to_string())
}

/// Checks whether a candidate path is safe to reveal in Explorer for the given plugin session:
/// either explicitly saved via `bf.dialog.saveFile` in this session OR residing inside a granted
/// `fs.read` / `fs.write` scope directory.
pub fn verify_reveal_path_allowed(
    paths: &PluginStoragePaths,
    record: &InstalledPluginRecord,
    raw_path: &str,
    session_saved_paths: &[PathBuf],
    design_dir_hint: Option<&Path>,
) -> CommandResult<PathBuf> {
    let trimmed = raw_path.trim();
    if trimmed.is_empty() || trimmed.contains('\0') {
        return Err(CommandError::new(
            "REVEAL_PATH_INVALID",
            "Target path for revealInExplorer must not be empty.",
            "",
        ));
    }

    // Support scoped paths directly (e.g. "$pluginData/report.csv")
    if trimmed.starts_with("$designDir")
        || trimmed.starts_with("$pluginData")
        || trimmed.starts_with("$tempDir")
    {
        let resolved = resolve_scoped_path(
            paths,
            record,
            None,
            trimmed,
            FsAccessMode::Read,
            design_dir_hint,
            true,
        )
        .or_else(|_| {
            resolve_scoped_path(
                paths,
                record,
                None,
                trimmed,
                FsAccessMode::Write,
                design_dir_hint,
                true,
            )
        })?;
        if !resolved.3.exists() {
            return Err(CommandError::new(
                "PATH_NOT_FOUND",
                "Target file or directory does not exist.",
                trimmed.to_string(),
            ));
        }
        return Ok(resolved.3);
    }

    let candidate = PathBuf::from(trimmed);
    if !candidate.exists() {
        return Err(CommandError::new(
            "PATH_NOT_FOUND",
            "Target file or directory does not exist.",
            trimmed.to_string(),
        ));
    }
    if candidate.components().any(|c| matches!(c, Component::ParentDir)) || is_reparse_point(&candidate) {
        return Err(CommandError::new(
            "REVEAL_PATH_NOT_ALLOWED",
            "Refused to reveal traversal or symlink path.",
            trimmed.to_string(),
        ));
    }
    let canon = fs::canonicalize(&candidate).map_err(|err| {
        CommandError::new(
            "REVEAL_PATH_INVALID",
            "Failed to canonicalize target path.",
            err.to_string(),
        )
    })?;

    // 1. Allowed if explicitly saved in this WebUI session via `bf.dialog.saveFile`.
    if session_saved_paths.iter().any(|p| *p == canon) {
        return Ok(canon);
    }

    // 2. Allowed if contained inside any granted `fs.read` or `fs.write` scope root.
    for scope in ["$pluginData", "$tempDir", "$designDir"] {
        let permitted = check_scope_permission(record, scope, FsAccessMode::Read).is_ok()
            || check_scope_permission(record, scope, FsAccessMode::Write).is_ok();
        if !permitted {
            continue;
        }
        if let Ok(root) = resolve_scope_root(paths, record, scope, design_dir_hint, false) {
            if canon.starts_with(&root) {
                return Ok(canon);
            }
        }
    }

    Err(CommandError::new(
        "REVEAL_PATH_NOT_ALLOWED",
        "Path is outside this plugin's granted filesystem scopes and was not saved via bf.dialog.saveFile in this session.",
        trimmed.to_string(),
    ))
}

/// Resolves an active design directory from live v2 bridge discovery records when no explicit hint is passed.
pub fn infer_active_design_dir(
    paths: &PluginStoragePaths,
    preferred_host: Option<&str>,
) -> Option<PathBuf> {
    let sessions = crate::bridge_pipe::discover_all_v2_sessions(&paths.discovery_dir);
    let ordered = sessions.into_iter().filter(|s| {
        if let Some(h) = preferred_host {
            if h.eq_ignore_ascii_case("capture") {
                return s.bridge == "boomflow-capture-bridge";
            }
            if h.eq_ignore_ascii_case("allegro") {
                return s.bridge == "boomflow-allegro-bridge";
            }
        }
        true
    });

    for sess in ordered {
        let raw = sess.design_name.trim();
        if raw.is_empty() {
            continue;
        }
        let p = PathBuf::from(raw);
        if p.is_file() {
            if let Some(parent) = p.parent() {
                if parent.is_dir() {
                    return Some(parent.to_path_buf());
                }
            }
        } else if p.is_dir() {
            return Some(p);
        }
    }
    None
}

/// Reads plain UTF-8 text from the OS clipboard (Windows via `clipboard-win`).
pub fn read_clipboard_text() -> CommandResult<String> {
    #[cfg(windows)]
    {
        let text = clipboard_win::get_clipboard_string().unwrap_or_default();
        if text.len() > MAX_CLIPBOARD_TEXT_BYTES {
            return Err(CommandError::new(
                "CLIPBOARD_TOO_LARGE",
                "Clipboard text exceeds the 2 MiB safety limit.",
                format!("{} bytes", text.len()),
            ));
        }
        Ok(text)
    }
    #[cfg(not(windows))]
    {
        Err(CommandError::new(
            "CLIPBOARD_UNSUPPORTED_OS",
            "Host clipboard bridge is only enabled on Windows.",
            "",
        ))
    }
}

/// Writes plain UTF-8 text to the OS clipboard (Windows via `clipboard-win`).
pub fn write_clipboard_text(text: &str) -> CommandResult<usize> {
    if text.len() > MAX_CLIPBOARD_TEXT_BYTES {
        return Err(CommandError::new(
            "CLIPBOARD_TOO_LARGE",
            "Clipboard payload exceeds the 2 MiB safety limit.",
            format!("{} bytes", text.len()),
        ));
    }
    #[cfg(windows)]
    {
        clipboard_win::set_clipboard_string(text).map_err(|err| {
            CommandError::new(
                "CLIPBOARD_WRITE_FAILED",
                "Failed to write text to system clipboard.",
                err.to_string(),
            )
        })?;
        Ok(text.len())
    }
    #[cfg(not(windows))]
    {
        Err(CommandError::new(
            "CLIPBOARD_UNSUPPORTED_OS",
            "Host clipboard bridge is only enabled on Windows.",
            "",
        ))
    }
}

/// Opens a validated file or directory in Windows Explorer (`/select,<file>` for files).
#[cfg(not(test))]
pub fn reveal_path_in_explorer(target: &Path) -> CommandResult<()> {
    let raw = target.to_string_lossy().to_string();
    let clean = raw
        .strip_prefix(r"\\?\")
        .or_else(|| raw.strip_prefix("//?/"))
        .unwrap_or(&raw)
        .replace('/', "\\");
    #[cfg(windows)]
    {
        use std::process::Command;
        let mut cmd = Command::new("explorer.exe");
        if target.is_file() {
            cmd.arg(format!("/select,{clean}"));
        } else {
            cmd.arg(&clean);
        }
        cmd.spawn().map_err(|err| {
            CommandError::new(
                "REVEAL_PATH_FAILED",
                "Failed to reveal path in Windows Explorer.",
                err.to_string(),
            )
        })?;
    }
    #[cfg(not(windows))]
    {
        let _ = clean;
    }
    Ok(())
}
