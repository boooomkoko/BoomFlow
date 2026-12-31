use std::{
    collections::{BTreeMap, BTreeSet},
    fs,
    path::{Path, PathBuf},
    process::Command,
    sync::{LazyLock, Mutex},
    time::{Duration, Instant},
};

use regex::Regex;
use winreg::{
    enums::{HKEY_CURRENT_USER, HKEY_LOCAL_MACHINE, KEY_READ},
    RegKey,
};

use crate::{
    lcsc::olb_builder,
    models::{
        AutoDetectPayload, AutoDetectResult, CadenceEnvStatus, CadenceInstallation, SettingsState,
    },
};

const DEFAULT_TIMEOUT_MS: u64 = 9000;
const PROCESS_CACHE_TTL_MS: Duration = Duration::from_secs(3);

#[derive(Debug, Default)]
struct ProcessCache {
    image_name: String,
    value: bool,
    expires_at: Option<Instant>,
}

static ALLEGRO_PROCESS_CACHE: LazyLock<Mutex<ProcessCache>> =
    LazyLock::new(|| Mutex::new(ProcessCache::default()));
static CAPTURE_PROCESS_CACHE: LazyLock<Mutex<ProcessCache>> =
    LazyLock::new(|| Mutex::new(ProcessCache::default()));
static INTERNAL_ALLEGRO_PIDS: LazyLock<Mutex<BTreeSet<u32>>> =
    LazyLock::new(|| Mutex::new(BTreeSet::new()));

/// RAII guard that hides BoomFlow's own background headless `allegro.exe` child PIDs
/// from `is_allegro_process_running`, so interactive GUI/bridge status never misreports
/// a headless worker as an offline user Allegro session.
pub struct InternalAllegroPidGuard(u32);

impl Drop for InternalAllegroPidGuard {
    fn drop(&mut self) {
        if let Ok(mut set) = INTERNAL_ALLEGRO_PIDS.lock() {
            set.remove(&self.0);
        }
        if let Ok(mut cache) = ALLEGRO_PROCESS_CACHE.lock() {
            cache.expires_at = None;
        }
    }
}

pub fn track_internal_allegro_pid(pid: u32) -> InternalAllegroPidGuard {
    if let Ok(mut set) = INTERNAL_ALLEGRO_PIDS.lock() {
        set.insert(pid);
    }
    if let Ok(mut cache) = ALLEGRO_PROCESS_CACHE.lock() {
        cache.expires_at = None;
    }
    InternalAllegroPidGuard(pid)
}

pub fn normalize_windows_path(input: impl AsRef<str>) -> String {
    let raw = input.as_ref().trim().trim_matches('"').trim();
    if raw.is_empty() {
        return String::new();
    }
    let stripped = raw.strip_prefix("\\\\?\\").unwrap_or(raw);
    let mut normalized = stripped.replace('/', "\\");
    while normalized.len() > 3 && normalized.ends_with('\\') {
        normalized.pop();
    }
    let bytes = normalized.as_bytes();
    if bytes.len() >= 2 && bytes[0].is_ascii_alphabetic() && bytes[1] == b':' {
        let upper_drive = (bytes[0] as char).to_ascii_uppercase();
        normalized = format!("{upper_drive}{}", &normalized[1..]);
    }
    normalized
}

fn path_compare_key(path: &str) -> String {
    normalize_windows_path(path).to_lowercase()
}

pub fn paths_equal_ignore_case(left: &str, right: &str) -> bool {
    let l = path_compare_key(left);
    let r = path_compare_key(right);
    !l.is_empty() && l == r
}

pub fn path_is_under_root(candidate: &str, root: &str) -> bool {
    let cand_key = path_compare_key(candidate);
    let root_key = path_compare_key(root);
    if cand_key.is_empty() || root_key.is_empty() {
        return false;
    }
    cand_key == root_key
        || cand_key
            .strip_prefix(&root_key)
            .map(|rest| rest.starts_with('\\'))
            .unwrap_or(false)
}

pub fn is_existing_file(path: &str) -> bool {
    Path::new(path).is_file()
}

pub fn is_existing_directory(path: &str) -> bool {
    Path::new(path).is_dir()
}

fn has_exact_file_name_ignore_case(path: &str, expected: &str) -> bool {
    let normalized = normalize_windows_path(path);
    if normalized.is_empty() {
        return false;
    }
    Path::new(&normalized)
        .file_name()
        .map(|name| name.to_string_lossy().eq_ignore_ascii_case(expected))
        .unwrap_or(false)
}

pub fn is_valid_allegro_executable(path: &str) -> bool {
    let normalized = normalize_windows_path(path);
    !normalized.is_empty()
        && !is_slow_or_remote_discovery_path(&normalized)
        && has_exact_file_name_ignore_case(&normalized, "allegro.exe")
        && is_existing_file(&normalized)
}

pub fn is_valid_capture_executable(path: &str) -> bool {
    let normalized = normalize_windows_path(path);
    !normalized.is_empty()
        && !is_slow_or_remote_discovery_path(&normalized)
        && has_exact_file_name_ignore_case(&normalized, "capture.exe")
        && is_existing_file(&normalized)
}

fn try_read_directory_names(base_dir: &str) -> Vec<String> {
    fs::read_dir(base_dir)
        .ok()
        .into_iter()
        .flat_map(|entries| entries.flatten())
        .filter_map(|entry| {
            entry
                .file_type()
                .ok()
                .filter(|file_type| file_type.is_dir())
                .map(|_| entry.file_name().to_string_lossy().to_string())
        })
        .collect()
}

fn version_score_from_path(target_path: &str) -> i32 {
    let regex = Regex::new(r"(?i)(?:SPB|OrCAD(?:[_-]?X)?|Allegro(?:[_-]?X)?)[_-]?(\d+)(?:\.(\d+))?")
        .expect("valid regex");
    let Some(captures) = regex.captures(target_path) else {
        return 0;
    };
    let major = captures
        .get(1)
        .and_then(|item| item.as_str().parse::<i32>().ok())
        .unwrap_or(0);
    let minor = captures
        .get(2)
        .and_then(|item| item.as_str().parse::<i32>().ok())
        .unwrap_or(0);
    major * 100 + minor
}

fn version_sort_score(version_label: &str) -> i32 {
    let strict = version_score_from_path(version_label);
    if strict > 0 {
        return strict;
    }
    let bare = Regex::new(r"^v?(\d+)\.(\d+)(?:[_-].*)?$").expect("valid regex");
    if let Some(captures) = bare.captures(version_label.trim()) {
        let major = captures
            .get(1)
            .and_then(|item| item.as_str().parse::<i32>().ok())
            .unwrap_or(0);
        let minor = captures
            .get(2)
            .and_then(|item| item.as_str().parse::<i32>().ok())
            .unwrap_or(0);
        if (15..=99).contains(&major) {
            return major * 100 + minor;
        }
    }
    0
}

pub fn cadence_version_from_path(target_path: &str) -> String {
    let normalized = target_path.replace('\\', "/");
    for part in normalized.split('/') {
        if version_score_from_path(part) > 0 {
            return part.to_string();
        }
    }
    String::new()
}

pub fn cadence_install_root_from_path(target_path: &str) -> Option<String> {
    let normalized = normalize_windows_path(target_path);
    if normalized.is_empty() {
        return None;
    }

    let mut root = PathBuf::new();
    for component in Path::new(&normalized).components() {
        root.push(component.as_os_str());
        if version_score_from_path(&component.as_os_str().to_string_lossy()) > 0 {
            let value = normalize_windows_path(root.to_string_lossy());
            return is_existing_directory(&value).then_some(value);
        }
    }
    None
}

pub fn discover_cadence_version() -> String {
    discover_cadence_installations()
        .into_iter()
        .map(|installation| installation.version)
        .max_by(|left, right| {
            version_score_from_path(left)
                .cmp(&version_score_from_path(right))
                .then_with(|| left.cmp(right))
        })
        .unwrap_or_default()
}

fn read_registry_env_var_raw(name: &str) -> Option<String> {
    for (hive, subkey) in [
        (HKEY_CURRENT_USER, "Environment"),
        (
            HKEY_LOCAL_MACHINE,
            r"SYSTEM\CurrentControlSet\Control\Session Manager\Environment",
        ),
    ] {
        if let Ok(key) = RegKey::predef(hive).open_subkey_with_flags(subkey, KEY_READ) {
            if let Ok(val) = key.get_value::<String, _>(name) {
                let trimmed = trimmed_path_candidate(&val);
                if !trimmed.is_empty() {
                    return Some(trimmed);
                }
            }
        }
    }
    None
}

pub fn system_default_cadence_root() -> Option<String> {
    let raw = std::env::var("CDSROOT")
        .ok()
        .filter(|v| !v.trim().is_empty())
        .or_else(|| read_registry_env_var_raw("CDSROOT"))?;
    let normalized = normalize_windows_path(&raw);
    if normalized.is_empty() || is_slow_or_remote_discovery_path(&normalized) {
        return None;
    }
    if let Some(root) = cadence_install_root_from_path(&normalized) {
        return Some(root);
    }
    if let Some(inferred) = infer_root_above_tools_dir(Path::new(&normalized)) {
        return Some(inferred);
    }
    is_existing_directory(&normalized).then_some(normalized)
}

pub fn discover_cadence_installations() -> Vec<CadenceInstallation> {
    discover_cadence_installations_from_paths(&[])
}

pub fn discover_cadence_installations_from_paths(paths: &[String]) -> Vec<CadenceInstallation> {
    let mut roots: BTreeMap<String, String> = BTreeMap::new();
    let mut custom_root_keys: BTreeSet<String> = BTreeSet::new();

    for path in paths {
        let normalized = normalize_windows_path(path);
        if normalized.is_empty() || is_slow_or_remote_discovery_path(&normalized) {
            continue;
        }
        collect_cadence_installation_roots_from_path(
            &normalized,
            &mut roots,
            &mut custom_root_keys,
        );
        if let Some(inferred) = infer_cadence_root_from_path(&normalized) {
            custom_root_keys.insert(path_compare_key(&inferred));
            insert_root_dedup(&mut roots, inferred);
        }
    }
    for root in collect_running_cadence_roots() {
        if !is_slow_or_remote_discovery_path(&root) {
            custom_root_keys.insert(path_compare_key(&root));
            insert_root_dedup(&mut roots, root);
        }
    }
    for root in collect_env_cadence_roots()
        .into_iter()
        .chain(collect_common_cadence_roots())
        .chain(query_cadence_install_roots())
    {
        collect_cadence_installation_roots_from_path(&root, &mut roots, &mut custom_root_keys);
    }

    let system_default = system_default_cadence_root().unwrap_or_default();
    let mut installations = roots
        .into_values()
        .filter_map(|root| {
            let allow_custom = custom_root_keys.contains(&path_compare_key(&root));
            build_cadence_installation(&root, allow_custom, &system_default)
        })
        .collect::<Vec<_>>();
    installations.sort_by(|left, right| {
        version_sort_score(&right.version)
            .cmp(&version_sort_score(&left.version))
            .then_with(|| left.root.to_lowercase().cmp(&right.root.to_lowercase()))
    });
    installations
}

