use std::collections::{BTreeMap, BTreeSet};
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::OnceLock;

use regex::Regex;
use serde::{Deserialize, Serialize};

use crate::error::PluginCoreError;
use crate::manifest::{
    validate_manifest, Diagnostic, DiagnosticSeverity, PermissionGrant, PermissionSet, PluginHost,
    PluginManifest, RiskLevel, ScopedPermission, SurfaceRenderer, MANIFEST_FILENAME,
};

/// Known Cadence SPB cross-version API compatibility entry.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SpbApiEntry {
    pub symbol: String,
    pub host: PluginHost,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub min_version: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub max_version: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub deprecated_in: Option<String>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub version_sensitive_args: Vec<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub license_tier: Option<String>,
    pub severity: DiagnosticSeverity,
    pub notes: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub alternative: Option<String>,
    pub verification_status: String,
}

/// Curated SPB 16.6–25.1 API compatibility matrix embedded in `plugin-core` and exported to `docs/plugin-sdk/`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SpbApiMatrix {
    pub schema_version: u32,
    pub updated_at: String,
    pub target_range: String,
    pub entries: Vec<SpbApiEntry>,
}

impl SpbApiMatrix {
    /// Built-in curated SPB 16.6–25.1 compatibility matrix covering high-impact cross-version pitfalls.
    pub fn builtin() -> Self {
        Self {
            schema_version: 1,
            updated_at: "2026-12-27".to_string(),
            target_range: "SPB 16.6 - 25.1".to_string(),
            entries: vec![
                SpbApiEntry {
                    symbol: "axlStepSet".to_string(),
                    host: PluginHost::Allegro,
                    min_version: Some("17.2".to_string()),
                    max_version: None,
                    deprecated_in: None,
                    version_sensitive_args: vec![],
                    license_tier: Some("Allegro PCB Designer".to_string()),
                    severity: DiagnosticSeverity::Error,
                    notes: "axlStepSet is unavailable in SPB 16.6; guard with isCallable('axlStepSet) or raise engines.allegro to '>=17.2'.".to_string(),
                    alternative: Some("Guard with isCallable('axlStepSet) or restrict engines.allegro to '>=17.2 <=25.1'.".to_string()),
                    verification_status: "doc_derived".to_string(),
                },
                SpbApiEntry {
                    symbol: "axlDBCreateShape".to_string(),
                    host: PluginHost::Allegro,
                    min_version: Some("16.6".to_string()),
                    max_version: None,
                    deprecated_in: None,
                    version_sensitive_args: vec!["?andoff".to_string()],
                    license_tier: None,
                    severity: DiagnosticSeverity::Warning,
                    notes: "Optional keyword arguments such as ?andoff on axlDBCreateShape vary across SPB 16.6 and 17.2+; verify arglist before passing optional flags.".to_string(),
                    alternative: Some("Check SPB version via axlVersion('version) before passing ?andoff or use standard positional arguments.".to_string()),
                    verification_status: "doc_derived".to_string(),
                },
                SpbApiEntry {
                    symbol: "axlPDFExport".to_string(),
                    host: PluginHost::Allegro,
                    min_version: Some("17.2".to_string()),
                    max_version: None,
                    deprecated_in: None,
                    version_sensitive_args: vec![],
                    license_tier: Some("Allegro PCB Designer".to_string()),
                    severity: DiagnosticSeverity::Error,
                    notes: "Native PDF export SKILL API axlPDFExport is not available in SPB 16.6.".to_string(),
                    alternative: Some("Require engines.allegro '>=17.2' or check isCallable('axlPDFExport).".to_string()),
                    verification_status: "doc_derived".to_string(),
                },
                SpbApiEntry {
                    symbol: "axlSetAlias".to_string(),
                    host: PluginHost::Allegro,
                    min_version: Some("16.6".to_string()),
                    max_version: None,
                    deprecated_in: None,
                    version_sensitive_args: vec![],
                    license_tier: None,
                    severity: DiagnosticSeverity::Warning,
                    notes: "axlSetAlias mutates global Allegro session aliases and can silently override user shortcuts across versions.".to_string(),
                    alternative: Some("Use envShortcuts asset slot or BoomFlow nativeCommand (bf_<publisher>_*) instead of mutating user aliases.".to_string()),
                    verification_status: "manual_verified".to_string(),
                },
                SpbApiEntry {
                    symbol: "axlSaveDesign".to_string(),
                    host: PluginHost::Allegro,
                    min_version: Some("16.6".to_string()),
                    max_version: None,
                    deprecated_in: None,
                    version_sensitive_args: vec!["?noMru".to_string(), "?writeModel".to_string()],
                    license_tier: None,
                    severity: DiagnosticSeverity::Warning,
                    notes: "axlSaveDesign invalidates all existing dbids and clears selection (SPB 17.2 manual); ?noMru and ?writeModel keywords vary by SPB release and must never be called inside a DB transaction or interactive undo command.".to_string(),
                    alternative: Some("Rely on BoomFlow host backup ('backup': 'on_first_write') outside transactions and rebuild object references afterwards.".to_string()),
                    verification_status: "doc_derived".to_string(),
                },
                SpbApiEntry {
                    symbol: "axlDBTransactionStart".to_string(),
                    host: PluginHost::Allegro,
                    min_version: Some("16.6".to_string()),
                    max_version: None,
                    deprecated_in: None,
                    version_sensitive_args: vec![],
                    license_tier: None,
                    severity: DiagnosticSeverity::Info,
                    notes: "Interactive Ctrl+Z undo integration requires execution within an axlCmdRegister(?cmdType \"interactive\" ?undo t) trampoline; do not assume nested transactions are safe.".to_string(),
                    alternative: Some("Declare transaction='interactive_undo' in manifest and let BoomFlow host manage transaction boundaries.".to_string()),
                    verification_status: "manual_verified".to_string(),
                },
                SpbApiEntry {
                    symbol: "axlHttp".to_string(),
                    host: PluginHost::Allegro,
                    min_version: Some("17.2".to_string()),
                    max_version: None,
                    deprecated_in: None,
                    version_sensitive_args: vec![],
                    license_tier: None,
                    severity: DiagnosticSeverity::Warning,
                    notes: "axlHttp is unavailable or lacks modern TLS support in SPB 16.6 and bypasses BoomFlow network proxy policies.".to_string(),
                    alternative: Some("Use BoomFlow host network proxy via managed QuickJS command with scoped permissions.network.domains.".to_string()),
                    verification_status: "doc_derived".to_string(),
                },
                SpbApiEntry {
                    symbol: "axlCnsDiffPairCreate".to_string(),
                    host: PluginHost::Allegro,
                    min_version: Some("17.2".to_string()),
                    max_version: None,
                    deprecated_in: None,
                    version_sensitive_args: vec![],
                    license_tier: Some("Allegro High Speed / Performance".to_string()),
                    severity: DiagnosticSeverity::Warning,
                    notes: "Constraint Manager diff-pair creation APIs depend on SPB 17.2+ and license tier; probe capability before invoking.".to_string(),
                    alternative: Some("Propose createDiffPair.v1 via managed MutationOps so BoomFlow degrades gracefully when unsupported.".to_string()),
                    verification_status: "doc_derived".to_string(),
                },
                SpbApiEntry {
                    symbol: "axlGeo3D".to_string(),
                    host: PluginHost::Allegro,
                    min_version: Some("17.2".to_string()),
                    max_version: None,
                    deprecated_in: None,
                    version_sensitive_args: vec![],
                    license_tier: Some("Allegro PCB Designer".to_string()),
                    severity: DiagnosticSeverity::Error,
                    notes: "3D geometry APIs (axlGeo3D*) are unavailable in SPB 16.6.".to_string(),
                    alternative: Some("Raise engines.allegro to '>=17.2 <=25.1' or guard with isCallable().".to_string()),
                    verification_status: "doc_derived".to_string(),
                },
                SpbApiEntry {
                    symbol: "DboTclHelper_sReleaseAllCreatedPtrs".to_string(),
                    host: PluginHost::Capture,
                    min_version: Some("16.6".to_string()),
                    max_version: None,
                    deprecated_in: None,
                    version_sensitive_args: vec![],
                    license_tier: None,
                    severity: DiagnosticSeverity::Error,
                    notes: "Calling DboTclHelper_sReleaseAllCreatedPtrs wipes global Capture DBO pointers shared with BoomFlow bridge and other plugins, causing immediate crash/corruption.".to_string(),
                    alternative: Some("Use scoped BoomFlow iterators (::BoomFlowPlugin::withParts / withProps) instead.".to_string()),
                    verification_status: "manual_verified".to_string(),
                },
                SpbApiEntry {
                    symbol: "DboTclHelper_sDeleteCString".to_string(),
                    host: PluginHost::Capture,
                    min_version: Some("16.6".to_string()),
                    max_version: None,
                    deprecated_in: None,
                    version_sensitive_args: vec![],
                    license_tier: None,
                    severity: DiagnosticSeverity::Error,
                    notes: "Manual DboTclHelper_sDeleteCString on borrowed or tracked pointers causes double-free crashes in OrCAD Capture.".to_string(),
                    alternative: Some("Use BoomFlow managed string helpers that convert CStrings to Tcl values safely.".to_string()),
                    verification_status: "manual_verified".to_string(),
                },
            ],
        }
    }
}

