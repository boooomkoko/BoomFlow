use std::{
    collections::BTreeSet,
    env, fs,
    path::{Path, PathBuf},
    sync::{LazyLock, Mutex},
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
    models::{AutoDetectPayload, CadenceInstallation, InstallResult, SettingsState},
    portable, settings, system,
};

const INSTALLED_CADENCE_HOOKS_FILE: &str = "installed_cadence_hooks.json";
const BOOMFLOW_BUNDLE_ID: &str = "com.boomflow.desktop";
static INSTALL_EXECUTION_LOCK: LazyLock<Mutex<()>> = LazyLock::new(|| Mutex::new(()));

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct InstalledCadenceHooksManifest {
    #[serde(default)]
    ilinit_paths: Vec<String>,
    #[serde(default)]
    capture_autoload_paths: Vec<String>,
}

fn bridge_load_regex() -> Regex {
    Regex::new(r"(?i)load\s*\([^)\r\n]*boomflow_bridge\.(?:il|ile|eil)[^)\r\n]*\)")
        .expect("valid regex")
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
            return Some(portable_data);
        }
    }
    if let Some(portable_root) = portable::portable_root() {
        return Some(portable_root.join(portable::PORTABLE_DATA_DIR_NAME));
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
    cds_site: String,
}

impl AllegroEnvSnapshot {
    fn from_system() -> Self {
        Self {
            allegro_pcbenv: read_env_or_registry("ALLEGRO_PCBENV"),
            home: read_env_or_registry("HOME"),
            cdshome: read_env_or_registry("CDSHOME"),
            userprofile: user_home_dir(),
            cds_site: read_env_or_registry("CDS_SITE"),
        }
    }
}

/// Resolves the single authoritative user `pcbenv/allegro.ilinit` that Allegro loads on startup:
/// `ALLEGRO_PCBENV` > `HOME/pcbenv` > `CDSHOME/pcbenv` > `USERPROFILE/pcbenv`.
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
    let userprofile = sanitize_env_dir_value(&env_snap.userprofile);
    if !userprofile.is_empty() {
        return to_pcbenv_ilinit_path(&userprofile);
    }
    String::new()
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
    let spb_regex = Regex::new(r"(?i)^(?:SPB|OrCAD)[_-]?\d+(?:\.\d+)?.*$").expect("valid regex");
    if spb_regex.is_match(&file_name) {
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

fn collect_likely_allegro_roots(allegro_exe_path: &str) -> Vec<String> {
    if allegro_exe_path.trim().is_empty() {
        return Vec::new();
    }

    let mut roots = Vec::new();
    let exe_path = PathBuf::from(allegro_exe_path);
    let spb_regex = Regex::new(r"(?i)^(?:SPB|OrCAD)[_-]?\d+(?:\.\d+)?.*$").expect("valid regex");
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
                    roots.push(normalize_path(&upto));
                    break;
                }
            }
            break;
        }
    }

    if roots.is_empty() {
        if let Some(exe_dir) = exe_path.parent() {
            if let Some(parent) = exe_dir.parent() {
                if let Some(grand_parent) = parent.parent() {
                    roots.push(normalize_path(grand_parent));
                }
                roots.push(normalize_path(parent));
            }
        }
    }

    dedup_paths_preserve_order(roots)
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
/// built-in search order: `<SPB_root>/share/pcb/etc`, `share/local/pcb/skill` / `CDS_SITE/pcb/skill`,
/// and user `pcbenv`.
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
        if let Some(site_skill) = valid_install_site_ilinit_path(root) {
            candidates.push(site_skill);
        }
    }

    // 2. Site-wide CDS_SITE/pcb/skill/allegro.ilinit
    if !env_snap.cds_site.trim().is_empty() {
        candidates.push(normalize_path(
            PathBuf::from(env_snap.cds_site.trim())
                .join("pcb")
                .join("skill")
                .join("allegro.ilinit"),
        ));
    }

    // 3. Authoritative active user pcbenv/allegro.ilinit & sibling SPB_Data/pcbenv
    let active_user = resolve_active_user_ilinit_path(env_snap);
    if !active_user.is_empty() {
        candidates.push(active_user);
    }
    for root in &roots {
        if let Some(spb_data) = sibling_spb_data_ilinit_path(root) {
            candidates.push(spb_data);
        }
    }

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