pub fn resolve_cadence_env(
    settings: &SettingsState,
    override_root: Option<&str>,
) -> CadenceEnvStatus {
    let mut hints = Vec::new();
    if let Some(ovr) = override_root.map(str::trim).filter(|v| !v.is_empty()) {
        hints.push(ovr.to_string());
    }
    if !settings.cadence_root.trim().is_empty() {
        hints.push(settings.cadence_root.clone());
    }
    if !settings.allegro_exe.trim().is_empty() {
        hints.push(settings.allegro_exe.clone());
    }
    if !settings.capture_exe.trim().is_empty() {
        hints.push(settings.capture_exe.clone());
    }

    let system_default_root = system_default_cadence_root().unwrap_or_default();
    let mut installations = discover_cadence_installations_from_paths(&hints);

    // If an explicit override or configured cadence_root is a valid Cadence folder with a non-SPB
    // directory name, include it so custom layouts remain selectable.
    for explicit_candidate in [
        override_root.unwrap_or_default(),
        settings.cadence_root.as_str(),
    ] {
        let normalized = normalize_windows_path(explicit_candidate);
        if normalized.is_empty() || !is_existing_directory(&normalized) {
            continue;
        }
        let already_present = installations
            .iter()
            .any(|inst| paths_equal_ignore_case(&inst.root, &normalized));
        if !already_present {
            if let Some(custom) = build_cadence_installation(&normalized, true, &system_default_root)
            {
                installations.push(custom);
            }
        }
    }

    let find_matching_idx = |candidate: &str, list: &[CadenceInstallation]| -> Option<usize> {
        let normalized = normalize_windows_path(candidate);
        if normalized.is_empty() {
            return None;
        }
        if let Some(idx) = list
            .iter()
            .position(|inst| paths_equal_ignore_case(&inst.root, &normalized))
        {
            return Some(idx);
        }
        if let Some(inferred_root) = cadence_install_root_from_path(&normalized) {
            if let Some(idx) = list
                .iter()
                .position(|inst| paths_equal_ignore_case(&inst.root, &inferred_root))
            {
                return Some(idx);
            }
        }
        list.iter()
            .position(|inst| path_is_under_root(&normalized, &inst.root))
    };

    let active_idx = override_root
        .and_then(|r| find_matching_idx(r, &installations))
        .or_else(|| find_matching_idx(&settings.cadence_root, &installations))
        .or_else(|| find_matching_idx(&settings.allegro_exe, &installations))
        .or_else(|| find_matching_idx(&settings.capture_exe, &installations))
        .or_else(|| {
            if !system_default_root.is_empty() {
                installations.iter().position(|inst| inst.is_system_default)
            } else {
                None
            }
        })
        .or_else(|| (!installations.is_empty()).then_some(0));

    if let Some(idx) = active_idx {
        if let Some(active) = installations.get_mut(idx) {
            active.is_active = true;
        }
    }

    if let Some(active) = active_idx.and_then(|idx| installations.get(idx)).cloned() {
        let allegro_exe = active
            .allegro_exe
            .clone()
            .or_else(|| {
                let configured = normalize_windows_path(&settings.allegro_exe);
                (is_valid_allegro_executable(&configured)
                    && path_is_under_root(&configured, &active.root))
                .then_some(configured)
            })
            .unwrap_or_default();
        let capture_exe = active
            .capture_exe
            .clone()
            .or_else(|| {
                let configured = normalize_windows_path(&settings.capture_exe);
                (is_valid_capture_executable(&configured)
                    && path_is_under_root(&configured, &active.root))
                .then_some(configured)
            })
            .unwrap_or_default();

        return CadenceEnvStatus {
            detected: true,
            version: active.version.clone(),
            root: active.root.clone(),
            allegro_exe: allegro_exe.clone(),
            capture_exe: capture_exe.clone(),
            has_olb_tcl: active.has_olb_tcl,
            has_allegro: !allegro_exe.is_empty(),
            has_capture: !capture_exe.is_empty(),
            active_root: active.root.clone(),
            system_default_root,
            installations,
        };
    }

    let fallback_allegro = {
        let configured = normalize_windows_path(&settings.allegro_exe);
        if is_valid_allegro_executable(&configured) {
            configured
        } else {
            String::new()
        }
    };
    let fallback_capture = {
        let configured = normalize_windows_path(&settings.capture_exe);
        if is_valid_capture_executable(&configured) {
            configured
        } else {
            String::new()
        }
    };

    CadenceEnvStatus {
        detected: !fallback_allegro.is_empty() || !fallback_capture.is_empty(),
        version: cadence_version_from_path(&fallback_allegro),
        root: normalize_windows_path(&settings.cadence_root),
        allegro_exe: fallback_allegro.clone(),
        capture_exe: fallback_capture.clone(),
        has_olb_tcl: false,
        has_allegro: !fallback_allegro.is_empty(),
        has_capture: !fallback_capture.is_empty(),
        active_root: normalize_windows_path(&settings.cadence_root),
        system_default_root,
        installations,
    }
}

fn insert_root_dedup(target: &mut BTreeMap<String, String>, root: String) {
    let normalized = normalize_windows_path(&root);
    if normalized.is_empty() {
        return;
    }
    let key = path_compare_key(&normalized);
    target.entry(key).or_insert(normalized);
}

fn infer_root_above_tools_dir(path: &Path) -> Option<String> {
    let mut cur = Some(path);
    while let Some(dir) = cur {
        if dir
            .file_name()
            .map(|n| n.to_string_lossy().eq_ignore_ascii_case("tools"))
            .unwrap_or(false)
        {
            if let Some(parent) = dir.parent() {
                let norm = normalize_windows_path(parent.to_string_lossy());
                if !norm.is_empty() && is_existing_directory(&norm) {
                    return Some(norm);
                }
            }
        }
        cur = dir.parent();
    }
    None
}

fn has_cadence_tools_layout(dir: &Path) -> bool {
    const MARKER_EXES: &[&[&str]] = &[
        &["tools", "bin", "allegro.exe"],
        &["tools", "pcb", "bin", "allegro.exe"],
        &["tools", "capture", "capture.exe"],
        &["tools", "bin", "capture.exe"],
    ];
    for rel in MARKER_EXES {
        let mut p = dir.to_path_buf();
        for seg in *rel {
            p.push(seg);
        }
        if p.is_file() {
            return true;
        }
    }
    false
}

fn collect_cadence_installation_roots_from_path(
    path: &str,
    target: &mut BTreeMap<String, String>,
    custom_root_keys: &mut BTreeSet<String>,
) {
    let normalized = normalize_windows_path(path);
    if normalized.is_empty() {
        return;
    }

    if let Some(root) = cadence_install_root_from_path(&normalized) {
        insert_root_dedup(target, root);
        return;
    }

    if let Some(above_tools) = infer_root_above_tools_dir(Path::new(&normalized)) {
        if has_cadence_tools_layout(Path::new(&above_tools)) {
            custom_root_keys.insert(path_compare_key(&above_tools));
            insert_root_dedup(target, above_tools);
            return;
        }
    }

    let root = Path::new(&normalized);
    let scan_dir = if root.is_file() {
        root.parent()
    } else {
        Some(root)
    };
    let Some(scan_dir) = scan_dir.filter(|value| value.is_dir()) else {
        return;
    };

    if has_cadence_tools_layout(scan_dir) {
        let direct = normalize_windows_path(scan_dir.to_string_lossy());
        custom_root_keys.insert(path_compare_key(&direct));
        insert_root_dedup(target, direct);
        return;
    }

    let Ok(entries) = fs::read_dir(scan_dir) else {
        return;
    };
    for entry in entries.flatten() {
        let Ok(file_type) = entry.file_type() else {
            continue;
        };
        if !file_type.is_dir() {
            continue;
        }
        let entry_path = entry.path();
        let name = entry.file_name().to_string_lossy().to_string();
        if version_score_from_path(&name) > 0 {
            let child = normalize_windows_path(entry_path.to_string_lossy());
            if is_existing_directory(&child) {
                insert_root_dedup(target, child);
            }
        } else if has_cadence_tools_layout(&entry_path) {
            let child = normalize_windows_path(entry_path.to_string_lossy());
            if is_existing_directory(&child) {
                custom_root_keys.insert(path_compare_key(&child));
                insert_root_dedup(target, child);
            }
        }
    }
}

fn first_existing_relative_file(root: &Path, relatives: &[&[&str]]) -> Option<String> {
    for relative in relatives {
        let mut candidate = root.to_path_buf();
        for part in *relative {
            candidate.push(part);
        }
        let normalized = normalize_windows_path(candidate.to_string_lossy());
        if is_existing_file(&normalized) {
            return Some(normalized);
        }
    }
    None
}

fn build_cadence_installation(
    root: &str,
    allow_custom_name: bool,
    system_default_root: &str,
) -> Option<CadenceInstallation> {
    let normalized_root = normalize_windows_path(root);
    if normalized_root.is_empty() || !is_existing_directory(&normalized_root) {
        return None;
    }

    let mut version = cadence_version_from_path(&normalized_root);
    if version.is_empty() {
        if !allow_custom_name {
            return None;
        }
        version = Path::new(&normalized_root)
            .file_name()
            .map(|n| n.to_string_lossy().to_string())
            .filter(|n| !n.is_empty())
            .unwrap_or_else(|| "Custom".to_string());
    }

    let root_path = Path::new(&normalized_root);
    let allegro_exe = first_existing_relative_file(
        root_path,
        &[
            &["tools", "bin", "allegro.exe"],
            &["tools", "pcb", "bin", "allegro.exe"],
            &["allegro.exe"],
        ],
    );
    let capture_exe = first_existing_relative_file(
        root_path,
        &[
            &["tools", "capture", "capture.exe"],
            &["tools", "bin", "capture.exe"],
            &["capture.exe"],
        ],
    );
    let has_olb_tcl = olb_builder::locate_capture_tcl_toolchain(root_path).is_some();
    let has_allegro = allegro_exe.is_some();
    let has_capture = capture_exe.is_some();

    if !has_allegro && !has_capture && !has_olb_tcl {
        return None;
    }

    let is_system_default =
        !system_default_root.is_empty() && paths_equal_ignore_case(&normalized_root, system_default_root);

    Some(CadenceInstallation {
        version,
        root: normalized_root,
        allegro_exe,
        capture_exe,
        has_allegro,
        has_capture,
        has_olb_tcl,
        is_system_default,
        is_active: false,
    })
}