/// Comprehensive result of statically scanning a plugin directory.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ScanReport {
    pub diagnostics: Vec<Diagnostic>,
    pub inferred_permissions: BTreeSet<String>,
    pub missing_permissions: BTreeSet<String>,
    pub risk_level: RiskLevel,
    pub is_opaque: bool,
    pub is_ascii_clean: bool,
    pub scanned_files: usize,
    pub ok: bool,
}

const SKIP_DIRS: &[&str] = &[".git", "node_modules", "target", ".bfpm-tmp", ".vscode"];

const OPAQUE_SCRIPT_EXTS: &[&str] = &["ile", "eil", "cxt"];
const NATIVE_BINARY_EXTS: &[&str] = &["exe", "dll", "bat", "cmd", "ps1", "vbs", "so", "dylib"];
const ASSET_FORBIDDEN_CODE_EXTS: &[&str] = &[
    "il", "ils", "ile", "eil", "cxt", "tcl", "js", "mjs", "ts", "wasm", "exe", "dll", "bat",
    "cmd", "ps1", "vbs",
];

/// Scan a plugin directory (manifest + SKILL + Tcl + QuickJS/WASM logic + WebUI + assets + opaque binaries).
pub fn scan_plugin_dir(root: &Path) -> Result<ScanReport, PluginCoreError> {
    let manifest_path = root.join(MANIFEST_FILENAME);
    let manifest_raw = fs::read_to_string(&manifest_path).map_err(|e| {
        PluginCoreError::io_err(format!("reading {}", manifest_path.display()), e)
    })?;
    let manifest = PluginManifest::from_json_str(&manifest_raw)?;

    let mut diagnostics = validate_manifest(&manifest);
    let mut inferred_permissions: BTreeSet<String> = BTreeSet::new();
    let mut is_opaque = false;
    let mut is_ascii_clean = true;
    let mut has_dynamic_eval = false;
    let mut scanned_files = 0usize;

    let matrix = SpbApiMatrix::builtin();
    let allegro_min = parse_min_spb_version(manifest.engines.allegro.as_deref()).unwrap_or((16, 6));
    let capture_allows_16_6 =
        parse_min_spb_version(manifest.engines.capture.as_deref()).map_or(true, |v| v < (17, 2));

    let expected_skill_prefix = format!("{}_", manifest.symbol_namespace_prefix());
    let expected_tcl_namespace = format!("::BoomFlowPlugin::{}", manifest.symbol_namespace_prefix());

    // Collect files deterministically
    let mut files = Vec::new();
    collect_files_sorted(root, root, &mut files)?;

    // Track per-file existence to validate declared manifest paths
    let mut rel_set: BTreeSet<String> = BTreeSet::new();
    for (rel, _) in &files {
        rel_set.insert(rel.clone());
    }

    // Verify declared entry/form/params/asset files exist on disk
    for cmd in &manifest.contributes.commands {
        if let Some(entry) = cmd.entry.as_deref() {
            if !rel_set.contains(entry) {
                diagnostics.push(Diagnostic::error(
                    "MANIFEST_ENTRY_NOT_FOUND",
                    Some(MANIFEST_FILENAME.to_string()),
                    None,
                    format!("Command '{}' entry '{}' does not exist", cmd.id, entry),
                    Some(format!("Create '{}' or update command.entry.", entry)),
                    Some("manifest#commands".to_string()),
                ));
            }
        }
        if let Some(params) = cmd.params.as_deref() {
            if !rel_set.contains(params) {
                diagnostics.push(Diagnostic::error(
                    "MANIFEST_PARAMS_NOT_FOUND",
                    Some(MANIFEST_FILENAME.to_string()),
                    None,
                    format!("Command '{}' params schema '{}' does not exist", cmd.id, params),
                    Some(format!("Create '{}' or update command.params.", params)),
                    Some("manifest#commands".to_string()),
                ));
            }
        }
    }
    for surf in &manifest.contributes.surfaces {
        if let Some(form) = surf.form.as_deref() {
            if !rel_set.contains(form) {
                diagnostics.push(Diagnostic::error(
                    "MANIFEST_FORM_NOT_FOUND",
                    Some(MANIFEST_FILENAME.to_string()),
                    None,
                    format!("Surface '{}' form '{}' does not exist", surf.id, form),
                    Some(format!("Create '{}' or update surface.form.", form)),
                    Some("manifest#surfaces".to_string()),
                ));
            }
        }
        if let Some(entry) = surf.entry.as_deref() {
            if !rel_set.contains(entry) {
                diagnostics.push(Diagnostic::error(
                    "MANIFEST_WEBUI_ENTRY_NOT_FOUND",
                    Some(MANIFEST_FILENAME.to_string()),
                    None,
                    format!("WebUI surface '{}' entry '{}' does not exist", surf.id, entry),
                    Some(format!("Create '{}' or update surface.entry.", entry)),
                    Some("manifest#surfaces".to_string()),
                ));
            }
        }
    }
    for asset in &manifest.contributes.assets {
        if !rel_set.contains(&asset.path) {
            diagnostics.push(Diagnostic::error(
                "MANIFEST_ASSET_NOT_FOUND",
                Some(MANIFEST_FILENAME.to_string()),
                None,
                format!("Asset '{}' path '{}' does not exist", asset.id, asset.path),
                Some(format!("Create '{}' or update asset.path.", asset.path)),
                Some("assets#slots".to_string()),
            ));
        }
    }

    // Scan each file
    for (rel, full_path) in &files {
        scanned_files += 1;
        let ext = full_path
            .extension()
            .and_then(|e| e.to_str())
            .map(|s| s.to_ascii_lowercase())
            .unwrap_or_default();

        // Check executable code smuggled inside assets/
        if rel.starts_with("assets/") && ASSET_FORBIDDEN_CODE_EXTS.contains(&ext.as_str()) {
            diagnostics.push(Diagnostic::error(
                "SCAN_ASSET_CODE_SMUGGLING",
                Some(rel.clone()),
                None,
                format!(
                    "Executable or script file '{}' is forbidden inside 'assets/'",
                    rel
                ),
                Some("Remove code files from 'assets/'; only validated JSON presets are allowed.".to_string()),
                Some("assets#boundary".to_string()),
            ));
        }

        // Opaque encrypted Cadence scripts
        if OPAQUE_SCRIPT_EXTS.contains(&ext.as_str()) {
            is_opaque = true;
            diagnostics.push(Diagnostic::warning(
                "SCAN_OPAQUE_SCRIPT",
                Some(rel.clone()),
                None,
                format!(
                    "Opaque encrypted script '{}' cannot be statically audited; plugin will carry critical_opaque badge and require explicit user confirmation",
                    rel
                ),
                Some("Ship plain-text ASCII .il/.ils or .tcl source if you want transparent community trust.".to_string()),
                Some("security#opaque".to_string()),
            ));
            continue;
        }

        // Native binaries / OS scripts
        if NATIVE_BINARY_EXTS.contains(&ext.as_str()) {
            is_opaque = true;
            inferred_permissions.insert("process".to_string());
            diagnostics.push(Diagnostic::warning(
                "SCAN_NATIVE_BINARY",
                Some(rel.clone()),
                None,
                format!(
                    "Native binary or OS script '{}' detected; requires 'process' permission and carries critical_opaque risk",
                    rel
                ),
                Some("Declare 'process' permission with a clear reason, or port logic to managed QuickJS.".to_string()),
                Some("security#opaque".to_string()),
            ));
            continue;
        }

        // SKILL files
        if ext == "il" || ext == "ils" {
            let bytes = fs::read(full_path)
                .map_err(|e| PluginCoreError::io_err(format!("reading {}", rel), e))?;
            scan_skill_file(
                rel,
                &bytes,
                &expected_skill_prefix,
                allegro_min,
                &matrix,
                &mut diagnostics,
                &mut inferred_permissions,
                &mut is_ascii_clean,
                &mut has_dynamic_eval,
            );
            continue;
        }

        // Tcl files
        if ext == "tcl" {
            let bytes = fs::read(full_path)
                .map_err(|e| PluginCoreError::io_err(format!("reading {}", rel), e))?;
            scan_tcl_file(
                rel,
                &bytes,
                &expected_tcl_namespace,
                capture_allows_16_6,
                &mut diagnostics,
                &mut inferred_permissions,
                &mut is_ascii_clean,
                &mut has_dynamic_eval,
            );
            continue;
        }

        // Sandbox logic files (logic/*)
        if rel.starts_with("logic/") {
            if ext == "wasm" {
                let bytes = fs::read(full_path)
                    .map_err(|e| PluginCoreError::io_err(format!("reading {}", rel), e))?;
                if bytes.len() < 8 || &bytes[0..4] != b"\0asm" {
                    diagnostics.push(Diagnostic::error(
                        "SANDBOX_INVALID_WASM",
                        Some(rel.clone()),
                        None,
                        format!("WASM module '{}' does not start with valid \\0asm magic header", rel),
                        Some("Compile a valid WebAssembly binary targeting wasm32-unknown-unknown.".to_string()),
                        Some("sandbox#wasm".to_string()),
                    ));
                }
            } else if matches!(ext.as_str(), "js" | "mjs" | "cjs" | "ts") {
                let text = fs::read_to_string(full_path)
                    .map_err(|e| PluginCoreError::io_err(format!("reading {}", rel), e))?;
                scan_logic_js_file(rel, &text, &mut diagnostics, &mut inferred_permissions);
            }
            continue;
        }

        // WebUI assets (ui/*)
        if rel.starts_with("ui/")
            && matches!(ext.as_str(), "js" | "mjs" | "ts" | "tsx" | "jsx" | "html" | "htm")
        {
            let text = fs::read_to_string(full_path)
                .map_err(|e| PluginCoreError::io_err(format!("reading {}", rel), e))?;
            scan_webui_file(rel, &text, &mut diagnostics, &mut inferred_permissions);
            continue;
        }

        // JSON assets (assets/*.json)
        if rel.starts_with("assets/") && ext == "json" {
            let text = fs::read_to_string(full_path)
                .map_err(|e| PluginCoreError::io_err(format!("reading {}", rel), e))?;
            scan_asset_json_file(rel, &text, &manifest, &mut diagnostics);
        }
    }

    // Also include permissions explicitly needed by declared command runtimes/operations
    for cmd in &manifest.contributes.commands {
        if cmd.runtime == crate::manifest::PluginRuntime::Process {
            inferred_permissions.insert("process".to_string());
        }
    }

    // Compare inferred permissions against declared package permissions
    let declared_perms = manifest.permissions.granted_names();
    let mut missing_permissions: BTreeSet<String> = BTreeSet::new();
    for perm in &inferred_permissions {
        if !declared_perms.contains(perm) {
            missing_permissions.insert(perm.clone());
            diagnostics.push(Diagnostic::error(
                "SCAN_UNDECLARED_PERMISSION",
                Some(MANIFEST_FILENAME.to_string()),
                None,
                format!(
                    "Static scan inferred permission '{}' from plugin code/files, but it is not granted in {}",
                    perm, MANIFEST_FILENAME
                ),
                Some(format!(
                    "Run `bfpm check --fix` or declare '{}' with a clear reason in permissions.",
                    perm
                )),
                Some("manifest#permissions".to_string()),
            ));
        }
    }

    // Derive authoritative host RiskLevel (never self-asserted by plugin)
    let risk_level = derive_risk_level(
        &manifest,
        &inferred_permissions,
        &declared_perms,
        is_opaque,
        has_dynamic_eval,
    );

    let ok = !diagnostics
        .iter()
        .any(|d| d.severity == DiagnosticSeverity::Error);

    Ok(ScanReport {
        diagnostics,
        inferred_permissions,
        missing_permissions,
        risk_level,
        is_opaque,
        is_ascii_clean,
        scanned_files,
        ok,
    })
}

