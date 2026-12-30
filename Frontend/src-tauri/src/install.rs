use std::{
    collections::BTreeSet,
    env, fs,
    path::{Path, PathBuf},
    sync::{
        atomic::{AtomicU64, Ordering},
        LazyLock, Mutex,
    },
};

use regex::Regex;
use serde::{Deserialize, Serialize};
use tauri::AppHandle;

use winreg::{
    enums::{HKEY_CURRENT_USER, HKEY_LOCAL_MACHINE, KEY_READ},
    RegKey,
};

use crate::{
    bridge,
    error::{CommandError, CommandResult},
    lcsc,
    models::{
        CadenceEnvStatus, CadenceInstallation, InstallResult, RunInstallPayload, SettingsPatch,
        SettingsState,
    },
    portable, settings, system,
};

const INSTALLED_CADENCE_HOOKS_FILE: &str = "installed_cadence_hooks.json";
const BOOMFLOW_BUNDLE_ID: &str = "com.boomflow.desktop";
static INSTALL_EXECUTION_LOCK: LazyLock<Mutex<()>> = LazyLock::new(|| Mutex::new(()));
static HOOK_TEMP_WRITE_SEQ: AtomicU64 = AtomicU64::new(1);

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct InstalledCadenceHooksManifest {
    #[serde(default)]
    ilinit_paths: Vec<String>,
    #[serde(default)]
    capture_autoload_paths: Vec<String>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
struct BoomflowLoadMatch {
    start: usize,
    end: usize,
    target_path: String,
    is_commented: bool,
    is_nested: bool,
}

fn is_boomflow_bridge_il_path(path: &str) -> bool {
    let trimmed = path.trim();
    if trimmed.is_empty() {
        return false;
    }
    let basename = trimmed
        .rsplit(['/', '\\'])
        .find(|seg| !seg.is_empty())
        .unwrap_or_default();
    matches!(
        basename.to_ascii_lowercase().as_str(),
        "boomflow_bridge.il" | "boomflow_bridge.ile" | "boomflow_bridge.eil"
    )
}

fn normalize_skill_path_for_compare(path: &str) -> String {
    let trimmed = path.trim();
    if trimmed.is_empty() {
        return String::new();
    }
    let stripped = trimmed
        .strip_prefix("\\\\?\\")
        .or_else(|| trimmed.strip_prefix("//?/"))
        .unwrap_or(trimmed);
    let forward = stripped.replace('\\', "/");
    let is_unc = forward.starts_with("//");
    let mut collapsed = String::with_capacity(forward.len());
    let mut prev_slash = false;
    for (idx, ch) in forward.chars().enumerate() {
        if ch == '/' {
            if is_unc && idx < 2 {
                collapsed.push('/');
            } else if !prev_slash {
                collapsed.push('/');
            }
            prev_slash = true;
        } else {
            collapsed.push(ch);
            prev_slash = false;
        }
    }
    while collapsed.len() > 3 && collapsed.ends_with('/') {
        collapsed.pop();
    }
    collapsed.to_ascii_lowercase()
}

fn is_skill_ident_char(byte: u8) -> bool {
    byte.is_ascii_alphanumeric() || matches!(byte, b'_' | b'-' | b'?' | b'!' | b'\'')
}

/// Parses a SKILL double-quoted string literal starting at `bytes[start_quote] == b'"'`,
/// returning `(unescaped_content, byte_index_after_closing_quote)`.
fn parse_skill_string_literal(input: &str, start_quote: usize) -> Option<(String, usize)> {
    let bytes = input.as_bytes();
    if bytes.get(start_quote).copied() != Some(b'"') {
        return None;
    }
    let mut out = String::new();
    let mut i = start_quote + 1;
    let rest = &input[i..];
    let mut chars = rest.char_indices().peekable();
    while let Some((offset, ch)) = chars.next() {
        if ch == '\\' {
            if let Some((_, escaped)) = chars.next() {
                match escaped {
                    '\\' => out.push('\\'),
                    '"' => out.push('"'),
                    'n' => out.push('\n'),
                    'r' => out.push('\r'),
                    't' => out.push('\t'),
                    other => {
                        out.push('\\');
                        out.push(other);
                    }
                }
            } else {
                return None;
            }
        } else if ch == '"' {
            i = start_quote + 1 + offset + 1;
            return Some((out, i));
        } else {
            out.push(ch);
        }
    }
    let _ = i;
    None
}

/// Attempts to parse a SKILL `load("...")` call starting at `start` (pointing at `l`/`L` of `load`).
/// Properly respects quoted strings (so paths like `Program Files (x86)` never terminate early)
/// and matches only exact `boomflow_bridge.{il,ile,eil}` basenames.
fn parse_load_call_at(code: &str, start: usize, is_nested: bool) -> Option<(Option<BoomflowLoadMatch>, usize)> {
    let bytes = code.as_bytes();
    if start + 4 > bytes.len() || !bytes[start..start + 4].eq_ignore_ascii_case(b"load") {
        return None;
    }
    if start > 0 && is_skill_ident_char(bytes[start - 1]) {
        return None;
    }
    let mut i = start + 4;
    while i < bytes.len() && matches!(bytes[i], b' ' | b'\t') {
        i += 1;
    }
    if bytes.get(i).copied() != Some(b'(') {
        return None;
    }
    i += 1;
    while i < bytes.len() && matches!(bytes[i], b' ' | b'\t') {
        i += 1;
    }
    if bytes.get(i).copied() != Some(b'"') {
        return None;
    }
    let (extracted, mut j) = parse_skill_string_literal(code, i)?;

    // Scan to matching closing ')' of `load(...)`, respecting quoted strings and nested parens.
    let mut depth = 1usize;
    while j < bytes.len() && depth > 0 {
        match bytes[j] {
            b'"' => {
                let (_, next_j) = parse_skill_string_literal(code, j)?;
                j = next_j;
            }
            b';' => return None, // unclosed before comment
            b'(' => {
                depth += 1;
                j += 1;
            }
            b')' => {
                depth -= 1;
                j += 1;
            }
            _ => j += 1,
        }
    }
    if depth != 0 {
        return None;
    }
    let matched = is_boomflow_bridge_il_path(&extracted).then(|| BoomflowLoadMatch {
        start,
        end: j,
        target_path: extracted,
        is_commented: false,
        is_nested,
    });
    Some((matched, j))
}

fn scan_boomflow_loads_on_line(line: &str) -> Vec<BoomflowLoadMatch> {
    let trimmed = line.trim_start();
    if trimmed.starts_with(';') {
        // Only treat a comment line as a commented BoomFlow load if the comment body itself
        // is strictly a standalone `load("...boomflow_bridge.{il,ile,eil}")` expression.
        let body = trimmed.trim_start_matches(';').trim();
        if let Some((Some(mut m), end_idx)) = parse_load_call_at(body, 0, false) {
            let tail = body[end_idx..].trim();
            if tail.is_empty() || tail.starts_with(';') {
                m.start = 0;
                m.end = line.len();
                m.is_commented = true;
                m.is_nested = false;
                return vec![m];
            }
        }
        return Vec::new();
    }

    let bytes = line.as_bytes();
    let mut matches = Vec::new();
    let mut paren_depth = 0usize;
    let mut i = 0usize;

    while i < bytes.len() {
        match bytes[i] {
            b';' => break,
            b'"' => {
                if let Some((_, next_i)) = parse_skill_string_literal(line, i) {
                    i = next_i;
                } else {
                    break;
                }
            }
            b'(' => {
                paren_depth += 1;
                i += 1;
            }
            b')' => {
                paren_depth = paren_depth.saturating_sub(1);
                i += 1;
            }
            b'l' | b'L' => {
                if let Some((maybe_match, next_i)) = parse_load_call_at(line, i, paren_depth > 0) {
                    if let Some(m) = maybe_match {
                        matches.push(m);
                    }
                    i = next_i;
                } else {
                    i += 1;
                }
            }
            _ => i += 1,
        }
    }

    matches
}

/// Removes only the selected top-level BoomFlow `load(...)` expressions from `line`,
/// preserving sibling SKILL statements (e.g. `load("D:/lib1.il")`) on the same line.
/// Complex nested expressions (`when(... load(...))`) are left intact and flagged.
fn strip_boomflow_loads_from_line(
    line: &str,
    matches: &[BoomflowLoadMatch],
    should_remove: impl Fn(&BoomflowLoadMatch) -> bool,
) -> (Option<String>, bool, bool) {
    let selected: Vec<&BoomflowLoadMatch> = matches.iter().filter(|m| should_remove(m)).collect();
    if selected.is_empty() {
        return (Some(line.to_string()), false, false);
    }

    let mut has_nested = false;
    let mut removable: Vec<&BoomflowLoadMatch> = Vec::new();
    for m in selected {
        if m.is_nested {
            has_nested = true;
        } else {
            removable.push(m);
        }
    }

    if removable.is_empty() {
        return (Some(line.to_string()), false, has_nested);
    }
    if removable.iter().any(|m| m.is_commented) {
        return (None, true, has_nested);
    }

    removable.sort_by_key(|m| m.start);
    let mut rebuilt = String::with_capacity(line.len());
    let mut cursor = 0usize;
    for m in removable {
        if m.start < cursor || m.end > line.len() {
            continue;
        }
        let before = &line[cursor..m.start];
        if !before.is_empty() {
            rebuilt.push_str(before);
        }
        cursor = m.end;
    }
    if cursor < line.len() {
        let after = &line[cursor..];
        // Avoid double spaces at the splice point while preserving original indentation
        let needs_trim_left = rebuilt.ends_with(' ') || rebuilt.ends_with('\t') || rebuilt.is_empty();
        if needs_trim_left {
            rebuilt.push_str(after.trim_start_matches([' ', '\t']));
        } else {
            rebuilt.push_str(after);
        }
    }
    let cleaned = rebuilt.trim_end_matches([' ', '\t']).to_string();
    if cleaned.trim().is_empty() {
        (None, true, has_nested)
    } else {
        (Some(cleaned), true, has_nested)
    }
}

fn write_file_atomically_with_backup(
    target_path: &Path,
    bytes: &[u8],
    original_raw_for_backup: Option<&[u8]>,
) -> std::io::Result<()> {
    if target_path.is_file() {
        if fs::metadata(target_path)?.permissions().readonly() {
            return Err(std::io::Error::new(
                std::io::ErrorKind::PermissionDenied,
                "target file is read-only",
            ));
        }
    }
    if let Some(parent) = target_path.parent() {
        fs::create_dir_all(parent)?;
    }

    let seq = HOOK_TEMP_WRITE_SEQ.fetch_add(1, Ordering::Relaxed);
    let base_name = target_path
        .file_name()
        .and_then(|n| n.to_str())
        .unwrap_or("boomflow_hook");
    let tmp_path = target_path.with_file_name(format!(
        "{base_name}.{}.{seq}.tmp",
        std::process::id()
    ));

    fs::write(&tmp_path, bytes)?;

    if let Some(orig_bytes) = original_raw_for_backup {
        if !orig_bytes.is_empty() {
            let backup_path = target_path.with_file_name(format!("{base_name}.boomflow.bak"));
            if !backup_path.exists() {
                let _ = fs::write(&backup_path, orig_bytes);
            }
        }
    }

    if let Err(err) = settings::replace_file_atomic(&tmp_path, target_path) {
        let _ = fs::remove_file(&tmp_path);
        return Err(err);
    }
    Ok(())
}

fn default_app_data_dir() -> Option<PathBuf> {
    env::var("APPDATA")
        .ok()
        .map(|value| value.trim().to_string())
        .filter(|value| !value.is_empty())
        .map(|base| PathBuf::from(base).join(BOOMFLOW_BUNDLE_ID))
}

fn resolve_cleanup_app_data_dir(install_dir: Option<&Path>) -> Option<PathBuf> {
    if let Some(dir) = install_dir {
        if let Some(portable_data) = portable::portable_data_dir_for_root(dir) {
            if portable_data.join(INSTALLED_CADENCE_HOOKS_FILE).is_file()
                || portable_data.join("settings.json").is_file()
                || portable_data.is_dir()
            {
                return Some(portable_data);
            }
            if let Some(base) = default_app_data_dir() {
                let fallback = portable::portable_fallback_app_data_dir(&base);
                if fallback.is_dir() {
                    return Some(fallback);
                }
            }
            return Some(portable_data);
        }
    }
    if let Some(portable_root) = portable::portable_root() {
        let portable_data = portable_root.join(portable::PORTABLE_DATA_DIR_NAME);
        if portable_data.is_dir() {
            return Some(portable_data);
        }
        if let Some(base) = default_app_data_dir() {
            return Some(portable::portable_fallback_app_data_dir(&base));
        }
    }
    default_app_data_dir()
}

fn record_installed_cadence_hooks(
    app: &AppHandle,
    ilinit_paths: &[String],
    capture_autoload_paths: &[String],
) {
    let Ok(app_data_dir) = portable::app_data_dir(app) else {
        return;
    };
    let manifest_path = app_data_dir.join(INSTALLED_CADENCE_HOOKS_FILE);
    let mut manifest = fs::read_to_string(&manifest_path)
        .ok()
        .and_then(|raw| serde_json::from_str::<InstalledCadenceHooksManifest>(&raw).ok())
        .unwrap_or_default();

    for path in ilinit_paths {
        push_unique_path(&mut manifest.ilinit_paths, path.clone());
    }
    for path in capture_autoload_paths {
        push_unique_path(&mut manifest.capture_autoload_paths, path.clone());
    }

    if let Some(parent) = manifest_path.parent() {
        let _ = fs::create_dir_all(parent);
    }
    if let Ok(payload) = serde_json::to_string_pretty(&manifest) {
        let _ = fs::write(&manifest_path, payload);
    }
}

fn normalize_path(input: impl Into<PathBuf>) -> String {
    let s = input.into().to_string_lossy().to_string();
    strip_extended_path_prefix(&s)
}

fn strip_extended_path_prefix(path: &str) -> String {
    if let Some(rest) = path.strip_prefix("\\\\?\\") {
        rest.to_string()
    } else {
        path.to_string()
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum IlinitEncoding {
    Utf8,
    AnsiAcp,
}

#[cfg(windows)]
fn decode_ansi_acp(bytes: &[u8]) -> Option<String> {
    if bytes.is_empty() {
        return Some(String::new());
    }
    extern "system" {
        fn MultiByteToWideChar(
            code_page: u32,
            dw_flags: u32,
            lp_multi_byte_str: *const u8,
            cb_multi_byte: i32,
            lp_wide_char_str: *mut u16,
            cch_wide_char: i32,
        ) -> i32;
    }
    const CP_ACP: u32 = 0;
    let len = i32::try_from(bytes.len()).ok()?;
    unsafe {
        let wide_len = MultiByteToWideChar(CP_ACP, 0, bytes.as_ptr(), len, std::ptr::null_mut(), 0);
        if wide_len <= 0 {
            return None;
        }
        let mut wide_buf = vec![0u16; wide_len as usize];
        let written = MultiByteToWideChar(
            CP_ACP,
            0,
            bytes.as_ptr(),
            len,
            wide_buf.as_mut_ptr(),
            wide_len,
        );
        if written <= 0 {
            return None;
        }
        wide_buf.truncate(written as usize);
        Some(String::from_utf16_lossy(&wide_buf))
    }
}

#[cfg(not(windows))]
fn decode_ansi_acp(bytes: &[u8]) -> Option<String> {
    Some(String::from_utf8_lossy(bytes).to_string())
}

#[cfg(windows)]
fn encode_ansi_acp(text: &str) -> Option<Vec<u8>> {
    if text.is_empty() {
        return Some(Vec::new());
    }
    extern "system" {
        fn WideCharToMultiByte(
            code_page: u32,
            dw_flags: u32,
            lp_wide_char_str: *const u16,
            cch_wide_char: i32,
            lp_multi_byte_str: *mut u8,
            cb_multi_byte: i32,
            lp_default_char: *const u8,
            lp_used_default_char: *mut i32,
        ) -> i32;
    }
    const CP_ACP: u32 = 0;
    let wide: Vec<u16> = text.encode_utf16().collect();
    let wide_len = i32::try_from(wide.len()).ok()?;
    unsafe {
        let mb_len = WideCharToMultiByte(
            CP_ACP,
            0,
            wide.as_ptr(),
            wide_len,
            std::ptr::null_mut(),
            0,
            std::ptr::null(),
            std::ptr::null_mut(),
        );
        if mb_len <= 0 {
            return None;
        }
        let mut mb_buf = vec![0u8; mb_len as usize];
        let written = WideCharToMultiByte(
            CP_ACP,
            0,
            wide.as_ptr(),
            wide_len,
            mb_buf.as_mut_ptr(),
            mb_len,
            std::ptr::null(),
            std::ptr::null_mut(),
        );
        if written <= 0 {
            return None;
        }
        mb_buf.truncate(written as usize);
        Some(mb_buf)
    }
}

#[cfg(not(windows))]
fn encode_ansi_acp(text: &str) -> Option<Vec<u8>> {
    Some(text.as_bytes().to_vec())
}

/// Reads an `allegro.ilinit` file safely across UTF-8, UTF-8 with BOM, UTF-16 LE with BOM
/// (all normalized to BOM-free text so SPB 16.6/17.2 SKILL never chokes on BOM at byte 0),
/// and Windows ANSI/GBK (common in Chinese SKILL toolkits).
fn read_ilinit_file(path: &Path) -> Result<(String, IlinitEncoding, bool), std::io::Error> {
    let bytes = fs::read(path)?;
    if bytes.starts_with(&[0xFF, 0xFE]) && bytes.len() >= 2 {
        let code_units: Vec<u16> = bytes[2..]
            .chunks_exact(2)
            .map(|pair| u16::from_le_bytes([pair[0], pair[1]]))
            .collect();
        return Ok((
            String::from_utf16_lossy(&code_units),
            IlinitEncoding::Utf8,
            true,
        ));
    }
    let (without_bom, had_bom) = if bytes.starts_with(&[0xEF, 0xBB, 0xBF]) {
        (&bytes[3..], true)
    } else {
        (bytes.as_slice(), false)
    };
    if let Ok(utf8) = std::str::from_utf8(without_bom) {
        return Ok((utf8.to_string(), IlinitEncoding::Utf8, had_bom));
    }
    if let Some(decoded) = decode_ansi_acp(without_bom) {
        return Ok((decoded, IlinitEncoding::AnsiAcp, false));
    }
    Ok((
        String::from_utf8_lossy(without_bom).to_string(),
        IlinitEncoding::Utf8,
        had_bom,
    ))
}

fn encode_ilinit_text(text: &str, encoding: IlinitEncoding) -> Vec<u8> {
    match encoding {
        IlinitEncoding::Utf8 => text.as_bytes().to_vec(),
        IlinitEncoding::AnsiAcp => {
            encode_ansi_acp(text).unwrap_or_else(|| text.as_bytes().to_vec())
        }
    }
}

fn sanitize_env_dir_value(raw: &str) -> String {
    let cleaned = raw
        .trim()
        .trim_matches('"')
        .trim_end_matches(';')
        .trim()
        .trim_matches('"')
        .trim();
    if cleaned.is_empty() {
        return String::new();
    }
    system::normalize_windows_path(cleaned)
}

fn expand_basic_windows_env_vars(raw: &str) -> String {
    let mut out = raw.trim().to_string();
    for key in ["USERPROFILE", "HOMEDRIVE", "HOMEPATH", "SystemDrive", "APPDATA", "LOCALAPPDATA"] {
        let token = format!("%{key}%");
        if out.to_ascii_lowercase().contains(&token.to_ascii_lowercase()) {
            if let Ok(val) = env::var(key) {
                let re = Regex::new(&format!("(?i){}", regex::escape(&token))).expect("valid regex");
                out = re.replace_all(&out, val.as_str()).to_string();
            }
        }
    }
    sanitize_env_dir_value(&out)
}

fn read_windows_registry_env_var(name: &str) -> Option<String> {
    for (hive, subkey) in [
        (HKEY_CURRENT_USER, "Environment"),
        (
            HKEY_LOCAL_MACHINE,
            r"SYSTEM\CurrentControlSet\Control\Session Manager\Environment",
        ),
    ] {
        if let Ok(key) = RegKey::predef(hive).open_subkey_with_flags(subkey, KEY_READ) {
            if let Ok(raw) = key.get_value::<String, _>(name) {
                let expanded = expand_basic_windows_env_vars(&raw);
                if !expanded.trim().is_empty() {
                    return Some(expanded);
                }
            }
        }
    }
    None
}

/// Reads an environment variable from the current process first, falling back to Windows Registry
/// (`HKCU\Environment`, then `HKLM\...\Environment`) so newly installed Cadence `HOME` / `CDS_SITE`
/// values are discovered immediately even before Explorer/process restart.
fn read_env_or_registry(name: &str) -> String {
    if let Ok(val) = env::var(name) {
        let cleaned = sanitize_env_dir_value(&val);
        if !cleaned.is_empty() {
            return cleaned;
        }
    }
    read_windows_registry_env_var(name).unwrap_or_default()
}

fn user_home_dir() -> String {
    let profile = read_env_or_registry("USERPROFILE");
    if !profile.is_empty() {
        return profile;
    }
    read_env_or_registry("HOME")
}

#[derive(Debug, Clone, Default)]
struct AllegroEnvSnapshot {
    allegro_pcbenv: String,
    home: String,
    cdshome: String,
    userprofile: String,
    appdata: String,
    cds_site: String,
    allegro_site: String,
}

impl AllegroEnvSnapshot {
    fn from_system() -> Self {
        Self {
            allegro_pcbenv: read_env_or_registry("ALLEGRO_PCBENV"),
            home: read_env_or_registry("HOME"),
            cdshome: read_env_or_registry("CDSHOME"),
            userprofile: user_home_dir(),
            appdata: read_env_or_registry("APPDATA"),
            cds_site: read_env_or_registry("CDS_SITE"),
            allegro_site: read_env_or_registry("ALLEGRO_SITE"),
        }
    }
}

/// Resolves the authoritative user `pcbenv/allegro.ilinit` that Allegro loads on startup:
/// `ALLEGRO_PCBENV` > `HOME/pcbenv` > `CDSHOME/pcbenv` > existing modern Cadence
/// `APPDATA/SPB_Data/pcbenv` / `USERPROFILE/SPB_Data/pcbenv` / `USERPROFILE/Documents/pcbenv` >
/// `USERPROFILE/pcbenv`.
fn resolve_active_user_ilinit_path(env_snap: &AllegroEnvSnapshot) -> String {
    let allegro_pcbenv = sanitize_env_dir_value(&env_snap.allegro_pcbenv);
    if !allegro_pcbenv.is_empty() {
        return normalize_path(PathBuf::from(&allegro_pcbenv).join("allegro.ilinit"));
    }
    let home = sanitize_env_dir_value(&env_snap.home);
    if !home.is_empty() {
        return to_pcbenv_ilinit_path(&home);
    }
    let cdshome = sanitize_env_dir_value(&env_snap.cdshome);
    if !cdshome.is_empty() {
        return to_pcbenv_ilinit_path(&cdshome);
    }
    let appdata = sanitize_env_dir_value(&env_snap.appdata);
    if !appdata.is_empty() {
        let appdata_pcbenv = PathBuf::from(&appdata).join("SPB_Data").join("pcbenv");
        if appdata_pcbenv.is_dir() {
            return normalize_path(appdata_pcbenv.join("allegro.ilinit"));
        }
    }
    let userprofile = sanitize_env_dir_value(&env_snap.userprofile);
    if !userprofile.is_empty() {
        let up = PathBuf::from(&userprofile);
        for sub in [up.join("SPB_Data").join("pcbenv"), up.join("Documents").join("pcbenv")] {
            if sub.is_dir() {
                return normalize_path(sub.join("allegro.ilinit"));
            }
        }
        return to_pcbenv_ilinit_path(&userprofile);
    }
    if !appdata.is_empty() {
        return normalize_path(
            PathBuf::from(&appdata)
                .join("SPB_Data")
                .join("pcbenv")
                .join("allegro.ilinit"),
        );
    }
    String::new()
}

fn has_explicit_user_pcbenv_env(env_snap: &AllegroEnvSnapshot) -> bool {
    !sanitize_env_dir_value(&env_snap.allegro_pcbenv).is_empty()
        || !sanitize_env_dir_value(&env_snap.home).is_empty()
        || !sanitize_env_dir_value(&env_snap.cdshome).is_empty()
}

fn to_pcbenv_ilinit_path(base_path: &str) -> String {
    let cleaned = sanitize_env_dir_value(base_path);
    if cleaned.is_empty() {
        return String::new();
    }
    let base = PathBuf::from(&cleaned);
    let pcbenv_dir = if base
        .file_name()
        .map(|value| value.to_string_lossy().eq_ignore_ascii_case("pcbenv"))
        .unwrap_or(false)
    {
        base
    } else {
        base.join("pcbenv")
    };
    normalize_path(pcbenv_dir.join("allegro.ilinit"))
}

fn sibling_spb_data_ilinit_path(spb_root: &str) -> Option<String> {
    if spb_root.trim().is_empty() {
        return None;
    }
    let base = PathBuf::from(spb_root.trim());
    let file_name = base
        .file_name()
        .map(|value| value.to_string_lossy().to_string())
        .unwrap_or_default();
    let spb_regex = Regex::new(
        r"(?i)^(?:(?:SPB|OrCAD(?:[_-]?X)?|Allegro(?:[_-]?X)?)[_-]?\d+(?:\.\d+)?.*|v?\d+\.\d+(?:[_-].*)?)$",
    )
    .expect("valid regex");
    let parent_is_cadence_container = base
        .parent()
        .and_then(|p| p.file_name())
        .map(|n| {
            let lower = n.to_string_lossy().to_ascii_lowercase();
            matches!(lower.as_str(), "cadence" | "orcad")
        })
        .unwrap_or(false);
    if spb_regex.is_match(&file_name) || parent_is_cadence_container {
        if let Some(parent) = base.parent() {
            return Some(normalize_path(
                parent
                    .join("SPB_Data")
                    .join("pcbenv")
                    .join("allegro.ilinit"),
            ));
        }
    }
    None
}

/// Returns sibling `<parent>/SPB_Data/pcbenv/allegro.ilinit` (e.g. `D:\Cadence\SPB_Data\pcbenv`)
/// plus drive/vendor-level `<grandparent>/SPB_Data/pcbenv/allegro.ilinit` when `<parent>` is named
/// `Cadence` or `OrCAD` (e.g. `C:\SPB_Data\pcbenv` for `C:\Cadence\<SPB_root>`).
fn related_spb_data_ilinit_paths(spb_root: &str) -> Vec<String> {
    let mut out = Vec::new();
    if let Some(direct) = sibling_spb_data_ilinit_path(spb_root) {
        push_unique_path(&mut out, direct);
    }
    let trimmed = spb_root.trim();
    if trimmed.is_empty() {
        return out;
    }
    let base = PathBuf::from(trimmed);
    if let Some(parent) = base.parent() {
        let parent_name = parent
            .file_name()
            .map(|n| n.to_string_lossy().to_ascii_lowercase())
            .unwrap_or_default();
        if matches!(parent_name.as_str(), "cadence" | "orcad") {
            if let Some(grandparent) = parent.parent() {
                push_unique_path(
                    &mut out,
                    normalize_path(
                        grandparent
                            .join("SPB_Data")
                            .join("pcbenv")
                            .join("allegro.ilinit"),
                    ),
                );
            }
        }
    }
    out
}

/// Collects all plausible user `pcbenv/allegro.ilinit` locations derived from `env_snap` and
/// `allegro_roots` (covering multi-version setups where classic releases use `HOME`/`SPB_Data\pcbenv`
/// while newer releases use `%APPDATA%\SPB_Data\pcbenv` or `%USERPROFILE%\Documents\pcbenv`).
fn collect_user_pcbenv_ilinit_candidates(
    allegro_roots: &[String],
    env_snap: &AllegroEnvSnapshot,
) -> Vec<String> {
    let mut out = Vec::new();
    let active = resolve_active_user_ilinit_path(env_snap);
    if !active.is_empty() {
        push_unique_path(&mut out, active);
    }
    let allegro_pcbenv = sanitize_env_dir_value(&env_snap.allegro_pcbenv);
    if !allegro_pcbenv.is_empty() {
        push_unique_path(
            &mut out,
            normalize_path(PathBuf::from(&allegro_pcbenv).join("allegro.ilinit")),
        );
    }
    for base in [&env_snap.home, &env_snap.cdshome] {
        let cleaned = sanitize_env_dir_value(base);
        if !cleaned.is_empty() {
            push_unique_path(&mut out, to_pcbenv_ilinit_path(&cleaned));
        }
    }
    let appdata = sanitize_env_dir_value(&env_snap.appdata);
    if !appdata.is_empty() {
        push_unique_path(
            &mut out,
            normalize_path(
                PathBuf::from(&appdata)
                    .join("SPB_Data")
                    .join("pcbenv")
                    .join("allegro.ilinit"),
            ),
        );
    }
    let userprofile = sanitize_env_dir_value(&env_snap.userprofile);
    if !userprofile.is_empty() {
        let up = PathBuf::from(&userprofile);
        push_unique_path(
            &mut out,
            normalize_path(up.join("SPB_Data").join("pcbenv").join("allegro.ilinit")),
        );
        push_unique_path(
            &mut out,
            normalize_path(up.join("Documents").join("pcbenv").join("allegro.ilinit")),
        );
        push_unique_path(&mut out, to_pcbenv_ilinit_path(&userprofile));
    }
    for root in allegro_roots {
        for p in related_spb_data_ilinit_paths(root) {
            push_unique_path(&mut out, p);
        }
    }
    out
}

fn collect_site_ilinit_candidates(
    allegro_roots: &[String],
    env_snap: &AllegroEnvSnapshot,
) -> Vec<String> {
    let mut out = Vec::new();
    for root in allegro_roots {
        if let Some(site_skill) = valid_install_site_ilinit_path(root) {
            push_unique_path(&mut out, site_skill);
        }
    }
    let cds_site = sanitize_env_dir_value(&env_snap.cds_site);
    if !cds_site.is_empty() {
        push_unique_path(
            &mut out,
            normalize_path(
                PathBuf::from(&cds_site)
                    .join("pcb")
                    .join("skill")
                    .join("allegro.ilinit"),
            ),
        );
    }
    let allegro_site = sanitize_env_dir_value(&env_snap.allegro_site);
    if !allegro_site.is_empty() {
        push_unique_path(
            &mut out,
            normalize_path(
                PathBuf::from(&allegro_site)
                    .join("skill")
                    .join("allegro.ilinit"),
            ),
        );
    }
    out
}

fn add_pcbenv_ilinit_candidates(base_path: &str, target: &mut Vec<String>) {
    if base_path.trim().is_empty() {
        return;
    }
    let direct = to_pcbenv_ilinit_path(base_path);
    if !direct.is_empty() {
        target.push(direct);
    }
    if let Some(spb_data) = sibling_spb_data_ilinit_path(base_path) {
        target.push(spb_data);
    }
}

fn infer_cadence_root_structural(exe_path: &Path) -> Option<String> {
    let raw = exe_path.to_string_lossy();
    let spb_regex =
        Regex::new(r"(?i)^(?:SPB|OrCAD(?:[_-]?X)?|Allegro(?:[_-]?X)?)[_-]?\d+(?:\.\d+)?.*$")
            .expect("valid regex");
    for segment in exe_path.components() {
        let value = segment.as_os_str().to_string_lossy().to_string();
        if spb_regex.is_match(&value) {
            let mut upto = PathBuf::new();
            for item in exe_path.components() {
                upto.push(item.as_os_str());
                if item
                    .as_os_str()
                    .to_string_lossy()
                    .eq_ignore_ascii_case(&value)
                {
                    return Some(normalize_path(&upto));
                }
            }
            break;
        }
    }

    // Unified custom layout rule: step strictly above `tools` (handles `tools/bin`,
    // `tools/pcb/bin`, `tools/capture` without ever treating `tools` or `tools/pcb` as root).
    let mut cur = exe_path.parent();
    while let Some(dir) = cur {
        if dir
            .file_name()
            .map(|n| n.to_string_lossy().eq_ignore_ascii_case("tools"))
            .unwrap_or(false)
        {
            if let Some(root) = dir.parent() {
                let normalized = normalize_path(root);
                if !normalized.is_empty() {
                    return Some(normalized);
                }
            }
        }
        cur = dir.parent();
    }

    // Flat custom layout (<CustomRoot>/allegro.exe or <CustomRoot>/capture.exe)
    if let Some(parent) = exe_path.parent() {
        let parent_name = parent
            .file_name()
            .map(|n| n.to_string_lossy().to_ascii_lowercase())
            .unwrap_or_default();
        if !matches!(
            parent_name.as_str(),
            "bin" | "bin64" | "pcb" | "capture" | "tools"
        ) {
            let normalized = normalize_path(parent);
            if !normalized.is_empty() {
                return Some(normalized);
            }
        }
    }

    let _ = raw;
    None
}

fn collect_likely_allegro_roots(allegro_exe_path: &str) -> Vec<String> {
    if allegro_exe_path.trim().is_empty() {
        return Vec::new();
    }
    let exe_path = PathBuf::from(allegro_exe_path.trim());
    infer_cadence_root_structural(&exe_path).into_iter().collect()
}

/// Allegro's #1 built-in install-level `allegro.ilinit` location (`<SPB_root>/share/pcb/etc`),
/// loaded by `allegro.exe` unconditionally regardless of `HOME`, `USERPROFILE`, `CDS_SITE`, or
/// `ALLEGRO_SITE`.
fn install_etc_ilinit_path(root_path: &str) -> Option<String> {
    if root_path.trim().is_empty() {
        return None;
    }
    Some(normalize_path(
        PathBuf::from(root_path.trim())
            .join("share")
            .join("pcb")
            .join("etc")
            .join("allegro.ilinit"),
    ))
}

/// Official Cadence Allegro default site-level `allegro.ilinit` location (`share/local/pcb/skill`).
fn valid_install_site_ilinit_path(root_path: &str) -> Option<String> {
    if root_path.trim().is_empty() {
        return None;
    }
    Some(normalize_path(
        PathBuf::from(root_path.trim())
            .join("share")
            .join("local")
            .join("pcb")
            .join("skill")
            .join("allegro.ilinit"),
    ))
}

/// Legacy paths that older BoomFlow versions may have written to (kept strictly for uninstall
/// cleanup — NEVER used as install targets or positive diagnose hits).
fn add_legacy_bogus_ilinit_paths_from_root(root_path: &str, target: &mut Vec<String>) {
    if root_path.trim().is_empty() {
        return;
    }
    let root = PathBuf::from(root_path.trim());
    let legacy_relatives: &[&[&str]] = &[
        &["pcbenv", "allegro.ilinit"],
        &["share", "pcb", "skill", "allegro.ilinit"],
        &["share", "local", "pcb", "text", "allegro.ilinit"],
        &["share", "pcb", "text", "allegro.ilinit"],
        &["share", "local", "pcb", "etc", "allegro.ilinit"],
        &["tools", "pcb", "skill", "allegro.ilinit"],
        &["tools", "pcb", "text", "allegro.ilinit"],
        &["tools", "pcb", "etc", "allegro.ilinit"],
        &["allegro.ilinit"],
    ];
    for relative in legacy_relatives {
        let mut candidate = root.clone();
        for part in *relative {
            candidate.push(part);
        }
        target.push(normalize_path(candidate));
    }
}

fn add_ilinit_candidates_from_root(root_path: &str, target: &mut Vec<String>) {
    if let Some(etc_ilinit) = install_etc_ilinit_path(root_path) {
        target.push(etc_ilinit);
    }
    if let Some(site_skill) = valid_install_site_ilinit_path(root_path) {
        target.push(site_skill);
    }
    add_legacy_bogus_ilinit_paths_from_root(root_path, target);
}

/// Collects ONLY genuine Allegro-loaded `allegro.ilinit` locations matching `allegro.exe`'s
/// built-in search order: `<SPB_root>/share/pcb/etc`, `share/local/pcb/skill` / `CDS_SITE/pcb/skill`
/// / `ALLEGRO_SITE/skill`, and user `pcbenv` locations.
fn collect_valid_allegro_ilinit_candidates_with(
    allegro_exe_path: &str,
    env_snap: &AllegroEnvSnapshot,
) -> Vec<String> {
    let mut candidates = Vec::new();

    // 1. Install-level share/pcb/etc & share/local/pcb/skill (immune to HOME/USERPROFILE drift)
    let roots = collect_likely_allegro_roots(allegro_exe_path);
    for root in &roots {
        if let Some(etc_ilinit) = install_etc_ilinit_path(root) {
            candidates.push(etc_ilinit);
        }
    }

    // 2. Site-wide share/local/pcb/skill, CDS_SITE/pcb/skill, ALLEGRO_SITE/skill
    candidates.extend(collect_site_ilinit_candidates(&roots, env_snap));

    // 3. Authoritative active user pcbenv/allegro.ilinit & all related SPB_Data/APPDATA pcbenv slots
    candidates.extend(collect_user_pcbenv_ilinit_candidates(&roots, env_snap));

    dedup_paths_preserve_order(candidates)
}

pub(crate) fn collect_allegro_ilinit_candidates(allegro_exe_path: &str) -> Vec<String> {
    let env_snap = AllegroEnvSnapshot::from_system();
    let mut candidates = collect_valid_allegro_ilinit_candidates_with(allegro_exe_path, &env_snap);
    for root in collect_likely_allegro_roots(allegro_exe_path) {
        add_legacy_bogus_ilinit_paths_from_root(&root, &mut candidates);
    }
    if !env_snap.userprofile.is_empty() {
        candidates.push(to_pcbenv_ilinit_path(&env_snap.userprofile));
    }
    dedup_paths_preserve_order(candidates)
}

fn dedup_paths_preserve_order(paths: Vec<String>) -> Vec<String> {
    let mut seen = BTreeSet::new();
    paths
        .into_iter()
        .filter(|path| {
            let key = path.to_lowercase();
            !key.is_empty() && seen.insert(key)
        })
        .collect()
}

fn push_unique_path(target: &mut Vec<String>, path: String) {
    if path.trim().is_empty() {
        return;
    }
    if !target.iter().any(|item| item.eq_ignore_ascii_case(&path)) {
        target.push(path);
    }
}

fn collect_installation_allegro_ilinit_candidates(
    installation: &CadenceInstallation,
) -> Vec<String> {
    let mut candidates = Vec::new();
    if let Some(etc_ilinit) = install_etc_ilinit_path(&installation.root) {
        candidates.push(etc_ilinit);
    }
    if let Some(spb_data) = sibling_spb_data_ilinit_path(&installation.root) {
        candidates.push(spb_data);
    }
    if let Some(site_skill) = valid_install_site_ilinit_path(&installation.root) {
        candidates.push(site_skill);
    }
    add_legacy_bogus_ilinit_paths_from_root(&installation.root, &mut candidates);
    dedup_paths_preserve_order(candidates)
}

#[cfg(test)]
fn ilinit_file_contains_boomflow_load(path: &Path) -> bool {
    if !path.is_file() {
        return false;
    }
    let Ok((content, _, _)) = read_ilinit_file(path) else {
        return false;
    };
    content
        .lines()
        .any(|line| !scan_boomflow_loads_on_line(line).is_empty())
}

fn is_existing_pcbenv_dir_or_ilinit(ilinit_path: &str) -> bool {
    let p = Path::new(ilinit_path);
    if p.is_file() {
        return true;
    }
    let Some(parent) = p.parent() else {
        return false;
    };
    parent.is_dir()
}

fn is_file_readonly(path: &Path) -> bool {
    path.is_file()
        && fs::metadata(path)
            .map(|m| m.permissions().readonly())
            .unwrap_or(false)
}

fn ilinit_file_has_exact_active_boomflow_load(path: &Path, expected_target: &str) -> bool {
    if !path.is_file() {
        return false;
    }
    let Ok((content, _, had_bom)) = read_ilinit_file(path) else {
        return false;
    };
    if had_bom {
        return false;
    }
    content
        .lines()
        .flat_map(scan_boomflow_loads_on_line)
        .any(|m| !m.is_commented && normalize_skill_path_for_compare(&m.target_path) == expected_target)
}

/// Installs BoomFlow's Allegro autoload hook cleanly with a dual-anchor strategy:
/// 0. Requires at least one verified existing Allegro installation root — NEVER writes a
///    user-level `pcbenv/allegro.ilinit` on machines with no Allegro installation.
/// 1. Primary Anchor A (Install-level): write `<SPB_root>/share/pcb/etc/allegro.ilinit` for EVERY
///    detected SPB installation (immune to `HOME`, `USERPROFILE`, `CDS_SITE`).
/// 2. Primary Anchor B (User-level `pcbenv`): ALSO write/update the authoritative active user
///    `pcbenv/allegro.ilinit` (instead of stripping it!) so side-by-side multi-version setups
///    where Windows `PATH`/`CDSROOT` points to a different version, `skill_old_ilinit` setups, or
///    pre-existing empty `pcbenv/allegro.ilinit` files ALWAYS load BoomFlow reliably.
///    (BoomFlow's SKILL stub/core is idempotent, so multiple `allegro.ilinit` hits in one session
///    never double-load or spawn duplicate servers.)
/// 3. Secondary Sync: update any other already-existing `pcbenv` directories (e.g.
///    `%APPDATA%\SPB_Data\pcbenv` alongside `SPB_Data\pcbenv`) and any pre-existing site
///    `allegro.ilinit` files (`share/local/pcb/skill`, `CDS_SITE/pcb/skill`, `ALLEGRO_SITE/skill`)
///    so neither stale paths nor 0-byte empty `ilinit` files can shadow BoomFlow.
fn install_allegro_ilinit_hooks_with(
    allegro_roots: &[String],
    boomflow_main_path: &str,
    env_snap: &AllegroEnvSnapshot,
    mut on_log: impl FnMut(String),
) -> (Vec<String>, Vec<String>) {
    let existing_roots: Vec<String> = dedup_paths_preserve_order(allegro_roots.to_vec())
        .into_iter()
        .filter(|root| Path::new(root).is_dir())
        .collect();
    if existing_roots.is_empty() {
        return (Vec::new(), Vec::new());
    }

    let mut written_paths = Vec::new();
    let mut warnings = Vec::new();
    let mut failed_etc_roots: Vec<(String, String)> = Vec::new();

    // 1. Primary install-level <SPB_root>/share/pcb/etc/allegro.ilinit across ALL detected roots
    for root in &existing_roots {
        if let Some(etc_ilinit) = install_etc_ilinit_path(root) {
            match upsert_boomflow_ilinit(&etc_ilinit, boomflow_main_path) {
                Ok((status, path)) => {
                    on_log(format!("[install] Allegro ilinit ({status}): {path}"));
                    push_unique_path(&mut written_paths, path);
                }
                Err(error) => {
                    failed_etc_roots.push((
                        root.clone(),
                        format!("Allegro ({etc_ilinit}): {} {}", error.message, error.detail),
                    ));
                }
            }
        }
    }

    let all_roots_patched_in_etc = failed_etc_roots.is_empty();
    let mut user_anchor_succeeded = false;
    let mut user_anchor_error: Option<String> = None;

    // 2. Primary user-level pcbenv/allegro.ilinit anchor (and automatic fallback when etc is read-only).
    //    Skip creating a brand-new non-ASCII `%USERPROFILE%\pcbenv` folder ONLY when no explicit
    //    `ALLEGRO_PCBENV`/`HOME`/`CDSHOME` is set, the folder doesn't exist, and all `etc` writes succeeded.
    let active_user = resolve_active_user_ilinit_path(env_snap);
    let should_write_active_user = !active_user.is_empty()
        && (!all_roots_patched_in_etc
            || has_explicit_user_pcbenv_env(env_snap)
            || is_existing_pcbenv_dir_or_ilinit(&active_user)
            || active_user.is_ascii());

    if should_write_active_user {
        match upsert_boomflow_ilinit(&active_user, boomflow_main_path) {
            Ok((status, path)) => {
                on_log(format!("[install] Allegro user pcbenv ilinit ({status}): {path}"));
                push_unique_path(&mut written_paths, path);
                user_anchor_succeeded = true;
            }
            Err(error) => {
                let err_msg = format!(
                    "Allegro ({active_user}): {} {}",
                    error.message, error.detail
                );
                if all_roots_patched_in_etc {
                    on_log(format!(
                        "[install] {err_msg} (covered by install-level share/pcb/etc)"
                    ));
                } else {
                    user_anchor_error = Some(err_msg);
                }
            }
        }
    }

    if !all_roots_patched_in_etc {
        if user_anchor_succeeded {
            for (_root, note) in &failed_etc_roots {
                on_log(format!("[install] {note} (fell back cleanly to user pcbenv)"));
            }
        } else {
            let mut any_root_uncovered = false;
            for (root, etc_err) in &failed_etc_roots {
                let mut covered_by_site = false;
                if let Some(site_skill) = valid_install_site_ilinit_path(root) {
                    match upsert_boomflow_ilinit(&site_skill, boomflow_main_path) {
                        Ok((status, path)) => {
                            on_log(format!(
                                "[install] Allegro site fallback ilinit ({status}): {path}"
                            ));
                            on_log(format!(
                                "[install] {etc_err} (fell back cleanly to site skill)"
                            ));
                            push_unique_path(&mut written_paths, path);
                            covered_by_site = true;
                        }
                        Err(error) => {
                            warnings.push(format!(
                                "Allegro ({site_skill}): {} {}",
                                error.message, error.detail
                            ));
                        }
                    }
                }
                if !covered_by_site {
                    any_root_uncovered = true;
                    warnings.push(etc_err.clone());
                }
            }
            if any_root_uncovered {
                if let Some(user_err) = user_anchor_error {
                    warnings.push(user_err);
                }
            }
        }
    }

    // 3. Sync any additional existing pcbenv directories (e.g. APPDATA\SPB_Data\pcbenv
    //    alongside SPB_Data\pcbenv) and any pre-existing site allegro.ilinit files
    //    (even if 0-byte empty, preventing skill_old_ilinit shadowing or stale BoomFlow paths).
    for pcbenv_candidate in collect_user_pcbenv_ilinit_candidates(&existing_roots, env_snap) {
        if written_paths
            .iter()
            .any(|p| system::paths_equal_ignore_case(p, &pcbenv_candidate))
        {
            continue;
        }
        if !is_existing_pcbenv_dir_or_ilinit(&pcbenv_candidate) {
            continue;
        }
        match upsert_boomflow_ilinit(&pcbenv_candidate, boomflow_main_path) {
            Ok((status, path)) => {
                on_log(format!(
                    "[install] Synced existing pcbenv allegro.ilinit ({status}): {path}"
                ));
                push_unique_path(&mut written_paths, path);
            }
            Err(error) => {
                on_log(format!(
                    "[install] Skipped non-writable secondary pcbenv ({pcbenv_candidate}): {} {}",
                    error.message, error.detail
                ));
            }
        }
    }

    for site_candidate in collect_site_ilinit_candidates(&existing_roots, env_snap) {
        if written_paths
            .iter()
            .any(|p| system::paths_equal_ignore_case(p, &site_candidate))
        {
            continue;
        }
        if !Path::new(&site_candidate).is_file() {
            continue;
        }
        match upsert_boomflow_ilinit(&site_candidate, boomflow_main_path) {
            Ok((status, path)) => {
                on_log(format!(
                    "[install] Synced existing site allegro.ilinit ({status}): {path}"
                ));
                push_unique_path(&mut written_paths, path);
            }
            Err(error) => {
                on_log(format!(
                    "[install] Skipped non-writable site allegro.ilinit ({site_candidate}): {} {}",
                    error.message, error.detail
                ));
            }
        }
    }

    (written_paths, warnings)
}

fn build_boomflow_load_line(boomflow_main_path: &str) -> String {
    let normalized = boomflow_main_path.replace('\\', "/").replace('"', "\\\"");
    format!("load(\"{}\")", normalized)
}

fn upsert_boomflow_ilinit(
    ilinit_path: &str,
    boomflow_main_path: &str,
) -> CommandResult<(String, String)> {
    if ilinit_path.trim().is_empty() {
        return Err(CommandError::new(
            "ILINIT_PATH_INVALID",
            "Target allegro.ilinit path is invalid.",
            String::new(),
        ));
    }

    let load_line = build_boomflow_load_line(boomflow_main_path);
    let expected_target = normalize_skill_path_for_compare(boomflow_main_path);
    let target_path = PathBuf::from(ilinit_path);
    let exists = target_path.is_file();
    let original_raw = if exists {
        Some(fs::read(&target_path).map_err(|error| {
            CommandError::new(
                "ILINIT_READ_FAILED",
                "Cannot read allegro.ilinit.",
                format!("{}: {}", target_path.display(), error),
            )
        })?)
    } else {
        None
    };
    let (previous_text, encoding, had_bom) = if exists {
        read_ilinit_file(&target_path).map_err(|error| {
            CommandError::new(
                "ILINIT_READ_FAILED",
                "Cannot read allegro.ilinit.",
                format!("{}: {}", target_path.display(), error),
            )
        })?
    } else {
        (String::new(), IlinitEncoding::Utf8, false)
    };

    let source_text = previous_text.replace("\r\n", "\n");
    let lines = source_text.lines().collect::<Vec<_>>();
    let scanned: Vec<Vec<BoomflowLoadMatch>> = lines
        .iter()
        .map(|line| scan_boomflow_loads_on_line(line))
        .collect();

    let total_matches: usize = scanned.iter().map(Vec::len).sum();
    let active_exact_matches: usize = scanned
        .iter()
        .flatten()
        .filter(|m| {
            !m.is_commented && normalize_skill_path_for_compare(&m.target_path) == expected_target
        })
        .count();

    if total_matches == 1 && active_exact_matches == 1 && !had_bom {
        return Ok((
            "already_configured".to_string(),
            normalize_path(target_path),
        ));
    }

    let mut next_lines = Vec::with_capacity(lines.len() + 1);
    let mut kept_exact_nested = false;
    for (line, matches) in lines.iter().zip(scanned.iter()) {
        if matches.is_empty() {
            next_lines.push((*line).to_string());
            continue;
        }
        let has_exact_nested = matches.iter().any(|m| {
            m.is_nested
                && !m.is_commented
                && normalize_skill_path_for_compare(&m.target_path) == expected_target
        });
        if has_exact_nested {
            kept_exact_nested = true;
        }
        let (stripped, _changed, _nested) = strip_boomflow_loads_from_line(line, matches, |_| true);
        if let Some(remaining) = stripped {
            next_lines.push(remaining);
        }
    }

    while next_lines
        .last()
        .map(|line| line.trim().is_empty())
        .unwrap_or(false)
    {
        next_lines.pop();
    }
    if !kept_exact_nested {
        next_lines.push(load_line);
    }
    let line_ending = if previous_text.contains("\r\n") {
        "\r\n"
    } else {
        "\n"
    };
    let next_text = format!("{}{}", next_lines.join(line_ending), line_ending);

    let encoded_bytes = encode_ilinit_text(&next_text, encoding);
    write_file_atomically_with_backup(
        &target_path,
        &encoded_bytes,
        original_raw.as_deref(),
    )
    .map_err(|error| {
        CommandError::new(
            "ILINIT_WRITE_FAILED",
            "Cannot write allegro.ilinit.",
            format!("{}: {}", target_path.display(), error),
        )
    })?;

    let status = if total_matches > 0 {
        "updated"
    } else if exists {
        "appended"
    } else {
        "created"
    };
    Ok((status.to_string(), normalize_path(target_path)))
}

fn collect_active_capture_autoload_candidates(capture_exe_path: &str) -> Vec<String> {
    let trimmed = capture_exe_path.trim();
    if trimmed.is_empty() {
        return Vec::new();
    }
    let mut candidates = Vec::new();
    let exe_path = PathBuf::from(trimmed);
    if let Some(exe_dir) = exe_path.parent() {
        if exe_dir.is_dir() {
            candidates.push(normalize_path(
                exe_dir.join("tclscripts").join("capAutoLoad"),
            ));
            if let Some(parent) = exe_dir.parent() {
                // Handles `<root>/tools/bin/capture.exe` -> `<root>/tools/capture/tclscripts/capAutoLoad`
                if exe_dir
                    .file_name()
                    .map(|n| n.to_string_lossy().eq_ignore_ascii_case("bin"))
                    .unwrap_or(false)
                {
                    candidates.push(normalize_path(
                        parent
                            .join("capture")
                            .join("tclscripts")
                            .join("capAutoLoad"),
                    ));
                }
            }
        }
    }
    if let Some(root) = infer_cadence_root_structural(&exe_path) {
        if Path::new(&root).is_dir() {
            candidates.push(normalize_path(
                PathBuf::from(&root)
                    .join("tools")
                    .join("capture")
                    .join("tclscripts")
                    .join("capAutoLoad"),
            ));
            candidates.push(normalize_path(
                PathBuf::from(&root).join("tclscripts").join("capAutoLoad"),
            ));
        }
    }
    dedup_paths_preserve_order(candidates)
}

fn add_capture_autoload_candidates_from_root(root_path: &str, target: &mut Vec<String>) {
    if root_path.trim().is_empty() {
        return;
    }

    let root = PathBuf::from(root_path);
    let mut base_dirs = Vec::new();
    if root.is_file()
        && root
            .file_name()
            .map(|value| value.to_string_lossy().eq_ignore_ascii_case("capture.exe"))
            .unwrap_or(false)
    {
        if let Some(exe_dir) = root.parent() {
            base_dirs.push(exe_dir.to_path_buf());
        }
        if let Some(inferred) = infer_cadence_root_structural(&root) {
            base_dirs.push(PathBuf::from(inferred));
        }
    } else if root.is_dir() {
        base_dirs.push(root);
    }

    for base_dir in base_dirs {
        target.push(normalize_path(
            base_dir.join("tclscripts").join("capAutoLoad"),
        ));
        target.push(normalize_path(
            base_dir
                .join("tools")
                .join("capture")
                .join("tclscripts")
                .join("capAutoLoad"),
        ));
    }
}

/// Global Capture autoload directory scan — used strictly for uninstall cleanup and diagnostic
/// bundle collection, NEVER for positive active-instance diagnosis or blind installs.
pub(crate) fn collect_capture_autoload_candidates(capture_exe_path: &str) -> Vec<String> {
    let mut candidates = collect_active_capture_autoload_candidates(capture_exe_path);
    add_capture_autoload_candidates_from_root(
        &env::var("CDSROOT").unwrap_or_default(),
        &mut candidates,
    );
    add_capture_autoload_candidates_from_root(
        &env::var("CDSHOME").unwrap_or_default(),
        &mut candidates,
    );
    for root in system::collect_common_cadence_roots() {
        add_capture_autoload_candidates_from_root(&root, &mut candidates);
    }
    for root in system::query_cadence_install_roots() {
        add_capture_autoload_candidates_from_root(&root, &mut candidates);
    }
    dedup_paths_preserve_order(candidates)
}

fn collect_installation_capture_autoload_candidates(
    installation: &CadenceInstallation,
) -> Vec<String> {
    let mut candidates = Vec::new();
    if let Some(capture_exe) = installation.capture_exe.as_deref() {
        candidates.extend(collect_active_capture_autoload_candidates(capture_exe));
    }
    if Path::new(&installation.root).is_dir() {
        candidates.push(normalize_path(
            PathBuf::from(&installation.root)
                .join("tools")
                .join("capture")
                .join("tclscripts")
                .join("capAutoLoad"),
        ));
        candidates.push(normalize_path(
            PathBuf::from(&installation.root)
                .join("tclscripts")
                .join("capAutoLoad"),
        ));
    }
    dedup_paths_preserve_order(candidates)
}

fn pick_capture_autoload_dir(candidates: &[String]) -> CommandResult<String> {
    if candidates.is_empty() {
        return Err(CommandError::new(
            "CAPAUTOLOAD_NOT_FOUND",
            "Cannot locate capAutoLoad directory for OrCAD Capture.",
            "Set a valid Capture executable path first.",
        ));
    }
    if let Some(existing) = candidates.iter().find(|item| Path::new(item).is_dir()) {
        return Ok(existing.clone());
    }
    if let Some(with_existing_parent) = candidates.iter().find(|item| {
        Path::new(item)
            .parent()
            .map(|parent| parent.is_dir())
            .unwrap_or(false)
    }) {
        return Ok(with_existing_parent.clone());
    }
    Ok(candidates[0].clone())
}

fn escape_tcl_double_quoted(path: &str) -> String {
    let forward = path.replace('\\', "/");
    let mut escaped = String::with_capacity(forward.len() + 8);
    for ch in forward.chars() {
        match ch {
            '\\' | '"' | '$' | '[' | ']' | '{' | '}' => {
                escaped.push('\\');
                escaped.push(ch);
            }
            other => escaped.push(other),
        }
    }
    escaped
}

fn unescape_tcl_double_quoted(raw: &str) -> String {
    let mut out = String::with_capacity(raw.len());
    let mut chars = raw.chars();
    while let Some(ch) = chars.next() {
        if ch == '\\' {
            if let Some(next_ch) = chars.next() {
                match next_ch {
                    'n' => out.push('\n'),
                    'r' => out.push('\r'),
                    't' => out.push('\t'),
                    other => out.push(other),
                }
            } else {
                out.push('\\');
            }
        } else {
            out.push(ch);
        }
    }
    out
}

fn build_capture_autoload_script(capture_bridge_path: &str) -> String {
    let escaped = escape_tcl_double_quoted(capture_bridge_path);
    [
        "# Auto-generated by BoomFlow.",
        "# Loads BoomFlow Capture bridge on OrCAD Capture startup via capAutoLoad.",
        &format!("set _boomflow_capture_bridge \"{}\"", escaped),
        "if {![info exists ::BoomFlowCapture::started] || !$::BoomFlowCapture::started} {",
        "  if {[file exists $_boomflow_capture_bridge]} {",
        "    set rc [catch {source $_boomflow_capture_bridge} err]",
        "    if {$rc != 0} {",
        "      puts \"BoomFlow Capture Bridge autoload failed: $err\"",
        "    }",
        "  }",
        "}",
        "unset -nocomplain _boomflow_capture_bridge",
    ]
    .join("\n")
}

/// Extracts the referenced `capture_bridge.tcl` target path from a `boomflow_autoload.tcl`
/// script (supporting both the Tcl-escaped variable format and legacy inline `source "..."`).
fn extract_capture_autoload_target_path(content: &str) -> Option<String> {
    fn extract_quoted_after_marker(line: &str, marker: &str) -> Option<String> {
        let pos = line.find(marker)?;
        let rest = &line[pos + marker.len()..];
        let quote_start = rest.find('"')?;
        let after_quote = &rest[quote_start + 1..];
        let mut raw = String::new();
        let mut chars = after_quote.chars();
        while let Some(ch) = chars.next() {
            if ch == '\\' {
                raw.push('\\');
                if let Some(escaped) = chars.next() {
                    raw.push(escaped);
                } else {
                    return None;
                }
            } else if ch == '"' {
                return Some(unescape_tcl_double_quoted(&raw));
            } else {
                raw.push(ch);
            }
        }
        None
    }

    for line in content.lines() {
        let trimmed = line.trim();
        if trimmed.starts_with('#') {
            continue;
        }
        if let Some(path) = extract_quoted_after_marker(trimmed, "set _boomflow_capture_bridge ") {
            if !path.trim().is_empty() {
                return Some(path);
            }
        }
    }
    for line in content.lines() {
        let trimmed = line.trim();
        if trimmed.starts_with('#') {
            continue;
        }
        for marker in ["source ", "file exists "] {
            if let Some(path) = extract_quoted_after_marker(trimmed, marker) {
                if path.to_ascii_lowercase().contains("capture_bridge.tcl")
                    || path.to_ascii_lowercase().contains("boomflow")
                {
                    return Some(path);
                }
            }
        }
    }
    None
}

fn upsert_capture_autoload_script(
    cap_auto_load_dir: &str,
    capture_bridge_path: &str,
) -> CommandResult<(String, String)> {
    if cap_auto_load_dir.trim().is_empty() {
        return Err(CommandError::new(
            "CAPAUTOLOAD_PATH_INVALID",
            "Target capAutoLoad path is invalid.",
            String::new(),
        ));
    }
    if !Path::new(capture_bridge_path).is_file() {
        return Err(CommandError::new(
            "CAPTURE_BRIDGE_SCRIPT_MISSING",
            "Missing Capture bridge script.",
            capture_bridge_path.to_string(),
        ));
    }

    let target_path = PathBuf::from(cap_auto_load_dir).join("boomflow_autoload.tcl");
    let next_text = format!("{}\n", build_capture_autoload_script(capture_bridge_path));
    let exists = target_path.is_file();
    let previous_text = if exists {
        fs::read_to_string(&target_path).map_err(|error| {
            CommandError::new(
                "CAPAUTOLOAD_READ_FAILED",
                "Cannot read Capture autoload script.",
                format!("{}: {}", target_path.display(), error),
            )
        })?
    } else {
        String::new()
    };

    if previous_text.replace("\r\n", "\n").trim() == next_text.replace("\r\n", "\n").trim() {
        return Ok((
            "already_configured".to_string(),
            normalize_path(target_path),
        ));
    }

    let line_ending = if previous_text.contains("\r\n") {
        "\r\n"
    } else {
        "\n"
    };
    let final_bytes = next_text.replace('\n', line_ending).into_bytes();
    write_file_atomically_with_backup(&target_path, &final_bytes, None).map_err(|error| {
        CommandError::new(
            "CAPAUTOLOAD_WRITE_FAILED",
            "Cannot write Capture autoload script.",
            format!("{}: {}", target_path.display(), error),
        )
    })?;

    Ok((
        if exists { "updated" } else { "created" }.to_string(),
        normalize_path(target_path),
    ))
}

fn check_allegro_bridge_configured_with(
    allegro_exe_path: &str,
    boomflow_main_path: &str,
    env_snap: &AllegroEnvSnapshot,
) -> (bool, String) {
    if allegro_exe_path.trim().is_empty() {
        return (
            false,
            "Allegro executable is not configured".to_string(),
        );
    }

    let candidates = collect_valid_allegro_ilinit_candidates_with(allegro_exe_path, env_snap);
    let existing_paths = candidates
        .iter()
        .filter(|item| Path::new(item).is_file())
        .cloned()
        .collect::<Vec<_>>();

    if existing_paths.is_empty() {
        let primary = resolve_active_user_ilinit_path(env_snap);
        let hint = if primary.is_empty() {
            "allegro.ilinit not found".to_string()
        } else {
            format!("allegro.ilinit not found (expected: {})", primary)
        };
        return (false, hint);
    }

    let expected_target = normalize_skill_path_for_compare(boomflow_main_path);
    let roots = collect_likely_allegro_roots(allegro_exe_path);
    let user_pcbenv_candidates = collect_user_pcbenv_ilinit_candidates(&roots, env_snap);

    let mut first_configured_path = None;
    let mut first_read_error = None;
    let mut first_other_load = None;
    let mut first_readable_path = None;
    let mut first_unconfigured_writable_user_pcbenv = None;

    for ilinit_path in &existing_paths {
        let path_obj = Path::new(ilinit_path);
        let (content, _encoding, had_bom) = match read_ilinit_file(path_obj) {
            Ok(res) => res,
            Err(_) => {
                if first_read_error.is_none() {
                    first_read_error = Some(ilinit_path.clone());
                }
                continue;
            }
        };

        if first_readable_path.is_none() {
            first_readable_path = Some(ilinit_path.clone());
        }

        let all_matches: Vec<BoomflowLoadMatch> = content
            .lines()
            .flat_map(scan_boomflow_loads_on_line)
            .collect();

        let has_exact_load = !had_bom
            && all_matches.iter().any(|m| {
                !m.is_commented
                    && normalize_skill_path_for_compare(&m.target_path) == expected_target
            });
        let has_stale_or_bom_load = !all_matches.is_empty()
            && (had_bom
                || all_matches.iter().any(|m| {
                    !m.is_commented
                        && normalize_skill_path_for_compare(&m.target_path) != expected_target
                })
                || !has_exact_load);

        if has_stale_or_bom_load && first_other_load.is_none() {
            first_other_load = Some(ilinit_path.clone());
        }
        if has_exact_load && first_configured_path.is_none() {
            first_configured_path = Some(ilinit_path.clone());
        }
        if !has_exact_load
            && first_unconfigured_writable_user_pcbenv.is_none()
            && !is_file_readonly(path_obj)
            && user_pcbenv_candidates
                .iter()
                .any(|u| system::paths_equal_ignore_case(u, ilinit_path))
        {
            first_unconfigured_writable_user_pcbenv = Some(ilinit_path.clone());
        }
    }

    if let Some(path) = first_other_load {
        (false, format!("Configured path is outdated: {}", path))
    } else if let Some(pcbenv_path) = first_unconfigured_writable_user_pcbenv {
        (
            false,
            format!("User pcbenv allegro.ilinit is not configured: {}", pcbenv_path),
        )
    } else if let Some(path) = first_configured_path {
        (true, format!("Configured: {}", path))
    } else if let Some(path) = first_readable_path {
        (false, format!("Not configured: {}", path))
    } else if let Some(path) = first_read_error {
        (false, format!("Cannot read: {}", path))
    } else {
        (false, "allegro.ilinit not found".to_string())
    }
}

/// Checks whether ANY discovered Cadence installation on this machine or any existing writable
/// user `pcbenv` directory is missing BoomFlow's startup hook.
fn check_environment_hook_sync_needed_with(
    cadence_env: &CadenceEnvStatus,
    boomflow_main_path: &str,
    capture_bridge_path: &str,
    env_snap: &AllegroEnvSnapshot,
) -> Option<String> {
    let allegro_script_ok =
        !boomflow_main_path.trim().is_empty() && Path::new(boomflow_main_path).is_file();
    let capture_script_ok =
        !capture_bridge_path.trim().is_empty() && Path::new(capture_bridge_path).is_file();
    let expected_allegro_target = normalize_skill_path_for_compare(boomflow_main_path);

    let mut allegro_roots = Vec::new();
    for inst in &cadence_env.installations {
        if let Some(ref al_exe) = inst.allegro_exe {
            if system::is_valid_allegro_executable(al_exe) && Path::new(&inst.root).is_dir() {
                push_unique_path(&mut allegro_roots, inst.root.clone());
                if allegro_script_ok {
                    let (ok, msg) =
                        check_allegro_bridge_configured_with(al_exe, boomflow_main_path, env_snap);
                    if !ok {
                        return Some(format!("{} Allegro: {}", inst.version, msg));
                    }
                    // Also check if this version's install-level share/pcb/etc is writable yet missing BoomFlow
                    if let Some(etc_ilinit) = install_etc_ilinit_path(&inst.root) {
                        let etc_path = Path::new(&etc_ilinit);
                        let etc_parent_ok = etc_path.parent().is_some_and(Path::is_dir)
                            || Path::new(&inst.root).join("share").join("pcb").is_dir();
                        if etc_parent_ok
                            && !is_file_readonly(etc_path)
                            && !ilinit_file_has_exact_active_boomflow_load(
                                etc_path,
                                &expected_allegro_target,
                            )
                        {
                            return Some(format!(
                                "{} Allegro install hook missing: {}",
                                inst.version, etc_ilinit
                            ));
                        }
                    }
                }
            }
        }
        if let Some(ref cap_exe) = inst.capture_exe {
            if capture_script_ok
                && system::is_valid_capture_executable(cap_exe)
                && Path::new(&inst.root).is_dir()
            {
                let (ok, msg) = check_capture_bridge_configured(cap_exe, capture_bridge_path);
                if !ok {
                    return Some(format!("{} Capture: {}", inst.version, msg));
                }
            }
        }
    }

    if allegro_script_ok && !allegro_roots.is_empty() {
        for pcbenv_ilinit in collect_user_pcbenv_ilinit_candidates(&allegro_roots, env_snap) {
            let p = Path::new(&pcbenv_ilinit);
            if is_existing_pcbenv_dir_or_ilinit(&pcbenv_ilinit)
                && !is_file_readonly(p)
                && !ilinit_file_has_exact_active_boomflow_load(p, &expected_allegro_target)
            {
                return Some(format!("User pcbenv hook missing: {}", pcbenv_ilinit));
            }
        }
    }

    None
}

pub fn check_environment_hook_sync_needed(
    cadence_env: &CadenceEnvStatus,
    boomflow_main_path: &str,
    capture_bridge_path: &str,
) -> Option<String> {
    let env_snap = AllegroEnvSnapshot::from_system();
    check_environment_hook_sync_needed_with(
        cadence_env,
        boomflow_main_path,
        capture_bridge_path,
        &env_snap,
    )
}

/// 检查 Allegro ilinit 是否已配置加载 boomflow_bridge.il（仅认可 Allegro 真正加载的合法位置）
pub fn check_allegro_bridge_configured(
    allegro_exe_path: &str,
    boomflow_main_path: &str,
) -> (bool, String) {
    let env_snap = AllegroEnvSnapshot::from_system();
    check_allegro_bridge_configured_with(allegro_exe_path, boomflow_main_path, &env_snap)
}

/// 检查 Capture autoload 是否已配置（严格限定在当前选定 Capture 实例所属目录下，不跨版本借用）
pub fn check_capture_bridge_configured(
    capture_exe_path: &str,
    capture_bridge_path: &str,
) -> (bool, String) {
    if capture_exe_path.trim().is_empty() {
        return (
            false,
            "Capture executable is not configured".to_string(),
        );
    }
    if !Path::new(capture_bridge_path).is_file() {
        return (
            false,
            format!("Capture bridge script missing: {}", capture_bridge_path),
        );
    }

    let candidates = collect_active_capture_autoload_candidates(capture_exe_path);
    let autoload_path = candidates
        .iter()
        .map(|dir| PathBuf::from(dir).join("boomflow_autoload.tcl"))
        .find(|path| path.is_file());

    let Some(path) = autoload_path else {
        return (false, "boomflow_autoload.tcl not found".to_string());
    };

    let content = match fs::read_to_string(&path) {
        Ok(text) => text.replace("\r\n", "\n"),
        Err(_) => return (false, format!("Cannot read: {}", path.display())),
    };
    let expected =
        format!("{}\n", build_capture_autoload_script(capture_bridge_path)).replace("\r\n", "\n");

    if content.trim() == expected.trim() {
        (true, format!("Configured: {}", path.display()))
    } else {
        (false, format!("Configured path is outdated: {}", path.display()))
    }
}

struct InstallExecutionOutput {
    result: InstallResult,
    settings_patch: Option<SettingsPatch>,
}

fn execute_install_plan(
    boomflow_main_path: &str,
    capture_bridge_path: &str,
    bridge_server_path: &str,
    installations: &[CadenceInstallation],
    active_env: &CadenceEnvStatus,
    env_snap: &AllegroEnvSnapshot,
    mut on_log: impl FnMut(String),
) -> CommandResult<InstallExecutionOutput> {
    let mut allegro_roots = Vec::new();
    let mut capture_targets: Vec<(String, Vec<String>)> = Vec::new();
    let mut version_set = BTreeSet::new();

    for installation in installations {
        let mut has_any = false;
        if let Some(ref exe) = installation.allegro_exe {
            if system::is_valid_allegro_executable(exe) && Path::new(&installation.root).is_dir() {
                push_unique_path(&mut allegro_roots, installation.root.clone());
                has_any = true;
            }
        }
        if let Some(ref exe) = installation.capture_exe {
            if system::is_valid_capture_executable(exe) && Path::new(&installation.root).is_dir() {
                let candidates = collect_installation_capture_autoload_candidates(installation);
                if !candidates.is_empty() {
                    capture_targets.push((installation.version.clone(), candidates));
                    has_any = true;
                }
            }
        }
        if has_any && !installation.version.is_empty() {
            version_set.insert(installation.version.clone());
        }
    }

    // Also include valid standalone active executables if they were not already covered above
    if system::is_valid_allegro_executable(&active_env.allegro_exe) {
        if let Some(root) = system::infer_cadence_root_from_exe(Path::new(&active_env.allegro_exe)) {
            let root_str = normalize_path(root);
            if Path::new(&root_str).is_dir() {
                push_unique_path(&mut allegro_roots, root_str);
            }
        }
    }
    if capture_targets.is_empty() && system::is_valid_capture_executable(&active_env.capture_exe) {
        let candidates = collect_active_capture_autoload_candidates(&active_env.capture_exe);
        if !candidates.is_empty() {
            let label = if !active_env.version.is_empty() {
                active_env.version.clone()
            } else {
                "Capture".to_string()
            };
            capture_targets.push((label, candidates));
        }
    }

    let has_allegro_target = !allegro_roots.is_empty();
    let has_capture_target = !capture_targets.is_empty();

    // Never create files or report success when no genuine Allegro or Capture target exists.
    if !has_allegro_target && !has_capture_target {
        return Err(CommandError::new(
            "BRIDGE_INSTALL_TARGET_NOT_FOUND",
            "No valid Cadence Allegro or OrCAD Capture installation was found.",
            "Ensure a valid Cadence installation directory containing allegro.exe or capture.exe is selected.",
        ));
    }

    // Both Allegro and Capture depend on the native Go bridge server binary.
    if bridge_server_path.trim().is_empty() || !Path::new(bridge_server_path).is_file() {
        return Err(CommandError::new(
            "BRIDGE_SERVER_MISSING",
            "Missing boomflow_bridge_server.exe.",
            bridge_server_path.to_string(),
        ));
    }

    let allegro_script_ok = !boomflow_main_path.trim().is_empty()
        && Path::new(boomflow_main_path).is_file();
    let capture_script_ok = !capture_bridge_path.trim().is_empty()
        && Path::new(capture_bridge_path).is_file();

    // Missing script on an uninstalled side must NOT block installing the present side.
    if has_allegro_target && !allegro_script_ok && !has_capture_target {
        return Err(CommandError::new(
            "SKILL_MAIN_MISSING",
            "Missing boomflow_bridge.il.",
            boomflow_main_path.to_string(),
        ));
    }
    if has_capture_target && !capture_script_ok && !has_allegro_target {
        return Err(CommandError::new(
            "CAPTURE_BRIDGE_SCRIPT_MISSING",
            "Missing Capture bridge script.",
            capture_bridge_path.to_string(),
        ));
    }

    let mut ilinit_paths = Vec::new();
    let mut capture_autoload_paths = Vec::new();
    let mut warnings = Vec::new();

    // Install Allegro hooks ONLY when at least one verified Allegro installation exists
    if has_allegro_target {
        if !allegro_script_ok {
            warnings.push(format!(
                "Allegro skipped: missing boomflow_bridge.il ({boomflow_main_path})"
            ));
        } else {
            let (installed_ilinits, allegro_warnings) = install_allegro_ilinit_hooks_with(
                &allegro_roots,
                boomflow_main_path,
                env_snap,
                &mut on_log,
            );
            for path in installed_ilinits {
                push_unique_path(&mut ilinit_paths, path);
            }
            warnings.extend(allegro_warnings);
        }
    }

    // Install Capture hooks ONLY for verified Capture installations
    if has_capture_target {
        if !capture_script_ok {
            warnings.push(format!(
                "Capture skipped: missing capture_bridge.tcl ({capture_bridge_path})"
            ));
        } else {
            for (label, candidates) in &capture_targets {
                match pick_capture_autoload_dir(candidates)
                    .and_then(|path| upsert_capture_autoload_script(&path, capture_bridge_path))
                {
                    Ok((status, path)) => {
                        on_log(format!("[install] Capture autoload ({status}): {path}"));
                        push_unique_path(&mut capture_autoload_paths, path);
                    }
                    Err(error) => warnings.push(format!(
                        "{label} Capture: {} {}",
                        error.message, error.detail
                    )),
                }
            }
        }
    }

    // If every installed side failed to write any hook, fail cleanly (never return false success).
    if ilinit_paths.is_empty() && capture_autoload_paths.is_empty() {
        return Err(CommandError::new(
            "BRIDGE_INSTALL_TARGET_NOT_FOUND",
            "Failed to configure any installed Cadence target.",
            warnings.join("\n"),
        ));
    }

    // Independently verify active instance's configured hooks when present
    if system::is_valid_allegro_executable(&active_env.allegro_exe) && allegro_script_ok {
        let (ok, msg) = check_allegro_bridge_configured_with(
            &active_env.allegro_exe,
            boomflow_main_path,
            env_snap,
        );
        if !ok {
            warnings.push(format!("Active Allegro verification: {msg}"));
        }
    }
    if system::is_valid_capture_executable(&active_env.capture_exe) && capture_script_ok {
        let (ok, msg) =
            check_capture_bridge_configured(&active_env.capture_exe, capture_bridge_path);
        if !ok {
            warnings.push(format!("Active Capture verification: {msg}"));
        }
    }

    // Align persisted settings strictly to the single resolved active installation root.
    let active_root = if !active_env.root.trim().is_empty() && Path::new(&active_env.root).is_dir()
    {
        active_env.root.clone()
    } else if let Some(first) = installations.first() {
        first.root.clone()
    } else {
        String::new()
    };
    let active_allegro = if system::is_valid_allegro_executable(&active_env.allegro_exe) {
        active_env.allegro_exe.clone()
    } else {
        String::new()
    };
    let active_capture = if system::is_valid_capture_executable(&active_env.capture_exe) {
        active_env.capture_exe.clone()
    } else {
        String::new()
    };
    let settings_patch = if !active_root.is_empty()
        || !active_allegro.is_empty()
        || !active_capture.is_empty()
    {
        Some(SettingsPatch {
            cadence_root: Some(active_root),
            allegro_exe: Some(active_allegro.clone()),
            capture_exe: Some(active_capture.clone()),
            ..SettingsPatch::default()
        })
    } else {
        None
    };

    let cadence_versions = version_set.into_iter().collect::<Vec<_>>();
    let status = if warnings.is_empty() {
        "completed"
    } else {
        "completed_with_warnings"
    };

    let allegro_probe_exe = if active_allegro.is_empty() {
        "allegro.exe"
    } else {
        active_allegro.as_str()
    };
    let capture_probe_exe = if active_capture.is_empty() {
        "capture.exe"
    } else {
        active_capture.as_str()
    };
    let allegro_running =
        has_allegro_target && system::is_allegro_process_running(allegro_probe_exe);
    let capture_running =
        has_capture_target && system::is_capture_process_running(capture_probe_exe);

    Ok(InstallExecutionOutput {
        result: InstallResult {
            status: Some(status.to_string()),
            ilinit_path: ilinit_paths.first().cloned(),
            capture_autoload_path: capture_autoload_paths.first().cloned(),
            ilinit_paths,
            capture_autoload_paths,
            cadence_versions,
            warnings,
            allegro_running,
            capture_running,
        },
        settings_patch,
    })
}

pub fn run_install(
    app: &AppHandle,
    requested: Option<&RunInstallPayload>,
) -> CommandResult<InstallResult> {
    let _install_guard = INSTALL_EXECUTION_LOCK
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner());

    let boomflow_main_path = normalize_path(bridge::get_boomflow_main_path(app)?);
    let capture_bridge_path = normalize_path(bridge::get_boomflow_capture_bridge_path(app)?);
    let bridge_server_path = normalize_path(bridge::get_boomflow_bridge_server_path(app)?);

    let current_settings = settings::read_settings(app);
    let req_root = requested
        .and_then(|p| p.cadence_root.as_deref())
        .map(system::normalize_windows_path)
        .filter(|v| !v.is_empty());
    let req_allegro = requested
        .and_then(|p| p.allegro_exe.as_deref())
        .map(system::normalize_windows_path)
        .filter(|v| !v.is_empty());
    let req_capture = requested
        .and_then(|p| p.capture_exe.as_deref())
        .map(system::normalize_windows_path)
        .filter(|v| !v.is_empty());

    // Build effective candidate settings WITHOUT overwriting saved settings.json before validation.
    let mut candidate_settings = current_settings.clone();
    if let Some(ref root) = req_root {
        if !system::is_existing_directory(root) {
            return Err(CommandError::new(
                "BRIDGE_INSTALL_TARGET_NOT_FOUND",
                "Selected Cadence installation directory does not exist.",
                root.clone(),
            ));
        }
        candidate_settings.cadence_root = root.clone();
        // When an explicit root is requested, only keep EXEs under that root.
        candidate_settings.allegro_exe = req_allegro
            .clone()
            .filter(|exe| system::path_is_under_root(exe, root))
            .unwrap_or_default();
        candidate_settings.capture_exe = req_capture
            .clone()
            .filter(|exe| system::path_is_under_root(exe, root))
            .unwrap_or_default();
    } else {
        if let Some(ref exe) = req_allegro {
            candidate_settings.allegro_exe = exe.clone();
        }
        if let Some(ref exe) = req_capture {
            candidate_settings.capture_exe = exe.clone();
        }
    }

    let resolved_env = system::resolve_cadence_env(&candidate_settings, req_root.as_deref());

    // If the user explicitly supplied a manual root, verify at least one valid installation exists
    // at or under that requested root (do not silently ignore a bogus folder by grabbing another drive).
    // Once validated, keep `active_env` pinned to the requested root while deploying startup hooks
    // across ALL discovered Cadence versions on the machine (all side-by-side releases)
    // so launching or switching to any installed version works immediately out of the box.
    let (scoped_installations, target_installations): (
        Vec<CadenceInstallation>,
        Vec<CadenceInstallation>,
    ) = if let Some(ref explicit_root) = req_root {
        let scoped: Vec<CadenceInstallation> = resolved_env
            .installations
            .iter()
            .filter(|inst| {
                system::paths_equal_ignore_case(&inst.root, explicit_root)
                    || system::path_is_under_root(&inst.root, explicit_root)
            })
            .cloned()
            .collect();
        if scoped.is_empty() {
            return Err(CommandError::new(
                "BRIDGE_INSTALL_TARGET_NOT_FOUND",
                "Selected directory does not contain a valid Cadence Allegro or Capture installation.",
                explicit_root.clone(),
            ));
        }
        let mut all_targets = scoped.clone();
        for inst in &resolved_env.installations {
            if !all_targets
                .iter()
                .any(|existing| system::paths_equal_ignore_case(&existing.root, &inst.root))
            {
                all_targets.push(inst.clone());
            }
        }
        (scoped, all_targets)
    } else {
        (
            resolved_env.installations.clone(),
            resolved_env.installations.clone(),
        )
    };

    let active_env = if let Some(ref explicit_root) = req_root {
        // Re-resolve strictly against the scoped root so active_env matches the user's selected root
        if let Some(first) = scoped_installations.first() {
            system::resolve_cadence_env(&candidate_settings, Some(&first.root))
        } else {
            system::resolve_cadence_env(&candidate_settings, Some(explicit_root))
        }
    } else {
        resolved_env
    };

    let env_snap = AllegroEnvSnapshot::from_system();
    let output = execute_install_plan(
        &boomflow_main_path,
        &capture_bridge_path,
        &bridge_server_path,
        &target_installations,
        &active_env,
        &env_snap,
        |line| bridge::emit_log(app, line),
    )?;

    // Persist verified settings ONLY after hook installation succeeded.
    if let Some(patch) = output.settings_patch {
        let _ = settings::save_settings(app, patch)?;
    }

    record_installed_cadence_hooks(
        app,
        &output.result.ilinit_paths,
        &output.result.capture_autoload_paths,
    );

    Ok(output.result)
}

#[derive(Debug, Default, PartialEq, Eq)]
pub struct UninstallCleanupSummary {
    pub cleaned_ilinit_files: usize,
    pub removed_capture_autoload_files: usize,
    pub removed_temp_entries: usize,
    pub skipped_foreign_ilinit_files: usize,
    pub skipped_foreign_capture_autoload_files: usize,
    pub failed_ilinit_paths: Vec<String>,
    pub failed_capture_autoload_paths: Vec<String>,
    pub errors: Vec<String>,
}

impl UninstallCleanupSummary {
    pub fn has_failures(&self) -> bool {
        !self.failed_ilinit_paths.is_empty()
            || !self.failed_capture_autoload_paths.is_empty()
            || !self.errors.is_empty()
    }
}

#[derive(Debug, PartialEq, Eq)]
enum HookRemovalOutcome {
    NotPresent,
    Removed,
    SkippedForeign,
    Failed(String),
}

fn path_belongs_to_owner_dir(target_path: &str, owner_dir: Option<&Path>) -> bool {
    let Some(owner) = owner_dir else {
        return true;
    };
    let owner_str = normalize_path(owner);
    if owner_str.trim().is_empty() {
        return true;
    }
    system::path_is_under_root(target_path, &owner_str)
}

fn remove_boomflow_from_ilinit_for_owner(
    ilinit_path: &Path,
    owner_install_dir: Option<&Path>,
) -> HookRemovalOutcome {
    if !ilinit_path.is_file() {
        return HookRemovalOutcome::NotPresent;
    }
    let (previous_text, encoding, _had_bom) = match read_ilinit_file(ilinit_path) {
        Ok(res) => res,
        Err(err) => {
            return HookRemovalOutcome::Failed(format!(
                "Failed to read {}: {}",
                ilinit_path.display(),
                err
            ));
        }
    };

    let source_text = previous_text.replace("\r\n", "\n");
    let lines = source_text.lines().collect::<Vec<_>>();
    let scanned: Vec<Vec<BoomflowLoadMatch>> = lines
        .iter()
        .map(|line| scan_boomflow_loads_on_line(line))
        .collect();

    let mut has_owned = false;
    let mut has_foreign = false;
    for m in scanned.iter().flatten() {
        if path_belongs_to_owner_dir(&m.target_path, owner_install_dir) {
            has_owned = true;
        } else {
            has_foreign = true;
        }
    }

    if !has_owned {
        return if has_foreign {
            HookRemovalOutcome::SkippedForeign
        } else {
            HookRemovalOutcome::NotPresent
        };
    }

    let mut next_lines = Vec::with_capacity(lines.len());
    let mut any_changed = false;
    let mut any_unremovable_nested = false;

    for (line, matches) in lines.iter().zip(scanned.iter()) {
        if matches.is_empty() {
            next_lines.push((*line).to_string());
            continue;
        }
        let (stripped, changed, nested) = strip_boomflow_loads_from_line(line, matches, |m| {
            path_belongs_to_owner_dir(&m.target_path, owner_install_dir)
        });
        if changed {
            any_changed = true;
        }
        if nested {
            any_unremovable_nested = true;
        }
        if let Some(remaining) = stripped {
            next_lines.push(remaining);
        }
    }

    if !any_changed && any_unremovable_nested {
        return HookRemovalOutcome::Failed(format!(
            "Cannot safely auto-remove nested BoomFlow load expression in {}",
            ilinit_path.display()
        ));
    }

    while next_lines
        .last()
        .map(|line| line.trim().is_empty())
        .unwrap_or(false)
    {
        next_lines.pop();
    }

    let write_res = if next_lines.iter().all(|line| line.trim().is_empty()) && !has_foreign {
        if fs::metadata(ilinit_path)
            .map(|m| m.permissions().readonly())
            .unwrap_or(false)
        {
            Err(std::io::Error::new(
                std::io::ErrorKind::PermissionDenied,
                "target allegro.ilinit is read-only",
            ))
        } else {
            fs::remove_file(ilinit_path)
        }
    } else {
        let line_ending = if previous_text.contains("\r\n") {
            "\r\n"
        } else {
            "\n"
        };
        let next_text = format!("{}{}", next_lines.join(line_ending), line_ending);
        write_file_atomically_with_backup(
            ilinit_path,
            &encode_ilinit_text(&next_text, encoding),
            None,
        )
    };

    match write_res {
        Ok(()) => {
            if any_unremovable_nested {
                HookRemovalOutcome::Failed(format!(
                    "Partially cleaned {}, but nested BoomFlow load expression remains",
                    ilinit_path.display()
                ))
            } else {
                HookRemovalOutcome::Removed
            }
        }
        Err(err) => HookRemovalOutcome::Failed(format!(
            "Failed to update/remove {}: {}",
            ilinit_path.display(),
            err
        )),
    }
}

fn remove_capture_autoload_script_for_owner(
    script_path: &Path,
    owner_install_dir: Option<&Path>,
) -> HookRemovalOutcome {
    if !script_path.is_file() {
        return HookRemovalOutcome::NotPresent;
    }
    let is_expected_name = script_path
        .file_name()
        .map(|name| name.to_string_lossy().eq_ignore_ascii_case("boomflow_autoload.tcl"))
        .unwrap_or(false);
    if !is_expected_name {
        return HookRemovalOutcome::NotPresent;
    }
    let content = match fs::read_to_string(script_path) {
        Ok(text) => text,
        Err(err) => {
            return HookRemovalOutcome::Failed(format!(
                "Failed to read {}: {}",
                script_path.display(),
                err
            ));
        }
    };
    let lower = content.to_lowercase();
    if !lower.contains("boomflow") && !lower.contains("capture_bridge.tcl") {
        return HookRemovalOutcome::NotPresent;
    }

    if let Some(owner) = owner_install_dir {
        match extract_capture_autoload_target_path(&content) {
            Some(target_path) => {
                if !path_belongs_to_owner_dir(&target_path, Some(owner)) {
                    return HookRemovalOutcome::SkippedForeign;
                }
            }
            None => {
                // Ownership cannot be verified safely; skip rather than deleting another copy's hook.
                return HookRemovalOutcome::SkippedForeign;
            }
        }
    }

    if fs::metadata(script_path)
        .map(|m| m.permissions().readonly())
        .unwrap_or(false)
    {
        return HookRemovalOutcome::Failed(format!(
            "Failed to remove {}: file is read-only",
            script_path.display()
        ));
    }

    match fs::remove_file(script_path) {
        Ok(()) => HookRemovalOutcome::Removed,
        Err(err) => HookRemovalOutcome::Failed(format!(
            "Failed to remove {}: {}",
            script_path.display(),
            err
        )),
    }
}

fn cleanup_temp_artifacts(
    temp_dir: &Path,
    public_temp_dir: Option<&Path>,
    public_bridge_dir: Option<&Path>,
    install_dir: Option<&Path>,
    clean_shared_global: bool,
) -> usize {
    let mut removed = 0usize;

    if clean_shared_global {
        for name in [
            "boomflow_bridge",
            "boomflow_capture_bridge",
            "boomflow_allegro_ui_guard_pending.json",
            "boomflow_footprint_hub",
            "boomflow_ibom",
            "boomflow_qte",
        ] {
            let path = temp_dir.join(name);
            if path.is_dir() {
                if fs::remove_dir_all(&path).is_ok() {
                    removed += 1;
                }
            } else if path.is_file() && fs::remove_file(&path).is_ok() {
                removed += 1;
            }
        }

        if let Ok(entries) = fs::read_dir(temp_dir) {
            for entry in entries.flatten() {
                let name = entry.file_name().to_string_lossy().to_lowercase();
                if name.starts_with("boomflow_bfh_worker_")
                    || name.starts_with("boomflow_lcsc_job_")
                    || name.starts_with("boomflow_bfh_lib_")
                    || name.starts_with("bf_es_")
                {
                    let path = entry.path();
                    let ok = if path.is_dir() {
                        fs::remove_dir_all(&path).is_ok()
                    } else {
                        fs::remove_file(&path).is_ok()
                    };
                    if ok {
                        removed += 1;
                    }
                }
            }
        }

        for public_dir in [public_temp_dir, public_bridge_dir].into_iter().flatten() {
            if public_dir.is_dir() && fs::remove_dir_all(public_dir).is_ok() {
                removed += 1;
            }
        }
    }

    if let Some(inst_dir) = install_dir {
        let olblck = inst_dir
            .join("Cadence")
            .join("capture")
            .join("OFF-PAGE.OLBlck");
        if olblck.is_file() && fs::remove_file(&olblck).is_ok() {
            removed += 1;
        }
    }

    removed
}

fn run_uninstall_cleanup_with_candidates(
    ilinit_candidates: &[String],
    capture_autoload_files: &[String],
    app_data_dir: Option<&Path>,
    temp_dir: &Path,
    public_temp_dir: Option<&Path>,
    public_bridge_dir: Option<&Path>,
    install_dir: Option<&Path>,
) -> UninstallCleanupSummary {
    let mut summary = UninstallCleanupSummary::default();

    for path in dedup_paths_preserve_order(ilinit_candidates.to_vec()) {
        match remove_boomflow_from_ilinit_for_owner(Path::new(&path), install_dir) {
            HookRemovalOutcome::Removed => summary.cleaned_ilinit_files += 1,
            HookRemovalOutcome::SkippedForeign => summary.skipped_foreign_ilinit_files += 1,
            HookRemovalOutcome::Failed(err) => {
                summary.failed_ilinit_paths.push(path);
                summary.errors.push(err);
            }
            HookRemovalOutcome::NotPresent => {}
        }
    }

    for path in dedup_paths_preserve_order(capture_autoload_files.to_vec()) {
        match remove_capture_autoload_script_for_owner(Path::new(&path), install_dir) {
            HookRemovalOutcome::Removed => summary.removed_capture_autoload_files += 1,
            HookRemovalOutcome::SkippedForeign => {
                summary.skipped_foreign_capture_autoload_files += 1;
            }
            HookRemovalOutcome::Failed(err) => {
                summary.failed_capture_autoload_paths.push(path);
                summary.errors.push(err);
            }
            HookRemovalOutcome::NotPresent => {}
        }
    }

    // Do not wipe shared temp / Public bridge directories while another BoomFlow copy
    // (e.g. portable copy B) still owns active Cadence hooks.
    let clean_shared_global = summary.skipped_foreign_ilinit_files == 0
        && summary.skipped_foreign_capture_autoload_files == 0;
    summary.removed_temp_entries = cleanup_temp_artifacts(
        temp_dir,
        public_temp_dir,
        public_bridge_dir,
        install_dir,
        clean_shared_global,
    );

    if let Some(data_dir) = app_data_dir {
        // Safely remove transient extension-runtime dropbox & bridge-discovery directories on
        // genuine uninstall without following symlinks/reparse points and preserving recovery data.
        let ext_root = data_dir.join("ext-runtime");
        if ext_root.is_dir() && !crate::extension_runtime::paths::is_reparse_point(&ext_root) {
            for sub in ["dropbox", "bridge-discovery"] {
                let sub_dir = ext_root.join(sub);
                if sub_dir.is_dir() && !crate::extension_runtime::paths::is_reparse_point(&sub_dir)
                {
                    let _ = fs::remove_dir_all(&sub_dir);
                }
            }
        }

        let manifest_path = data_dir.join(INSTALLED_CADENCE_HOOKS_FILE);
        if summary.failed_ilinit_paths.is_empty()
            && summary.failed_capture_autoload_paths.is_empty()
        {
            let _ = fs::remove_file(manifest_path);
        } else {
            let remaining = InstalledCadenceHooksManifest {
                ilinit_paths: summary.failed_ilinit_paths.clone(),
                capture_autoload_paths: summary.failed_capture_autoload_paths.clone(),
            };
            if let Ok(payload) = serde_json::to_string_pretty(&remaining) {
                let _ = write_file_atomically_with_backup(&manifest_path, payload.as_bytes(), None);
            }
        }
    }

    summary
}

/// 卸载清理入口：仅移除归属于当前副本的 Cadence 启动钩子（allegro.ilinit 中的 BoomFlow 加载语句、
/// OrCAD Capture capAutoLoad 下的 boomflow_autoload.tcl），保留已被其他副本接管的钩子与第三方
/// SKILL 配置，清理失败时保留清单记录以便重试。
pub fn run_uninstall_cleanup(install_dir: Option<&Path>) -> UninstallCleanupSummary {
    // 1) 若存在因异常退出遗留的 Allegro UI Guard 快照，先尝试恢复注册表与 ini/geo
    lcsc::allegro_builder::recover_pending_allegro_ui_state();

    let fallback_install_dir = install_dir
        .map(Path::to_path_buf)
        .or_else(portable::portable_root)
        .or_else(portable::current_exe_dir);
    let effective_install_dir = fallback_install_dir.as_deref();
    let app_data_dir = resolve_cleanup_app_data_dir(effective_install_dir);
    let mut ilinit_candidates = Vec::new();
    let mut capture_autoload_files = Vec::new();
    let mut discovery_paths = Vec::new();

    // 2) 读取安装期记录的精确钩子清单（覆盖所有自定义路径）
    if let Some(ref data_dir) = app_data_dir {
        let manifest_path = data_dir.join(INSTALLED_CADENCE_HOOKS_FILE);
        if let Ok(raw) = fs::read_to_string(&manifest_path) {
            if let Ok(manifest) = serde_json::from_str::<InstalledCadenceHooksManifest>(&raw) {
                ilinit_candidates.extend(manifest.ilinit_paths);
                capture_autoload_files.extend(manifest.capture_autoload_paths);
            }
        }

        // 3) 读取 settings.json 中的用户自定义 Cadence 路径（兼容旧版未生成清单的情况）
        let settings_path = data_dir.join("settings.json");
        if let Ok(raw) = fs::read_to_string(&settings_path) {
            if let Ok(saved) = serde_json::from_str::<SettingsState>(&raw) {
                for p in [&saved.cadence_root, &saved.allegro_exe, &saved.capture_exe] {
                    if !p.trim().is_empty() {
                        discovery_paths.push(p.clone());
                    }
                }
                ilinit_candidates.extend(collect_allegro_ilinit_candidates(&saved.allegro_exe));
                for dir in collect_capture_autoload_candidates(&saved.capture_exe) {
                    capture_autoload_files
                        .push(normalize_path(PathBuf::from(dir).join("boomflow_autoload.tcl")));
                }
            }
        }
    }

    // 4) 环境变量、常见路径与 Windows 注册表全版本 Cadence 扫描
    let env_snap = AllegroEnvSnapshot::from_system();
    ilinit_candidates.extend(collect_user_pcbenv_ilinit_candidates(&[], &env_snap));
    ilinit_candidates.extend(collect_site_ilinit_candidates(&[], &env_snap));
    for env_key in ["ALLEGRO_PCBENV", "HOME", "CDSROOT", "CDSHOME"] {
        let val = read_env_or_registry(env_key);
        if !val.trim().is_empty() {
            add_pcbenv_ilinit_candidates(&val, &mut ilinit_candidates);
            discovery_paths.push(val);
        }
    }
    add_pcbenv_ilinit_candidates(&user_home_dir(), &mut ilinit_candidates);
    for drive in system::existing_fixed_drive_letters() {
        ilinit_candidates.push(format!(r"{}:\SPB_Data\pcbenv\allegro.ilinit", drive));
        ilinit_candidates.push(format!(r"{}:\Cadence\SPB_Data\pcbenv\allegro.ilinit", drive));
    }

    for root in system::collect_common_cadence_roots() {
        add_pcbenv_ilinit_candidates(&root, &mut ilinit_candidates);
        add_ilinit_candidates_from_root(&root, &mut ilinit_candidates);
        discovery_paths.push(root);
    }
    for root in system::query_cadence_install_roots() {
        add_pcbenv_ilinit_candidates(&root, &mut ilinit_candidates);
        add_ilinit_candidates_from_root(&root, &mut ilinit_candidates);
        discovery_paths.push(root);
    }

    let installations = system::discover_cadence_installations_from_paths(&discovery_paths);
    for installation in &installations {
        ilinit_candidates.extend(collect_installation_allegro_ilinit_candidates(installation));
        for dir in collect_installation_capture_autoload_candidates(installation) {
            capture_autoload_files
                .push(normalize_path(PathBuf::from(dir).join("boomflow_autoload.tcl")));
        }
    }
    for dir in collect_capture_autoload_candidates("") {
        capture_autoload_files
            .push(normalize_path(PathBuf::from(dir).join("boomflow_autoload.tcl")));
    }

    let temp_dir = env::temp_dir();
    let public_temp_dir = crate::util::public_temp_dir();
    let public_bridge_dir = PathBuf::from(r"C:\Users\Public\boomflow_bridge");

    run_uninstall_cleanup_with_candidates(
        &ilinit_candidates,
        &capture_autoload_files,
        app_data_dir.as_deref(),
        &temp_dir,
        Some(public_temp_dir.as_path()),
        Some(public_bridge_dir.as_path()),
        effective_install_dir,
    )
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::{
        fs,
        time::{SystemTime, UNIX_EPOCH},
    };

    fn unique_temp_dir(name: &str) -> PathBuf {
        let stamp = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap_or_default()
            .as_nanos();
        env::temp_dir().join(format!("boomflow-{name}-{stamp}"))
    }

    #[test]
    fn allegro_config_check_accepts_pcbenv_when_install_ilinit_exists() {
        let root = unique_temp_dir("allegro-config-check");
        let spb_root = root.join("SPB_17.2");
        let pcbenv_ilinit = root
            .join("SPB_Data")
            .join("pcbenv")
            .join("allegro.ilinit");
        let install_ilinit = spb_root
            .join("share")
            .join("pcb")
            .join("etc")
            .join("allegro.ilinit");
        let boomflow_main = root
            .join("resources")
            .join("Cadence")
            .join("allegro")
            .join("boomflow_bridge.il");
        let allegro_exe = spb_root.join("tools").join("bin").join("allegro.exe");

        fs::create_dir_all(pcbenv_ilinit.parent().unwrap()).unwrap();
        fs::create_dir_all(install_ilinit.parent().unwrap()).unwrap();
        fs::write(&install_ilinit, "; Cadence default startup\n").unwrap();
        fs::write(&pcbenv_ilinit, build_boomflow_load_line(&normalize_path(&boomflow_main)))
            .unwrap();

        let (ok, message) = check_allegro_bridge_configured_with(
            &normalize_path(&allegro_exe),
            &normalize_path(&boomflow_main),
            &AllegroEnvSnapshot::default(),
        );

        let _ = fs::remove_dir_all(&root);

        assert!(ok, "{message}");
        assert!(message.contains("SPB_Data"));
    }

    #[test]
    fn uninstall_cleanup_preserves_third_party_ilinit_and_cleans_all_boomflow_artifacts() {
        let root = unique_temp_dir("uninstall-cleanup");
        let app_data = root.join("appdata");
        let temp_dir = root.join("temp");
        let public_temp_dir = root.join("public_temp");
        let public_dir = root.join("public_bridge");
        let install_dir = root.join("install");
        let pcbenv_shared = root.join("pcbenv_shared");
        let pcbenv_only = root.join("pcbenv_only");
        let pcbenv_other = root.join("pcbenv_other");
        let cap_autoload = root.join("capAutoLoad");

        for dir in [
            &app_data,
            &temp_dir,
            &public_temp_dir,
            &public_dir,
            &install_dir.join("Cadence").join("capture"),
            &pcbenv_shared,
            &pcbenv_only,
            &pcbenv_other,
            &cap_autoload,
        ] {
            fs::create_dir_all(dir).unwrap();
        }

        // 1) Shared allegro.ilinit with third-party SKILL + BoomFlow owned by install_dir (CRLF)
        let owned_il = normalize_path(
            install_dir
                .join("Cadence")
                .join("allegro")
                .join("boomflow_bridge.il"),
        );
        let owned_tcl = normalize_path(
            install_dir
                .join("Cadence")
                .join("capture")
                .join("capture_bridge.tcl"),
        );
        let shared_ilinit = pcbenv_shared.join("allegro.ilinit");
        fs::write(
            &shared_ilinit,
            format!(
                "; company skill\r\nload(\"D:/Tools/third_party.il\")\r\n{}\r\n",
                build_boomflow_load_line(&owned_il)
            ),
        )
        .unwrap();

        // 2) BoomFlow-only allegro.ilinit (should be deleted cleanly)
        let only_ilinit = pcbenv_only.join("allegro.ilinit");
        fs::write(
            &only_ilinit,
            format!("{}\n", build_boomflow_load_line(&owned_il)),
        )
        .unwrap();

        // 3) Unrelated allegro.ilinit (must remain untouched)
        let other_ilinit = pcbenv_other.join("allegro.ilinit");
        fs::write(&other_ilinit, "load(\"D:/Other/custom.il\")\n").unwrap();

        // 4) Capture autoload script + unrelated tcl script
        let bf_tcl = cap_autoload.join("boomflow_autoload.tcl");
        fs::write(&bf_tcl, build_capture_autoload_script(&owned_tcl)).unwrap();
        let other_tcl = cap_autoload.join("other_plugin.tcl");
        fs::write(&other_tcl, "puts \"keep me\"\n").unwrap();

        // 5) Runtime temp dirs, lock file, manifest, and unrelated temp file
        fs::create_dir_all(temp_dir.join("boomflow_bridge")).unwrap();
        fs::create_dir_all(temp_dir.join("boomflow_capture_bridge")).unwrap();
        fs::create_dir_all(temp_dir.join("boomflow_bfh_worker_abc")).unwrap();
        fs::create_dir_all(temp_dir.join("boomflow_lcsc_job_123")).unwrap();
        fs::write(temp_dir.join("unrelated.txt"), "keep").unwrap();
        fs::write(public_temp_dir.join("job.il"), "tmp").unwrap();
        fs::write(public_dir.join("silk.bmp"), "tmp").unwrap();
        let olblck = install_dir
            .join("Cadence")
            .join("capture")
            .join("OFF-PAGE.OLBlck");
        fs::write(&olblck, "lock").unwrap();
        let manifest = app_data.join(INSTALLED_CADENCE_HOOKS_FILE);
        fs::write(&manifest, "{}").unwrap();

        let summary = run_uninstall_cleanup_with_candidates(
            &[
                normalize_path(&shared_ilinit),
                normalize_path(&only_ilinit),
                normalize_path(&other_ilinit),
            ],
            &[normalize_path(&bf_tcl), normalize_path(&other_tcl)],
            Some(&app_data),
            &temp_dir,
            Some(&public_temp_dir),
            Some(&public_dir),
            Some(&install_dir),
        );

        assert_eq!(summary.cleaned_ilinit_files, 2);
        assert_eq!(summary.removed_capture_autoload_files, 1);
        assert_eq!(summary.removed_temp_entries, 7);

        // Third-party line and CRLF preserved
        let shared_after = fs::read_to_string(&shared_ilinit).unwrap();
        assert_eq!(
            shared_after,
            "; company skill\r\nload(\"D:/Tools/third_party.il\")\r\n"
        );
        assert!(!only_ilinit.exists());
        assert_eq!(
            fs::read_to_string(&other_ilinit).unwrap(),
            "load(\"D:/Other/custom.il\")\n"
        );
        assert!(!bf_tcl.exists());
        assert!(other_tcl.is_file());
        assert!(!temp_dir.join("boomflow_bridge").exists());
        assert!(!temp_dir.join("boomflow_capture_bridge").exists());
        assert!(!temp_dir.join("boomflow_bfh_worker_abc").exists());
        assert!(!temp_dir.join("boomflow_lcsc_job_123").exists());
        assert!(temp_dir.join("unrelated.txt").is_file());
        assert!(!public_temp_dir.exists());
        assert!(!public_dir.exists());
        assert!(!olblck.exists());
        assert!(!manifest.exists());

        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn cleanup_prefers_portable_data_dir_when_install_dir_has_portable_marker() {
        let root = unique_temp_dir("portable-cleanup-dir");
        fs::create_dir_all(&root).unwrap();
        fs::write(root.join(".portable"), "portable").unwrap();

        let resolved = resolve_cleanup_app_data_dir(Some(&root));
        assert_eq!(resolved, Some(root.join("data")));

        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn install_targets_share_pcb_etc_first_and_deduplicates_old_user_pcbenv() {
        let root = unique_temp_dir("etc-first-ilinit");
        let spb_root = root.join("Cadence").join("SPB_17.4");
        let share_etc_ilinit = spb_root.join("share").join("pcb").join("etc").join("allegro.ilinit");
        let user_home = root.join("Users").join("张三");
        let user_ilinit = user_home.join("pcbenv").join("allegro.ilinit");
        let boomflow_main = normalize_path(root.join("BoomFlow").join("Cadence").join("allegro").join("boomflow_bridge.il"));
        let allegro_exe = spb_root.join("tools").join("bin").join("allegro.exe");

        fs::create_dir_all(share_etc_ilinit.parent().unwrap()).unwrap();
        fs::create_dir_all(user_ilinit.parent().unwrap()).unwrap();
        // Existing user pcbenv has both a third-party SKILL and an older BoomFlow load line
        fs::write(
            &user_ilinit,
            "load(\"D:/ThirdParty/util.il\")\r\nload(\"C:/OldBoomFlow/Cadence/allegro/boomflow_bridge.il\")\r\n",
        )
        .unwrap();

        let env_snap = AllegroEnvSnapshot {
            home: normalize_path(&user_home),
            ..Default::default()
        };

        let (written, warnings) = install_allegro_ilinit_hooks_with(
            &[normalize_path(&spb_root)],
            &boomflow_main,
            &env_snap,
            |_| {},
        );
        assert!(warnings.is_empty(), "unexpected warnings: {:?}", warnings);
        assert_eq!(
            written,
            vec![
                normalize_path(&share_etc_ilinit),
                normalize_path(&user_ilinit)
            ]
        );
        assert!(ilinit_file_contains_boomflow_load(&share_etc_ilinit));

        // Active user pcbenv preserved third-party SKILL untouched and updated old BoomFlow path in-place
        let user_after = fs::read_to_string(&user_ilinit).unwrap();
        assert_eq!(
            user_after,
            format!(
                "load(\"D:/ThirdParty/util.il\")\r\n{}\r\n",
                build_boomflow_load_line(&boomflow_main)
            )
        );

        // Diagnose accepts share/pcb/etc/allegro.ilinit even when HOME is empty or different
        let (ok, msg) = check_allegro_bridge_configured_with(
            &normalize_path(&allegro_exe),
            &boomflow_main,
            &AllegroEnvSnapshot::default(),
        );
        assert!(ok, "{msg}");
        assert!(msg.to_lowercase().contains(r"share\pcb\etc\allegro.ilinit"));

        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn install_falls_back_to_user_pcbenv_when_share_pcb_etc_is_readonly() {
        let root = unique_temp_dir("etc-readonly-fallback");
        let spb_root = root.join("ProgramFiles").join("SPB_17.4");
        let share_etc_ilinit = spb_root.join("share").join("pcb").join("etc").join("allegro.ilinit");
        let user_home = root.join("SPB_Data");
        let user_ilinit = user_home.join("pcbenv").join("allegro.ilinit");
        let boomflow_main = normalize_path(root.join("BoomFlow").join("Cadence").join("allegro").join("boomflow_bridge.il"));

        fs::create_dir_all(share_etc_ilinit.parent().unwrap()).unwrap();
        fs::write(&share_etc_ilinit, "; locked install dir\n").unwrap();
        let mut perms = fs::metadata(&share_etc_ilinit).unwrap().permissions();
        perms.set_readonly(true);
        fs::set_permissions(&share_etc_ilinit, perms).unwrap();

        let env_snap = AllegroEnvSnapshot {
            home: normalize_path(&user_home),
            ..Default::default()
        };

        let (written, warnings) = install_allegro_ilinit_hooks_with(
            &[normalize_path(&spb_root)],
            &boomflow_main,
            &env_snap,
            |_| {},
        );
        let mut rw = fs::metadata(&share_etc_ilinit).unwrap().permissions();
        rw.set_readonly(false);
        fs::set_permissions(&share_etc_ilinit, rw).unwrap();

        assert!(warnings.is_empty(), "fallback should avoid warnings: {:?}", warnings);
        assert_eq!(written, vec![normalize_path(&user_ilinit)]);
        assert!(ilinit_file_contains_boomflow_load(&user_ilinit));

        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn diagnose_rejects_bogus_share_pcb_text_and_commented_load() {
        let root = unique_temp_dir("reject-bogus-ilinit");
        let spb_root = root.join("SPB_17.4");
        let allegro_exe = spb_root.join("tools").join("bin").join("allegro.exe");
        let bogus_text = spb_root
            .join("share")
            .join("pcb")
            .join("text")
            .join("allegro.ilinit");
        let real_pcbenv = root
            .join("UserHome")
            .join("pcbenv")
            .join("allegro.ilinit");
        let boomflow_main = root.join("Cadence").join("allegro").join("boomflow_bridge.il");

        fs::create_dir_all(bogus_text.parent().unwrap()).unwrap();
        fs::write(
            &bogus_text,
            build_boomflow_load_line(&normalize_path(&boomflow_main)),
        )
        .unwrap();

        let env_snap = AllegroEnvSnapshot {
            home: normalize_path(root.join("UserHome")),
            ..Default::default()
        };

        // Even though bogus share/pcb/text/allegro.ilinit has BoomFlow, diagnose MUST report false
        let (ok_bogus, _) = check_allegro_bridge_configured_with(
            &normalize_path(&allegro_exe),
            &normalize_path(&boomflow_main),
            &env_snap,
        );
        assert!(!ok_bogus);

        // Commented-out load line in real pcbenv MUST also report false
        fs::create_dir_all(real_pcbenv.parent().unwrap()).unwrap();
        fs::write(
            &real_pcbenv,
            format!("; {}\n", build_boomflow_load_line(&normalize_path(&boomflow_main))),
        )
        .unwrap();
        let (ok_commented, _) = check_allegro_bridge_configured_with(
            &normalize_path(&allegro_exe),
            &normalize_path(&boomflow_main),
            &env_snap,
        );
        assert!(!ok_commented);

        // Upserting into real pcbenv creates active line and diagnose turns green
        let (status, written) =
            upsert_boomflow_ilinit(&normalize_path(&real_pcbenv), &normalize_path(&boomflow_main))
                .unwrap();
        assert_eq!(status, "updated");
        assert!(written.eq_ignore_ascii_case(&normalize_path(&real_pcbenv)));
        let (ok_real, msg) = check_allegro_bridge_configured_with(
            &normalize_path(&allegro_exe),
            &normalize_path(&boomflow_main),
            &env_snap,
        );
        assert!(ok_real, "{msg}");

        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn upsert_and_diagnose_preserve_gbk_chinese_comments_and_strip_utf8_bom() {
        let root = unique_temp_dir("gbk-and-bom-ilinit");
        fs::create_dir_all(&root).unwrap();
        let boomflow_main = normalize_path(root.join("Cadence").join("allegro").join("boomflow_bridge.il"));

        // 1) GBK file with Chinese comment "; 走线" (0xD7 0xDF 0xCF 0xDF)
        let gbk_ilinit = root.join("gbk_allegro.ilinit");
        let mut gbk_bytes = b"; ".to_vec();
        gbk_bytes.extend_from_slice(&[0xD7, 0xDF, 0xCF, 0xDF, b'\r', b'\n']);
        gbk_bytes.extend_from_slice(b"load(\"D:/Other/tool.il\")\r\n");
        fs::write(&gbk_ilinit, &gbk_bytes).unwrap();

        let (status, _) = upsert_boomflow_ilinit(&normalize_path(&gbk_ilinit), &boomflow_main)
            .expect("GBK ilinit must succeed without UTF-8 error");
        assert_eq!(status, "appended");
        let raw_after = fs::read(&gbk_ilinit).unwrap();
        assert!(raw_after.windows(4).any(|w| w == [0xD7, 0xDF, 0xCF, 0xDF]));
        let (decoded, _, had_bom) = read_ilinit_file(&gbk_ilinit).unwrap();
        assert!(!had_bom);
        assert!(decoded.contains("load(\"D:/Other/tool.il\")"));
        assert!(decoded.contains("boomflow_bridge.il"));

        // 2) UTF-8 with BOM must have BOM stripped so SPB 16.6/17.2 SKILL parses line 1 cleanly
        let bom_ilinit = root.join("bom_allegro.ilinit");
        let mut bom_bytes = vec![0xEF, 0xBB, 0xBF];
        bom_bytes.extend_from_slice(build_boomflow_load_line(&boomflow_main).as_bytes());
        bom_bytes.push(b'\n');
        fs::write(&bom_ilinit, &bom_bytes).unwrap();

        let (bom_status, _) =
            upsert_boomflow_ilinit(&normalize_path(&bom_ilinit), &boomflow_main).unwrap();
        assert_eq!(bom_status, "updated");
        let bom_after = fs::read(&bom_ilinit).unwrap();
        assert!(!bom_after.starts_with(&[0xEF, 0xBB, 0xBF]));

        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn env_sanitization_strips_quotes_and_trailing_semicolons() {
        let snap_pcbenv = AllegroEnvSnapshot {
            allegro_pcbenv: " \"D:\\SPB_Data\\pcbenv\"; ".to_string(),
            home: r"C:\Other".to_string(),
            ..Default::default()
        };
        assert_eq!(
            resolve_active_user_ilinit_path(&snap_pcbenv),
            r"D:\SPB_Data\pcbenv\allegro.ilinit"
        );

        let snap_home = AllegroEnvSnapshot {
            home: "  \"E:/Cadence Home/\" ; ".to_string(),
            ..Default::default()
        };
        assert_eq!(
            resolve_active_user_ilinit_path(&snap_home),
            r"E:\Cadence Home\pcbenv\allegro.ilinit"
        );
    }

    #[test]
    fn ilinit_handles_utf16le_bom_empty_no_newline_duplicates_and_readonly() {
        let root = unique_temp_dir("ilinit-extreme-cases");
        fs::create_dir_all(&root).unwrap();
        let boomflow_main = normalize_path(root.join("Cadence").join("allegro").join("boomflow_bridge.il"));

        // 1) UTF-16 LE BOM (Notepad-saved allegro.ilinit) -> normalized to BOM-free UTF-8 preserving user lines
        let utf16_path = root.join("utf16_allegro.ilinit");
        let utf16_text = "; 第三方脚本\r\nload(\"D:/ThirdParty/util.il\")\r\n";
        let mut utf16_bytes = vec![0xFFu8, 0xFEu8];
        for unit in utf16_text.encode_utf16() {
            utf16_bytes.extend_from_slice(&unit.to_le_bytes());
        }
        fs::write(&utf16_path, &utf16_bytes).unwrap();
        let (status, _) = upsert_boomflow_ilinit(&normalize_path(&utf16_path), &boomflow_main).unwrap();
        assert_eq!(status, "appended");
        let after_bytes = fs::read(&utf16_path).unwrap();
        assert!(!after_bytes.starts_with(&[0xFF, 0xFE]));
        let after_str = String::from_utf8(after_bytes).expect("normalized to valid UTF-8");
        assert!(after_str.contains("load(\"D:/ThirdParty/util.il\")"));
        assert!(after_str.contains("boomflow_bridge.il"));

        // 2) 0-byte empty file
        let empty_path = root.join("empty_allegro.ilinit");
        fs::write(&empty_path, b"").unwrap();
        let (st_empty, _) = upsert_boomflow_ilinit(&normalize_path(&empty_path), &boomflow_main).unwrap();
        assert_eq!(st_empty, "appended");
        let (st_empty_again, _) = upsert_boomflow_ilinit(&normalize_path(&empty_path), &boomflow_main).unwrap();
        assert_eq!(st_empty_again, "already_configured");

        // 3) No trailing newline + duplicate/outdated/commented BoomFlow lines -> deduplicated cleanly
        let messy_path = root.join("messy_allegro.ilinit");
        fs::write(
            &messy_path,
            "; load(\"C:/Old1/boomflow_bridge.il\")\nload(\"C:/Old2/boomflow_bridge.il\")\nload(\"D:/KeepMe/a.il\")",
        )
        .unwrap();
        let (st_messy, _) = upsert_boomflow_ilinit(&normalize_path(&messy_path), &boomflow_main).unwrap();
        assert_eq!(st_messy, "updated");
        let messy_text = fs::read_to_string(&messy_path).unwrap();
        let lines: Vec<&str> = messy_text.lines().collect();
        assert_eq!(lines.len(), 2, "expected keep-me + single boomflow line, got: {:?}", lines);
        assert_eq!(lines[0], "load(\"D:/KeepMe/a.il\")");
        assert!(lines[1].contains("boomflow_bridge.il"));

        // 4) Read-only file returns structured ILINIT_WRITE_FAILED error (no panic)
        let ro_path = root.join("ro_allegro.ilinit");
        fs::write(&ro_path, "load(\"D:/Other/x.il\")\n").unwrap();
        let mut perms = fs::metadata(&ro_path).unwrap().permissions();
        perms.set_readonly(true);
        fs::set_permissions(&ro_path, perms).unwrap();
        let ro_err = upsert_boomflow_ilinit(&normalize_path(&ro_path), &boomflow_main)
            .expect_err("read-only ilinit must return structured write error");
        assert_eq!(ro_err.code, "ILINIT_WRITE_FAILED");
        let mut rw_perms = fs::metadata(&ro_path).unwrap().permissions();
        rw_perms.set_readonly(false);
        fs::set_permissions(&ro_path, rw_perms).unwrap();

        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn p1_3_skill_parser_preserves_same_line_third_party_similar_names_parens_and_spaces() {
        let root = unique_temp_dir("p1-3-skill-parser");
        fs::create_dir_all(&root).unwrap();
        let paren_main = normalize_path(
            root.join("Program Files (x86)")
                .join("BoomFlow")
                .join("Cadence")
                .join("allegro")
                .join("boomflow_bridge.il"),
        );
        let ilinit = root.join("allegro.ilinit");
        let spb_exe = normalize_path(root.join("SPB_17.4").join("tools").join("bin").join("allegro.exe"));
        let env_snap = AllegroEnvSnapshot {
            allegro_pcbenv: normalize_path(&root),
            ..Default::default()
        };

        // Same line with third-party load + old boomflow, plus similarly named myboomflow_bridge.il
        fs::write(
            &ilinit,
            "load(\"D:/lib1.il\") load(\"C:/Old/Cadence/allegro/boomflow_bridge.il\")\nload(\"D:/myboomflow_bridge.il\")\nload(\"D:/lib2.il\")\n",
        )
        .unwrap();

        // First upsert -> preserves lib1.il, myboomflow_bridge.il, lib2.il, and creates backup
        let (st1, _) = upsert_boomflow_ilinit(&normalize_path(&ilinit), &paren_main).unwrap();
        assert_eq!(st1, "updated");
        assert!(root.join("allegro.ilinit.boomflow.bak").is_file());

        // Second upsert with Program Files (x86) must be idempotent (already_configured, no duplicate!)
        let (st2, _) = upsert_boomflow_ilinit(&normalize_path(&ilinit), &paren_main).unwrap();
        assert_eq!(st2, "already_configured");

        let content = fs::read_to_string(&ilinit).unwrap();
        assert!(content.contains("load(\"D:/lib1.il\")"), "lib1.il lost: {content}");
        assert!(
            content.contains("load(\"D:/myboomflow_bridge.il\")"),
            "myboomflow_bridge.il must not be deleted: {content}"
        );
        assert!(content.contains("load(\"D:/lib2.il\")"));
        assert_eq!(
            content.matches("boomflow_bridge.il").count(),
            2, // 1 for myboomflow_bridge.il + 1 for real boomflow_bridge.il
            "expected no duplicate boomflow load line: {content}"
        );

        // Diagnose with Program Files (x86) succeeds
        let (ok, msg) = check_allegro_bridge_configured_with(&spb_exe, &paren_main, &env_snap);
        assert!(ok, "diagnose should pass for (x86) path: {msg}");

        // Diagnose MUST NOT confuse "BoomFlow" with "Boom Flow" (spaces inside quotes preserved!)
        let spaced_main = paren_main.replace("BoomFlow", "Boom Flow");
        let (ok_spaced, msg_spaced) =
            check_allegro_bridge_configured_with(&spb_exe, &spaced_main, &env_snap);
        assert!(
            !ok_spaced,
            "BoomFlow and Boom Flow must NOT compare equal: {msg_spaced}"
        );

        // Uninstall with owning Program Files (x86)\BoomFlow removes ONLY the BoomFlow load
        let owner_dir = root.join("Program Files (x86)").join("BoomFlow");
        let outcome = remove_boomflow_from_ilinit_for_owner(&ilinit, Some(&owner_dir));
        assert_eq!(outcome, HookRemovalOutcome::Removed);
        let after_uninstall = fs::read_to_string(&ilinit).unwrap();
        assert!(after_uninstall.contains("load(\"D:/lib1.il\")"));
        assert!(after_uninstall.contains("load(\"D:/myboomflow_bridge.il\")"));
        assert!(after_uninstall.contains("load(\"D:/lib2.il\")"));
        assert!(!after_uninstall.contains("Program Files (x86)"));

        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn p1_2_uninstall_respects_copy_ownership_shared_temp_and_manifest_on_failure() {
        let root = unique_temp_dir("p1-2-ownership");
        let copy_a = root.join("InstalledA");
        let copy_b = root.join("PortableB");
        let app_data_a = root.join("appdata_a");
        let app_data_b = root.join("appdata_b");
        let temp_dir = root.join("temp");
        let public_dir = root.join("public_bridge");
        let pcbenv = root.join("pcbenv");
        let cap_autoload = root.join("capAutoLoad");

        for dir in [
            &copy_a.join("Cadence").join("capture"),
            &copy_b.join("Cadence").join("capture"),
            &app_data_a,
            &app_data_b,
            &temp_dir.join("boomflow_bridge"),
            &public_dir,
            &pcbenv,
            &cap_autoload,
        ] {
            fs::create_dir_all(dir).unwrap();
        }

        // Hooks currently point to PortableB (B took over from A)
        let ilinit = pcbenv.join("allegro.ilinit");
        let b_il = normalize_path(copy_b.join("Cadence").join("allegro").join("boomflow_bridge.il"));
        let b_tcl = normalize_path(copy_b.join("Cadence").join("capture").join("capture_bridge.tcl"));
        fs::write(&ilinit, format!("{}\n", build_boomflow_load_line(&b_il))).unwrap();
        let bf_tcl = cap_autoload.join("boomflow_autoload.tcl");
        fs::write(&bf_tcl, build_capture_autoload_script(&b_tcl)).unwrap();
        fs::write(public_dir.join("active.bmp"), "b").unwrap();

        // Cleaning Copy A MUST skip Copy B's hooks and preserve shared temp/public dirs
        let sum_a = run_uninstall_cleanup_with_candidates(
            &[normalize_path(&ilinit)],
            &[normalize_path(&bf_tcl)],
            Some(&app_data_a),
            &temp_dir,
            None,
            Some(&public_dir),
            Some(&copy_a),
        );
        assert!(!sum_a.has_failures());
        assert_eq!(sum_a.cleaned_ilinit_files, 0);
        assert_eq!(sum_a.removed_capture_autoload_files, 0);
        assert_eq!(sum_a.skipped_foreign_ilinit_files, 1);
        assert_eq!(sum_a.skipped_foreign_capture_autoload_files, 1);
        assert!(ilinit.is_file(), "Copy B ilinit must survive cleaning Copy A");
        assert!(bf_tcl.is_file(), "Copy B capture hook must survive cleaning Copy A");
        assert!(
            temp_dir.join("boomflow_bridge").is_dir(),
            "Shared temp dir must survive while Copy B owns hooks"
        );
        assert!(public_dir.is_dir(), "Shared public dir must survive while Copy B owns hooks");

        // Make ilinit read-only, then try cleaning Copy B -> failure reported and manifest retained!
        let mut perms = fs::metadata(&ilinit).unwrap().permissions();
        perms.set_readonly(true);
        fs::set_permissions(&ilinit, perms).unwrap();
        let manifest_b = app_data_b.join(INSTALLED_CADENCE_HOOKS_FILE);
        fs::write(&manifest_b, "{}").unwrap();

        let sum_b_fail = run_uninstall_cleanup_with_candidates(
            &[normalize_path(&ilinit)],
            &[normalize_path(&bf_tcl)],
            Some(&app_data_b),
            &temp_dir,
            None,
            Some(&public_dir),
            Some(&copy_b),
        );
        assert!(sum_b_fail.has_failures(), "read-only hook removal must report failure");
        assert_eq!(sum_b_fail.failed_ilinit_paths.len(), 1);
        assert!(manifest_b.is_file(), "manifest must be retained on cleanup failure for retry");
        let saved_manifest: InstalledCadenceHooksManifest =
            serde_json::from_str(&fs::read_to_string(&manifest_b).unwrap()).unwrap();
        assert_eq!(saved_manifest.ilinit_paths.len(), 1);

        // Clear read-only and retry Copy B -> cleans completely and removes manifest
        let mut rw = fs::metadata(&ilinit).unwrap().permissions();
        rw.set_readonly(false);
        fs::set_permissions(&ilinit, rw).unwrap();

        let sum_b_ok = run_uninstall_cleanup_with_candidates(
            &[normalize_path(&ilinit)],
            &[normalize_path(&bf_tcl)],
            Some(&app_data_b),
            &temp_dir,
            None,
            Some(&public_dir),
            Some(&copy_b),
        );
        assert!(!sum_b_ok.has_failures());
        assert!(!ilinit.exists());
        assert!(!bf_tcl.exists());
        assert!(!manifest_b.exists());

        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn p1_1_and_p1_5_install_matrix_and_active_version_diagnosis_isolation() {
        let root = unique_temp_dir("p1-1-5-matrix");
        let resources = root.join("BoomFlow").join("Cadence");
        let main_il = resources.join("allegro").join("boomflow_bridge.il");
        let cap_tcl = resources.join("capture").join("capture_bridge.tcl");
        let go_srv = resources.join("boomflow_bridge_server.exe");
        let user_home = root.join("UserHome");

        fs::create_dir_all(main_il.parent().unwrap()).unwrap();
        fs::create_dir_all(cap_tcl.parent().unwrap()).unwrap();
        fs::create_dir_all(&user_home).unwrap();
        fs::write(&main_il, "; main").unwrap();
        fs::write(&cap_tcl, "# capture").unwrap();
        fs::write(&go_srv, b"MZ").unwrap();

        let env_snap = AllegroEnvSnapshot {
            home: normalize_path(&user_home),
            ..Default::default()
        };

        let empty_env = CadenceEnvStatus {
            detected: false,
            version: String::new(),
            root: String::new(),
            allegro_exe: String::new(),
            capture_exe: String::new(),
            has_olb_tcl: false,
            has_allegro: false,
            has_capture: false,
            active_root: String::new(),
            system_default_root: String::new(),
            installations: Vec::new(),
        };

        // 1) No CAD target at all -> Err, zero files written in user_home!
        let err_none = execute_install_plan(
            &normalize_path(&main_il),
            &normalize_path(&cap_tcl),
            &normalize_path(&go_srv),
            &[],
            &empty_env,
            &env_snap,
            |_| {},
        )
        .err()
        .expect("must fail when no Cadence target exists");
        assert_eq!(err_none.code, "BRIDGE_INSTALL_TARGET_NOT_FOUND");
        assert!(!user_home.join("pcbenv").exists(), "must not create user pcbenv with no Allegro");

        // Empty allegro_exe / capture_exe diagnosis must also return false
        let (al_ok, _) = check_allegro_bridge_configured_with("", &normalize_path(&main_il), &env_snap);
        assert!(!al_ok);
        let (cap_ok, _) = check_capture_bridge_configured("", &normalize_path(&cap_tcl));
        assert!(!cap_ok);

        // 2) Only Allegro installed, missing capture_bridge.tcl -> succeeds without writing Capture dir!
        let spb174 = root.join("SPB_17.4");
        let al174 = spb174.join("tools").join("bin").join("allegro.exe");
        fs::create_dir_all(al174.parent().unwrap()).unwrap();
        fs::write(&al174, b"").unwrap();
        let inst_al_only = CadenceInstallation {
            version: "SPB_17.4".to_string(),
            root: normalize_path(&spb174),
            allegro_exe: Some(normalize_path(&al174)),
            capture_exe: None,
            has_allegro: true,
            has_capture: false,
            has_olb_tcl: false,
            is_system_default: false,
            is_active: true,
        };
        let env_al_only = CadenceEnvStatus {
            detected: true,
            version: "SPB_17.4".to_string(),
            root: normalize_path(&spb174),
            allegro_exe: normalize_path(&al174),
            capture_exe: String::new(),
            has_olb_tcl: false,
            has_allegro: true,
            has_capture: false,
            active_root: normalize_path(&spb174),
            system_default_root: String::new(),
            installations: vec![inst_al_only.clone()],
        };
        let missing_tcl = root.join("missing_capture.tcl");
        let out_al = execute_install_plan(
            &normalize_path(&main_il),
            &normalize_path(&missing_tcl),
            &normalize_path(&go_srv),
            &[inst_al_only.clone()],
            &env_al_only,
            &env_snap,
            |_| {},
        )
        .expect("Allegro-only install must not be blocked by missing Capture script");
        assert_eq!(out_al.result.ilinit_paths.len(), 2);
        assert!(out_al.result.capture_autoload_paths.is_empty());
        assert!(!spb174.join("tools").join("capture").exists());

        // 3) Missing Go bridge server binary -> fails with BRIDGE_SERVER_MISSING
        let missing_srv = root.join("missing_server.exe");
        let err_srv = execute_install_plan(
            &normalize_path(&main_il),
            &normalize_path(&cap_tcl),
            &normalize_path(&missing_srv),
            &[inst_al_only],
            &env_al_only,
            &env_snap,
            |_| {},
        )
        .err()
        .expect("missing Go bridge server must fail");
        assert_eq!(err_srv.code, "BRIDGE_SERVER_MISSING");

        // 4) Only Capture installed & tclscripts blocked by file -> fails cleanly (no false Allegro write!)
        let spb221 = root.join("SPB_22.1");
        let cap221 = spb221.join("tools").join("capture").join("capture.exe");
        fs::create_dir_all(cap221.parent().unwrap()).unwrap();
        fs::write(&cap221, b"").unwrap();
        fs::write(spb221.join("tools").join("capture").join("tclscripts"), "blocker").unwrap();
        let inst_cap_blocked = CadenceInstallation {
            version: "SPB_22.1".to_string(),
            root: normalize_path(&spb221),
            allegro_exe: None,
            capture_exe: Some(normalize_path(&cap221)),
            has_allegro: false,
            has_capture: true,
            has_olb_tcl: false,
            is_system_default: false,
            is_active: true,
        };
        let env_cap_blocked = CadenceEnvStatus {
            detected: true,
            version: "SPB_22.1".to_string(),
            root: normalize_path(&spb221),
            allegro_exe: String::new(),
            capture_exe: normalize_path(&cap221),
            has_olb_tcl: false,
            has_allegro: false,
            has_capture: true,
            active_root: normalize_path(&spb221),
            system_default_root: String::new(),
            installations: vec![inst_cap_blocked.clone()],
        };
        let cap_only_home = root.join("UserHomeCapOnly");
        fs::create_dir_all(&cap_only_home).unwrap();
        let cap_only_env_snap = AllegroEnvSnapshot {
            home: normalize_path(&cap_only_home),
            ..Default::default()
        };
        let err_cap = execute_install_plan(
            &normalize_path(&main_il),
            &normalize_path(&cap_tcl),
            &normalize_path(&go_srv),
            &[inst_cap_blocked],
            &env_cap_blocked,
            &cap_only_env_snap,
            |_| {},
        )
        .err()
        .expect("Capture-only failure must fail instead of falling back to user Allegro hook");
        assert_eq!(err_cap.code, "BRIDGE_INSTALL_TARGET_NOT_FOUND");
        assert!(!cap_only_home.join("pcbenv").exists());

        // 5) P1-5: 17.4 Capture has NO hook while 24.1 Capture HAS hook -> 17.4 diagnosis MUST be false!
        let cap174 = spb174.join("tools").join("capture").join("capture.exe");
        let spb241 = root.join("SPB_24.1");
        let cap241 = spb241.join("tools").join("capture").join("capture.exe");
        let autoload241 = spb241
            .join("tools")
            .join("capture")
            .join("tclscripts")
            .join("capAutoLoad");
        fs::create_dir_all(cap174.parent().unwrap()).unwrap();
        fs::create_dir_all(&autoload241).unwrap();
        fs::write(&cap174, b"").unwrap();
        fs::write(&cap241, b"").unwrap();
        upsert_capture_autoload_script(&normalize_path(&autoload241), &normalize_path(&cap_tcl))
            .unwrap();

        let (ok241, msg241) =
            check_capture_bridge_configured(&normalize_path(&cap241), &normalize_path(&cap_tcl));
        assert!(ok241, "24.1 should be configured: {msg241}");
        let (ok174, msg174) =
            check_capture_bridge_configured(&normalize_path(&cap174), &normalize_path(&cap_tcl));
        assert!(
            !ok174,
            "17.4 MUST NOT borrow 24.1's Capture autoload hook: {msg174}"
        );

        // 6) P2-6 multi-version site fallback does not hide second version failure
        let v1 = root.join("SPB_16.6");
        let v2 = root.join("SPB_23.1");
        let v1_etc = v1.join("share").join("pcb").join("etc").join("allegro.ilinit");
        let v2_etc = v2.join("share").join("pcb").join("etc").join("allegro.ilinit");
        let v2_site = v2
            .join("share")
            .join("local")
            .join("pcb")
            .join("skill")
            .join("allegro.ilinit");
        let blocked_user = root.join("blocked_user_file");
        fs::create_dir_all(v1_etc.parent().unwrap()).unwrap();
        fs::create_dir_all(v2_etc.parent().unwrap()).unwrap();
        fs::create_dir_all(v2_site.parent().unwrap()).unwrap();
        fs::write(&v1_etc, "; ro\n").unwrap();
        fs::write(&v2_etc, "; ro\n").unwrap();
        fs::write(&v2_site, "; ro\n").unwrap();
        fs::write(&blocked_user, "not-a-dir").unwrap();
        for p in [&v1_etc, &v2_etc, &v2_site] {
            let mut perm = fs::metadata(p).unwrap().permissions();
            perm.set_readonly(true);
            fs::set_permissions(p, perm).unwrap();
        }
        let blocked_env = AllegroEnvSnapshot {
            allegro_pcbenv: normalize_path(&blocked_user),
            ..Default::default()
        };
        let (written_multi, warnings_multi) = install_allegro_ilinit_hooks_with(
            &[normalize_path(&v1), normalize_path(&v2)],
            &normalize_path(&main_il),
            &blocked_env,
            |_| {},
        );
        for p in [&v1_etc, &v2_etc, &v2_site] {
            let mut perm = fs::metadata(p).unwrap().permissions();
            perm.set_readonly(false);
            fs::set_permissions(p, perm).unwrap();
        }
        assert_eq!(written_multi.len(), 1, "v1 site skill should succeed");
        assert!(
            !warnings_multi.is_empty(),
            "v2 failure MUST be reported as warning instead of hidden by v1 site success"
        );

        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn p2_7_tcl_autoload_script_escapes_special_chars_and_roundtrips_path() {
        let special = r"C:\Boom$QA\Boom[QA]\Boom}QA\Boom{QA}\With Spaces\capture_bridge.tcl";
        let script = build_capture_autoload_script(special);
        assert!(script.contains(r"\$QA"), "script must escape $: {script}");
        assert!(script.contains(r"\[QA\]"), "script must escape []: {script}");
        assert!(script.contains(r"\}QA"), "script must escape }}: {script}");
        assert!(script.contains(r"\{QA\}"), "script must escape {{}}: {script}");
        assert!(script.contains("file exists $_boomflow_capture_bridge"));
        assert!(script.contains("source $_boomflow_capture_bridge"));

        let extracted = extract_capture_autoload_target_path(&script)
            .expect("must extract target path from escaped script");
        assert_eq!(
            extracted,
            "C:/Boom$QA/Boom[QA]/Boom}QA/Boom{QA}/With Spaces/capture_bridge.tcl"
        );
    }

    #[test]
    fn side_by_side_multi_version_patches_all_roots_and_heals_empty_pcbenv_ilinit() {
        let root = unique_temp_dir("multiver-coexist-empty-ilinit");
        let cadence_dir = root.join("Cadence");
        let spb_older = cadence_dir.join("SPB_17.2");
        let spb_newer = cadence_dir.join("SPB_23.1");
        let spb_data_pcbenv = cadence_dir.join("SPB_Data").join("pcbenv");
        let appdata_dir = root.join("AppDataRoaming");
        let appdata_pcbenv = appdata_dir.join("SPB_Data").join("pcbenv");

        let al_older = spb_older.join("tools").join("bin").join("allegro.exe");
        let cap_older = spb_older.join("tools").join("bin").join("capture.exe");
        let al_newer = spb_newer.join("tools").join("bin").join("allegro.exe");
        let cap_newer = spb_newer.join("tools").join("bin").join("capture.exe");
        let cap_older_autoload = spb_older
            .join("tools")
            .join("capture")
            .join("tclscripts")
            .join("capAutoLoad");
        let cap_newer_autoload = spb_newer
            .join("tools")
            .join("capture")
            .join("tclscripts")
            .join("capAutoLoad");

        let resources = root.join("BoomFlow").join("Cadence");
        let main_il = resources.join("allegro").join("boomflow_bridge.il");
        let cap_tcl = resources.join("capture").join("capture_bridge.tcl");
        let go_srv = resources.join("boomflow_bridge_server.exe");

        for dir in [
            al_older.parent().unwrap(),
            al_newer.parent().unwrap(),
            cap_older_autoload.as_path(),
            cap_newer_autoload.as_path(),
            spb_older.join("share").join("pcb").join("etc").as_path(),
            spb_newer.join("share").join("pcb").join("etc").as_path(),
            spb_older
                .join("share")
                .join("local")
                .join("pcb")
                .join("skill")
                .as_path(),
            spb_data_pcbenv.as_path(),
            appdata_pcbenv.as_path(),
            main_il.parent().unwrap(),
            cap_tcl.parent().unwrap(),
        ] {
            fs::create_dir_all(dir).unwrap();
        }
        for file in [&al_older, &cap_older, &al_newer, &cap_newer] {
            fs::write(file, b"").unwrap();
        }
        fs::write(&main_il, "; stub").unwrap();
        fs::write(&cap_tcl, "# stub").unwrap();
        fs::write(&go_srv, b"MZ").unwrap();

        // Simulate partial multi-version state before fix:
        // - Newer installation share/pcb/etc/allegro.ilinit and Capture autoload already patched
        // - Older sibling installation completely unpatched + has a 0-byte empty site allegro.ilinit
        // - Shared SPB_Data/pcbenv/allegro.ilinit exists on disk as a 0-byte EMPTY file
        let etc_newer = spb_newer.join("share").join("pcb").join("etc").join("allegro.ilinit");
        let etc_older = spb_older.join("share").join("pcb").join("etc").join("allegro.ilinit");
        let empty_site_older = spb_older
            .join("share")
            .join("local")
            .join("pcb")
            .join("skill")
            .join("allegro.ilinit");
        let empty_pcbenv_ilinit = spb_data_pcbenv.join("allegro.ilinit");
        let appdata_pcbenv_ilinit = appdata_pcbenv.join("allegro.ilinit");

        fs::write(
            &etc_newer,
            format!("{}\n", build_boomflow_load_line(&normalize_path(&main_il))),
        )
        .unwrap();
        upsert_capture_autoload_script(&normalize_path(&cap_newer_autoload), &normalize_path(&cap_tcl))
            .unwrap();
        fs::write(&empty_pcbenv_ilinit, b"").unwrap();
        fs::write(&empty_site_older, b"").unwrap();

        let env_snap = AllegroEnvSnapshot {
            home: normalize_path(cadence_dir.join("SPB_Data")),
            appdata: normalize_path(&appdata_dir),
            ..Default::default()
        };

        // 1) Even though etc_newer has BoomFlow, diagnose MUST detect the empty writable pcbenv/allegro.ilinit!
        let (ok_newer_before, msg_newer_before) = check_allegro_bridge_configured_with(
            &normalize_path(&al_newer),
            &normalize_path(&main_il),
            &env_snap,
        );
        assert!(
            !ok_newer_before,
            "empty writable pcbenv/allegro.ilinit must be flagged as unconfigured: {msg_newer_before}"
        );

        let inst_newer = CadenceInstallation {
            version: "SPB_23.1".to_string(),
            root: normalize_path(&spb_newer),
            allegro_exe: Some(normalize_path(&al_newer)),
            capture_exe: Some(normalize_path(&cap_newer)),
            has_allegro: true,
            has_capture: true,
            has_olb_tcl: false,
            is_system_default: false,
            is_active: true,
        };
        let inst_older = CadenceInstallation {
            version: "SPB_17.2".to_string(),
            root: normalize_path(&spb_older),
            allegro_exe: Some(normalize_path(&al_older)),
            capture_exe: Some(normalize_path(&cap_older)),
            has_allegro: true,
            has_capture: true,
            has_olb_tcl: false,
            is_system_default: true,
            is_active: false,
        };
        let multi_env = CadenceEnvStatus {
            detected: true,
            version: "SPB_23.1".to_string(),
            root: normalize_path(&spb_newer),
            allegro_exe: normalize_path(&al_newer),
            capture_exe: normalize_path(&cap_newer),
            has_olb_tcl: false,
            has_allegro: true,
            has_capture: true,
            active_root: normalize_path(&spb_newer),
            system_default_root: normalize_path(&spb_older),
            installations: vec![inst_newer.clone(), inst_older.clone()],
        };

        assert!(
            check_environment_hook_sync_needed_with(
                &multi_env,
                &normalize_path(&main_il),
                &normalize_path(&cap_tcl),
                &env_snap,
            )
            .is_some(),
            "unconfigured sibling SPB version and empty pcbenv must trigger hook sync"
        );

        // 2) Execute multi-version install plan while active_env is pinned to newer version
        let output = execute_install_plan(
            &normalize_path(&main_il),
            &normalize_path(&cap_tcl),
            &normalize_path(&go_srv),
            &[inst_newer, inst_older],
            &multi_env,
            &env_snap,
            |_| {},
        )
        .expect("multi-version install must succeed");

        assert!(
            output.result.warnings.is_empty(),
            "unexpected warnings: {:?}",
            output.result.warnings
        );
        // Active settings remain pinned strictly to the selected root
        let patch = output.settings_patch.expect("settings patch");
        assert_eq!(patch.cadence_root.as_deref(), Some(normalize_path(&spb_newer).as_str()));

        // Every install-level, user pcbenv, APPDATA pcbenv, and pre-existing empty site ilinit now has BoomFlow!
        for ilinit in [
            &etc_newer,
            &etc_older,
            &empty_pcbenv_ilinit,
            &appdata_pcbenv_ilinit,
            &empty_site_older,
        ] {
            assert!(
                ilinit_file_contains_boomflow_load(ilinit),
                "expected BoomFlow load in {}",
                ilinit.display()
            );
        }
        // Both versions' Capture capAutoLoad scripts are installed
        assert!(cap_newer_autoload.join("boomflow_autoload.tcl").is_file());
        assert!(cap_older_autoload.join("boomflow_autoload.tcl").is_file());

        // Both versions pass independent Allegro & Capture diagnosis and environment sync is clean
        for al in [&al_newer, &al_older] {
            let (ok, msg) = check_allegro_bridge_configured_with(
                &normalize_path(al),
                &normalize_path(&main_il),
                &env_snap,
            );
            assert!(ok, "Allegro should be configured for {}: {msg}", al.display());
        }
        for cap in [&cap_newer, &cap_older] {
            let (ok, msg) =
                check_capture_bridge_configured(&normalize_path(cap), &normalize_path(&cap_tcl));
            assert!(ok, "Capture should be configured for {}: {msg}", cap.display());
        }
        assert_eq!(
            check_environment_hook_sync_needed_with(
                &multi_env,
                &normalize_path(&main_il),
                &normalize_path(&cap_tcl),
                &env_snap,
            ),
            None
        );

        let _ = fs::remove_dir_all(&root);
    }
}