fn path_version_sort_score(target_path: &str) -> i32 {
    let strict = version_score_from_path(target_path);
    if strict > 0 {
        return strict;
    }
    for part in target_path.replace('\\', "/").split('/') {
        let s = version_sort_score(part);
        if s > 0 {
            return s;
        }
    }
    0
}

fn compare_candidate_paths(left: &str, right: &str) -> std::cmp::Ordering {
    path_version_sort_score(right)
        .cmp(&path_version_sort_score(left))
        .then_with(|| left.cmp(right))
}

fn trimmed_path_candidate(value: &str) -> String {
    value.trim().trim_matches('"').trim().to_string()
}

fn looks_like_windows_local_path(value: &str) -> bool {
    let bytes = value.as_bytes();
    bytes.len() >= 3
        && bytes[0].is_ascii_alphabetic()
        && bytes[1] == b':'
        && matches!(bytes[2], b'\\' | b'/')
}

fn collect_registry_roots_from_key(key: &RegKey, depth: usize, out: &mut Vec<String>) {
    const VALUE_NAMES: &[&str] = &[
        "ROOT",
        "Root",
        "InstallPath",
        "InstallLocation",
        "Path",
        "CDSROOT",
        "Targetdir",
        "TargetDir",
        "TARGETDIR",
        "Workingdir",
        "WorkingDir",
        "Home",
    ];

    for name in VALUE_NAMES {
        if let Ok(value) = key.get_value::<String, _>(name) {
            let normalized = normalize_windows_path(trimmed_path_candidate(&value));
            if !normalized.is_empty() {
                out.push(normalized);
            }
        }
    }

    // Also inspect dynamically named values (e.g. Cadence Switch Release stores entries like
    // `"SPB 16.6" = "E:\EDA\SPB_16.6"` and `"SPB 23.1" = "D:\Cadence\SPB_23.1"`).
    for (val_name, _) in key.enum_values().flatten() {
        if let Ok(raw_str) = key.get_value::<String, _>(&val_name) {
            let cleaned = trimmed_path_candidate(&raw_str);
            if looks_like_windows_local_path(&cleaned) {
                let normalized = normalize_windows_path(&cleaned);
                if !normalized.is_empty() {
                    out.push(normalized);
                }
            }
        }
    }

    if depth == 0 {
        return;
    }

    for subkey_name in key.enum_keys().flatten() {
        if let Ok(subkey) = key.open_subkey_with_flags(&subkey_name, KEY_READ) {
            collect_registry_roots_from_key(&subkey, depth - 1, out);
        }
    }
}

fn collect_registry_roots(root: winreg::HKEY, path: &str) -> Vec<String> {
    let hkey = RegKey::predef(root);
    let Ok(key) = hkey.open_subkey_with_flags(path, KEY_READ) else {
        return Vec::new();
    };

    let mut out = Vec::new();
    collect_registry_roots_from_key(&key, 3, &mut out);
    out
}

fn collect_uninstall_roots(root: winreg::HKEY, path: &str) -> Vec<String> {
    let hkey = RegKey::predef(root);
    let Ok(key) = hkey.open_subkey_with_flags(path, KEY_READ) else {
        return Vec::new();
    };

    key.enum_keys()
        .flatten()
        .filter_map(|subkey_name| key.open_subkey_with_flags(&subkey_name, KEY_READ).ok())
        .flat_map(|subkey| {
            let display_name = subkey
                .get_value::<String, _>("DisplayName")
                .unwrap_or_default();
            let lowered = display_name.to_lowercase();
            if !(lowered.contains("cadence")
                || lowered.contains("orcad")
                || lowered.contains("allegro")
                || lowered.contains("spb"))
            {
                return Vec::new();
            }

            let mut roots = Vec::new();
            if let Ok(value) = subkey.get_value::<String, _>("InstallLocation") {
                roots.push(value);
            }
            if let Ok(value) = subkey.get_value::<String, _>("DisplayIcon") {
                let icon_dir = PathBuf::from(trimmed_path_candidate(&value));
                if let Some(parent) = icon_dir.parent() {
                    roots.push(parent.to_string_lossy().to_string());
                }
            }
            roots
        })
        .map(|value| normalize_windows_path(trimmed_path_candidate(&value)))
        .filter(|value| !value.is_empty())
        .collect()
}

#[cfg(windows)]
fn windows_drive_type(letter: char) -> u32 {
    extern "system" {
        fn GetDriveTypeW(lp_root_path_name: *const u16) -> u32;
    }
    let upper = letter.to_ascii_uppercase();
    if !upper.is_ascii_alphabetic() {
        return 0;
    }
    let root_w: [u16; 4] = [upper as u16, b':' as u16, b'\\' as u16, 0];
    unsafe { GetDriveTypeW(root_w.as_ptr()) }
}

/// Returns true for UNC network paths (`\\server\share`) or drive letters backed by
/// network shares / optical drives / missing roots that could stall speculative startup scans.
fn is_slow_or_remote_discovery_path(path: &str) -> bool {
    let normalized = normalize_windows_path(path);
    if normalized.is_empty() {
        return true;
    }
    if normalized.starts_with("\\\\") {
        return true;
    }
    #[cfg(windows)]
    {
        const DRIVE_NO_ROOT_DIR: u32 = 1;
        const DRIVE_REMOTE: u32 = 4;
        const DRIVE_CDROM: u32 = 5;
        let bytes = normalized.as_bytes();
        if bytes.len() >= 2 && bytes[0].is_ascii_alphabetic() && bytes[1] == b':' {
            let dtype = windows_drive_type(bytes[0] as char);
            if matches!(dtype, DRIVE_NO_ROOT_DIR | DRIVE_REMOTE | DRIVE_CDROM) {
                return true;
            }
        }
    }
    false
}

#[cfg(windows)]
pub(crate) fn existing_fixed_drive_letters() -> Vec<char> {
    extern "system" {
        fn GetLogicalDrives() -> u32;
    }
    const DRIVE_FIXED: u32 = 3;
    const DRIVE_RAMDISK: u32 = 6;
    let mask = unsafe { GetLogicalDrives() };
    let mut drives = Vec::new();
    for idx in 0..26u8 {
        if (mask & (1u32 << idx)) == 0 {
            continue;
        }
        let letter = (b'A' + idx) as char;
        let dtype = windows_drive_type(letter);
        if matches!(dtype, DRIVE_FIXED | DRIVE_RAMDISK) {
            drives.push(letter);
        }
    }
    drives
}

#[cfg(not(windows))]
pub(crate) fn existing_fixed_drive_letters() -> Vec<char> {
    vec!['C', 'D', 'E', 'F', 'G', 'H']
}

pub fn query_cadence_install_roots() -> Vec<String> {
    let mut roots = BTreeSet::new();

    for (root, path) in [
        (
            HKEY_LOCAL_MACHINE,
            r"SOFTWARE\Microsoft\Windows\CurrentVersion\Uninstall",
        ),
        (
            HKEY_LOCAL_MACHINE,
            r"SOFTWARE\WOW6432Node\Microsoft\Windows\CurrentVersion\Uninstall",
        ),
        (
            HKEY_CURRENT_USER,
            r"SOFTWARE\Microsoft\Windows\CurrentVersion\Uninstall",
        ),
    ] {
        for value in collect_uninstall_roots(root, path) {
            if !is_slow_or_remote_discovery_path(&value) {
                roots.insert(value);
            }
        }
    }

    for (root, path) in [
        (HKEY_LOCAL_MACHINE, r"SOFTWARE\Cadence Design Systems"),
        (
            HKEY_LOCAL_MACHINE,
            r"SOFTWARE\WOW6432Node\Cadence Design Systems",
        ),
        (HKEY_CURRENT_USER, r"Software\Cadence Design Systems"),
        (
            HKEY_CURRENT_USER,
            r"Software\Cadence Design Systems\Cadence Switch Release",
        ),
    ] {
        for value in collect_registry_roots(root, path) {
            if !is_slow_or_remote_discovery_path(&value) {
                roots.insert(value);
            }
        }
    }

    roots.into_iter().collect()
}

pub fn collect_env_cadence_roots() -> Vec<String> {
    let mut roots = BTreeSet::new();
    for var_name in [
        "CDSROOT",
        "CDSHOME",
        "CONCEPT_INST_DIR",
        "CHDL_LIB_INST_DIR",
        "SIGRITY_EDA_DIR",
        "CDS_INST_DIR",
    ] {
        for raw_val in [
            std::env::var(var_name).ok(),
            read_registry_env_var_raw(var_name),
        ]
        .into_iter()
        .flatten()
        {
            let normalized = normalize_windows_path(&raw_val);
            if !normalized.is_empty() && !is_slow_or_remote_discovery_path(&normalized) {
                roots.insert(normalized);
            }
        }
    }
    let mut path_sources = Vec::new();
    if let Ok(proc_path) = std::env::var("PATH") {
        path_sources.push(proc_path);
    }
    for (hive, subkey) in [
        (HKEY_CURRENT_USER, "Environment"),
        (
            HKEY_LOCAL_MACHINE,
            r"SYSTEM\CurrentControlSet\Control\Session Manager\Environment",
        ),
    ] {
        if let Ok(key) = RegKey::predef(hive).open_subkey_with_flags(subkey, KEY_READ) {
            if let Ok(reg_path) = key.get_value::<String, _>("Path") {
                path_sources.push(reg_path);
            }
        }
    }
    for path_var in path_sources {
        for segment in path_var.split(';') {
            let normalized = normalize_windows_path(segment);
            if normalized.is_empty() || is_slow_or_remote_discovery_path(&normalized) {
                continue;
            }
            let lower = normalized.to_lowercase();
            if version_score_from_path(&normalized) > 0
                || lower.contains("cadence")
                || lower.contains("orcad")
                || lower.contains("allegro")
                || lower.contains("\\spb")
            {
                roots.insert(normalized);
            }
        }
    }
    roots.into_iter().collect()
}