fn derive_risk_level(
    manifest: &PluginManifest,
    inferred_perms: &BTreeSet<String>,
    declared_perms: &BTreeSet<String>,
    is_opaque: bool,
    has_dynamic_eval: bool,
) -> RiskLevel {
    if is_opaque {
        return RiskLevel::CriticalOpaque;
    }

    let has_native_cmd = manifest
        .contributes
        .commands
        .iter()
        .any(|c| c.runtime.is_native() || c.execution == crate::manifest::ExecutionMode::Native);
    let has_process =
        inferred_perms.contains("process") || declared_perms.contains("process");
    if has_native_cmd || has_process || has_dynamic_eval {
        return RiskLevel::High;
    }

    let has_write_or_net = ["allegro.write", "capture.write", "fs.write", "network"]
        .iter()
        .any(|&p| inferred_perms.contains(p) || declared_perms.contains(p));
    let has_webui = manifest
        .contributes
        .surfaces
        .iter()
        .any(|s| s.renderer == SurfaceRenderer::Webui);
    if has_write_or_net || has_webui {
        return RiskLevel::Medium;
    }

    RiskLevel::Low
}

fn collect_files_sorted(
    root: &Path,
    dir: &Path,
    out: &mut Vec<(String, PathBuf)>,
) -> Result<(), PluginCoreError> {
    let mut entries: Vec<_> = fs::read_dir(dir)
        .map_err(|e| PluginCoreError::io_err(format!("reading dir {}", dir.display()), e))?
        .collect::<Result<Vec<_>, _>>()
        .map_err(|e| PluginCoreError::io_err(format!("iterating dir {}", dir.display()), e))?;

    entries.sort_by_key(|e| e.file_name());

    for entry in entries {
        let name = entry.file_name();
        let name_str = name.to_string_lossy();
        let path = entry.path();
        let meta = fs::symlink_metadata(&path)
            .map_err(|e| PluginCoreError::io_err(format!("stat {}", path.display()), e))?;
        if meta.file_type().is_symlink() {
            continue;
        }
        if meta.is_dir() {
            if SKIP_DIRS.contains(&name_str.as_ref()) {
                continue;
            }
            collect_files_sorted(root, &path, out)?;
        } else if meta.is_file() {
            let rel = path
                .strip_prefix(root)
                .map_err(|e| PluginCoreError::InvalidArgument {
                    message: format!("strip_prefix failed: {}", e),
                })?
                .to_string_lossy()
                .replace('\\', "/");
            out.push((rel, path));
        }
    }
    Ok(())
}

/// Strip `;` line comments from a SKILL line while preserving string literals.
fn strip_skill_line_comment(line: &str) -> String {
    let mut out = String::with_capacity(line.len());
    let mut in_string = false;
    let mut escaped = false;
    for ch in line.chars() {
        if escaped {
            out.push(ch);
            escaped = false;
            continue;
        }
        if in_string {
            if ch == '\\' {
                escaped = true;
            } else if ch == '"' {
                in_string = false;
            }
            out.push(ch);
        } else if ch == '"' {
            in_string = true;
            out.push(ch);
        } else if ch == ';' {
            break;
        } else {
            out.push(ch);
        }
    }
    out
}

/// Strip `#` comment lines (or inline `;#` comments) from a Tcl line.
fn strip_tcl_line_comment(line: &str) -> &str {
    let trimmed = line.trim_start();
    if trimmed.starts_with('#') {
        return "";
    }
    if let Some(idx) = line.find(";#") {
        return &line[..idx];
    }
    line
}

fn skill_call_regex(symbol: &str) -> Regex {
    let escaped = regex::escape(symbol);
    Regex::new(&format!(r"(?:\(\s*{e}(?:\s|\)|$)|\b{e}\s*\()", e = escaped)).unwrap()
}

fn skill_def_regex() -> &'static Regex {
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| {
        Regex::new(r"(?:^|[\s(])(?:procedure|defun|defvar)\s*\(\s*([A-Za-z_][A-Za-z0-9_]*)|\((?:procedure|defun|defvar)\s+([A-Za-z_][A-Za-z0-9_]*)").unwrap()
    })
}

