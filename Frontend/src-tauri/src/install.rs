use std::{
    collections::BTreeSet,
    env, fs,
    path::{Path, PathBuf},
};

use regex::Regex;
use serde::{Deserialize, Serialize};
use tauri::AppHandle;

use crate::{
    bridge,
    error::{CommandError, CommandResult},
    lcsc,
    models::{AutoDetectPayload, CadenceInstallation, InstallResult, SettingsState},
    portable, settings, system,
};

const INSTALLED_CADENCE_HOOKS_FILE: &str = "installed_cadence_hooks.json";
const BOOMFLOW_BUNDLE_ID: &str = "com.boomflow.desktop";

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

fn user_home_dir() -> String {
    env::var("USERPROFILE")
        .or_else(|_| env::var("HOME"))
        .unwrap_or_default()
}

fn to_pcbenv_ilinit_path(base_path: &str) -> String {
    if base_path.trim().is_empty() {
        return String::new();
    }
    let base = PathBuf::from(base_path);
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

fn add_pcbenv_ilinit_candidates(base_path: &str, target: &mut Vec<String>) {
    if base_path.trim().is_empty() {
        return;
    }
    let direct = to_pcbenv_ilinit_path(base_path);
    if !direct.is_empty() {
        target.push(direct);
    }

    let base = PathBuf::from(base_path);
    let file_name = base
        .file_name()
        .map(|value| value.to_string_lossy().to_string())
        .unwrap_or_default();
    let spb_regex = Regex::new(r"(?i)^(?:SPB|OrCAD)[_-]?\d+(?:\.\d+)?.*$").expect("valid regex");
    if spb_regex.is_match(&file_name) {
        if let Some(parent) = base.parent() {
            target.push(normalize_path(
                parent
                    .join("SPB_Data")
                    .join("pcbenv")
                    .join("allegro.ilinit"),
            ));
        }
    }
}

fn collect_likely_allegro_roots(allegro_exe_path: &str) -> Vec<String> {
    if allegro_exe_path.trim().is_empty() {
        return Vec::new();
    }

    let mut roots = Vec::new();
    let exe_path = PathBuf::from(allegro_exe_path);
    if let Some(exe_dir) = exe_path.parent() {
        roots.push(normalize_path(exe_dir));
        if let Some(parent) = exe_dir.parent() {
            roots.push(normalize_path(parent));
            if let Some(grand_parent) = parent.parent() {
                roots.push(normalize_path(grand_parent));
            }
        }
    }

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

    roots.sort();
    roots.dedup();
    roots
}

fn add_ilinit_candidates_from_root(root_path: &str, target: &mut Vec<String>) {
    if root_path.trim().is_empty() {
        return;
    }
    let root = PathBuf::from(root_path);
    let candidates: &[&[&str]] = &[
        &["share", "local", "pcb", "skill", "allegro.ilinit"],
        &["share", "pcb", "skill", "allegro.ilinit"],
        &["share", "local", "pcb", "text", "allegro.ilinit"],
        &["share", "pcb", "text", "allegro.ilinit"],
        &["share", "local", "pcb", "etc", "allegro.ilinit"],
        &["share", "pcb", "etc", "allegro.ilinit"],
        &["tools", "pcb", "skill", "allegro.ilinit"],
        &["tools", "pcb", "text", "allegro.ilinit"],
        &["tools", "pcb", "etc", "allegro.ilinit"],
        &["allegro.ilinit"],
    ];
    for relative in candidates {
        let mut candidate = root.clone();
        for part in *relative {
            candidate.push(part);
        }
        target.push(normalize_path(candidate));
    }
}

fn collect_allegro_ilinit_candidates(allegro_exe_path: &str) -> Vec<String> {
    let mut candidates = Vec::new();
    add_pcbenv_ilinit_candidates(&env::var("HOME").unwrap_or_default(), &mut candidates);
    add_pcbenv_ilinit_candidates(&env::var("CDSROOT").unwrap_or_default(), &mut candidates);
    add_pcbenv_ilinit_candidates(&env::var("CDSHOME").unwrap_or_default(), &mut candidates);

    for root in collect_likely_allegro_roots(allegro_exe_path) {
        add_pcbenv_ilinit_candidates(&root, &mut candidates);
        add_ilinit_candidates_from_root(&root, &mut candidates);
    }

    add_pcbenv_ilinit_candidates(&user_home_dir(), &mut candidates);
    candidates.sort();
    candidates.dedup();
    candidates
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
    add_pcbenv_ilinit_candidates(&installation.root, &mut candidates);
    add_ilinit_candidates_from_root(&installation.root, &mut candidates);
    dedup_paths_preserve_order(candidates)
}

fn pick_installation_ilinit_path(candidates: &[String]) -> CommandResult<String> {
    if candidates.is_empty() {
        return Err(CommandError::new(
            "ILINIT_NOT_FOUND",
            "Cannot locate allegro.ilinit.",
            "No version-specific Allegro install target was found.",
        ));
    }

    if let Some(existing) = candidates.iter().find(|item| Path::new(item).is_file()) {
        return Ok(existing.clone());
    }

    if let Some(existing_parent) = candidates.iter().find(|item| {
        Path::new(item)
            .parent()
            .map(|parent| parent.is_dir())
            .unwrap_or(false)
    }) {
        return Ok(existing_parent.clone());
    }

    Ok(candidates[0].clone())
}

fn pick_offline_install_ilinit_path(candidates: &[String]) -> CommandResult<String> {
    if candidates.is_empty() {
        return Err(CommandError::new(
            "ILINIT_NOT_FOUND",
            "Cannot locate allegro.ilinit.",
            "Set a valid Allegro executable path first.",
        ));
    }

    if let Some(existing) = candidates.iter().find(|item| Path::new(item).is_file()) {
        return Ok(existing.clone());
    }

    let user = to_pcbenv_ilinit_path(&user_home_dir());
    if !user.is_empty() {
        return Ok(user);
    }

    if let Some(existing_parent) = candidates.iter().find(|item| {
        Path::new(item)
            .parent()
            .map(|parent| parent.is_dir())
            .unwrap_or(false)
    }) {
        return Ok(existing_parent.clone());
    }

    Ok(candidates[0].clone())
}

fn normalize_line_for_compare(line: &str) -> String {
    line.split_whitespace().collect::<String>().to_lowercase()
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
    let bridge_load_pattern =
        Regex::new(r"(?i)load\s*\([^)\r\n]*boomflow_bridge\.(?:il|ile|eil)[^)\r\n]*\)")
            .expect("valid regex");
    let target_path = PathBuf::from(ilinit_path);
    let exists = target_path.is_file();
    let previous_text = if exists {
        fs::read_to_string(&target_path).map_err(|error| {
            CommandError::new(
                "ILINIT_READ_FAILED",
                "Cannot read allegro.ilinit.",
                format!("{}: {}", target_path.display(), error),
            )
        })?
    } else {
        String::new()
    };

    let source_text = previous_text.replace("\r\n", "\n");
    let lines = source_text.lines().collect::<Vec<_>>();
    let matched_lines = lines
        .iter()
        .filter(|line| bridge_load_pattern.is_match(line))
        .count();
    let exact_lines = lines
        .iter()
        .filter(|line| {
            bridge_load_pattern.is_match(line)
                && normalize_line_for_compare(line) == normalized_target
        })
        .count();
    if matched_lines == 1 && exact_lines == 1 {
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
    fs::write(&target_path, next_text).map_err(|error| {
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

fn collect_capture_autoload_candidates(capture_exe_path: &str) -> Vec<String> {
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

/// 检查 Allegro ilinit 是否已配置加载 boomflow_bridge.il
pub fn check_allegro_bridge_configured(
    allegro_exe_path: &str,
    boomflow_main_path: &str,
) -> (bool, String) {
    let candidates = collect_allegro_ilinit_candidates(allegro_exe_path);
    let existing_paths = candidates
        .iter()
        .filter(|item| Path::new(item).is_file())
        .cloned()
        .collect::<Vec<_>>();

    if existing_paths.is_empty() {
        return (false, "allegro.ilinit not found".to_string());
    }

    let bridge_load_pattern =
        Regex::new(r"(?i)load\s*\([^)\r\n]*boomflow_bridge\.(?:il|ile|eil)[^)\r\n]*\)")
            .expect("valid regex");

    let expected_load = build_boomflow_load_line(boomflow_main_path);
    let expected_target = normalize_line_for_compare(&expected_load);

    let mut first_read_error = None;
    let mut first_other_load = None;
    let mut first_readable_path = None;

    for ilinit_path in &existing_paths {
        let content = match fs::read_to_string(ilinit_path) {
            Ok(text) => text,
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

        let has_load = content.lines().any(|line| {
            bridge_load_pattern.is_match(line)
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

    for installation in &installations {
        if !installation.version.is_empty() {
            version_set.insert(installation.version.clone());
        }

        if installation.allegro_exe.is_some() {
            let candidates = collect_installation_allegro_ilinit_candidates(installation);
            match pick_installation_ilinit_path(&candidates)
                .and_then(|path| upsert_boomflow_ilinit(&path, &boomflow_main_path))
            {
                Ok((_status, path)) => push_unique_path(&mut ilinit_paths, path),
                Err(error) => warnings.push(format!(
                    "{} Allegro: {} {}",
                    installation.version, error.message, error.detail
                )),
            }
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

    if ilinit_paths.is_empty() {
        let allegro_candidates =
            collect_allegro_ilinit_candidates(&settings_after_detect.allegro_exe);
        match pick_offline_install_ilinit_path(&allegro_candidates)
            .and_then(|path| upsert_boomflow_ilinit(&path, &boomflow_main_path))
        {
            Ok((_status, path)) => push_unique_path(&mut ilinit_paths, path),
            Err(error) => warnings.push(format!(
                "Allegro fallback: {} {}",
                error.message, error.detail
            )),
        }
    }

    if capture_autoload_paths.is_empty() {
        let capture_candidates =
            collect_capture_autoload_candidates(&settings_after_detect.capture_exe);
        match pick_capture_autoload_dir(&capture_candidates)
            .and_then(|path| upsert_capture_autoload_script(&path, &capture_bridge_path))
        {
            Ok((_status, path)) => push_unique_path(&mut capture_autoload_paths, path),
            Err(error) => warnings.push(format!(
                "Capture fallback: {} {}",
                error.message, error.detail
            )),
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

    Ok(InstallResult {
        status: Some(status.to_string()),
        ilinit_path: ilinit_paths.first().cloned(),
        capture_autoload_path: capture_autoload_paths.first().cloned(),
        ilinit_paths,
        capture_autoload_paths,
        cadence_versions,
        warnings,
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
    let Ok(previous_text) = fs::read_to_string(ilinit_path) else {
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
        fs::write(ilinit_path, next_text).is_ok()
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
    for env_key in ["ALLEGRO_PCBENV", "HOME", "CDSROOT", "CDSHOME"] {
        if let Ok(val) = env::var(env_key) {
            if !val.trim().is_empty() {
                add_pcbenv_ilinit_candidates(&val, &mut ilinit_candidates);
                discovery_paths.push(val);
            }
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
}