pub fn collect_common_cadence_roots() -> Vec<String> {
    let mut roots = Vec::new();
    for drive in existing_fixed_drive_letters() {
        for container in [
            format!(r"{}:\Cadence", drive),
            format!(r"{}:\OrCAD", drive),
            format!(r"{}:\Program Files\Cadence", drive),
            format!(r"{}:\Program Files (x86)\Cadence", drive),
            format!(r"{}:\Program Files\OrCAD", drive),
            format!(r"{}:\Program Files (x86)\OrCAD", drive),
        ] {
            if is_existing_directory(&container) {
                roots.push(container.clone());
                for child_name in try_read_directory_names(&container) {
                    let candidate = format!(r"{}\{}", container, child_name);
                    if version_score_from_path(&child_name) > 0
                        || has_cadence_tools_layout(Path::new(&candidate))
                    {
                        roots.push(candidate);
                    }
                }
            }
        }
    }
    roots
}

fn add_allegro_candidates_from_root(root_path: &str, target: &mut BTreeSet<String>) {
    let normalized_root = normalize_windows_path(root_path);
    if normalized_root.is_empty() || is_slow_or_remote_discovery_path(&normalized_root) {
        return;
    }

    let mut push_candidate = |candidate_path: PathBuf| {
        let normalized = normalize_windows_path(candidate_path.to_string_lossy());
        if is_valid_allegro_executable(&normalized) {
            target.insert(normalized);
        }
    };

    if is_existing_file(&normalized_root) {
        push_candidate(PathBuf::from(&normalized_root));
        return;
    }
    if !is_existing_directory(&normalized_root) {
        return;
    }

    let root = PathBuf::from(&normalized_root);
    push_candidate(root.join("allegro.exe"));
    push_candidate(root.join("tools").join("bin").join("allegro.exe"));
    push_candidate(
        root.join("tools")
            .join("pcb")
            .join("bin")
            .join("allegro.exe"),
    );

    for child_name in try_read_directory_names(&normalized_root) {
        let child_dir = root.join(&child_name);
        if version_sort_score(&child_name) > 0 || has_cadence_tools_layout(&child_dir) {
            push_candidate(child_dir.join("tools").join("bin").join("allegro.exe"));
            push_candidate(
                child_dir
                    .join("tools")
                    .join("pcb")
                    .join("bin")
                    .join("allegro.exe"),
            );
        }
    }
}

fn add_capture_candidates_from_root(root_path: &str, target: &mut BTreeSet<String>) {
    let normalized_root = normalize_windows_path(root_path);
    if normalized_root.is_empty() || is_slow_or_remote_discovery_path(&normalized_root) {
        return;
    }

    let mut push_candidate = |candidate_path: PathBuf| {
        let normalized = normalize_windows_path(candidate_path.to_string_lossy());
        if is_valid_capture_executable(&normalized) {
            target.insert(normalized);
        }
    };

    if is_existing_file(&normalized_root) {
        push_candidate(PathBuf::from(&normalized_root));
        return;
    }
    if !is_existing_directory(&normalized_root) {
        return;
    }

    let root = PathBuf::from(&normalized_root);
    push_candidate(root.join("capture.exe"));
    push_candidate(root.join("tools").join("capture").join("capture.exe"));
    push_candidate(root.join("tools").join("bin").join("capture.exe"));

    for child_name in try_read_directory_names(&normalized_root) {
        let child_dir = root.join(&child_name);
        if version_sort_score(&child_name) > 0 || has_cadence_tools_layout(&child_dir) {
            push_candidate(child_dir.join("tools").join("capture").join("capture.exe"));
            push_candidate(child_dir.join("tools").join("bin").join("capture.exe"));
        }
    }
}

pub fn discover_allegro_executables(payload: &AutoDetectPayload) -> AutoDetectResult {
    let timeout_ms = payload.timeout_ms.unwrap_or(DEFAULT_TIMEOUT_MS).max(1);
    let deadline = Instant::now() + Duration::from_millis(timeout_ms);
    let preferred = payload
        .preferred_path
        .as_deref()
        .map(normalize_windows_path)
        .unwrap_or_default();
    let mut candidate_roots = BTreeSet::new();
    let mut candidates = BTreeSet::new();

    if !preferred.is_empty() && !is_slow_or_remote_discovery_path(&preferred) {
        if is_existing_file(&preferred) {
            if is_valid_allegro_executable(&preferred) {
                candidates.insert(preferred.clone());
                if let Some(root) = infer_cadence_root_from_exe(Path::new(&preferred)) {
                    candidate_roots.insert(normalize_windows_path(root.to_string_lossy()));
                }
            }
        } else if is_existing_directory(&preferred) {
            candidate_roots.insert(preferred.clone());
        }
    }

    if Instant::now() < deadline {
        for value in collect_running_cadence_roots() {
            candidate_roots.insert(value);
        }
    }
    if Instant::now() < deadline {
        for value in collect_env_cadence_roots() {
            candidate_roots.insert(value);
        }
    }
    if Instant::now() < deadline {
        for value in collect_common_cadence_roots() {
            candidate_roots.insert(value);
        }
    }
    if Instant::now() < deadline {
        for value in query_cadence_install_roots() {
            candidate_roots.insert(value);
        }
    }

    for root in candidate_roots {
        if Instant::now() >= deadline {
            break;
        }
        add_allegro_candidates_from_root(&root, &mut candidates);
    }

    let preferred_root = infer_cadence_root_from_path(&preferred)
        .or_else(|| {
            (!preferred.is_empty() && is_existing_directory(&preferred)).then_some(preferred.clone())
        })
        .unwrap_or_default();
    let mut ordered = candidates.into_iter().collect::<Vec<_>>();
    ordered.sort_by(|left, right| {
        let left_matches = !preferred_root.is_empty() && path_is_under_root(left, &preferred_root);
        let right_matches = !preferred_root.is_empty() && path_is_under_root(right, &preferred_root);
        right_matches
            .cmp(&left_matches)
            .then_with(|| compare_candidate_paths(left, right))
    });
    let best_path = ordered.first().cloned().unwrap_or_default();
    AutoDetectResult {
        found: !best_path.is_empty(),
        path: best_path,
        candidates: ordered,
    }
}

pub fn discover_capture_executables(payload: &AutoDetectPayload) -> AutoDetectResult {
    let timeout_ms = payload.timeout_ms.unwrap_or(DEFAULT_TIMEOUT_MS).max(1);
    let deadline = Instant::now() + Duration::from_millis(timeout_ms);
    let preferred = payload
        .preferred_path
        .as_deref()
        .map(normalize_windows_path)
        .unwrap_or_default();
    let mut candidate_roots = BTreeSet::new();
    let mut candidates = BTreeSet::new();

    if !preferred.is_empty() && !is_slow_or_remote_discovery_path(&preferred) {
        if is_existing_file(&preferred) {
            if is_valid_capture_executable(&preferred) {
                candidates.insert(preferred.clone());
                if let Some(root) = infer_cadence_root_from_exe(Path::new(&preferred)) {
                    candidate_roots.insert(normalize_windows_path(root.to_string_lossy()));
                }
            }
        } else if is_existing_directory(&preferred) {
            candidate_roots.insert(preferred.clone());
        }
    }

    if Instant::now() < deadline {
        for value in collect_running_cadence_roots() {
            candidate_roots.insert(value);
        }
    }
    if Instant::now() < deadline {
        for value in collect_env_cadence_roots() {
            candidate_roots.insert(value);
        }
    }
    if Instant::now() < deadline {
        for value in collect_common_cadence_roots() {
            candidate_roots.insert(value);
        }
    }
    if Instant::now() < deadline {
        for value in query_cadence_install_roots() {
            candidate_roots.insert(value);
        }
    }

    for root in candidate_roots {
        if Instant::now() >= deadline {
            break;
        }
        add_capture_candidates_from_root(&root, &mut candidates);
    }

    let preferred_root = infer_cadence_root_from_path(&preferred)
        .or_else(|| {
            (!preferred.is_empty() && is_existing_directory(&preferred)).then_some(preferred.clone())
        })
        .unwrap_or_default();
    let mut ordered = candidates.into_iter().collect::<Vec<_>>();
    ordered.sort_by(|left, right| {
        let left_matches = !preferred_root.is_empty() && path_is_under_root(left, &preferred_root);
        let right_matches = !preferred_root.is_empty() && path_is_under_root(right, &preferred_root);
        right_matches
            .cmp(&left_matches)
            .then_with(|| compare_candidate_paths(left, right))
    });
    let best_path = ordered.first().cloned().unwrap_or_default();
    AutoDetectResult {
        found: !best_path.is_empty(),
        path: best_path,
        candidates: ordered,
    }
}

fn query_font_names_from_registry(root: winreg::HKEY, path: &str) -> Vec<String> {
    let hkey = RegKey::predef(root);
    let Ok(key) = hkey.open_subkey_with_flags(path, KEY_READ) else {
        return Vec::new();
    };
    let suffix = Regex::new(r"\s*\((TrueType|OpenType|All Res)\)$").expect("valid regex");
    let style = Regex::new(
        r"\s+(Regular|Bold|Italic|Oblique|Light|SemiBold|Semi Bold|DemiBold|Medium|Black|Narrow|Condensed|Heavy|Thin|ExtraLight|UltraLight|常规|标准|粗体|斜体|粗斜体|细体|中等|半粗|特粗|窄体)$",
    )
    .expect("valid regex");

    key.enum_values()
        .flatten()
        .flat_map(|(name, _)| {
            let normalized = suffix.replace(&name, "").to_string();
            normalized
                .split('&')
                .map(|alias| style.replace(alias.trim(), "").trim().to_string())
                .filter(|name| !name.is_empty())
                .collect::<Vec<_>>()
        })
        .collect()
}

pub fn query_system_font_families() -> Vec<String> {
    let mut fonts = BTreeSet::new();
    for (root, path) in [
        (
            HKEY_LOCAL_MACHINE,
            r"SOFTWARE\Microsoft\Windows NT\CurrentVersion\Fonts",
        ),
        (
            HKEY_CURRENT_USER,
            r"SOFTWARE\Microsoft\Windows NT\CurrentVersion\Fonts",
        ),
    ] {
        for font in query_font_names_from_registry(root, path) {
            fonts.insert(font);
        }
    }
    fonts.into_iter().collect()
}

fn normalized_image_name(exe_path_or_default: &str) -> String {
    let cleaned = normalize_windows_path(exe_path_or_default);
    if cleaned.is_empty() {
        return String::new();
    }
    Path::new(&cleaned)
        .file_name()
        .map(|value| value.to_string_lossy().to_lowercase())
        .filter(|value| !value.is_empty())
        .unwrap_or_else(|| cleaned.to_lowercase())
}

fn resolve_process_image_name(exe_path_or_default: &str, default_image: &str) -> String {
    let image = normalized_image_name(exe_path_or_default);
    if image.ends_with(".exe") {
        image
    } else {
        default_image.to_ascii_lowercase()
    }
}