fn scan_skill_file(
    rel: &str,
    bytes: &[u8],
    expected_prefix: &str,
    allegro_min: (u32, u32),
    matrix: &SpbApiMatrix,
    diagnostics: &mut Vec<Diagnostic>,
    inferred_perms: &mut BTreeSet<String>,
    is_ascii_clean: &mut bool,
    has_dynamic_eval: &mut bool,
) {
    // 1. Pure ASCII check (SPB 16.6 requirement)
    for (idx, line_bytes) in bytes.split(|&b| b == b'\n').enumerate() {
        if let Some(bad) = line_bytes.iter().find(|&&b| b >= 0x80) {
            *is_ascii_clean = false;
            diagnostics.push(Diagnostic::error(
                "SKILL_NON_ASCII",
                Some(rel.to_string()),
                Some(idx + 1),
                format!(
                    "Non-ASCII byte (0x{:02X}) found in SKILL source; SPB 16.6 requires pure 7-bit ASCII",
                    bad
                ),
                Some("Replace non-ASCII characters (including comments) with ASCII text; put localized strings in locales/*.json.".to_string()),
                Some("skill#ascii".to_string()),
            ));
            break;
        }
    }

    let text = String::from_utf8_lossy(bytes);

    static PROCESS_RES: OnceLock<Vec<(&'static str, Regex)>> = OnceLock::new();
    let process_res = PROCESS_RES.get_or_init(|| {
        ["shell", "system", "sh", "ipcBeginProcess", "axlRunBatchDBProgram"]
            .into_iter()
            .map(|s| (s, skill_call_regex(s)))
            .collect()
    });

    static AXL_SHELL_RE: OnceLock<Regex> = OnceLock::new();
    let axl_shell_re = AXL_SHELL_RE.get_or_init(|| skill_call_regex("axlShell"));

    static AXL_HTTP_RE: OnceLock<Regex> = OnceLock::new();
    let axl_http_re = AXL_HTTP_RE.get_or_init(|| skill_call_regex("axlHttp"));

    static FS_WRITE_RES: OnceLock<Vec<(&'static str, Regex)>> = OnceLock::new();
    let fs_write_res = FS_WRITE_RES.get_or_init(|| {
        ["deleteFile", "deleteDir", "outfile"]
            .into_iter()
            .map(|s| (s, skill_call_regex(s)))
            .collect()
    });

    static FS_READ_RE: OnceLock<Regex> = OnceLock::new();
    let fs_read_re = FS_READ_RE.get_or_init(|| skill_call_regex("infile"));

    static EVAL_RES: OnceLock<Vec<(&'static str, Regex)>> = OnceLock::new();
    let eval_res = EVAL_RES.get_or_init(|| {
        ["evalstring", "eval", "funcall", "apply", "load"]
            .into_iter()
            .map(|s| (s, skill_call_regex(s)))
            .collect()
    });

    static ALLEGRO_READ_RE: OnceLock<Regex> = OnceLock::new();
    let allegro_read_re = ALLEGRO_READ_RE.get_or_init(|| {
        Regex::new(r"\b(?:axlDBGet\w+|axlGetSelSet|axlGetActiveLayer|axlCurrentDesign|axlSelect)\b")
            .unwrap()
    });

    static ALLEGRO_WRITE_RE: OnceLock<Regex> = OnceLock::new();
    let allegro_write_re = ALLEGRO_WRITE_RE.get_or_init(|| {
        Regex::new(r"\b(?:axlDBCreate\w+|axlDeleteObject|axlTransformObject|axlSaveDesign|axlDBChangeDesignOrigin|axlChangeWidth)\b")
            .unwrap()
    });

    let mut in_block_comment = false;
    for (idx, raw_line) in text.lines().enumerate() {
        let line_no = idx + 1;

        // Track /* ... */ block comments
        let mut working = raw_line.to_string();
        if in_block_comment {
            if let Some(end) = working.find("*/") {
                working = working[end + 2..].to_string();
                in_block_comment = false;
            } else {
                continue;
            }
        }
        while let Some(start) = working.find("/*") {
            if let Some(end_rel) = working[start + 2..].find("*/") {
                working.replace_range(start..start + 2 + end_rel + 2, " ");
            } else {
                working.truncate(start);
                in_block_comment = true;
                break;
            }
        }

        let code = strip_skill_line_comment(&working);
        if code.trim().is_empty() {
            continue;
        }

        // Process execution APIs
        for (sym, re) in process_res {
            if re.is_match(&code) {
                inferred_perms.insert("process".to_string());
                diagnostics.push(Diagnostic::warning(
                    "SKILL_HIGH_RISK_PROCESS",
                    Some(rel.to_string()),
                    Some(line_no),
                    format!("High-risk SKILL process execution API '{}' detected", sym),
                    Some("Declare 'process' permission or migrate logic to managed QuickJS.".to_string()),
                    Some("skill#security".to_string()),
                ));
            }
        }

        // axlShell
        if axl_shell_re.is_match(&code) {
            inferred_perms.insert("allegro.write".to_string());
            diagnostics.push(Diagnostic::warning(
                "SKILL_HIGH_RISK_AXL_SHELL",
                Some(rel.to_string()),
                Some(line_no),
                "High-risk SKILL API 'axlShell' detected (cannot be safely isolated inside interactive undo)".to_string(),
                Some("Prefer direct axlDB* APIs or managed MutationOps over axlShell.".to_string()),
                Some("skill#security".to_string()),
            ));
        }

        // axlHttp
        if axl_http_re.is_match(&code) {
            inferred_perms.insert("network".to_string());
            diagnostics.push(Diagnostic::warning(
                "SKILL_HIGH_RISK_NETWORK",
                Some(rel.to_string()),
                Some(line_no),
                "High-risk SKILL network API 'axlHttp' detected".to_string(),
                Some("Declare scoped 'network' permission or move HTTP calls to BoomFlow host network proxy.".to_string()),
                Some("skill#security".to_string()),
            ));
        }

        // File system write/read
        for (sym, re) in fs_write_res {
            if re.is_match(&code) {
                inferred_perms.insert("fs.write".to_string());
                diagnostics.push(Diagnostic::warning(
                    "SKILL_FS_WRITE",
                    Some(rel.to_string()),
                    Some(line_no),
                    format!("SKILL filesystem write/delete API '{}' detected", sym),
                    Some("Declare scoped 'fs.write' permission (e.g. ['$designDir', '$pluginData']).".to_string()),
                    Some("skill#security".to_string()),
                ));
            }
        }
        if fs_read_re.is_match(&code) {
            inferred_perms.insert("fs.read".to_string());
        }

        // Dynamic code evaluation
        for (sym, re) in eval_res {
            if re.is_match(&code) {
                *has_dynamic_eval = true;
                diagnostics.push(Diagnostic::warning(
                    "SKILL_DYNAMIC_EVAL",
                    Some(rel.to_string()),
                    Some(line_no),
                    format!("Dynamic SKILL evaluation/loading API '{}' detected", sym),
                    Some("Avoid dynamic code loading/eval; use static function definitions.".to_string()),
                    Some("skill#security".to_string()),
                ));
            }
        }

        // Allegro read/write inference
        if allegro_read_re.is_match(&code) {
            inferred_perms.insert("allegro.read".to_string());
        }
        if allegro_write_re.is_match(&code) {
            inferred_perms.insert("allegro.write".to_string());
        }

        // Global symbol prefix enforcement on procedure/defun/defvar
        for cap in skill_def_regex().captures_iter(&code) {
            let sym = cap
                .get(1)
                .or_else(|| cap.get(2))
                .map(|m| m.as_str())
                .unwrap_or("");
            if !sym.is_empty() && !sym.starts_with(expected_prefix) {
                diagnostics.push(Diagnostic::error(
                    "SKILL_SYMBOL_PREFIX",
                    Some(rel.to_string()),
                    Some(line_no),
                    format!(
                        "Global SKILL symbol '{}' must be prefixed with '{}' to prevent namespace collisions",
                        sym, expected_prefix
                    ),
                    Some(format!("Rename '{}' to '{}{}'.", sym, expected_prefix, sym)),
                    Some("skill#namespace".to_string()),
                ));
            }
        }

        // Built-in SPB API compatibility matrix check
        for entry in &matrix.entries {
            if entry.host != PluginHost::Allegro {
                continue;
            }
            if !code.contains(&entry.symbol) {
                continue;
            }
            // Verify word boundary so e.g. axlStepSetFoo doesn't match axlStepSet
            let boundary_re = Regex::new(&format!(r"\b{}\b", regex::escape(&entry.symbol))).unwrap();
            if !boundary_re.is_match(&code) {
                continue;
            }

            if let Some(min_ver_str) = entry.min_version.as_deref() {
                if let Some(entry_min) = parse_spb_tuple(min_ver_str) {
                    if allegro_min < entry_min {
                        diagnostics.push(Diagnostic {
                            code: "SPB_API_INCOMPATIBLE".to_string(),
                            severity: entry.severity,
                            file: Some(rel.to_string()),
                            line: Some(line_no),
                            message: format!(
                                "API '{}' requires SPB >= {} but manifest engines.allegro allows {}.{} — {}",
                                entry.symbol, min_ver_str, allegro_min.0, allegro_min.1, entry.notes
                            ),
                            fix: entry.alternative.clone(),
                            docs: Some("spb-api-matrix".to_string()),
                        });
                        continue;
                    }
                }
            }

            // Version-sensitive keyword arguments (e.g., ?andoff, ?noMru, ?writeModel)
            for arg in &entry.version_sensitive_args {
                if code.contains(arg) && allegro_min < (17, 2) {
                    diagnostics.push(Diagnostic {
                        code: "SPB_API_ARG_INCOMPATIBLE".to_string(),
                        severity: entry.severity,
                        file: Some(rel.to_string()),
                        line: Some(line_no),
                        message: format!(
                            "API '{}' with argument '{}' is version-sensitive for SPB {}.{} — {}",
                            entry.symbol, arg, allegro_min.0, allegro_min.1, entry.notes
                        ),
                        fix: entry.alternative.clone(),
                        docs: Some("spb-api-matrix".to_string()),
                    });
                }
            }

            // Always warn on global session mutators like axlSetAlias
            if entry.symbol == "axlSetAlias" {
                diagnostics.push(Diagnostic {
                    code: "SPB_API_COMPAT_WARNING".to_string(),
                    severity: entry.severity,
                    file: Some(rel.to_string()),
                    line: Some(line_no),
                    message: entry.notes.clone(),
                    fix: entry.alternative.clone(),
                    docs: Some("spb-api-matrix".to_string()),
                });
            }
        }
    }
}

fn strip_static_top_level_namespace_eval<'a>(
    code: &'a str,
    expected_namespace: &str,
    brace_depth: usize,
) -> Option<&'a str> {
    if brace_depth != 0 || expected_namespace.is_empty() {
        return None;
    }
    let rest = code.trim_start().strip_prefix("namespace")?;
    if !rest.starts_with([' ', '\t']) {
        return None;
    }
    let rest = rest.trim_start_matches([' ', '\t']).strip_prefix("eval")?;
    if !rest.starts_with([' ', '\t']) {
        return None;
    }
    let rest = rest
        .trim_start_matches([' ', '\t'])
        .strip_prefix(expected_namespace)?;
    if !rest.starts_with([' ', '\t']) {
        return None;
    }
    let rest = rest.trim_start_matches([' ', '\t']);
    rest.strip_prefix('{')
}

fn update_tcl_brace_depth(code: &str, brace_depth: &mut usize) {
    let mut chars = code.chars();
    let mut in_quotes_at_top = false;
    while let Some(ch) = chars.next() {
        if ch == '\\' {
            let _ = chars.next();
            continue;
        }
        if *brace_depth == 0 && ch == '"' {
            in_quotes_at_top = !in_quotes_at_top;
            continue;
        }
        if in_quotes_at_top {
            continue;
        }
        match ch {
            '{' => *brace_depth = brace_depth.saturating_add(1),
            '}' => *brace_depth = brace_depth.saturating_sub(1),
            _ => {}
        }
    }
}

fn scan_tcl_file(
    rel: &str,
    bytes: &[u8],
    expected_namespace: &str,
    capture_allows_16_6: bool,
    diagnostics: &mut Vec<Diagnostic>,
    inferred_perms: &mut BTreeSet<String>,
    is_ascii_clean: &mut bool,
    has_dynamic_eval: &mut bool,
) {
    // 1. Pure ASCII check
    for (idx, line_bytes) in bytes.split(|&b| b == b'\n').enumerate() {
        if let Some(bad) = line_bytes.iter().find(|&&b| b >= 0x80) {
            *is_ascii_clean = false;
            diagnostics.push(Diagnostic::error(
                "TCL_NON_ASCII",
                Some(rel.to_string()),
                Some(idx + 1),
                format!(
                    "Non-ASCII byte (0x{:02X}) found in Tcl source; SPB 16.6 Capture Tcl requires pure 7-bit ASCII",
                    bad
                ),
                Some("Use pure 7-bit ASCII in .tcl files and store UI translations in locales/*.json.".to_string()),
                Some("tcl#ascii".to_string()),
            ));
            break;
        }
    }

    let text = String::from_utf8_lossy(bytes);

    static EXEC_RE: OnceLock<Regex> = OnceLock::new();
    let exec_re = EXEC_RE.get_or_init(|| Regex::new(r"(?:^|[;\[\s])exec(?:\s|$)").unwrap());

    static OPEN_PIPE_RE: OnceLock<Regex> = OnceLock::new();
    let open_pipe_re =
        OPEN_PIPE_RE.get_or_init(|| Regex::new(r#"(?:^|[;\[\s])open\s+["{]\|"#).unwrap());

    static LOAD_RE: OnceLock<Regex> = OnceLock::new();
    let load_re = LOAD_RE.get_or_init(|| Regex::new(r"(?:^|[;\[\s])load\s+").unwrap());

    static SOCKET_RE: OnceLock<Regex> = OnceLock::new();
    let socket_re = SOCKET_RE.get_or_init(|| Regex::new(r"(?:^|[;\[\s])socket\s+").unwrap());

    static HTTP_PKG_RE: OnceLock<Regex> = OnceLock::new();
    let http_pkg_re =
        HTTP_PKG_RE.get_or_init(|| Regex::new(r"\bpackage\s+require\s+http\b").unwrap());

    static FILE_DELETE_RE: OnceLock<Regex> = OnceLock::new();
    let file_delete_re = FILE_DELETE_RE.get_or_init(|| Regex::new(r"\bfile\s+delete\b").unwrap());

    static FILE_WRITE_OPEN_RE: OnceLock<Regex> = OnceLock::new();
    let file_write_open_re =
        FILE_WRITE_OPEN_RE.get_or_init(|| Regex::new(r#"\bopen\s+\S+\s+["{]?[wa]\+?"#).unwrap());

    static EVAL_TCL_RE: OnceLock<Regex> = OnceLock::new();
    let eval_tcl_re =
        EVAL_TCL_RE.get_or_init(|| Regex::new(r"(?:^|[;\[\s])(interp|uplevel|eval)\s+").unwrap());

    static CAPTURE_READ_RE: OnceLock<Regex> = OnceLock::new();
    let capture_read_re = CAPTURE_READ_RE.get_or_init(|| {
        Regex::new(r"(?:::BoomFlowPlugin::withParts|::BoomFlowPlugin::withProps|\bGetActivePMDesign\b|\bDboSession_sGetAllDesigns\b|\bGetEffectivePropStringValue\b)").unwrap()
    });

    static CAPTURE_WRITE_RE: OnceLock<Regex> = OnceLock::new();
    let capture_write_re = CAPTURE_WRITE_RE.get_or_init(|| {
        Regex::new(r"\b(?:SetEffectivePropStringValue|NewUserProp|DeleteUserProp|SetName)\b")
            .unwrap()
    });

    let mut found_namespace = false;
    let mut brace_depth: usize = 0;

    for (idx, raw_line) in text.lines().enumerate() {
        let line_no = idx + 1;
        let code = strip_tcl_line_comment(raw_line);
        if code.trim().is_empty() {
            continue;
        }

        let static_ns_remainder =
            strip_static_top_level_namespace_eval(code, expected_namespace, brace_depth);
        if static_ns_remainder.is_some()
            || (code.contains("namespace eval") && code.contains(expected_namespace))
        {
            found_namespace = true;
        }

        // Tcl 8.4 forbidden constructs (SPB 16.6 ships Tcl 8.4)
        if code.contains("{*}") {
            let sev = if capture_allows_16_6 {
                DiagnosticSeverity::Error
            } else {
                DiagnosticSeverity::Warning
            };
            diagnostics.push(Diagnostic {
                code: "TCL84_FORBIDDEN_EXPAND".to_string(),
                severity: sev,
                file: Some(rel.to_string()),
                line: Some(line_no),
                message: "Tcl 8.5+ argument expansion '{*}' is a syntax error in SPB 16.6 (Tcl 8.4)".to_string(),
                fix: Some("Use explicit argument passing or Tcl 8.4 compatible list helpers instead of '{*}'.".to_string()),
                docs: Some("tcl#tcl84".to_string()),
            });
        }

        if code.contains("clock milliseconds") {
            let sev = if capture_allows_16_6 {
                DiagnosticSeverity::Error
            } else {
                DiagnosticSeverity::Warning
            };
            diagnostics.push(Diagnostic {
                code: "TCL84_FORBIDDEN_CLOCK_MS".to_string(),
                severity: sev,
                file: Some(rel.to_string()),
                line: Some(line_no),
                message: "'clock milliseconds' is unavailable in SPB 16.6 (Tcl 8.4)".to_string(),
                fix: Some("Use 'clock clicks -milliseconds' or 'clock seconds' for SPB 16.6 compatibility.".to_string()),
                docs: Some("tcl#tcl84".to_string()),
            });
        }

        // Capture DBO safety checks
        if code.contains("DboTclHelper_sReleaseAllCreatedPtrs") {
            diagnostics.push(Diagnostic::error(
                "CAPTURE_DBO_GLOBAL_RELEASE",
                Some(rel.to_string()),
                Some(line_no),
                "Forbidden global DBO purge 'DboTclHelper_sReleaseAllCreatedPtrs' breaks BoomFlow bridge and other plugins",
                Some("Remove DboTclHelper_sReleaseAllCreatedPtrs and use scoped ::BoomFlowPlugin::withParts / withProps iterators.".to_string()),
                Some("tcl#dbo-ownership".to_string()),
            ));
        }

        if code.contains("DboTclHelper_sDeleteCString") {
            diagnostics.push(Diagnostic::error(
                "CAPTURE_DBO_UNSAFE_DELETE_CSTRING",
                Some(rel.to_string()),
                Some(line_no),
                "Unsafe manual 'DboTclHelper_sDeleteCString' risks double-freeing borrowed Capture CString pointers",
                Some("Use BoomFlow managed DBO value helpers instead of manual CString deletion.".to_string()),
                Some("tcl#dbo-ownership".to_string()),
            ));
        }

        // High-risk Tcl APIs
        if exec_re.is_match(code) || open_pipe_re.is_match(code) || load_re.is_match(code) {
            inferred_perms.insert("process".to_string());
            diagnostics.push(Diagnostic::warning(
                "TCL_HIGH_RISK_PROCESS",
                Some(rel.to_string()),
                Some(line_no),
                "High-risk Tcl process/library execution API (exec / open \"| / load) detected",
                Some("Declare 'process' permission or move logic to managed QuickJS.".to_string()),
                Some("tcl#security".to_string()),
            ));
        }

        if socket_re.is_match(code) || http_pkg_re.is_match(code) {
            inferred_perms.insert("network".to_string());
            diagnostics.push(Diagnostic::warning(
                "TCL_HIGH_RISK_NETWORK",
                Some(rel.to_string()),
                Some(line_no),
                "High-risk Tcl network API (socket / package require http) detected",
                Some("Declare scoped 'network' permission or use BoomFlow host network proxy.".to_string()),
                Some("tcl#security".to_string()),
            ));
        }

        if file_delete_re.is_match(code) || file_write_open_re.is_match(code) {
            inferred_perms.insert("fs.write".to_string());
            diagnostics.push(Diagnostic::warning(
                "TCL_FS_WRITE",
                Some(rel.to_string()),
                Some(line_no),
                "Tcl filesystem write/delete API detected",
                Some("Declare scoped 'fs.write' permission (e.g. ['$designDir', '$pluginData']).".to_string()),
                Some("tcl#security".to_string()),
            ));
        }

        let eval_scan_target = static_ns_remainder.unwrap_or(code);
        if let Some(cap) = eval_tcl_re.captures(eval_scan_target) {
            *has_dynamic_eval = true;
            let kw = cap.get(1).map(|m| m.as_str()).unwrap_or("eval");
            diagnostics.push(Diagnostic::warning(
                "TCL_DYNAMIC_EVAL",
                Some(rel.to_string()),
                Some(line_no),
                format!("Dynamic Tcl execution construct '{}' detected", kw),
                Some("Avoid dynamic eval/uplevel/interp; call static namespace procs directly.".to_string()),
                Some("tcl#security".to_string()),
            ));
        }

        if capture_read_re.is_match(code) {
            inferred_perms.insert("capture.read".to_string());
        }
        if capture_write_re.is_match(code) {
            inferred_perms.insert("capture.write".to_string());
        }

        update_tcl_brace_depth(code, &mut brace_depth);
    }

    if !found_namespace {
        diagnostics.push(Diagnostic::error(
            "TCL_MISSING_NAMESPACE",
            Some(rel.to_string()),
            Some(1),
            format!(
                "Tcl plugin source must wrap declarations inside 'namespace eval {} {{ ... }}'",
                expected_namespace
            ),
            Some(format!(
                "Wrap all procs/variables inside `namespace eval {} {{ ... }}`.",
                expected_namespace
            )),
            Some("tcl#namespace".to_string()),
        ));
    }
}

fn scan_logic_js_file(
    rel: &str,
    text: &str,
    diagnostics: &mut Vec<Diagnostic>,
    inferred_perms: &mut BTreeSet<String>,
) {
    static FORBIDDEN_NODE_RE: OnceLock<Regex> = OnceLock::new();
    let forbidden_node_re = FORBIDDEN_NODE_RE.get_or_init(|| {
        Regex::new(r#"\brequire\s*\(\s*['"](?:fs|child_process|net|http|https|os|dgram)['"]\s*\)|\bprocess\.env\b"#)
            .unwrap()
    });
    static FETCH_RE: OnceLock<Regex> = OnceLock::new();
    let fetch_re = FETCH_RE.get_or_init(|| Regex::new(r"\bfetch\s*\(").unwrap());

    for (idx, line) in text.lines().enumerate() {
        let trimmed = line.trim();
        if trimmed.starts_with("//") || trimmed.starts_with('*') {
            continue;
        }
        let line_no = idx + 1;
        if forbidden_node_re.is_match(line) {
            diagnostics.push(Diagnostic::error(
                "SANDBOX_FORBIDDEN_NODE_API",
                Some(rel.to_string()),
                Some(line_no),
                "QuickJS sandbox does not provide Node.js OS/FS/process APIs",
                Some("Read data from the IR argument passed into plan(ir, params) and return MutationOps or structured results.".to_string()),
                Some("sandbox#quickjs".to_string()),
            ));
        }
        if fetch_re.is_match(line) {
            inferred_perms.insert("network".to_string());
            diagnostics.push(Diagnostic::warning(
                "SANDBOX_DIRECT_FETCH",
                Some(rel.to_string()),
                Some(line_no),
                "Direct fetch() is disabled inside QuickJS sandbox; use BoomFlow host network proxy API",
                Some("Declare permissions.network with explicit domains and call the host network connector.".to_string()),
                Some("sandbox#network".to_string()),
            ));
        }
    }
}

fn scan_webui_file(
    rel: &str,
    text: &str,
    diagnostics: &mut Vec<Diagnostic>,
    inferred_perms: &mut BTreeSet<String>,
) {
    static LOCAL_STORAGE_RE: OnceLock<Regex> = OnceLock::new();
    let local_storage_re = LOCAL_STORAGE_RE.get_or_init(|| Regex::new(r"\blocalStorage\b").unwrap());

    static SESSION_STORAGE_RE: OnceLock<Regex> = OnceLock::new();
    let session_storage_re =
        SESSION_STORAGE_RE.get_or_init(|| Regex::new(r"\bsessionStorage\b").unwrap());

    static INDEXEDDB_RE: OnceLock<Regex> = OnceLock::new();
    let indexeddb_re = INDEXEDDB_RE.get_or_init(|| Regex::new(r"\bindexedDB\b").unwrap());

    static LOOPBACK_RE: OnceLock<Regex> = OnceLock::new();
    let loopback_re =
        LOOPBACK_RE.get_or_init(|| Regex::new(r"(?i)\b(?:127\.0\.0\.1|localhost)\b").unwrap());

    static IPC_RE: OnceLock<Regex> = OnceLock::new();
    let ipc_re =
        IPC_RE.get_or_init(|| Regex::new(r"(?i)(?:\bipc:|__TAURI_INTERNALS__|tauri://)").unwrap());

    static DIRECT_NET_RE: OnceLock<Regex> = OnceLock::new();
    let direct_net_re = DIRECT_NET_RE
        .get_or_init(|| Regex::new(r"\b(?:fetch\s*\(|new\s+XMLHttpRequest|new\s+WebSocket)").unwrap());

    for (idx, line) in text.lines().enumerate() {
        let trimmed = line.trim();
        if trimmed.starts_with("//") || trimmed.starts_with("<!--") {
            continue;
        }
        let line_no = idx + 1;

        if local_storage_re.is_match(line) {
            diagnostics.push(Diagnostic::error(
                "WEBUI_FORBIDDEN_LOCAL_STORAGE",
                Some(rel.to_string()),
                Some(line_no),
                "WebUI runs in an opaque sandboxed iframe; 'localStorage' is forbidden",
                Some("Use `bf.storage` from `@boomflow/sdk` for isolated, metered plugin storage.".to_string()),
                Some("webui#storage".to_string()),
            ));
        }
        if session_storage_re.is_match(line) {
            diagnostics.push(Diagnostic::error(
                "WEBUI_FORBIDDEN_SESSION_STORAGE",
                Some(rel.to_string()),
                Some(line_no),
                "WebUI runs in an opaque sandboxed iframe; 'sessionStorage' is forbidden",
                Some("Use `bf.storage` or in-memory state instead of `sessionStorage`.".to_string()),
                Some("webui#storage".to_string()),
            ));
        }
        if indexeddb_re.is_match(line) {
            diagnostics.push(Diagnostic::error(
                "WEBUI_FORBIDDEN_INDEXEDDB",
                Some(rel.to_string()),
                Some(line_no),
                "WebUI runs in an opaque sandboxed iframe; 'indexedDB' is forbidden",
                Some("Use `bf.storage` from `@boomflow/sdk` instead of `indexedDB`.".to_string()),
                Some("webui#storage".to_string()),
            ));
        }
        if loopback_re.is_match(line) {
            diagnostics.push(Diagnostic::error(
                "WEBUI_FORBIDDEN_LOOPBACK",
                Some(rel.to_string()),
                Some(line_no),
                "WebUI must not connect to loopback addresses ('127.0.0.1' / 'localhost')",
                Some("Invoke declared BoomFlow commands or approved host connectors via `@boomflow/sdk`.".to_string()),
                Some("webui#isolation".to_string()),
            ));
        }
        if ipc_re.is_match(line) {
            diagnostics.push(Diagnostic::error(
                "WEBUI_FORBIDDEN_IPC",
                Some(rel.to_string()),
                Some(line_no),
                "Direct Tauri IPC ('ipc:' / '__TAURI_INTERNALS__') is blocked inside WebUI sandbox",
                Some("Communicate exclusively via `@boomflow/sdk` postMessage RPC.".to_string()),
                Some("webui#isolation".to_string()),
            ));
        }
        if direct_net_re.is_match(line) {
            inferred_perms.insert("network".to_string());
            diagnostics.push(Diagnostic::warning(
                "WEBUI_DIRECT_NETWORK",
                Some(rel.to_string()),
                Some(line_no),
                "WebUI CSP enforces connect-src 'none'; direct fetch/XHR/WebSocket calls will be blocked",
                Some("Route approved requests through `@boomflow/sdk` network proxy with declared domains.".to_string()),
                Some("webui#network".to_string()),
            ));
        }
    }
}

fn scan_asset_json_file(
    rel: &str,
    text: &str,
    manifest: &PluginManifest,
    diagnostics: &mut Vec<Diagnostic>,
) {
    let parsed: serde_json::Value = match serde_json::from_str(text) {
        Ok(v) => v,
        Err(e) => {
            diagnostics.push(Diagnostic::error(
                "ASSET_INVALID_JSON",
                Some(rel.to_string()),
                None,
                format!("Asset file '{}' is not valid JSON: {}", rel, e),
                Some("Fix JSON syntax errors in the asset file.".to_string()),
                Some("assets#slots".to_string()),
            ));
            return;
        }
    };

    // Determine if this asset belongs to envShortcuts or bomTemplate for executable-content checks
    let matching_slot = manifest
        .contributes
        .assets
        .iter()
        .find(|a| a.path == rel)
        .map(|a| a.slot.as_str());

    if matching_slot == Some("envShortcuts") {
        if json_contains_key(&parsed, "rawCommand") || json_contains_key(&parsed, "shellCommand") {
            diagnostics.push(Diagnostic::error(
                "ASSET_FORBIDDEN_EXECUTABLE_CONTENT",
                Some(rel.to_string()),
                None,
                "envShortcuts assets must only bind audited commandIds; raw/shell command strings are forbidden",
                Some("Replace rawCommand/shellCommand with an approved BoomFlow commandId.".to_string()),
                Some("assets#envShortcuts".to_string()),
            ));
        }
    }

    if matching_slot == Some("bomTemplate") && json_contains_excel_formula(&parsed) {
        diagnostics.push(Diagnostic::error(
            "ASSET_FORBIDDEN_FORMULA",
            Some(rel.to_string()),
            None,
            "bomTemplate pure assets must not embed spreadsheet formulas or macros",
            Some("Remove leading '=' formula expressions from BOM mapping templates.".to_string()),
            Some("assets#bomTemplate".to_string()),
        ));
    }
}

fn json_contains_key(val: &serde_json::Value, target: &str) -> bool {
    match val {
        serde_json::Value::Object(map) => {
            map.contains_key(target) || map.values().any(|v| json_contains_key(v, target))
        }
        serde_json::Value::Array(arr) => arr.iter().any(|v| json_contains_key(v, target)),
        _ => false,
    }
}

fn json_contains_excel_formula(val: &serde_json::Value) -> bool {
    match val {
        serde_json::Value::String(s) => {
            let trimmed = s.trim_start();
            trimmed.starts_with('=') && trimmed.len() > 1 && trimmed.contains('(')
        }
        serde_json::Value::Object(map) => map.values().any(json_contains_excel_formula),
        serde_json::Value::Array(arr) => arr.iter().any(json_contains_excel_formula),
        _ => false,
    }
}

/// Extract minimum `(major, minor)` from a version range string like `">=16.6 <=25.1"` or `"17.2"`.
fn parse_min_spb_version(range: Option<&str>) -> Option<(u32, u32)> {
    let s = range?.trim();
    if s.is_empty() {
        return None;
    }
    static RE: OnceLock<Regex> = OnceLock::new();
    let re = RE.get_or_init(|| Regex::new(r"(?:>=|>|==|=)?\s*(\d+)\.(\d+)").unwrap());

    // Prefer an explicit >= or = lower bound; fallback to first version tuple
    for token in s.split_whitespace() {
        if token.starts_with(">=") || token.starts_with('=') || token.chars().next().map_or(false, |c| c.is_ascii_digit()) {
            if let Some(cap) = re.captures(token) {
                let maj = cap.get(1)?.as_str().parse::<u32>().ok()?;
                let min = cap.get(2)?.as_str().parse::<u32>().ok()?;
                return Some((maj, min));
            }
        }
    }
    None
}

fn parse_spb_tuple(s: &str) -> Option<(u32, u32)> {
    let mut parts = s.trim().split('.');
    let maj = parts.next()?.parse::<u32>().ok()?;
    let min = parts.next().unwrap_or("0").parse::<u32>().ok()?;
    Some((maj, min))
}

/// Compute missing permissions from a static scan and update `boomflow-plugin.json` safely,
/// returning the updated manifest and human-readable diff lines for author review.
///
/// Note: `--fix` NEVER grants user consent; it only proposes candidate manifest edits with
/// explicit `TODO` reasons so the author reviews every expanded permission before packaging.
pub fn fix_manifest_permissions(
    root: &Path,
) -> Result<(PluginManifest, Vec<String>), PluginCoreError> {
    let manifest_path = root.join(MANIFEST_FILENAME);
    let raw = fs::read_to_string(&manifest_path)
        .map_err(|e| PluginCoreError::io_err(format!("reading {}", manifest_path.display()), e))?;
    let mut manifest = PluginManifest::from_json_str(&raw)?;
    let report = scan_plugin_dir(root)?;

    let mut diffs = Vec::new();
    if report.missing_permissions.is_empty() {
        return Ok((manifest, diffs));
    }

    for perm in &report.missing_permissions {
        if !PermissionSet::is_known(perm) {
            continue;
        }
        let grant = match perm.as_str() {
            "fs.read" | "fs.write" => {
                let g = PermissionGrant::Scoped(ScopedPermission {
                    reason: format!("TODO: explain why {} is required", perm),
                    scope: Some(vec!["$designDir".to_string(), "$pluginData".to_string()]),
                    domains: None,
                });
                diffs.push(format!(
                    "+ permissions.{} = {{ \"reason\": \"TODO: explain why {} is required\", \"scope\": [\"$designDir\", \"$pluginData\"] }}",
                    perm, perm
                ));
                g
            }
            "network" => {
                let g = PermissionGrant::Scoped(ScopedPermission {
                    reason: "TODO: explain why network access is required".to_string(),
                    scope: None,
                    domains: Some(vec![]),
                });
                diffs.push(
                    "+ permissions.network = { \"reason\": \"TODO: explain why network access is required\", \"domains\": [] }"
                        .to_string(),
                );
                g
            }
            _ => {
                let reason = format!("TODO: explain why {} is required", perm);
                diffs.push(format!("+ permissions.{} = \"{}\"", perm, reason));
                PermissionGrant::Reason(reason)
            }
        };
        manifest.permissions.set(perm, grant);

        // Also propagate missing permission to matching commands where appropriate
        let mut cmd_targets: BTreeMap<usize, String> = BTreeMap::new();
        for (idx, cmd) in manifest.contributes.commands.iter().enumerate() {
            let matches_host = match perm.as_str() {
                "allegro.read" | "allegro.write" => cmd.host == PluginHost::Allegro,
                "capture.read" | "capture.write" => cmd.host == PluginHost::Capture,
                _ => manifest.contributes.commands.len() == 1 || cmd.runtime.is_native(),
            };
            if matches_host && !cmd.permissions.contains(perm) {
                cmd_targets.insert(idx, cmd.id.clone());
            }
        }
        for (idx, cmd_id) in cmd_targets {
            manifest.contributes.commands[idx]
                .permissions
                .push(perm.clone());
            diffs.push(format!(
                "+ contributes.commands[{}].permissions += \"{}\"",
                cmd_id, perm
            ));
        }
    }

    if !diffs.is_empty() {
        let serialized = serde_json::to_string_pretty(&manifest).map_err(|e| {
            PluginCoreError::ManifestParse {
                message: format!("failed to serialize updated manifest: {}", e),
            }
        })?;
        fs::write(&manifest_path, format!("{}\n", serialized)).map_err(|e| {
            PluginCoreError::io_err(format!("writing {}", manifest_path.display()), e)
        })?;
    }

    Ok((manifest, diffs))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::templates::{scaffold_plugin, PluginTemplateKind};

    fn make_temp_dir(label: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!(
            "bf_plugin_core_scan_{}_{}",
            label,
            uuid::Uuid::new_v4()
        ));
        fs::create_dir_all(&dir).unwrap();
        dir
    }

    #[test]
    fn detects_skill_high_risk_ascii_prefix_and_spb_matrix() {
        let dir = make_temp_dir("skill_bad");
        scaffold_plugin(&dir, PluginTemplateKind::ScriptSkill, "acme", "badskill").unwrap();

        let bad_skill = concat!(
            "; bad comment with 中文 non-ascii\n",
            "procedure(wrong_prefix_fn()\n",
            "  sh(\"whoami\")\n",
            "  axlShell(\"done\")\n",
            "  axlHttp(\"https://example.com\")\n",
            "  outfile(\"out.txt\")\n",
            "  evalstring(\"1+1\")\n",
            "  axlStepSet()\n",
            "  axlDBCreateShape(nil t ?andoff t)\n",
            "  axlPDFExport()\n",
            "  axlSetAlias(\"x\" \"y\")\n",
            ")\n"
        );
        fs::write(dir.join("skill/badskill.il"), bad_skill).unwrap();

        let report = scan_plugin_dir(&dir).unwrap();
        let codes: Vec<&str> = report.diagnostics.iter().map(|d| d.code.as_str()).collect();
        assert!(!report.ok);
        assert!(!report.is_ascii_clean);
        assert_eq!(report.risk_level, RiskLevel::High);
        assert!(codes.contains(&"SKILL_NON_ASCII"));
        assert!(codes.contains(&"SKILL_SYMBOL_PREFIX"));
        assert!(codes.contains(&"SKILL_HIGH_RISK_PROCESS"));
        assert!(codes.contains(&"SKILL_HIGH_RISK_AXL_SHELL"));
        assert!(codes.contains(&"SKILL_HIGH_RISK_NETWORK"));
        assert!(codes.contains(&"SKILL_FS_WRITE"));
        assert!(codes.contains(&"SKILL_DYNAMIC_EVAL"));
        assert!(codes.contains(&"SPB_API_INCOMPATIBLE"));
        assert!(codes.contains(&"SPB_API_ARG_INCOMPATIBLE"));
        assert!(codes.contains(&"SPB_API_COMPAT_WARNING"));
        assert!(report.inferred_permissions.contains("process"));
        assert!(report.inferred_permissions.contains("network"));
        assert!(report.inferred_permissions.contains("fs.write"));
        assert!(report.missing_permissions.contains("process"));

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn detects_tcl_84_dbo_namespace_and_high_risk() {
        let dir = make_temp_dir("tcl_bad");
        scaffold_plugin(&dir, PluginTemplateKind::ScriptTcl, "acme", "badtcl").unwrap();

        let bad_tcl = concat!(
            "# bad tcl\n",
            "proc orphan_fn {args} {\n",
            "  set t [clock milliseconds]\n",
            "  mycmd {*}$args\n",
            "  DboTclHelper_sReleaseAllCreatedPtrs\n",
            "  DboTclHelper_sDeleteCString $cs\n",
            "  exec calc.exe\n",
            "  package require http\n",
            "  file delete -force temp.txt\n",
            "  uplevel 1 { puts hi }\n",
            "}\n"
        );
        fs::write(dir.join("tcl/badtcl.tcl"), bad_tcl).unwrap();

        let report = scan_plugin_dir(&dir).unwrap();
        let codes: Vec<&str> = report.diagnostics.iter().map(|d| d.code.as_str()).collect();
        assert!(!report.ok);
        assert!(codes.contains(&"TCL_MISSING_NAMESPACE"));
        assert!(codes.contains(&"TCL84_FORBIDDEN_EXPAND"));
        assert!(codes.contains(&"TCL84_FORBIDDEN_CLOCK_MS"));
        assert!(codes.contains(&"CAPTURE_DBO_GLOBAL_RELEASE"));
        assert!(codes.contains(&"CAPTURE_DBO_UNSAFE_DELETE_CSTRING"));
        assert!(codes.contains(&"TCL_HIGH_RISK_PROCESS"));
        assert!(codes.contains(&"TCL_HIGH_RISK_NETWORK"));
        assert!(codes.contains(&"TCL_FS_WRITE"));
        assert!(codes.contains(&"TCL_DYNAMIC_EVAL"));

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn allows_static_top_level_tcl_namespace_eval_without_false_positive() {
        let dir = make_temp_dir("tcl_static_ns_ok");
        scaffold_plugin(&dir, PluginTemplateKind::ScriptTcl, "acme", "goodtcl").unwrap();

        let report = scan_plugin_dir(&dir).unwrap();
        let codes: Vec<&str> = report.diagnostics.iter().map(|d| d.code.as_str()).collect();
        assert!(report.ok, "unexpected errors: {:?}", report.diagnostics);
        assert!(
            !codes.contains(&"TCL_DYNAMIC_EVAL"),
            "static top-level namespace eval should not trigger TCL_DYNAMIC_EVAL: {:?}",
            report.diagnostics
        );

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn flags_non_static_or_nested_tcl_namespace_eval_and_inline_eval() {
        let cases: &[(&str, &str)] = &[
            (
                "inline_eval",
                "namespace eval ::BoomFlowPlugin::acme_chk { eval $payload }\n",
            ),
            (
                "trailing_eval",
                "namespace eval ::BoomFlowPlugin::acme_chk {}; eval $payload\n",
            ),
            (
                "dynamic_body",
                "namespace eval ::BoomFlowPlugin::acme_chk $body\n",
            ),
            (
                "command_subst_body",
                "namespace eval ::BoomFlowPlugin::acme_chk [list proc p {} {}]\n",
            ),
            (
                "wrong_namespace",
                "namespace eval ::OtherNamespace {\n  proc p {} {}\n}\n",
            ),
            (
                "nested_namespace_eval",
                concat!(
                    "namespace eval ::BoomFlowPlugin::acme_chk {\n",
                    "  proc run {} {\n",
                    "    namespace eval ::BoomFlowPlugin::acme_chk {\n",
                    "      set x 1\n",
                    "    }\n",
                    "  }\n",
                    "}\n"
                ),
            ),
            (
                "inner_eval",
                concat!(
                    "namespace eval ::BoomFlowPlugin::acme_chk {\n",
                    "  proc run {cmd} {\n",
                    "    eval $cmd\n",
                    "  }\n",
                    "}\n"
                ),
            ),
        ];

        for (label, tcl_src) in cases {
            let dir = make_temp_dir(&format!("tcl_ns_{label}"));
            scaffold_plugin(&dir, PluginTemplateKind::ScriptTcl, "acme", "chk").unwrap();
            fs::write(dir.join("tcl/chk.tcl"), tcl_src).unwrap();

            let report = scan_plugin_dir(&dir).unwrap();
            let codes: Vec<&str> = report.diagnostics.iter().map(|d| d.code.as_str()).collect();
            assert!(
                codes.contains(&"TCL_DYNAMIC_EVAL"),
                "case '{label}' must still trigger TCL_DYNAMIC_EVAL, got: {:?}",
                report.diagnostics
            );

            let _ = fs::remove_dir_all(&dir);
        }
    }

    #[test]
    fn detects_webui_forbidden_apis() {
        let dir = make_temp_dir("webui_bad");
        scaffold_plugin(&dir, PluginTemplateKind::WebUi, "acme", "badui").unwrap();

        let bad_js = r#"
            localStorage.setItem('a', 'b');
            sessionStorage.getItem('a');
            indexedDB.open('db');
            const url = 'http://127.0.0.1:8080/api';
            const alt = 'http://localhost:3000';
            const ipc = 'ipc://localhost/invoke';
        "#;
        fs::write(dir.join("ui/app.js"), bad_js).unwrap();

        let report = scan_plugin_dir(&dir).unwrap();
        let codes: Vec<&str> = report.diagnostics.iter().map(|d| d.code.as_str()).collect();
        assert!(!report.ok);
        assert!(codes.contains(&"WEBUI_FORBIDDEN_LOCAL_STORAGE"));
        assert!(codes.contains(&"WEBUI_FORBIDDEN_SESSION_STORAGE"));
        assert!(codes.contains(&"WEBUI_FORBIDDEN_INDEXEDDB"));
        assert!(codes.contains(&"WEBUI_FORBIDDEN_LOOPBACK"));
        assert!(codes.contains(&"WEBUI_FORBIDDEN_IPC"));

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn opaque_encrypted_and_binary_always_critical_opaque() {
        let dir = make_temp_dir("opaque");
        scaffold_plugin(&dir, PluginTemplateKind::ScriptSkill, "acme", "enc").unwrap();
        fs::write(dir.join("skill/secret.ile"), b"ENCRYPTED_SKILL_PAYLOAD").unwrap();
        fs::write(dir.join("helper.exe"), b"MZ\x90\x00").unwrap();

        let report = scan_plugin_dir(&dir).unwrap();
        assert!(report.is_opaque);
        assert_eq!(report.risk_level, RiskLevel::CriticalOpaque);
        assert!(report.inferred_permissions.contains("process"));

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn fix_manifest_permissions_updates_missing_permissions_and_returns_diff() {
        let dir = make_temp_dir("fix_perms");
        scaffold_plugin(&dir, PluginTemplateKind::ScriptSkill, "acme", "fixme").unwrap();

        // Add clean ASCII SKILL code using outfile (fs.write) and axlDBCreateLine (allegro.write)
        let skill_code = concat!(
            "procedure(acme_fixme_apply(args)\n",
            "  let((p)\n",
            "    p = outfile(\"report.txt\")\n",
            "    axlDBCreateLine(list(0:0 10:10) 0.0 \"ETCH/TOP\")\n",
            "    list(t nil nil)\n",
            "  )\n",
            ")\n"
        );
        fs::write(dir.join("skill/fixme.il"), skill_code).unwrap();

        let before = scan_plugin_dir(&dir).unwrap();
        assert!(!before.ok);
        assert!(before.missing_permissions.contains("fs.write"));
        assert!(before.missing_permissions.contains("allegro.write"));

        let (updated, diffs) = fix_manifest_permissions(&dir).unwrap();
        assert!(!diffs.is_empty());
        assert!(updated.permissions.is_granted("fs.write"));
        assert!(updated.permissions.is_granted("allegro.write"));

        let after = scan_plugin_dir(&dir).unwrap();
        assert!(after.missing_permissions.is_empty());
        assert!(after.ok, "unexpected errors after fix: {:?}", after.diagnostics);

        let _ = fs::remove_dir_all(&dir);
    }
}