fn first_non_empty_path(values: &[&str]) -> String {
    values
        .iter()
        .copied()
        .map(str::trim)
        .find(|value| !value.is_empty())
        .unwrap_or_default()
        .to_string()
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

fn ilinit_file_contains_boomflow_load(path: &Path) -> bool {
    if !path.is_file() {
        return false;
    }
    let Ok((content, _, _)) = read_ilinit_file(path) else {
        return false;
    };
    let pattern = bridge_load_regex();
    content.lines().any(|line| pattern.is_match(line))
}

/// Installs BoomFlow's Allegro autoload hook cleanly:
/// 1. Primary: write `<SPB_root>/share/pcb/etc/allegro.ilinit` for every detected SPB installation
///    (Allegro's built-in `etc` slot — immune to `HOME`, `USERPROFILE`, `CDS_SITE`, or multi-`SPB_Data`).
/// 2. Fallback: if no SPB root is known or any `<SPB_root>/share/pcb/etc` write fails (e.g.
///    `Program Files` without admin privileges), write to the active user `pcbenv/allegro.ilinit`
///    (and `<SPB_root>/share/local/pcb/skill/allegro.ilinit` if user `pcbenv` also fails).
/// 3. Deduplicate/sync secondary valid `allegro.ilinit` files that already contain a BoomFlow line:
///    remove redundant lines once every SPB root succeeded via `share/pcb/etc`, or update in-place
///    when running in fallback mode so Allegro never double-loads or references stale paths.
fn install_allegro_ilinit_hooks_with(
    allegro_roots: &[String],
    boomflow_main_path: &str,
    env_snap: &AllegroEnvSnapshot,
    mut on_log: impl FnMut(String),
) -> (Vec<String>, Vec<String>) {
    let mut written_paths = Vec::new();
    let mut warnings = Vec::new();
    let mut etc_errors = Vec::new();

    // 1. Primary install-level <SPB_root>/share/pcb/etc/allegro.ilinit
    for root in allegro_roots {
        if let Some(etc_ilinit) = install_etc_ilinit_path(root) {
            match upsert_boomflow_ilinit(&etc_ilinit, boomflow_main_path) {
                Ok((status, path)) => {
                    on_log(format!("[install] Allegro ilinit ({status}): {path}"));
                    push_unique_path(&mut written_paths, path);
                }
                Err(error) => {
                    etc_errors.push(format!("Allegro ({etc_ilinit}): {} {}", error.message, error.detail));
                }
            }
        }
    }

    let all_roots_patched_in_etc = !allegro_roots.is_empty() && etc_errors.is_empty();

    // 2. Fallback to active user pcbenv (and share/local/pcb/skill) if install-level write failed
    //    or no SPB root was discovered.
    if !all_roots_patched_in_etc {
        let mut fallback_succeeded = false;
        let active_user = resolve_active_user_ilinit_path(env_snap);
        if !active_user.is_empty() {
            match upsert_boomflow_ilinit(&active_user, boomflow_main_path) {
                Ok((status, path)) => {
                    on_log(format!("[install] Allegro user fallback ilinit ({status}): {path}"));
                    push_unique_path(&mut written_paths, path);
                    fallback_succeeded = true;
                }
                Err(error) => warnings.push(format!(
                    "Allegro ({active_user}): {} {}",
                    error.message, error.detail
                )),
            }
        }
        if !fallback_succeeded {
            for root in allegro_roots {
                if let Some(site_skill) = valid_install_site_ilinit_path(root) {
                    match upsert_boomflow_ilinit(&site_skill, boomflow_main_path) {
                        Ok((status, path)) => {
                            on_log(format!("[install] Allegro site fallback ilinit ({status}): {path}"));
                            push_unique_path(&mut written_paths, path);
                            fallback_succeeded = true;
                            break;
                        }
                        Err(error) => warnings.push(format!(
                            "Allegro ({site_skill}): {} {}",
                            error.message, error.detail
                        )),
                    }
                }
            }
        }
        if fallback_succeeded {
            for note in etc_errors {
                on_log(format!("[install] {note} (fell back cleanly)"));
            }
        } else {
            warnings.extend(etc_errors);
        }
    }

    // 3. Keep existing secondary valid allegro.ilinit files clean (no stale paths / double-load)
    let mut secondary_candidates = Vec::new();
    let active_user = resolve_active_user_ilinit_path(env_snap);
    if !active_user.is_empty() {
        push_unique_path(&mut secondary_candidates, active_user);
    }
    if !env_snap.cds_site.trim().is_empty() {
        push_unique_path(
            &mut secondary_candidates,
            normalize_path(
                PathBuf::from(env_snap.cds_site.trim())
                    .join("pcb")
                    .join("skill")
                    .join("allegro.ilinit"),
            ),
        );
    }
    for root in allegro_roots {
        if let Some(spb_data) = sibling_spb_data_ilinit_path(root) {
            push_unique_path(&mut secondary_candidates, spb_data);
        }
        if let Some(site_skill) = valid_install_site_ilinit_path(root) {
            push_unique_path(&mut secondary_candidates, site_skill);
        }
    }

    for candidate in secondary_candidates {
        if written_paths
            .iter()
            .any(|p| system::paths_equal_ignore_case(p, &candidate))
        {
            continue;
        }
        if !ilinit_file_contains_boomflow_load(Path::new(&candidate)) {
            continue;
        }
        if all_roots_patched_in_etc {
            if remove_boomflow_from_ilinit(Path::new(&candidate)) {
                on_log(format!(
                    "[install] Deduplicated secondary allegro.ilinit (now loaded via share/pcb/etc): {candidate}"
                ));
            }
        } else if let Ok((status, path)) = upsert_boomflow_ilinit(&candidate, boomflow_main_path) {
            on_log(format!("[install] Updated secondary allegro.ilinit ({status}): {path}"));
            push_unique_path(&mut written_paths, path);
        }
    }

    (written_paths, warnings)
}

fn normalize_line_for_compare(line: &str) -> String {
    line.split_whitespace().collect::<String>().to_lowercase()
}

fn is_active_boomflow_load_line(line: &str, pattern: &Regex) -> bool {
    let trimmed = line.trim_start();
    if trimmed.starts_with(';') {
        return false;
    }
    pattern.is_match(trimmed)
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
    let normalized_target = normalize_line_for_compare(&load_line);
    let bridge_load_pattern = bridge_load_regex();
    let target_path = PathBuf::from(ilinit_path);
    let exists = target_path.is_file();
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
    let matched_lines = lines
        .iter()
        .filter(|line| bridge_load_pattern.is_match(line))
        .count();
    let active_exact_lines = lines
        .iter()
        .filter(|line| {
            is_active_boomflow_load_line(line, &bridge_load_pattern)
                && normalize_line_for_compare(line) == normalized_target
        })
        .count();
    if matched_lines == 1 && active_exact_lines == 1 && !had_bom {
        return Ok((
            "already_configured".to_string(),
            normalize_path(target_path),
        ));
    }

    let mut next_lines = lines
        .into_iter()
        .filter(|line| !bridge_load_pattern.is_match(line))
        .map(|line| line.to_string())
        .collect::<Vec<_>>();
    while next_lines
        .last()
        .map(|line| line.trim().is_empty())
        .unwrap_or(false)
    {
        next_lines.pop();
    }
    next_lines.push(load_line);
    let line_ending = if previous_text.contains("\r\n") {
        "\r\n"
    } else {
        "\n"
    };
    let next_text = format!("{}{}", next_lines.join(line_ending), line_ending);

    if let Some(parent) = target_path.parent() {
        fs::create_dir_all(parent).map_err(|error| {
            CommandError::new(
                "ILINIT_WRITE_FAILED",
                "Cannot write allegro.ilinit.",
                format!("{}: {}", parent.display(), error),
            )
        })?;
    }
    let encoded_bytes = encode_ilinit_text(&next_text, encoding);
    fs::write(&target_path, encoded_bytes).map_err(|error| {
        CommandError::new(
            "ILINIT_WRITE_FAILED",
            "Cannot write allegro.ilinit.",
            format!("{}: {}", target_path.display(), error),
        )
    })?;

    let status = if matched_lines > 0 {
        "updated"
    } else if exists {
        "appended"
    } else {
        "created"
    };
    Ok((status.to_string(), normalize_path(target_path)))
}

fn collect_likely_capture_roots(capture_exe_path: &str) -> Vec<String> {
    if capture_exe_path.trim().is_empty() {
        return Vec::new();
    }
    let mut roots = Vec::new();
    let exe_path = PathBuf::from(capture_exe_path);
    if let Some(exe_dir) = exe_path.parent() {
        roots.push(normalize_path(exe_dir));
        if let Some(parent) = exe_dir.parent() {
            roots.push(normalize_path(parent));
            if let Some(grand_parent) = parent.parent() {
                roots.push(normalize_path(grand_parent));
            }
        }
    }
    roots.sort();
    roots.dedup();
    roots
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
            if let Some(parent) = exe_dir.parent() {
                base_dirs.push(parent.to_path_buf());
            }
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

pub(crate) fn collect_capture_autoload_candidates(capture_exe_path: &str) -> Vec<String> {
    let mut candidates = Vec::new();
    if !capture_exe_path.trim().is_empty() {
        add_capture_autoload_candidates_from_root(capture_exe_path, &mut candidates);
        if let Some(parent) = Path::new(capture_exe_path).parent() {
            add_capture_autoload_candidates_from_root(&normalize_path(parent), &mut candidates);
        }
    }
    for root in collect_likely_capture_roots(capture_exe_path) {
        add_capture_autoload_candidates_from_root(&root, &mut candidates);
    }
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
        add_capture_autoload_candidates_from_root(capture_exe, &mut candidates);
        if let Some(parent) = Path::new(capture_exe).parent() {
            add_capture_autoload_candidates_from_root(&normalize_path(parent), &mut candidates);
        }
    }
    add_capture_autoload_candidates_from_root(&installation.root, &mut candidates);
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

fn build_capture_autoload_script(capture_bridge_path: &str) -> String {
    let normalized = capture_bridge_path.replace('\\', "/").replace('"', "\\\"");
    [
        "# Auto-generated by BoomFlow.",
        "# Loads BoomFlow Capture bridge on OrCAD Capture startup via capAutoLoad.",
        "if {![info exists ::BoomFlowCapture::started] || !$::BoomFlowCapture::started} {",
        &format!("  if {{[file exists \"{}\"]}} {{", normalized),
        &format!("    set rc [catch {{source \"{}\"}} err]", normalized),
        "    if {$rc != 0} {",
        "      puts \"BoomFlow Capture Bridge autoload failed: $err\"",
        "    }",
        "  }",
        "}",
    ]
    .join("\n")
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

    if let Some(parent) = target_path.parent() {
        fs::create_dir_all(parent).map_err(|error| {
            CommandError::new(
                "CAPAUTOLOAD_WRITE_FAILED",
                "Cannot write Capture autoload script.",
                format!("{}: {}", parent.display(), error),
            )
        })?;
    }

    let line_ending = if previous_text.contains("\r\n") {
        "\r\n"
    } else {
        "\n"
    };
    fs::write(&target_path, next_text.replace('\n', line_ending)).map_err(|error| {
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

    let bridge_load_pattern = bridge_load_regex();
    let expected_load = build_boomflow_load_line(boomflow_main_path);
    let expected_target = normalize_line_for_compare(&expected_load);

    let mut first_read_error = None;
    let mut first_other_load = None;
    let mut first_readable_path = None;

    for ilinit_path in &existing_paths {
        let (content, _encoding, had_bom) = match read_ilinit_file(Path::new(ilinit_path)) {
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

        let has_load = !had_bom
            && content.lines().any(|line| {
                is_active_boomflow_load_line(line, &bridge_load_pattern)
                    && normalize_line_for_compare(line) == expected_target
            });
        if has_load {
            return (true, format!("Configured: {}", ilinit_path));
        }

        if first_other_load.is_none()
            && content
                .lines()
                .any(|line| bridge_load_pattern.is_match(line))
        {
            first_other_load = Some(ilinit_path.clone());
        }
    }

    if let Some(path) = first_other_load {
        (false, format!("Configured path is outdated: {}", path))
    } else if let Some(path) = first_readable_path {
        (false, format!("Not configured: {}", path))
    } else if let Some(path) = first_read_error {
        (false, format!("Cannot read: {}", path))
    } else {
        (false, "allegro.ilinit not found".to_string())
    }
}

/// 检查 Allegro ilinit 是否已配置加载 boomflow_bridge.il（仅认可 Allegro 真正加载的合法位置）
pub fn check_allegro_bridge_configured(
    allegro_exe_path: &str,
    boomflow_main_path: &str,
) -> (bool, String) {
    let env_snap = AllegroEnvSnapshot::from_system();
    check_allegro_bridge_configured_with(allegro_exe_path, boomflow_main_path, &env_snap)
}

/// 检查 Capture autoload 是否已配置
pub fn check_capture_bridge_configured(
    capture_exe_path: &str,
    capture_bridge_path: &str,
) -> (bool, String) {
    let candidates = collect_capture_autoload_candidates(capture_exe_path);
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

pub fn run_install(app: &AppHandle) -> CommandResult<InstallResult> {
    let _install_guard = INSTALL_EXECUTION_LOCK
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner());

    let boomflow_main_path = bridge::get_boomflow_main_path(app)?;
    if !Path::new(&boomflow_main_path).is_file() {
        return Err(CommandError::new(
            "SKILL_MAIN_MISSING",
            "Missing boomflow_bridge.il.",
            boomflow_main_path,
        ));
    }

    let capture_bridge_path = normalize_path(bridge::get_boomflow_capture_bridge_path(app)?);
    if !Path::new(&capture_bridge_path).is_file() {
        return Err(CommandError::new(
            "CAPTURE_BRIDGE_SCRIPT_MISSING",
            "Missing Capture bridge script.",
            capture_bridge_path,
        ));
    }

    let current_settings = settings::read_settings(app);
    let allegro_preferred = first_non_empty_path(&[
        &current_settings.allegro_exe,
        &current_settings.cadence_root,
    ]);
    let capture_preferred = first_non_empty_path(&[
        &current_settings.capture_exe,
        &current_settings.cadence_root,
    ]);
    let allegro_detect = system::discover_allegro_executables(&AutoDetectPayload {
        preferred_path: Some(allegro_preferred),
        timeout_ms: Some(7000),
    });
    let capture_detect = system::discover_capture_executables(&AutoDetectPayload {
        preferred_path: Some(capture_preferred),
        timeout_ms: Some(7000),
    });

    let mut discovery_paths = vec![
        current_settings.cadence_root.clone(),
        current_settings.allegro_exe.clone(),
        current_settings.capture_exe.clone(),
        allegro_detect.path.clone(),
        capture_detect.path.clone(),
        env::var("CDSROOT").unwrap_or_default(),
        env::var("CDSHOME").unwrap_or_default(),
    ];
    discovery_paths.extend(allegro_detect.candidates.iter().cloned());
    discovery_paths.extend(capture_detect.candidates.iter().cloned());
    let installations = system::discover_cadence_installations_from_paths(&discovery_paths);

    let mut patch = crate::models::SettingsPatch::default();
    if current_settings.allegro_exe.trim().is_empty() && allegro_detect.found {
        patch.allegro_exe = Some(allegro_detect.path.clone());
    }
    if current_settings.capture_exe.trim().is_empty() && capture_detect.found {
        patch.capture_exe = Some(capture_detect.path.clone());
    }
    if current_settings.cadence_root.trim().is_empty() {
        if let Some(installation) = installations.first() {
            patch.cadence_root = Some(installation.root.clone());
        }
    }
    if patch.allegro_exe.is_some() || patch.capture_exe.is_some() || patch.cadence_root.is_some()
    {
        let _ = settings::save_settings(app, patch)?;
    }

    let settings_after_detect = settings::read_settings(app);
    let mut ilinit_paths = Vec::new();
    let mut capture_autoload_paths = Vec::new();
    let mut warnings = Vec::new();
    let mut version_set = BTreeSet::new();
    let mut allegro_roots = Vec::new();

    for installation in &installations {
        if !installation.version.is_empty() {
            version_set.insert(installation.version.clone());
        }

        if installation.allegro_exe.is_some() {
            push_unique_path(&mut allegro_roots, installation.root.clone());
        }

        if installation.capture_exe.is_some() {
            let candidates = collect_installation_capture_autoload_candidates(installation);
            match pick_capture_autoload_dir(&candidates)
                .and_then(|path| upsert_capture_autoload_script(&path, &capture_bridge_path))
            {
                Ok((_status, path)) => push_unique_path(&mut capture_autoload_paths, path),
                Err(error) => warnings.push(format!(
                    "{} Capture: {} {}",
                    installation.version, error.message, error.detail
                )),
            }
        }
    }

    for root in collect_likely_allegro_roots(&settings_after_detect.allegro_exe) {
        push_unique_path(&mut allegro_roots, root);
    }

    // Install Allegro autoload hook into <SPB_root>/share/pcb/etc/allegro.ilinit first
    // (immune to HOME/USERPROFILE/CDS_SITE drift), falling back to user pcbenv when read-only.
    let env_snap = AllegroEnvSnapshot::from_system();
    let (installed_ilinits, allegro_warnings) = install_allegro_ilinit_hooks_with(
        &allegro_roots,
        &boomflow_main_path,
        &env_snap,
        |line| bridge::emit_log(app, line),
    );
    for path in installed_ilinits {
        push_unique_path(&mut ilinit_paths, path);
    }
    warnings.extend(allegro_warnings);

    if capture_autoload_paths.is_empty() {
        let capture_candidates =
            collect_capture_autoload_candidates(&settings_after_detect.capture_exe);
        match pick_capture_autoload_dir(&capture_candidates)
            .and_then(|path| upsert_capture_autoload_script(&path, &capture_bridge_path))
        {
            Ok((_status, path)) => push_unique_path(&mut capture_autoload_paths, path),
            Err(error) => {
                let capture_expected = capture_detect.found
                    || !settings_after_detect.capture_exe.trim().is_empty()
                    || installations.iter().any(|item| item.capture_exe.is_some());
                if capture_expected || ilinit_paths.is_empty() || error.code != "CAPAUTOLOAD_NOT_FOUND"
                {
                    warnings.push(format!(
                        "Capture fallback: {} {}",
                        error.message, error.detail
                    ));
                }
            }
        }
    }

    if ilinit_paths.is_empty() && capture_autoload_paths.is_empty() {
        return Err(CommandError::new(
            "BRIDGE_INSTALL_TARGET_NOT_FOUND",
            "Cannot locate a writable Cadence bridge install target.",
            warnings.join("\n"),
        ));
    }

    let cadence_versions = version_set.into_iter().collect::<Vec<_>>();
    let status = if warnings.is_empty() {
        "completed"
    } else {
        "completed_with_warnings"
    };

    record_installed_cadence_hooks(app, &ilinit_paths, &capture_autoload_paths);

    let allegro_probe_exe = if settings_after_detect.allegro_exe.trim().is_empty() {
        "allegro.exe"
    } else {
        settings_after_detect.allegro_exe.trim()
    };
    let capture_probe_exe = if settings_after_detect.capture_exe.trim().is_empty() {
        "capture.exe"
    } else {
        settings_after_detect.capture_exe.trim()
    };
    let allegro_running = system::is_allegro_process_running(allegro_probe_exe);
    let capture_running = system::is_capture_process_running(capture_probe_exe);

    Ok(InstallResult {
        status: Some(status.to_string()),
        ilinit_path: ilinit_paths.first().cloned(),
        capture_autoload_path: capture_autoload_paths.first().cloned(),
        ilinit_paths,
        capture_autoload_paths,
        cadence_versions,
        warnings,
        allegro_running,
        capture_running,
    })
}

#[derive(Debug, Default, PartialEq, Eq)]
pub struct UninstallCleanupSummary {
    pub cleaned_ilinit_files: usize,
    pub removed_capture_autoload_files: usize,
    pub removed_temp_entries: usize,
}

fn remove_boomflow_from_ilinit(ilinit_path: &Path) -> bool {
    if !ilinit_path.is_file() {
        return false;
    }
    let Ok((previous_text, encoding, _had_bom)) = read_ilinit_file(ilinit_path) else {
        return false;
    };
    let pattern = bridge_load_regex();
    let source_text = previous_text.replace("\r\n", "\n");
    let lines = source_text.lines().collect::<Vec<_>>();
    if !lines.iter().any(|line| pattern.is_match(line)) {
        return false;
    }

    let mut next_lines = lines
        .into_iter()
        .filter(|line| !pattern.is_match(line))
        .map(|line| line.to_string())
        .collect::<Vec<_>>();

    while next_lines
        .last()
        .map(|line| line.trim().is_empty())
        .unwrap_or(false)
    {
        next_lines.pop();
    }

    if next_lines.iter().all(|line| line.trim().is_empty()) {
        fs::remove_file(ilinit_path).is_ok()
    } else {
        let line_ending = if previous_text.contains("\r\n") {
            "\r\n"
        } else {
            "\n"
        };
        let next_text = format!("{}{}", next_lines.join(line_ending), line_ending);
        fs::write(ilinit_path, encode_ilinit_text(&next_text, encoding)).is_ok()
    }
}

fn remove_capture_autoload_script(script_path: &Path) -> bool {
    if !script_path.is_file() {
        return false;
    }
    let is_expected_name = script_path
        .file_name()
        .map(|name| name.to_string_lossy().eq_ignore_ascii_case("boomflow_autoload.tcl"))
        .unwrap_or(false);
    if !is_expected_name {
        return false;
    }
    let Ok(content) = fs::read_to_string(script_path) else {
        return false;
    };
    let lower = content.to_lowercase();
    if !lower.contains("boomflow") && !lower.contains("capture_bridge.tcl") {
        return false;
    }
    fs::remove_file(script_path).is_ok()
}

fn cleanup_temp_artifacts(
    temp_dir: &Path,
    public_temp_dir: Option<&Path>,
    public_bridge_dir: Option<&Path>,
    install_dir: Option<&Path>,
) -> usize {
    let mut removed = 0usize;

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
        if remove_boomflow_from_ilinit(Path::new(&path)) {
            summary.cleaned_ilinit_files += 1;
        }
    }

    for path in dedup_paths_preserve_order(capture_autoload_files.to_vec()) {
        if remove_capture_autoload_script(Path::new(&path)) {
            summary.removed_capture_autoload_files += 1;
        }
    }

    summary.removed_temp_entries =
        cleanup_temp_artifacts(temp_dir, public_temp_dir, public_bridge_dir, install_dir);

    if let Some(data_dir) = app_data_dir {
        let manifest_path = data_dir.join(INSTALLED_CADENCE_HOOKS_FILE);
        let _ = fs::remove_file(manifest_path);
    }

    summary
}

/// 卸载清理入口：移除所有写入 Cadence 的启动钩子（allegro.ilinit 中的 BoomFlow 加载行、
/// OrCAD Capture capAutoLoad 下的 boomflow_autoload.tcl），恢复残留 UI Guard 快照并清理临时文件。
/// 不会触碰用户的 pcbenv/env 快捷键与封装库路径，也不会误删其他第三方 SKILL 配置。
pub fn run_uninstall_cleanup(install_dir: Option<&Path>) -> UninstallCleanupSummary {
    // 1) 若存在因异常退出遗留的 Allegro UI Guard 快照，先尝试恢复注册表与 ini/geo
    lcsc::allegro_builder::recover_pending_allegro_ui_state();

    let fallback_install_dir = install_dir
        .map(Path::to_path_buf)
        .or_else(portable::portable_root);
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
    let active_user_ilinit = resolve_active_user_ilinit_path(&env_snap);
    if !active_user_ilinit.is_empty() {
        ilinit_candidates.push(active_user_ilinit);
    }
    for env_key in ["ALLEGRO_PCBENV", "HOME", "CDSROOT", "CDSHOME"] {
        let val = read_env_or_registry(env_key);
        if !val.trim().is_empty() {
            add_pcbenv_ilinit_candidates(&val, &mut ilinit_candidates);
            discovery_paths.push(val);
        }
    }
    add_pcbenv_ilinit_candidates(&user_home_dir(), &mut ilinit_candidates);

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

        let (ok, message) = check_allegro_bridge_configured(
            &normalize_path(&allegro_exe),
            &normalize_path(&boomflow_main),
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

        // 1) Shared allegro.ilinit with third-party SKILL + BoomFlow (CRLF)
        let shared_ilinit = pcbenv_shared.join("allegro.ilinit");
        fs::write(
            &shared_ilinit,
            "; company skill\r\nload(\"D:/Tools/third_party.il\")\r\nload(\"C:/Users/me/AppData/Local/BoomFlow/Cadence/allegro/boomflow_bridge.il\")\r\n",
        )
        .unwrap();

        // 2) BoomFlow-only allegro.ilinit (should be deleted cleanly)
        let only_ilinit = pcbenv_only.join("allegro.ilinit");
        fs::write(
            &only_ilinit,
            "load(\"C:/Users/me/AppData/Local/BoomFlow/Cadence/allegro/boomflow_bridge.il\")\n",
        )
        .unwrap();

        // 3) Unrelated allegro.ilinit (must remain untouched)
        let other_ilinit = pcbenv_other.join("allegro.ilinit");
        fs::write(&other_ilinit, "load(\"D:/Other/custom.il\")\n").unwrap();

        // 4) Capture autoload script + unrelated tcl script
        let bf_tcl = cap_autoload.join("boomflow_autoload.tcl");
        fs::write(
            &bf_tcl,
            build_capture_autoload_script("C:/Users/me/AppData/Local/BoomFlow/Cadence/capture/capture_bridge.tcl"),
        )
        .unwrap();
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
        assert_eq!(written, vec![normalize_path(&share_etc_ilinit)]);
        assert!(ilinit_file_contains_boomflow_load(&share_etc_ilinit));

        // Secondary user pcbenv kept third-party SKILL untouched and deduplicated old BoomFlow line
        let user_after = fs::read_to_string(&user_ilinit).unwrap();
        assert_eq!(user_after, "load(\"D:/ThirdParty/util.il\")\r\n");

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
}