fn is_cached_process_running(
    image_name_lower: &str,
    cache: &Mutex<ProcessCache>,
) -> Option<bool> {
    if image_name_lower.is_empty() {
        return Some(false);
    }

    let guard = cache.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
    if guard.image_name == image_name_lower
        && guard
            .expires_at
            .map(|value| value > Instant::now())
            .unwrap_or(false)
    {
        return Some(guard.value);
    }
    None
}

fn store_process_cache(image_name_lower: &str, value: bool, cache: &Mutex<ProcessCache>) {
    if image_name_lower.is_empty() {
        return;
    }
    let mut guard = cache.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
    guard.image_name = image_name_lower.to_string();
    guard.value = value;
    guard.expires_at = Some(Instant::now() + PROCESS_CACHE_TTL_MS);
}

fn matches_external_process_entries<I, S>(
    entries: I,
    image_name_lower: &str,
    excluded_pids: Option<&BTreeSet<u32>>,
) -> bool
where
    I: IntoIterator<Item = (u32, S)>,
    S: AsRef<str>,
{
    if image_name_lower.is_empty() {
        return false;
    }
    for (pid, exe_name) in entries {
        if !exe_name.as_ref().eq_ignore_ascii_case(image_name_lower) {
            continue;
        }
        if let Some(excluded) = excluded_pids {
            if excluded.contains(&pid) {
                continue;
            }
        }
        return true;
    }
    false
}

#[cfg(windows)]
mod win32_process_snapshot {
    use std::{ffi::c_void, mem};

    const TH32CS_SNAPPROCESS: u32 = 0x0000_0002;
    const MAX_PATH: usize = 260;

    #[repr(C)]
    pub struct ProcessEntry32W {
        pub dw_size: u32,
        pub cnt_usage: u32,
        pub th32_process_id: u32,
        pub th32_default_heap_id: usize,
        pub th32_module_id: u32,
        pub cnt_threads: u32,
        pub th32_parent_process_id: u32,
        pub pc_pri_class_base: i32,
        pub dw_flags: u32,
        pub sz_exe_file: [u16; MAX_PATH],
    }

    impl ProcessEntry32W {
        pub fn zeroed_with_size() -> Self {
            Self {
                dw_size: mem::size_of::<Self>() as u32,
                cnt_usage: 0,
                th32_process_id: 0,
                th32_default_heap_id: 0,
                th32_module_id: 0,
                cnt_threads: 0,
                th32_parent_process_id: 0,
                pc_pri_class_base: 0,
                dw_flags: 0,
                sz_exe_file: [0u16; MAX_PATH],
            }
        }

        pub fn exe_name(&self) -> String {
            let len = self
                .sz_exe_file
                .iter()
                .position(|&ch| ch == 0)
                .unwrap_or(self.sz_exe_file.len());
            String::from_utf16_lossy(&self.sz_exe_file[..len])
        }
    }

    struct SnapshotHandle(*mut c_void);

    impl Drop for SnapshotHandle {
        fn drop(&mut self) {
            unsafe {
                CloseHandle(self.0);
            }
        }
    }

    extern "system" {
        fn CreateToolhelp32Snapshot(dw_flags: u32, th32_process_id: u32) -> *mut c_void;
        fn Process32FirstW(h_snapshot: *mut c_void, lppe: *mut ProcessEntry32W) -> i32;
        fn Process32NextW(h_snapshot: *mut c_void, lppe: *mut ProcessEntry32W) -> i32;
        fn OpenProcess(dw_desired_access: u32, b_inherit_handle: i32, dw_process_id: u32) -> *mut c_void;
        fn QueryFullProcessImageNameW(
            h_process: *mut c_void,
            dw_flags: u32,
            lp_exe_name: *mut u16,
            lpdw_size: *mut u32,
        ) -> i32;
        fn CloseHandle(h_object: *mut c_void) -> i32;
        fn GetLastError() -> u32;
    }

    pub fn query_process_image_path(pid: u32) -> Option<String> {
        const PROCESS_QUERY_LIMITED_INFORMATION: u32 = 0x1000;
        let raw = unsafe { OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, 0, pid) };
        if raw.is_null() {
            return None;
        }
        let handle = SnapshotHandle(raw);
        let mut buf = vec![0u16; 1024];
        let mut size = buf.len() as u32;
        let ok = unsafe { QueryFullProcessImageNameW(handle.0, 0, buf.as_mut_ptr(), &mut size) };
        if ok == 0 || size == 0 {
            return None;
        }
        Some(String::from_utf16_lossy(&buf[..size as usize]))
    }

    /// Enumerates active Windows processes `(pid, parent_pid, exe_name)` directly via
    /// `CreateToolhelp32Snapshot`, avoiding external `tasklist.exe` subprocesses (which rely on
    /// WMI/PerfCounters and can hang). Retries briefly on `ERROR_BAD_LENGTH` (24) per Win32
    /// documentation when processes churn.
    pub fn snapshot_process_entries() -> Option<Vec<(u32, u32, String)>> {
        const ERROR_BAD_LENGTH: u32 = 24;
        const MAX_ATTEMPTS: usize = 4;
        let invalid = (-1isize) as *mut c_void;

        let mut handle: Option<SnapshotHandle> = None;
        for attempt in 0..MAX_ATTEMPTS {
            let raw = unsafe { CreateToolhelp32Snapshot(TH32CS_SNAPPROCESS, 0) };
            if !raw.is_null() && raw != invalid {
                handle = Some(SnapshotHandle(raw));
                break;
            }
            let err = unsafe { GetLastError() };
            if err != ERROR_BAD_LENGTH || attempt + 1 == MAX_ATTEMPTS {
                return None;
            }
            std::thread::sleep(std::time::Duration::from_millis(5));
        }
        let handle = handle?;

        let mut entries = Vec::new();
        let mut entry = ProcessEntry32W::zeroed_with_size();
        if unsafe { Process32FirstW(handle.0, &mut entry) } == 0 {
            return Some(entries);
        }

        loop {
            entries.push((
                entry.th32_process_id,
                entry.th32_parent_process_id,
                entry.exe_name(),
            ));
            entry.dw_size = mem::size_of::<ProcessEntry32W>() as u32;
            if unsafe { Process32NextW(handle.0, &mut entry) } == 0 {
                break;
            }
        }

        Some(entries)
    }

    pub fn snapshot_processes() -> Option<Vec<(u32, String)>> {
        snapshot_process_entries().map(|entries| {
            entries
                .into_iter()
                .map(|(pid, _, name)| (pid, name))
                .collect()
        })
    }
}

fn query_process_running(exe_path_or_default: &str, exclude_internal_allegro: bool) -> bool {
    let image_name = normalized_image_name(exe_path_or_default);
    if image_name.is_empty() {
        return false;
    }

    let excluded_snapshot = if exclude_internal_allegro {
        let guard = INTERNAL_ALLEGRO_PIDS
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        Some(guard.clone())
    } else {
        None
    };

    #[cfg(windows)]
    {
        let Some(entries) = win32_process_snapshot::snapshot_processes() else {
            return false;
        };
        matches_external_process_entries(entries, &image_name, excluded_snapshot.as_ref())
    }

    #[cfg(not(windows))]
    {
        let _ = excluded_snapshot;
        false
    }
}

/// Discovers Cadence SPB install roots directly from currently running `allegro.exe` /
/// `Capture.exe` processes (ignoring BoomFlow's own headless workers), so portable or
/// registry-less Cadence installs are always located accurately when running.
pub fn collect_running_cadence_roots() -> Vec<String> {
    #[cfg(windows)]
    {
        let excluded = INTERNAL_ALLEGRO_PIDS
            .lock()
            .map(|g| g.clone())
            .unwrap_or_default();
        let mut roots = BTreeMap::new();
        let Some(entries) = win32_process_snapshot::snapshot_processes() else {
            return Vec::new();
        };
        for (pid, name) in entries {
            if excluded.contains(&pid) {
                continue;
            }
            let lower = name.to_ascii_lowercase();
            if !matches!(lower.as_str(), "allegro.exe" | "apd.exe" | "sip.exe" | "capture.exe") {
                continue;
            }
            let Some(exe_path) = win32_process_snapshot::query_process_image_path(pid) else {
                continue;
            };
            let norm = normalize_windows_path(&exe_path);
            if norm.is_empty() || is_slow_or_remote_discovery_path(&norm) {
                continue;
            }
            if let Some(root) = cadence_install_root_from_path(&norm)
                .or_else(|| infer_cadence_root_from_exe(Path::new(&norm)).map(|p| normalize_windows_path(p.to_string_lossy())))
            {
                insert_root_dedup(&mut roots, root);
            }
        }
        roots.into_values().collect()
    }
    #[cfg(not(windows))]
    {
        Vec::new()
    }
}

const CADENCE_RELATED_PROCESS_NAMES: &[&str] = &[
    "allegro.exe",
    "apd.exe",
    "sip.exe",
    "padstack_editor.exe",
    "capture.exe",
    "boomflow.exe",
    "boomflow_bridge_server.exe",
    "boomflow-cadence-mcp.exe",
    "cdsservipc.exe",
];

#[derive(Debug, Clone)]
pub(crate) struct CadenceProcessDetail {
    pub pid: u32,
    pub parent_pid: u32,
    pub parent_alive: bool,
    pub name: String,
    pub exe_path: Option<String>,
}

pub(crate) fn list_cadence_related_processes() -> Vec<(u32, String)> {
    #[cfg(windows)]
    {
        win32_process_snapshot::snapshot_processes()
            .unwrap_or_default()
            .into_iter()
            .filter(|(_, name)| {
                let lower = name.to_ascii_lowercase();
                CADENCE_RELATED_PROCESS_NAMES
                    .iter()
                    .any(|target| lower == *target)
            })
            .collect()
    }
    #[cfg(not(windows))]
    {
        Vec::new()
    }
}

pub(crate) fn list_cadence_related_process_details() -> Vec<CadenceProcessDetail> {
    #[cfg(windows)]
    {
        let entries = win32_process_snapshot::snapshot_process_entries().unwrap_or_default();
        let live_pids: BTreeSet<u32> = entries.iter().map(|(pid, _, _)| *pid).collect();
        entries
            .into_iter()
            .filter(|(_, _, name)| {
                let lower = name.to_ascii_lowercase();
                CADENCE_RELATED_PROCESS_NAMES
                    .iter()
                    .any(|target| lower == *target)
            })
            .map(|(pid, parent_pid, name)| {
                let exe_path = win32_process_snapshot::query_process_image_path(pid)
                    .map(normalize_windows_path)
                    .filter(|p| !p.is_empty());
                CadenceProcessDetail {
                    pid,
                    parent_pid,
                    parent_alive: parent_pid != 0 && live_pids.contains(&parent_pid),
                    name,
                    exe_path,
                }
            })
            .collect()
    }
    #[cfg(not(windows))]
    {
        Vec::new()
    }
}

pub fn is_allegro_process_running(exe_path_or_default: &str) -> bool {
    let image_name = resolve_process_image_name(exe_path_or_default, "allegro.exe");
    if let Some(value) = is_cached_process_running(&image_name, &ALLEGRO_PROCESS_CACHE) {
        return value;
    }
    let value = query_process_running(&image_name, true);
    store_process_cache(&image_name, value, &ALLEGRO_PROCESS_CACHE);
    value
}

pub fn is_capture_process_running(exe_path_or_default: &str) -> bool {
    let image_name = resolve_process_image_name(exe_path_or_default, "capture.exe");
    if let Some(value) = is_cached_process_running(&image_name, &CAPTURE_PROCESS_CACHE) {
        return value;
    }
    let value = query_process_running(&image_name, false);
    store_process_cache(&image_name, value, &CAPTURE_PROCESS_CACHE);
    value
}

pub fn infer_cadence_root_from_exe(exe_path: &Path) -> Option<PathBuf> {
    let raw = exe_path.to_string_lossy();
    if let Some(root) = cadence_install_root_from_path(&raw) {
        return Some(PathBuf::from(root));
    }
    // Fallback for custom-named root: .../tools/bin/allegro.exe, .../tools/pcb/bin/allegro.exe,
    // or .../tools/capture/capture.exe -> always step above `tools`.
    let mut cur = exe_path.parent();
    while let Some(dir) = cur {
        if dir
            .file_name()
            .map(|n| n.to_string_lossy().eq_ignore_ascii_case("tools"))
            .unwrap_or(false)
        {
            if let Some(root) = dir.parent() {
                let normalized = normalize_windows_path(root.to_string_lossy());
                if !normalized.is_empty() && is_existing_directory(&normalized) {
                    return Some(PathBuf::from(normalized));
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
            let normalized = normalize_windows_path(parent.to_string_lossy());
            if !normalized.is_empty() && is_existing_directory(&normalized) {
                return Some(PathBuf::from(normalized));
            }
        }
    }
    None
}

pub fn infer_cadence_root_from_path(path: &str) -> Option<String> {
    let normalized = normalize_windows_path(path);
    if normalized.is_empty() || is_slow_or_remote_discovery_path(&normalized) {
        return None;
    }
    if let Some(root) = cadence_install_root_from_path(&normalized) {
        return Some(root);
    }
    if is_valid_allegro_executable(&normalized) || is_valid_capture_executable(&normalized) {
        return infer_cadence_root_from_exe(Path::new(&normalized))
            .map(|p| normalize_windows_path(p.to_string_lossy()));
    }
    if is_existing_directory(&normalized)
        && build_cadence_installation(&normalized, true, "").is_some()
    {
        return Some(normalized);
    }
    None
}

fn collect_cadence_bin_dirs(cadence_root: &Path) -> Vec<String> {
    const RELATIVES: &[&[&str]] = &[
        &["tools", "bin"],
        &["tools", "libutil", "bin"],
        &["tools", "pcb", "bin"],
        &["tools", "fet", "bin"],
        &["tools", "specctra", "bin"],
        &["tools", "capture"],
        &["tools", "tcltk", "8.4", "bin"],
        &["tools", "tcltk", "bin"],
        &["tcltk", "bin"],
        &["tools", "pspice"],
        &["tools", "pspice", "library"],
        &["openaccess", "bin", "win32", "opt"],
        &["openaccess", "bin", "win64", "opt"],
        &["tools", "bin64"],
    ];

    let mut dirs = Vec::new();
    let mut seen = BTreeSet::new();
    for rel in RELATIVES {
        let mut p = cadence_root.to_path_buf();
        for seg in *rel {
            p.push(seg);
        }
        if p.is_dir() {
            let normalized = normalize_windows_path(p.to_string_lossy());
            let key = path_compare_key(&normalized);
            if !key.is_empty() && seen.insert(key) {
                dirs.push(normalized);
            }
        }
    }
    dirs
}

fn is_foreign_cadence_path_entry(
    entry: &str,
    target_root: &str,
    foreign_roots: &[String],
) -> bool {
    let normalized = normalize_windows_path(entry);
    if normalized.is_empty() {
        return false;
    }
    if path_is_under_root(&normalized, target_root) {
        return false;
    }
    for foreign in foreign_roots {
        if !foreign.is_empty()
            && !paths_equal_ignore_case(foreign, target_root)
            && path_is_under_root(&normalized, foreign)
        {
            return true;
        }
    }
    let lower = normalized.to_lowercase();
    if lower
        .split('\\')
        .any(|segment| version_score_from_path(segment) > 0)
    {
        return true;
    }
    if lower.contains("\\openaccess\\bin\\win32")
        || lower.contains("\\openaccess\\bin\\win64")
        || ((lower.contains("\\cadence\\") || lower.contains("\\orcad\\"))
            && (lower.contains("\\tools\\bin")
                || lower.contains("\\tools\\libutil")
                || lower.contains("\\tools\\pcb")
                || lower.contains("\\tools\\fet")
                || lower.contains("\\tools\\specctra")
                || lower.contains("\\tools\\capture")
                || lower.contains("\\tools\\tcltk")
                || lower.contains("\\tcltk\\bin")
                || lower.contains("\\tools\\pspice")))
    {
        return true;
    }
    false
}

pub fn build_isolated_cadence_path_with_bins(
    cadence_root: &Path,
    target_bins: &[String],
    inherited_path: &str,
    foreign_roots: &[String],
) -> String {
    let target_root = normalize_windows_path(cadence_root.to_string_lossy());
    let mut parts: Vec<String> = Vec::new();
    let mut seen: BTreeSet<String> = BTreeSet::new();

    for bin in target_bins {
        let normalized = normalize_windows_path(bin);
        let key = path_compare_key(&normalized);
        if !key.is_empty() && seen.insert(key) {
            parts.push(normalized);
        }
    }

    for raw_entry in inherited_path.split(';') {
        let trimmed = raw_entry.trim().trim_matches('"').trim();
        if trimmed.is_empty() {
            continue;
        }
        if is_foreign_cadence_path_entry(trimmed, &target_root, foreign_roots) {
            continue;
        }
        let key = path_compare_key(trimmed);
        if !key.is_empty() && seen.insert(key) {
            parts.push(trimmed.to_string());
        }
    }

    parts.join(";")
}

fn collect_foreign_env_cadence_roots(target_root: &str) -> Vec<String> {
    let mut roots = Vec::new();
    for var_name in [
        "CDSROOT",
        "CONCEPT_INST_DIR",
        "CHDL_LIB_INST_DIR",
        "SIGRITY_EDA_DIR",
        "CDS_INST_DIR",
        "ALLEGRO_ROOT",
    ] {
        if let Ok(value) = std::env::var(var_name) {
            let normalized = normalize_windows_path(&value);
            if !normalized.is_empty() && !paths_equal_ignore_case(&normalized, target_root) {
                roots.push(normalized);
            }
        }
    }
    roots
}

pub fn build_isolated_cadence_path(cadence_root: &Path) -> String {
    let target_root = normalize_windows_path(cadence_root.to_string_lossy());
    let target_bins = collect_cadence_bin_dirs(cadence_root);
    let inherited_path = std::env::var("PATH").unwrap_or_default();
    let foreign_roots = collect_foreign_env_cadence_roots(&target_root);
    build_isolated_cadence_path_with_bins(cadence_root, &target_bins, &inherited_path, &foreign_roots)
}

/// Applies strict single-version Cadence environment isolation to a child process so multiple
/// side-by-side SPB versions (including 32-bit SPB 16.6 + 64-bit SPB 17.x/22.x/24.x) never load
/// mismatched DLLs (`0xc000007b`). Does not modify `HOME`.
pub fn apply_cadence_process_env(cmd: &mut Command, cadence_root: &Path) {
    let normalized_root = normalize_windows_path(cadence_root.to_string_lossy());
    if normalized_root.is_empty() {
        return;
    }

    let isolated_path = build_isolated_cadence_path(cadence_root);
    cmd.env("PATH", &isolated_path);
    cmd.env("CDSROOT", &normalized_root);
    cmd.env("CONCEPT_INST_DIR", &normalized_root);
    cmd.env("CHDL_LIB_INST_DIR", &normalized_root);

    for optional_var in ["SIGRITY_EDA_DIR", "CDS_INST_DIR", "ALLEGRO_ROOT"] {
        if std::env::var_os(optional_var).is_some() {
            cmd.env(optional_var, &normalized_root);
        }
    }

    let oa_upper = cadence_root.join("OpenAccess");
    let oa_lower = cadence_root.join("openaccess");
    if oa_upper.is_dir() {
        cmd.env("OA_HOME", normalize_windows_path(oa_upper.to_string_lossy()));
    } else if oa_lower.is_dir() {
        cmd.env("OA_HOME", normalize_windows_path(oa_lower.to_string_lossy()));
    } else {
        cmd.env_remove("OA_HOME");
    }

    if let Some(ascii_tmp) = crate::util::ascii_temp_override_dir() {
        let normalized_tmp = normalize_windows_path(ascii_tmp.to_string_lossy());
        cmd.env("TEMP", &normalized_tmp);
        cmd.env("TMP", &normalized_tmp);
    }
}

pub fn build_cadence_env_bat_lines(cadence_root: &Path) -> Vec<String> {
    let normalized_root = normalize_windows_path(cadence_root.to_string_lossy());
    if normalized_root.is_empty() {
        return Vec::new();
    }
    let mut lines = vec![
        format!("set \"CDSROOT={normalized_root}\""),
        format!("set \"CONCEPT_INST_DIR={normalized_root}\""),
        format!("set \"CHDL_LIB_INST_DIR={normalized_root}\""),
    ];
    let oa_upper = cadence_root.join("OpenAccess");
    let oa_lower = cadence_root.join("openaccess");
    if oa_upper.is_dir() {
        lines.push(format!(
            "set \"OA_HOME={}\"",
            normalize_windows_path(oa_upper.to_string_lossy())
        ));
    } else if oa_lower.is_dir() {
        lines.push(format!(
            "set \"OA_HOME={}\"",
            normalize_windows_path(oa_lower.to_string_lossy())
        ));
    }
    let isolated_path = build_isolated_cadence_path(cadence_root);
    if !isolated_path.is_empty() {
        lines.push(format!("set \"PATH={isolated_path}\""));
    }
    if let Some(ascii_tmp) = crate::util::ascii_temp_override_dir() {
        let normalized_tmp = normalize_windows_path(ascii_tmp.to_string_lossy());
        lines.push(format!("set \"TEMP={normalized_tmp}\""));
        lines.push(format!("set \"TMP={normalized_tmp}\""));
    }
    lines
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn isolated_path_strips_foreign_spb_versions_and_prepends_target() {
        let target_root = Path::new(r"E:\Cadence\SPB_17.4");
        let target_bins = vec![
            r"E:\Cadence\SPB_17.4\tools\bin".to_string(),
            r"E:\Cadence\SPB_17.4\tools\libutil\bin".to_string(),
            r"E:\Cadence\SPB_17.4\tools\pcb\bin".to_string(),
        ];
        let inherited = [
            r"C:\Cadence\SPB_16.6\tools\bin",
            r"C:\Cadence\SPB_16.6\openaccess\bin\win32\opt",
            r"C:\Windows\System32",
            r"F:\Cadence\SPB_17.2\tools\bin",
            r"e:\cadence\spb_17.4\tools\bin",
            r"C:\Program Files\Git\cmd",
            r"D:\CustomCadenceOld\tools\bin",
        ]
        .join(";");
        let foreign = vec![r"D:\CustomCadenceOld".to_string()];

        let result =
            build_isolated_cadence_path_with_bins(target_root, &target_bins, &inherited, &foreign);
        let entries: Vec<&str> = result.split(';').collect();

        assert_eq!(entries[0], r"E:\Cadence\SPB_17.4\tools\bin");
        assert_eq!(entries[1], r"E:\Cadence\SPB_17.4\tools\libutil\bin");
        assert_eq!(entries[2], r"E:\Cadence\SPB_17.4\tools\pcb\bin");
        assert!(entries.contains(&r"C:\Windows\System32"));
        assert!(entries.contains(&r"C:\Program Files\Git\cmd"));
        assert!(!entries.iter().any(|e| e.contains("SPB_16.6")));
        assert!(!entries.iter().any(|e| e.contains("SPB_17.2")));
        assert!(!entries.iter().any(|e| e.contains("CustomCadenceOld")));
        // Case-insensitive dedup prevents duplicate SPB_17.4\tools\bin
        assert_eq!(
            entries
                .iter()
                .filter(|e| e.eq_ignore_ascii_case(r"E:\Cadence\SPB_17.4\tools\bin"))
                .count(),
            1
        );
    }

    #[test]
    fn normalize_windows_path_uppercases_drive_and_trims_slashes() {
        assert_eq!(
            normalize_windows_path(r"  f:/Cadence/SPB_17.2/ "),
            r"F:\Cadence\SPB_17.2"
        );
        assert!(paths_equal_ignore_case(
            r"e:\cadence\spb_17.4\",
            r"E:/Cadence/SPB_17.4"
        ));
    }

    #[test]
    fn resolve_cadence_env_honors_selected_version_over_higher_side_by_side_version() {
        let stamp = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap_or_default()
            .as_nanos();
        let base = std::env::temp_dir().join(format!("boomflow-multiver-test-{stamp}"));
        let spb166 = base.join("SPB_16.6");
        let spb174 = base.join("SPB_17.4");
        let exe166 = spb166.join("tools").join("bin").join("allegro.exe");
        let exe174 = spb174.join("tools").join("bin").join("allegro.exe");
        let cap166 = spb166.join("tools").join("capture").join("capture.exe");

        fs::create_dir_all(exe166.parent().unwrap()).unwrap();
        fs::create_dir_all(exe174.parent().unwrap()).unwrap();
        fs::create_dir_all(cap166.parent().unwrap()).unwrap();
        fs::write(&exe166, b"").unwrap();
        fs::write(&exe174, b"").unwrap();
        fs::write(&cap166, b"").unwrap();

        let settings = SettingsState {
            cadence_root: normalize_windows_path(spb166.to_string_lossy()),
            allegro_exe: normalize_windows_path(exe174.to_string_lossy()),
            ..SettingsState::default()
        };

        // Even when settings.allegro_exe pointed to SPB_17.4, selecting SPB_16.6 in cadence_root
        // must keep version, root, and allegro_exe strictly aligned to SPB_16.6.
        let env166 = resolve_cadence_env(&settings, None);
        assert!(env166.detected);
        assert_eq!(env166.version, "SPB_16.6");
        assert!(paths_equal_ignore_case(
            &env166.root,
            &spb166.to_string_lossy()
        ));
        assert!(paths_equal_ignore_case(
            &env166.allegro_exe,
            &exe166.to_string_lossy()
        ));
        assert!(env166
            .installations
            .iter()
            .any(|i| paths_equal_ignore_case(&i.root, &spb166.to_string_lossy()) && i.is_active));
        assert!(env166
            .installations
            .iter()
            .any(|i| paths_equal_ignore_case(&i.root, &spb174.to_string_lossy()) && !i.is_active));

        // Explicit override_root switches cleanly to SPB_17.4
        let env174 = resolve_cadence_env(&settings, Some(&spb174.to_string_lossy()));
        assert_eq!(env174.version, "SPB_17.4");
        assert!(paths_equal_ignore_case(
            &env174.allegro_exe,
            &exe174.to_string_lossy()
        ));

        let _ = fs::remove_dir_all(&base);
    }

    #[test]
    fn recognizes_orcad_166_install_root_and_tcltk_bin_isolation() {
        assert_eq!(version_score_from_path(r"C:\OrCAD\OrCAD_16.6_Lite"), 1606);
        assert_eq!(version_score_from_path(r"C:\OrCAD"), 0);
        assert_eq!(
            cadence_version_from_path(r"C:\OrCAD\OrCAD_16.6_Lite\tools\capture\capture.exe"),
            "OrCAD_16.6_Lite"
        );

        let target_root = Path::new(r"C:\Cadence\SPB_16.6");
        let target_bins = vec![
            r"C:\Cadence\SPB_16.6\tools\bin".to_string(),
            r"C:\Cadence\SPB_16.6\tools\capture".to_string(),
            r"C:\Cadence\SPB_16.6\tools\tcltk\8.4\bin".to_string(),
        ];
        let inherited = [
            r"D:\Cadence\SPB_17.2\tcltk\bin",
            r"D:\Cadence\SPB_17.2\tools\bin",
            r"C:\Windows\System32",
        ]
        .join(";");
        let isolated =
            build_isolated_cadence_path_with_bins(target_root, &target_bins, &inherited, &[]);
        let entries: Vec<&str> = isolated.split(';').collect();
        assert!(entries.contains(&r"C:\Cadence\SPB_16.6\tools\tcltk\8.4\bin"));
        assert!(!entries.iter().any(|e| e.contains("SPB_17.2")));
    }

    #[test]
    fn recognizes_spb_166_tools_pcb_bin_allegro_exe() {
        let stamp = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap_or_default()
            .as_nanos();
        let base = std::env::temp_dir().join(format!("boomflow-spb166-pcb-bin-{stamp}"));
        let spb166 = base.join("SPB_16.6");
        let exe166 = spb166
            .join("tools")
            .join("pcb")
            .join("bin")
            .join("allegro.exe");
        let cap166 = spb166.join("tools").join("capture").join("capture.exe");

        fs::create_dir_all(exe166.parent().unwrap()).unwrap();
        fs::create_dir_all(cap166.parent().unwrap()).unwrap();
        fs::write(&exe166, b"").unwrap();
        fs::write(&cap166, b"").unwrap();

        let settings = SettingsState {
            cadence_root: normalize_windows_path(spb166.to_string_lossy()),
            ..SettingsState::default()
        };

        let env166 = resolve_cadence_env(&settings, None);
        assert!(env166.detected);
        assert!(env166.has_allegro);
        assert!(paths_equal_ignore_case(
            &env166.allegro_exe,
            &exe166.to_string_lossy()
        ));
        assert!(env166.installations.iter().any(|inst| {
            paths_equal_ignore_case(&inst.root, &spb166.to_string_lossy()) && inst.has_allegro
        }));

        let detected = discover_allegro_executables(&AutoDetectPayload {
            preferred_path: Some(normalize_windows_path(spb166.to_string_lossy())),
            timeout_ms: None,
        });
        assert!(detected.found);
        assert!(paths_equal_ignore_case(
            &detected.path,
            &exe166.to_string_lossy()
        ));

        let _ = fs::remove_dir_all(&base);
    }

    #[test]
    fn excludes_internal_headless_allegro_pids_from_process_entries() {
        let mut excluded = BTreeSet::new();
        excluded.insert(14820);
        let only_internal = vec![(14820u32, "allegro.exe")];
        assert!(!matches_external_process_entries(
            only_internal.clone(),
            "allegro.exe",
            Some(&excluded),
        ));

        let internal_and_gui = vec![(14820u32, "allegro.exe"), (20496u32, "ALLEGRO.EXE")];
        assert!(matches_external_process_entries(
            internal_and_gui,
            "allegro.exe",
            Some(&excluded),
        ));
        assert!(matches_external_process_entries(
            only_internal,
            "allegro.exe",
            None,
        ));
    }

    #[test]
    fn filters_unc_paths_from_speculative_discovery() {
        assert!(is_slow_or_remote_discovery_path(""));
        assert!(is_slow_or_remote_discovery_path(r"\\fileserver\cadence\SPB_17.4"));
        assert!(is_slow_or_remote_discovery_path(r"//nas/share/Cadence"));
        #[cfg(windows)]
        {
            assert!(!is_slow_or_remote_discovery_path(r"C:\Cadence\SPB_17.4"));
            assert!(!existing_fixed_drive_letters().is_empty());
        }
    }

    #[cfg(windows)]
    #[test]
    fn win32_process_snapshot_finds_current_process_and_respects_internal_pid_guard() {
        #[cfg(target_pointer_width = "64")]
        assert_eq!(
            std::mem::size_of::<win32_process_snapshot::ProcessEntry32W>(),
            568
        );
        #[cfg(target_pointer_width = "32")]
        assert_eq!(
            std::mem::size_of::<win32_process_snapshot::ProcessEntry32W>(),
            556
        );

        let current_exe = std::env::current_exe().expect("current exe path");
        let current_exe_str = current_exe.to_string_lossy().to_string();
        let current_pid = std::process::id();

        let started = Instant::now();
        assert!(query_process_running(&current_exe_str, false));
        assert!(!query_process_running(
            "boomflow_nonexistent_process_9f3a7c.exe",
            false
        ));
        assert!(
            started.elapsed() < Duration::from_secs(2),
            "Win32 process snapshot should finish in milliseconds, took {:?}",
            started.elapsed()
        );

        let entries = win32_process_snapshot::snapshot_processes().expect("snapshot processes");
        let detailed =
            win32_process_snapshot::snapshot_process_entries().expect("snapshot process entries");
        assert!(
            detailed
                .iter()
                .any(|(pid, parent_pid, _)| *pid == current_pid && *parent_pid > 0),
            "current process should appear with a valid parent PID"
        );
        let _ = list_cadence_related_process_details();
        let mut excluded = BTreeSet::new();
        excluded.insert(current_pid);
        let only_self: Vec<(u32, String)> = entries
            .into_iter()
            .filter(|(pid, _)| *pid == current_pid)
            .collect();
        assert_eq!(only_self.len(), 1);
        let image_name = normalized_image_name(&current_exe_str);
        assert!(!matches_external_process_entries(
            only_self.clone(),
            &image_name,
            Some(&excluded),
        ));
        assert!(matches_external_process_entries(
            only_self,
            &image_name,
            None,
        ));
    }

    #[test]
    fn resolve_process_image_name_handles_quotes_spaces_and_non_exe_dirs() {
        assert_eq!(resolve_process_image_name("", "allegro.exe"), "allegro.exe");
        assert_eq!(
            resolve_process_image_name("  \"C:\\Cadence\\SPB_17.4\\tools\\bin\\ALLEGRO.EXE\"  ", "allegro.exe"),
            "allegro.exe"
        );
        assert_eq!(
            resolve_process_image_name(r"C:\Cadence\SPB_17.4", "allegro.exe"),
            "allegro.exe"
        );
        assert_eq!(
            resolve_process_image_name(r"D:/OrCAD/tools/capture/Capture.exe", "capture.exe"),
            "capture.exe"
        );
        assert_eq!(
            resolve_process_image_name(r"C:\Custom\allegro_custom.exe", "allegro.exe"),
            "allegro_custom.exe"
        );
    }

    #[cfg(windows)]
    #[test]
    fn win32_process_snapshot_high_concurrency_stress_and_missing_drive_filter() {
        let current_exe = std::env::current_exe()
            .expect("current exe")
            .to_string_lossy()
            .to_string();
        let current_pid = std::process::id();

        let started = Instant::now();
        let handles: Vec<_> = (0..12)
            .map(|idx| {
                let exe = current_exe.clone();
                std::thread::spawn(move || {
                    for iter in 0..20 {
                        assert!(query_process_running(&exe, false));
                        assert!(!query_process_running(
                            "boomflow_definitely_missing_9999.exe",
                            false
                        ));
                        if idx % 3 == 0 && iter % 5 == 0 {
                            let _guard = track_internal_allegro_pid(current_pid);
                            assert!(!query_process_running(&exe, true));
                        }
                    }
                })
            })
            .collect();

        for h in handles {
            h.join().expect("stress thread must not panic");
        }
        // After all InternalAllegroPidGuards dropped, current process is visible again
        assert!(query_process_running(&current_exe, true));
        assert!(
            started.elapsed() < Duration::from_secs(5),
            "240 concurrent Win32 process snapshots took too long: {:?}",
            started.elapsed()
        );

        // Verify a non-existent drive letter is rejected as slow/missing before any filesystem stat
        extern "system" {
            fn GetLogicalDrives() -> u32;
        }
        let mask = unsafe { GetLogicalDrives() };
        if let Some(missing_idx) = (2u8..26u8).find(|idx| (mask & (1u32 << idx)) == 0) {
            let letter = (b'A' + missing_idx) as char;
            assert!(is_slow_or_remote_discovery_path(&format!(
                r"{letter}:\Cadence\SPB_24.1"
            )));
        }

        let scan_started = Instant::now();
        let _ = collect_common_cadence_roots();
        assert!(
            scan_started.elapsed() < Duration::from_secs(1),
            "collect_common_cadence_roots should finish fast on local fixed drives only, took {:?}",
            scan_started.elapsed()
        );
    }

    #[test]
    fn preferred_non_exe_files_are_rejected_and_custom_tools_layouts_infer_single_root() {
        let stamp = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap_or_default()
            .as_nanos();
        let base = std::env::temp_dir().join(format!("boomflow-discovery-rules-{stamp}"));
        let custom_suite = base.join("CustomSuite");
        let allegro_bin = custom_suite.join("tools").join("bin").join("allegro.exe");
        let allegro_pcb_bin = custom_suite
            .join("tools")
            .join("pcb")
            .join("bin")
            .join("allegro.exe");
        let capture_exe = custom_suite.join("tools").join("capture").join("capture.exe");
        let notes_txt = base.join("notes.txt");

        fs::create_dir_all(allegro_bin.parent().unwrap()).unwrap();
        fs::create_dir_all(allegro_pcb_bin.parent().unwrap()).unwrap();
        fs::create_dir_all(capture_exe.parent().unwrap()).unwrap();
        fs::write(&allegro_bin, b"").unwrap();
        fs::write(&allegro_pcb_bin, b"").unwrap();
        fs::write(&capture_exe, b"").unwrap();
        fs::write(&notes_txt, b"hello").unwrap();

        assert!(!is_valid_allegro_executable(&notes_txt.to_string_lossy()));
        assert!(!is_valid_capture_executable(&notes_txt.to_string_lossy()));

        let detected_allegro = discover_allegro_executables(&AutoDetectPayload {
            preferred_path: Some(normalize_windows_path(notes_txt.to_string_lossy())),
            timeout_ms: Some(500),
        });
        assert!(
            !detected_allegro
                .candidates
                .iter()
                .any(|c| paths_equal_ignore_case(c, &notes_txt.to_string_lossy())),
            "notes.txt must never be accepted as allegro.exe"
        );

        let detected_capture = discover_capture_executables(&AutoDetectPayload {
            preferred_path: Some(normalize_windows_path(notes_txt.to_string_lossy())),
            timeout_ms: Some(500),
        });
        assert!(
            !detected_capture
                .candidates
                .iter()
                .any(|c| paths_equal_ignore_case(c, &notes_txt.to_string_lossy())),
            "notes.txt must never be accepted as capture.exe"
        );

        // Both tools\bin and tools\pcb\bin resolve strictly to CustomSuite (never tools or tools\pcb)
        assert_eq!(
            infer_cadence_root_from_exe(&allegro_bin),
            Some(PathBuf::from(normalize_windows_path(
                custom_suite.to_string_lossy()
            )))
        );
        assert_eq!(
            infer_cadence_root_from_exe(&allegro_pcb_bin),
            Some(PathBuf::from(normalize_windows_path(
                custom_suite.to_string_lossy()
            )))
        );

        // CustomSuite is also recognized consistently in discover_cadence_installations_from_paths
        let discovered = discover_cadence_installations_from_paths(&[normalize_windows_path(
            allegro_bin.to_string_lossy(),
        )]);
        assert!(
            discovered.iter().any(|inst| {
                paths_equal_ignore_case(&inst.root, &custom_suite.to_string_lossy())
                    && inst.version == "CustomSuite"
                    && inst.has_allegro
                    && inst.has_capture
            }),
            "CustomSuite should be discovered with version name 'CustomSuite': {:?}",
            discovered
        );

        let _ = fs::remove_dir_all(&base);
    }

    #[test]
    fn discovers_all_multi_version_combinations_including_166_172_231_orcad_x_and_bare_version_folders() {
        let stamp = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap_or_default()
            .as_nanos();
        let base = std::env::temp_dir().join(format!("boomflow-all-combos-{stamp}"));
        let cadence_parent = base.join("Cadence");

        // 1) SPB 16.6 (32-bit tools\pcb\bin\allegro.exe + tools\capture\capture.exe)
        let spb166 = cadence_parent.join("SPB_16.6");
        // 2) Bare version folder `17.2` under Cadence\
        let bare172 = cadence_parent.join("17.2");
        // 3) Allegro_22.1 folder naming
        let allegro221 = cadence_parent.join("Allegro_22.1");
        // 4) SPB_23.1
        let spb231 = cadence_parent.join("SPB_23.1");
        // 5) OrCAD_X_25.1 branding folder
        let orcadx251 = cadence_parent.join("OrCAD_X_25.1");
        // 6) Non-suite sibling folders that MUST be ignored
        let spb_data = cadence_parent.join("SPB_Data");
        let lic_mgr = cadence_parent.join("LicenseManager");

        fs::create_dir_all(spb166.join("tools").join("pcb").join("bin")).unwrap();
        fs::create_dir_all(spb166.join("tools").join("capture")).unwrap();
        fs::write(spb166.join("tools").join("pcb").join("bin").join("allegro.exe"), b"").unwrap();
        fs::write(spb166.join("tools").join("capture").join("capture.exe"), b"").unwrap();

        fs::create_dir_all(bare172.join("tools").join("bin")).unwrap();
        fs::write(bare172.join("tools").join("bin").join("allegro.exe"), b"").unwrap();

        fs::create_dir_all(allegro221.join("tools").join("bin")).unwrap();
        fs::write(allegro221.join("tools").join("bin").join("allegro.exe"), b"").unwrap();

        fs::create_dir_all(spb231.join("tools").join("bin")).unwrap();
        fs::write(spb231.join("tools").join("bin").join("allegro.exe"), b"").unwrap();
        fs::write(spb231.join("tools").join("bin").join("capture.exe"), b"").unwrap();

        fs::create_dir_all(orcadx251.join("tools").join("bin")).unwrap();
        fs::write(orcadx251.join("tools").join("bin").join("allegro.exe"), b"").unwrap();
        fs::write(orcadx251.join("tools").join("bin").join("capture.exe"), b"").unwrap();

        fs::create_dir_all(spb_data.join("pcbenv")).unwrap();
        fs::create_dir_all(&lic_mgr).unwrap();

        let discovered = discover_cadence_installations_from_paths(&[normalize_windows_path(
            cadence_parent.to_string_lossy(),
        )]);

        let relevant: Vec<&CadenceInstallation> = discovered
            .iter()
            .filter(|i| path_is_under_root(&i.root, &cadence_parent.to_string_lossy()))
            .collect();

        assert_eq!(
            relevant.len(),
            5,
            "all 5 Cadence combinations must be discovered and sorted, got: {:?}",
            relevant
        );
        // Descending version order: 25.1 -> 23.1 -> 22.1 -> 17.2 -> 16.6
        assert_eq!(relevant[0].version, "OrCAD_X_25.1");
        assert_eq!(relevant[1].version, "SPB_23.1");
        assert_eq!(relevant[2].version, "Allegro_22.1");
        assert_eq!(relevant[3].version, "17.2");
        assert_eq!(relevant[4].version, "SPB_16.6");

        let _ = fs::remove_dir_all(&base);
    }
}


