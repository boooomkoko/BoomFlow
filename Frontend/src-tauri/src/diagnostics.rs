//! Read-only diagnostic bundle exporter for troubleshooting startup, bridge, OTA, and tool issues.
//!
//! Strictly excludes customer design files (`.brd`, `.dsn`, `.olb`, netlists, BOMs, Gerbers).
//! Keeps paths and Windows usernames verbatim for direct diagnosis of non-ASCII/path issues,
//! while redacting only `aiApiKey` from `settings.json`.

use std::{
    collections::BTreeSet,
    env, fs,
    io::Write,
    path::{Path, PathBuf},
    time::{SystemTime, UNIX_EPOCH},
};

use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use tauri::{AppHandle, Manager};
use zip::{write::SimpleFileOptions, CompressionMethod, ZipWriter};

#[cfg(windows)]
use winreg::{
    enums::{HKEY_CURRENT_USER, HKEY_LOCAL_MACHINE, KEY_READ},
    RegKey,
};

use crate::{
    bridge, bridge_pipe,
    error::{CommandError, CommandResult},
    install,
    models::AutoDetectPayload,
    portable,
    resource_update::ResourceUpdateManager,
    settings, system,
    util::{ascii_temp_dir, run_blocking_command},
};

const MAX_HOOK_FILE_BYTES: usize = 512 * 1024;
const MAX_APP_LOG_BYTES: usize = 2 * 1024 * 1024;
const MAX_TEMP_LOG_BYTES: usize = 256 * 1024;
const MAX_TEMP_LOG_FILES: usize = 8;
const MAX_DISCOVERY_SNAPSHOT_RECORDS: usize = 32;
const LIVE_ALLEGRO_PROBE_TIMEOUT_MS: u64 = 2500;

const ALLOWLIST_ENV_VARS: &[&str] = &[
    "ALLEGRO_PCBENV",
    "HOME",
    "CDSHOME",
    "CDSROOT",
    "CDS_SITE",
    "ALLEGRO_SITE",
    "USERPROFILE",
    "TEMP",
    "PUBLIC",
];

#[derive(Debug, Clone, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct ExportDiagnosticBundlePayload {
    pub output_path: String,
    #[serde(default)]
    pub frontend_logs: Vec<String>,
    #[serde(default)]
    pub frontend_errors: Vec<String>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ExportDiagnosticBundleResult {
    pub path: String,
    pub size_bytes: u64,
    pub file_count: usize,
}

#[tauri::command]
pub async fn export_diagnostic_bundle(
    app: AppHandle,
    payload: ExportDiagnosticBundlePayload,
) -> CommandResult<ExportDiagnosticBundleResult> {
    run_blocking_command(move || export_diagnostic_bundle_sync(&app, &payload)).await
}

fn format_utc_iso(ts: SystemTime) -> String {
    let secs = ts.duration_since(UNIX_EPOCH).unwrap_or_default().as_secs() as i64;
    let days = secs.div_euclid(86_400);
    let rem = secs.rem_euclid(86_400);
    let hour = rem / 3600;
    let min = (rem % 3600) / 60;
    let sec = rem % 60;
    // Howard Hinnant civil-from-days algorithm
    let z = days + 719_468;
    let era = z.div_euclid(146_097);
    let doe = z.rem_euclid(146_097);
    let yoe = (doe - doe / 1460 + doe / 36_524 - doe / 146_096) / 365;
    let y = yoe + era * 400;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let d = doy - (153 * mp + 2) / 5 + 1;
    let m = if mp < 10 { mp + 3 } else { mp - 9 };
    let year = if m <= 2 { y + 1 } else { y };
    format!("{year:04}-{m:02}-{d:02}T{hour:02}:{min:02}:{sec:02}Z")
}

fn read_registry_env_raw(name: &str, hklm: bool) -> Option<String> {
    #[cfg(windows)]
    {
        let (hive, subkey) = if hklm {
            (
                HKEY_LOCAL_MACHINE,
                r"SYSTEM\CurrentControlSet\Control\Session Manager\Environment",
            )
        } else {
            (HKEY_CURRENT_USER, "Environment")
        };
        RegKey::predef(hive)
            .open_subkey_with_flags(subkey, KEY_READ)
            .ok()
            .and_then(|key| key.get_value::<String, _>(name).ok())
    }
    #[cfg(not(windows))]
    {
        let _ = (name, hklm);
        None
    }
}

fn collect_windows_os_info() -> Value {
    #[cfg(windows)]
    {
        extern "system" {
            fn GetACP() -> u32;
        }
        let acp = unsafe { GetACP() };
        let mut product_name = String::new();
        let mut display_version = String::new();
        let mut current_build = String::new();
        if let Ok(key) = RegKey::predef(HKEY_LOCAL_MACHINE).open_subkey_with_flags(
            r"SOFTWARE\Microsoft\Windows NT\CurrentVersion",
            KEY_READ,
        ) {
            product_name = key.get_value("ProductName").unwrap_or_default();
            display_version = key.get_value("DisplayVersion").unwrap_or_default();
            current_build = key.get_value("CurrentBuildNumber").unwrap_or_default();
        }
        json!({
            "platform": env::consts::OS,
            "arch": env::consts::ARCH,
            "productName": product_name,
            "displayVersion": display_version,
            "currentBuild": current_build,
            "acpCodePage": acp,
        })
    }
    #[cfg(not(windows))]
    {
        json!({
            "platform": env::consts::OS,
            "arch": env::consts::ARCH,
        })
    }
}

fn inspect_file_meta(path: &Path) -> Value {
    let path_str = system::normalize_windows_path(path.to_string_lossy());
    let has_non_ascii = !path_str.is_ascii();
    match fs::metadata(path) {
        Ok(meta) => {
            let modified_utc = meta.modified().ok().map(format_utc_iso);
            json!({
                "path": path_str,
                "exists": true,
                "isFile": meta.is_file(),
                "sizeBytes": meta.len(),
                "modifiedUtc": modified_utc,
                "hasNonAscii": has_non_ascii,
            })
        }
        Err(_) => json!({
            "path": path_str,
            "exists": false,
            "hasNonAscii": has_non_ascii,
        }),
    }
}

fn detect_bytes_encoding(bytes: &[u8]) -> &'static str {
    if bytes.starts_with(&[0xFF, 0xFE]) {
        "utf-16le-bom"
    } else if bytes.starts_with(&[0xFE, 0xFF]) {
        "utf-16be-bom"
    } else if bytes.starts_with(&[0xEF, 0xBB, 0xBF]) {
        "utf-8-bom"
    } else if std::str::from_utf8(bytes).is_ok() {
        "utf-8"
    } else {
        "non-utf8-ansi"
    }
}

fn read_tail_bytes(path: &Path, max_bytes: usize) -> Option<(Vec<u8>, bool, u64)> {
    let bytes = fs::read(path).ok()?;
    let total = bytes.len() as u64;
    if bytes.len() <= max_bytes {
        Some((bytes, false, total))
    } else {
        let mut out = format!(
            "[truncated: showing last {} of {} bytes]\n",
            max_bytes, total
        )
        .into_bytes();
        out.extend_from_slice(&bytes[bytes.len() - max_bytes..]);
        Some((out, true, total))
    }
}

fn redact_settings_json(raw: &[u8]) -> Vec<u8> {
    let Ok(mut val) = serde_json::from_slice::<Value>(raw) else {
        return raw.to_vec();
    };
    if let Some(obj) = val.as_object_mut() {
        if let Some(key) = obj.get("aiApiKey").and_then(Value::as_str) {
            if !key.trim().is_empty() {
                obj.insert("aiApiKey".to_string(), Value::String("<redacted>".to_string()));
            }
        }
    }
    serde_json::to_vec_pretty(&val).unwrap_or_else(|_| raw.to_vec())
}

fn collect_all_existing_ilinit_paths(
    allegro_exe: &str,
    installations: &[crate::models::CadenceInstallation],
) -> Vec<PathBuf> {
    let mut raw_paths = install::collect_allegro_ilinit_candidates(allegro_exe);

    // Read-only scan of standard Cadence pcbenv & site locations so diagnostic bundles capture
    // every real allegro.ilinit on disk (including ones written by third-party tools / MCP).
    for drive in system::existing_fixed_drive_letters() {
        for base in [
            format!(r"{}:\SPB_Data\pcbenv\allegro.ilinit", drive),
            format!(r"{}:\Cadence\SPB_Data\pcbenv\allegro.ilinit", drive),
        ] {
            raw_paths.push(base);
        }
    }
    for inst in installations {
        raw_paths.push(
            PathBuf::from(&inst.root)
                .join("share")
                .join("pcb")
                .join("etc")
                .join("allegro.ilinit")
                .to_string_lossy()
                .to_string(),
        );
        raw_paths.push(
            PathBuf::from(&inst.root)
                .join("pcbenv")
                .join("allegro.ilinit")
                .to_string_lossy()
                .to_string(),
        );
        raw_paths.push(
            PathBuf::from(&inst.root)
                .join("share")
                .join("local")
                .join("pcb")
                .join("skill")
                .join("allegro.ilinit")
                .to_string_lossy()
                .to_string(),
        );
    }
    if let Ok(appdata) = env::var("APPDATA") {
        let trimmed = appdata.trim().trim_matches('"');
        if !trimmed.is_empty() {
            raw_paths.push(
                PathBuf::from(trimmed)
                    .join("SPB_Data")
                    .join("pcbenv")
                    .join("allegro.ilinit")
                    .to_string_lossy()
                    .to_string(),
            );
        }
    }
    if let Ok(userprofile) = env::var("USERPROFILE") {
        let trimmed = userprofile.trim().trim_matches('"');
        if !trimmed.is_empty() {
            for rel in [
                PathBuf::from(trimmed)
                    .join("SPB_Data")
                    .join("pcbenv")
                    .join("allegro.ilinit"),
                PathBuf::from(trimmed)
                    .join("Documents")
                    .join("pcbenv")
                    .join("allegro.ilinit"),
            ] {
                raw_paths.push(rel.to_string_lossy().to_string());
            }
        }
    }
    if let Ok(site) = env::var("ALLEGRO_SITE") {
        let trimmed = site.trim().trim_matches('"');
        if !trimmed.is_empty() {
            raw_paths.push(
                PathBuf::from(trimmed)
                    .join("skill")
                    .join("allegro.ilinit")
                    .to_string_lossy()
                    .to_string(),
            );
        }
    }

    let mut seen = BTreeSet::new();
    let mut existing = Vec::new();
    for p in raw_paths {
        let norm = system::normalize_windows_path(&p);
        let key = norm.to_lowercase();
        if !key.is_empty() && seen.insert(key) {
            let pb = PathBuf::from(&norm);
            if pb.is_file() {
                existing.push(pb);
            }
        }
    }
    existing
}

fn collect_existing_capture_autoload_files(
    capture_exe: &str,
    installations: &[crate::models::CadenceInstallation],
) -> Vec<PathBuf> {
    let mut dirs = install::collect_capture_autoload_candidates(capture_exe);
    for inst in installations {
        dirs.push(
            PathBuf::from(&inst.root)
                .join("tools")
                .join("capture")
                .join("tclscripts")
                .join("capAutoLoad")
                .to_string_lossy()
                .to_string(),
        );
    }

    let mut seen = BTreeSet::new();
    let mut files = Vec::new();
    for dir in dirs {
        let norm_dir = system::normalize_windows_path(&dir);
        for fname in ["boomflow_autoload.tcl", "boomflow_mcp_autoload.tcl"] {
            let candidate = PathBuf::from(&norm_dir).join(fname);
            let key = candidate.to_string_lossy().to_lowercase();
            if seen.insert(key) && candidate.is_file() {
                files.push(candidate);
            }
        }
    }
    files
}

fn collect_recent_boomflow_temp_logs() -> Vec<PathBuf> {
    let mut roots = Vec::new();
    roots.push(env::temp_dir());
    let ascii_tmp = ascii_temp_dir();
    if !system::paths_equal_ignore_case(
        &ascii_tmp.to_string_lossy(),
        &env::temp_dir().to_string_lossy(),
    ) {
        roots.push(ascii_tmp);
    }

    let mut found: Vec<(SystemTime, PathBuf)> = Vec::new();
    let mut seen = BTreeSet::new();
    for root in roots {
        let Ok(entries) = fs::read_dir(&root) else {
            continue;
        };
        for entry in entries.flatten() {
            let name = entry.file_name().to_string_lossy().to_ascii_lowercase();
            if !(name.starts_with("boomflow_") || name.starts_with("bf_")) {
                continue;
            }
            let dir = entry.path();
            if !dir.is_dir() {
                continue;
            }
            let Ok(sub_entries) = fs::read_dir(&dir) else {
                continue;
            };
            for sub in sub_entries.flatten() {
                let p = sub.path();
                if !p.is_file() {
                    continue;
                }
                let ext = p
                    .extension()
                    .map(|e| e.to_string_lossy().to_ascii_lowercase())
                    .unwrap_or_default();
                if ext != "log" && ext != "txt" {
                    continue;
                }
                let key = system::normalize_windows_path(p.to_string_lossy()).to_lowercase();
                if !seen.insert(key) {
                    continue;
                }
                let mtime = sub
                    .metadata()
                    .and_then(|m| m.modified())
                    .unwrap_or(UNIX_EPOCH);
                found.push((mtime, p));
            }
        }
    }

    found.sort_by(|a, b| b.0.cmp(&a.0));
    found
        .into_iter()
        .take(MAX_TEMP_LOG_FILES)
        .map(|(_, p)| p)
        .collect()
}

fn parse_hosts_summary(content: &str, computer_name: Option<&str>) -> Value {
    let target_host = computer_name
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(|s| s.to_ascii_lowercase());
    let mut has_localhost_ipv4 = false;
    let mut has_localhost_ipv6 = false;
    let mut has_computer_name_entry = false;
    let mut computer_name_mapped_to_loopback = false;

    for raw_line in content.lines() {
        let line = raw_line.trim_start_matches('\u{feff}');
        let code = line.split('#').next().unwrap_or_default().trim();
        if code.is_empty() {
            continue;
        }
        let mut parts = code.split_whitespace();
        let Some(ip) = parts.next() else {
            continue;
        };
        let is_ipv4_loopback = ip == "127.0.0.1";
        let is_ipv6_loopback = ip == "::1";
        for name in parts {
            if name.eq_ignore_ascii_case("localhost") {
                if is_ipv4_loopback {
                    has_localhost_ipv4 = true;
                }
                if is_ipv6_loopback {
                    has_localhost_ipv6 = true;
                }
            }
            if let Some(ref target) = target_host {
                if name.eq_ignore_ascii_case(target) {
                    has_computer_name_entry = true;
                    if is_ipv4_loopback || is_ipv6_loopback {
                        computer_name_mapped_to_loopback = true;
                    }
                }
            }
        }
    }

    json!({
        "exists": true,
        "hasLocalhostIpv4": has_localhost_ipv4,
        "hasLocalhostIpv6": has_localhost_ipv6,
        "hasComputerNameEntry": has_computer_name_entry,
        "computerNameMappedToLoopback": computer_name_mapped_to_loopback,
    })
}

fn collect_hosts_summary(computer_name: Option<&str>) -> Value {
    let hosts_path = {
        let sys_root = env::var("SystemRoot")
            .or_else(|_| env::var("WINDIR"))
            .unwrap_or_else(|_| r"C:\Windows".to_string());
        PathBuf::from(sys_root)
            .join("System32")
            .join("drivers")
            .join("etc")
            .join("hosts")
    };
    match fs::read_to_string(&hosts_path) {
        Ok(content) => parse_hosts_summary(&content, computer_name),
        Err(_) => json!({
            "exists": hosts_path.is_file(),
            "hasLocalhostIpv4": false,
            "hasLocalhostIpv6": false,
            "hasComputerNameEntry": false,
            "computerNameMappedToLoopback": false,
        }),
    }
}

fn find_executable_in_path_env(exe_name: &str, path_env: &str) -> Option<String> {
    for dir in env::split_paths(path_env) {
        if dir.as_os_str().is_empty() {
            continue;
        }
        let candidate = dir.join(exe_name);
        if candidate.is_file() {
            return Some(system::normalize_windows_path(candidate.to_string_lossy()));
        }
    }
    None
}

fn find_cds_serv_ipc_beside_allegro(allegro_exe: &str, cadence_root: &str) -> Option<String> {
    let mut candidates = Vec::new();
    let norm_allegro = system::normalize_windows_path(allegro_exe);
    if !norm_allegro.is_empty() {
        if let Some(dir) = Path::new(&norm_allegro).parent() {
            candidates.push(dir.join("cdsServIpc.exe"));
        }
    }
    let norm_root = system::normalize_windows_path(cadence_root);
    if !norm_root.is_empty() {
        candidates.push(
            PathBuf::from(&norm_root)
                .join("tools")
                .join("bin")
                .join("cdsServIpc.exe"),
        );
    }
    for cand in candidates {
        if cand.is_file() {
            return Some(system::normalize_windows_path(cand.to_string_lossy()));
        }
    }
    None
}

fn collect_ipc_diagnostics(allegro_exe: &str, cadence_root: &str) -> Value {
    let comspec = env::var("COMSPEC").ok().map(system::normalize_windows_path);
    let comspec_exists = comspec
        .as_deref()
        .map(system::is_existing_file)
        .unwrap_or(false);
    let computer_name = env::var("COMPUTERNAME")
        .ok()
        .map(|v| v.trim().to_string())
        .filter(|v| !v.is_empty());
    let cds_beside = find_cds_serv_ipc_beside_allegro(allegro_exe, cadence_root);
    let cds_in_path = env::var("PATH")
        .ok()
        .and_then(|path_env| find_executable_in_path_env("cdsServIpc.exe", &path_env));
    let hosts = collect_hosts_summary(computer_name.as_deref());

    json!({
        "comspec": comspec,
        "comspecExists": comspec_exists,
        "computerName": computer_name,
        "cdsServIpcBesideAllegro": cds_beside,
        "cdsServIpcInPath": cds_in_path,
        "hosts": hosts,
    })
}

fn inspect_discovery_dir_records(dir: &Path, max_records: usize) -> Vec<Value> {
    let Ok(entries) = fs::read_dir(dir) else {
        return Vec::new();
    };
    let norm_dir = system::normalize_windows_path(dir.to_string_lossy());
    let mut files: Vec<(SystemTime, PathBuf)> = entries
        .flatten()
        .filter_map(|entry| {
            let path = entry.path();
            if !path.is_file() {
                return None;
            }
            let ext_ok = path
                .extension()
                .and_then(|e| e.to_str())
                .map(|e| e.eq_ignore_ascii_case("json"))
                .unwrap_or(false);
            if !ext_ok {
                return None;
            }
            let mtime = entry
                .metadata()
                .and_then(|m| m.modified())
                .unwrap_or(UNIX_EPOCH);
            Some((mtime, path))
        })
        .collect();
    files.sort_by(|a, b| b.0.cmp(&a.0).then_with(|| a.1.cmp(&b.1)));

    let mut out = Vec::new();
    for (mtime, path) in files.into_iter().take(max_records) {
        let file_name = path
            .file_name()
            .map(|n| n.to_string_lossy().to_string())
            .unwrap_or_default();
        let meta_size = fs::metadata(&path).map(|m| m.len()).unwrap_or(0);
        let modified_utc = (mtime != UNIX_EPOCH).then(|| format_utc_iso(mtime));

        match fs::read(&path)
            .ok()
            .and_then(|bytes| serde_json::from_slice::<bridge_pipe::BridgeDiscoveryRecord>(&bytes).ok())
        {
            Some(rec) => {
                let pid_alive = rec.pid > 0 && bridge_pipe::is_process_alive(rec.pid);
                out.push(json!({
                    "fileName": file_name,
                    "dir": norm_dir,
                    "sizeBytes": meta_size,
                    "modifiedUtc": modified_utc,
                    "parseOk": true,
                    "protocolVersion": rec.protocol_version,
                    "bridge": rec.bridge,
                    "authMode": rec.auth_mode,
                    "tcpPort": rec.tcp_port,
                    "pipeName": rec.pipe_name,
                    "pid": rec.pid,
                    "pidAlive": pid_alive,
                    "runtimeId": rec.runtime_id,
                    "exePath": system::normalize_windows_path(&rec.exe_path),
                    "createdAtMs": rec.created_at_ms,
                }));
            }
            None => {
                out.push(json!({
                    "fileName": file_name,
                    "dir": norm_dir,
                    "sizeBytes": meta_size,
                    "modifiedUtc": modified_utc,
                    "parseOk": false,
                }));
            }
        }
    }
    out
}

fn collect_discovery_snapshot(primary_discovery_dir: Option<&Path>) -> Value {
    let search_dirs = bridge_pipe::collect_discovery_search_dirs(primary_discovery_dir);
    let mut dirs_json = Vec::with_capacity(search_dirs.len());
    let mut records = Vec::new();

    for dir in search_dirs {
        let exists = dir.is_dir();
        dirs_json.push(json!({
            "path": system::normalize_windows_path(dir.to_string_lossy()),
            "exists": exists,
        }));
        if exists && records.len() < MAX_DISCOVERY_SNAPSHOT_RECORDS {
            let remaining = MAX_DISCOVERY_SNAPSHOT_RECORDS - records.len();
            records.extend(inspect_discovery_dir_records(&dir, remaining));
        }
    }

    json!({
        "dirs": dirs_json,
        "records": records,
    })
}

fn probe_live_allegro_metadata(app: &AppHandle, port: u16) -> Value {
    let expr = "progn(list(getSkillPath() and(getd('axlVersion) car(errset(axlVersion('fullVersion) nil))) and(boundp('boomflow_global) boomflow_global->InstallPath) and(boundp('boomflow_global) boomflow_global->BridgeTcpPort) and(boundp('boomflow_global) boomflow_global->BridgeLastStderr) and(boundp('boomflow_global) boomflow_global->BridgeLastLateStderr) and(boundp('boomflow_global) boomflow_global->BridgeLastPreReadyStdout)))";
    match bridge::allegro_expression_on_port(app, port, expr, LIVE_ALLEGRO_PROBE_TIMEOUT_MS) {
        Ok(res) => json!({
            "ok": true,
            "port": port,
            "raw": res.result.as_ref().map(bridge::normalize_skill_result_text).unwrap_or_default(),
        }),
        Err(err) => json!({
            "ok": false,
            "port": port,
            "code": err.code,
            "message": err.message,
            "detail": err.detail,
        }),
    }
}

fn write_zip_entry(
    zip: &mut ZipWriter<fs::File>,
    name: &str,
    bytes: &[u8],
    file_count: &mut usize,
) -> CommandResult<()> {
    let options = SimpleFileOptions::default().compression_method(CompressionMethod::Deflated);
    zip.start_file(name, options).map_err(|err| {
        CommandError::new(
            "DIAG_ZIP_WRITE_FAILED",
            "Failed to create entry in diagnostic archive.",
            format!("{name}: {err}"),
        )
    })?;
    zip.write_all(bytes).map_err(|err| {
        CommandError::new(
            "DIAG_ZIP_WRITE_FAILED",
            "Failed to write entry in diagnostic archive.",
            format!("{name}: {err}"),
        )
    })?;
    *file_count += 1;
    Ok(())
}

fn export_diagnostic_bundle_sync(
    app: &AppHandle,
    payload: &ExportDiagnosticBundlePayload,
) -> CommandResult<ExportDiagnosticBundleResult> {
    let raw_output = payload.output_path.trim();
    if raw_output.is_empty() {
        return Err(CommandError::new(
            "DIAG_OUTPUT_PATH_EMPTY",
            "Diagnostic bundle output path is empty.",
            String::new(),
        ));
    }
    let output_path = PathBuf::from(system::normalize_windows_path(raw_output));
    if let Some(parent) = output_path.parent() {
        if !parent.as_os_str().is_empty() {
            fs::create_dir_all(parent).map_err(|err| {
                CommandError::new(
                    "DIAG_OUTPUT_DIR_FAILED",
                    "Cannot create diagnostic output directory.",
                    format!("{}: {err}", parent.display()),
                )
            })?;
        }
    }

    let now = SystemTime::now();
    let settings_state = settings::read_settings(app);
    let cadence_env = system::resolve_cadence_env(&settings_state, None);
    let resource_root = bridge::get_boomflow_root(app).ok();
    let runtime_root = bridge::get_boomflow_runtime_root(app).ok();
    let boomflow_main = bridge::get_boomflow_main_path(app).unwrap_or_default();
    let capture_bridge = bridge::get_boomflow_capture_bridge_path(app).unwrap_or_default();
    let app_data_dir = portable::app_data_dir(app).ok();
    let log_dir = portable::app_log_dir(app).ok();
    let exe_path = env::current_exe().ok();

    let (allegro_bridge_ok, allegro_bridge_msg) =
        install::check_allegro_bridge_configured(&settings_state.allegro_exe, &boomflow_main);
    let (capture_bridge_ok, capture_bridge_msg) =
        install::check_capture_bridge_configured(&settings_state.capture_exe, &capture_bridge);
    let suggested_allegro = system::discover_allegro_executables(&AutoDetectPayload {
        preferred_path: Some(settings_state.allegro_exe.clone()),
        timeout_ms: Some(3_000),
    });
    let suggested_capture = system::discover_capture_executables(&AutoDetectPayload {
        preferred_path: Some(settings_state.capture_exe.clone()),
        timeout_ms: Some(3_000),
    });

    let allegro_status = bridge::get_bridge_status(&settings_state);
    let capture_probe = bridge::probe_capture_bridge();
    let capture_status = bridge::get_capture_bridge_status(&settings_state);
    let ota_status = app
        .try_state::<ResourceUpdateManager>()
        .map(|mgr| mgr.get_status(app.clone()));

    let live_allegro_probe = allegro_status
        .selected_port
        .or_else(|| allegro_status.sessions.first().map(|s| s.port))
        .map(|port| probe_live_allegro_metadata(app, port));

    let env_snapshot: serde_json::Map<String, Value> = ALLOWLIST_ENV_VARS
        .iter()
        .map(|&name| {
            let proc_val = env::var(name).ok();
            let hkcu_val = read_registry_env_raw(name, false);
            let hklm_val = read_registry_env_raw(name, true);
            (
                name.to_string(),
                json!({
                    "process": proc_val,
                    "hkcu": hkcu_val,
                    "hklm": hklm_val,
                }),
            )
        })
        .collect();

    let key_files = {
        let mut items = Vec::new();
        if let Some(ref exe) = exe_path {
            items.push(inspect_file_meta(exe));
        }
        if let Some(ref root) = resource_root {
            for rel in [
                r"Cadence\allegro\boomflow_bridge.il",
                r"Cadence\capture\capture_bridge.tcl",
                r"Cadence\current.txt",
            ] {
                items.push(inspect_file_meta(&root.join(rel)));
            }
        }
        if let Some(ref rt_root) = runtime_root {
            for rel in [
                r"Cadence\boomflow_bridge_server.exe",
                r"Cadence\allegro\boomflow_bridge.il",
                r"Cadence\capture\capture_bridge.tcl",
                r"Cadence\capture\OFF-PAGE.OLB",
            ] {
                items.push(inspect_file_meta(&rt_root.join(rel)));
            }
        }
        items
    };

    let tmp_path = output_path.with_extension("zip.tmp");
    let file = fs::File::create(&tmp_path).map_err(|err| {
        CommandError::new(
            "DIAG_ZIP_CREATE_FAILED",
            "Cannot create diagnostic zip file.",
            format!("{}: {err}", tmp_path.display()),
        )
    })?;
    let mut zip = ZipWriter::new(file);
    let mut file_count = 0usize;

    let write_res: CommandResult<()> = (|| {
        // 1. Archive existing allegro.ilinit files + record metadata inventory
        let mut ilinit_inventory = Vec::new();
        for (idx, path) in
            collect_all_existing_ilinit_paths(&settings_state.allegro_exe, &cadence_env.installations)
                .into_iter()
                .enumerate()
        {
            let norm = system::normalize_windows_path(path.to_string_lossy());
            let archive_name = format!("hooks/allegro_{:02}.ilinit", idx + 1);
            if let Some((bytes, truncated, total)) = read_tail_bytes(&path, MAX_HOOK_FILE_BYTES) {
                let enc = detect_bytes_encoding(&bytes);
                let lower = String::from_utf8_lossy(&bytes).to_ascii_lowercase();
                let has_boomflow = lower.contains("boomflow_bridge.");
                let has_mcp = lower.contains("allegro_mcp_bridge.il");
                write_zip_entry(&mut zip, &archive_name, &bytes, &mut file_count)?;
                ilinit_inventory.push(json!({
                    "path": norm,
                    "archiveEntry": archive_name,
                    "sizeBytes": total,
                    "truncated": truncated,
                    "encoding": enc,
                    "hasBoomflow": has_boomflow,
                    "hasBoomflowMcp": has_mcp,
                }));
            }
        }

        // 2. Archive existing Capture autoload scripts
        let mut capture_autoload_inventory = Vec::new();
        for (idx, path) in collect_existing_capture_autoload_files(
            &settings_state.capture_exe,
            &cadence_env.installations,
        )
        .into_iter()
        .enumerate()
        {
            let norm = system::normalize_windows_path(path.to_string_lossy());
            let fname = path
                .file_name()
                .map(|n| n.to_string_lossy().to_string())
                .unwrap_or_else(|| "autoload.tcl".to_string());
            let archive_name = format!("hooks/capture_{:02}_{}", idx + 1, fname);
            if let Some((bytes, truncated, total)) = read_tail_bytes(&path, MAX_HOOK_FILE_BYTES) {
                write_zip_entry(&mut zip, &archive_name, &bytes, &mut file_count)?;
                capture_autoload_inventory.push(json!({
                    "path": norm,
                    "archiveEntry": archive_name,
                    "sizeBytes": total,
                    "truncated": truncated,
                }));
            }
        }

        // 3. Archive settings.json (aiApiKey redacted) and installed_cadence_hooks.json
        if let Some(ref data_dir) = app_data_dir {
            let settings_path = data_dir.join("settings.json");
            if let Ok(raw) = fs::read(&settings_path) {
                let safe = redact_settings_json(&raw);
                write_zip_entry(&mut zip, "hooks/settings.json", &safe, &mut file_count)?;
            }
            let hooks_manifest = data_dir.join("installed_cadence_hooks.json");
            if let Ok(raw) = fs::read(&hooks_manifest) {
                write_zip_entry(
                    &mut zip,
                    "hooks/installed_cadence_hooks.json",
                    &raw,
                    &mut file_count,
                )?;
            }
        }

        // 4. Archive rolling app logs from app_log_dir
        let mut archived_app_logs = Vec::new();
        if let Some(ref dir) = log_dir {
            if let Ok(entries) = fs::read_dir(dir) {
                let mut log_files: Vec<(SystemTime, PathBuf)> = entries
                    .flatten()
                    .filter_map(|e| {
                        let p = e.path();
                        if !p.is_file() {
                            return None;
                        }
                        let ext = p
                            .extension()
                            .map(|s| s.to_string_lossy().to_ascii_lowercase())
                            .unwrap_or_default();
                        if ext != "log" {
                            return None;
                        }
                        let mtime = e
                            .metadata()
                            .and_then(|m| m.modified())
                            .unwrap_or(UNIX_EPOCH);
                        Some((mtime, p))
                    })
                    .collect();
                log_files.sort_by(|a, b| b.0.cmp(&a.0));
                for (_, path) in log_files.into_iter().take(4) {
                    let fname = path
                        .file_name()
                        .map(|n| n.to_string_lossy().to_string())
                        .unwrap_or_else(|| "boomflow.log".to_string());
                    let archive_name = format!("logs/{fname}");
                    if let Some((bytes, truncated, total)) = read_tail_bytes(&path, MAX_APP_LOG_BYTES) {
                        write_zip_entry(&mut zip, &archive_name, &bytes, &mut file_count)?;
                        archived_app_logs.push(json!({
                            "path": system::normalize_windows_path(path.to_string_lossy()),
                            "archiveEntry": archive_name,
                            "sizeBytes": total,
                            "truncated": truncated,
                        }));
                    }
                }
            }
        }

        // 5. Archive frontend session logs + uncaught runtime errors
        if !payload.frontend_logs.is_empty() || !payload.frontend_errors.is_empty() {
            let mut text = String::new();
            if !payload.frontend_errors.is_empty() {
                text.push_str("=== Uncaught Frontend Errors ===\n");
                for line in &payload.frontend_errors {
                    text.push_str(line);
                    text.push('\n');
                }
                text.push('\n');
            }
            text.push_str("=== Frontend Session Logs ===\n");
            for line in &payload.frontend_logs {
                text.push_str(line);
                text.push('\n');
            }
            write_zip_entry(
                &mut zip,
                "logs/frontend_session.log",
                text.as_bytes(),
                &mut file_count,
            )?;
        }

        // 6. Archive recent BoomFlow temp tool logs (strictly .log/.txt only)
        let mut archived_temp_logs = Vec::new();
        for (idx, path) in collect_recent_boomflow_temp_logs().into_iter().enumerate() {
            let parent_name = path
                .parent()
                .and_then(|p| p.file_name())
                .map(|n| n.to_string_lossy().to_string())
                .unwrap_or_else(|| "temp".to_string());
            let fname = path
                .file_name()
                .map(|n| n.to_string_lossy().to_string())
                .unwrap_or_else(|| "tool.log".to_string());
            let archive_name = format!("logs/temp_{:02}_{}_{}", idx + 1, parent_name, fname);
            if let Some((bytes, truncated, total)) = read_tail_bytes(&path, MAX_TEMP_LOG_BYTES) {
                write_zip_entry(&mut zip, &archive_name, &bytes, &mut file_count)?;
                archived_temp_logs.push(json!({
                    "path": system::normalize_windows_path(path.to_string_lossy()),
                    "archiveEntry": archive_name,
                    "sizeBytes": total,
                    "truncated": truncated,
                }));
            }
        }

        // 7. Write summary.json
        let processes: Vec<Value> = system::list_cadence_related_process_details()
            .into_iter()
            .map(|proc_info| {
                json!({
                    "pid": proc_info.pid,
                    "parentPid": proc_info.parent_pid,
                    "parentAlive": proc_info.parent_alive,
                    "name": proc_info.name,
                    "exePath": proc_info.exe_path,
                })
            })
            .collect();
        let ipc_diagnostics = collect_ipc_diagnostics(
            &settings_state.allegro_exe,
            &cadence_env.active_root,
        );
        let primary_discovery_dir = app_data_dir
            .as_deref()
            .map(bridge_pipe::default_discovery_dir);
        let discovery_snapshot = collect_discovery_snapshot(primary_discovery_dir.as_deref());
        let resource_root_str = resource_root
            .as_ref()
            .map(|p| system::normalize_windows_path(p.to_string_lossy()))
            .unwrap_or_default();
        let summary = json!({
            "schemaVersion": 1,
            "generatedAtUtc": format_utc_iso(now),
            "app": {
                "version": app.package_info().version.to_string(),
                "portableMode": portable::is_portable_mode(),
                "exePath": exe_path.as_ref().map(|p| system::normalize_windows_path(p.to_string_lossy())),
                "resourceRoot": resource_root_str,
                "resourceRootHasNonAscii": !resource_root_str.is_ascii(),
                "cadenceRuntime": resource_root.as_ref().map(|p| crate::cadence_runtime::diagnostics_snapshot(p)),
                "appDataDir": app_data_dir.as_ref().map(|p| system::normalize_windows_path(p.to_string_lossy())),
                "logDir": log_dir.as_ref().map(|p| system::normalize_windows_path(p.to_string_lossy())),
                "tempDir": system::normalize_windows_path(env::temp_dir().to_string_lossy()),
                "asciiTempDir": system::normalize_windows_path(ascii_temp_dir().to_string_lossy()),
            },
            "os": collect_windows_os_info(),
            "keyFiles": key_files,
            "env": env_snapshot,
            "cadence": {
                "env": cadence_env,
                "diagnose": {
                    "allegroExe": {
                        "configured": settings_state.allegro_exe,
                        "exists": system::is_existing_file(&settings_state.allegro_exe),
                        "suggested": suggested_allegro,
                    },
                    "boomflowMainIl": {
                        "ok": allegro_bridge_ok,
                        "message": allegro_bridge_msg,
                    },
                    "captureExe": {
                        "configured": settings_state.capture_exe,
                        "exists": system::is_existing_file(&settings_state.capture_exe),
                        "suggested": suggested_capture,
                    },
                    "captureBridgeTcl": {
                        "ok": capture_bridge_ok,
                        "message": capture_bridge_msg,
                    },
                },
                "runningProcesses": processes,
                "ipcDiagnostics": ipc_diagnostics,
            },
            "bridges": {
                "allegro": allegro_status,
                "allegroLiveProbe": live_allegro_probe,
                "captureProbe": {
                    "ready": capture_probe.ready,
                    "reason": capture_probe.reason,
                    "mode": capture_probe.mode,
                    "detail": capture_probe.detail,
                    "busy": capture_probe.busy,
                },
                "capture": capture_status,
                "discoverySnapshot": discovery_snapshot,
            },
            "ota": ota_status,
            "extensionRuntime": app
                .state::<crate::extension_runtime::ExtensionRuntimeState>()
                .sanitized_diagnostics_summary(),
            "hooks": {
                "allegroIlInits": ilinit_inventory,
                "captureAutoLoads": capture_autoload_inventory,
            },
            "logs": {
                "appLogs": archived_app_logs,
                "tempLogs": archived_temp_logs,
                "frontendLogCount": payload.frontend_logs.len(),
                "frontendErrorCount": payload.frontend_errors.len(),
            }
        });
        let summary_bytes = serde_json::to_vec_pretty(&summary).map_err(|err| {
            CommandError::new(
                "DIAG_SERIALIZE_FAILED",
                "Failed to serialize diagnostic summary.",
                err.to_string(),
            )
        })?;
        write_zip_entry(&mut zip, "summary.json", &summary_bytes, &mut file_count)?;
        zip.finish().map_err(|err| {
            CommandError::new(
                "DIAG_ZIP_FINISH_FAILED",
                "Failed to finalize diagnostic zip file.",
                err.to_string(),
            )
        })?;
        Ok(())
    })();

    if let Err(err) = write_res {
        let _ = fs::remove_file(&tmp_path);
        return Err(err);
    }

    if output_path.exists() {
        let _ = fs::remove_file(&output_path);
    }
    fs::rename(&tmp_path, &output_path).map_err(|err| {
        let _ = fs::remove_file(&tmp_path);
        CommandError::new(
            "DIAG_ZIP_SAVE_FAILED",
            "Failed to save diagnostic bundle to destination.",
            format!("{}: {err}", output_path.display()),
        )
    })?;

    let size_bytes = fs::metadata(&output_path).map(|m| m.len()).unwrap_or(0);
    let final_path = system::normalize_windows_path(output_path.to_string_lossy());
    log::info!(
        "[diagnostics] exported bundle: {} ({} bytes, {} files)",
        final_path,
        size_bytes,
        file_count
    );

    #[cfg(windows)]
    {
        let _ = std::process::Command::new("explorer.exe")
            .arg(format!("/select,{}", final_path))
            .spawn();
    }

    Ok(ExportDiagnosticBundleResult {
        path: final_path,
        size_bytes,
        file_count,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn redacts_only_ai_api_key_and_preserves_verbatim_paths() {
        let raw = serde_json::to_vec(&json!({
            "cadenceRoot": r"D:\Cadence\SPB_17.4",
            "allegroExe": "C:\\Users\\张三\\SPB_17.4\\allegro.exe",
            "aiApiKey": "sk-secret-12345"
        }))
        .unwrap();
        let out = redact_settings_json(&raw);
        let parsed: Value = serde_json::from_slice(&out).unwrap();
        assert_eq!(parsed["aiApiKey"], "<redacted>");
        assert_eq!(parsed["cadenceRoot"], r"D:\Cadence\SPB_17.4");
        assert_eq!(parsed["allegroExe"], "C:\\Users\\张三\\SPB_17.4\\allegro.exe");
    }

    #[test]
    fn detects_bom_and_truncates_oversized_log_tail() {
        assert_eq!(detect_bytes_encoding(&[0xEF, 0xBB, 0xBF, b'a']), "utf-8-bom");
        assert_eq!(detect_bytes_encoding(&[0xFF, 0xFE, b'a', 0]), "utf-16le-bom");
        assert_eq!(detect_bytes_encoding(b"load(\"a.il\")\n"), "utf-8");
        assert_eq!(detect_bytes_encoding(&[0xD7, 0xDF, 0xCF, 0xDF]), "non-utf8-ansi");

        let tmp = env::temp_dir().join(format!("bf_diag_tail_{}.log", std::process::id()));
        fs::write(&tmp, b"0123456789ABCDEF").unwrap();
        let (tail, truncated, total) = read_tail_bytes(&tmp, 6).unwrap();
        let _ = fs::remove_file(&tmp);
        assert!(truncated);
        assert_eq!(total, 16);
        assert!(String::from_utf8_lossy(&tail).ends_with("ABCDEF"));
    }

    #[test]
    fn formats_utc_iso_timestamp_accurately() {
        // 2026-12-24T00:00:00Z == 1798070400
        let ts = UNIX_EPOCH + std::time::Duration::from_secs(1_798_070_400);
        assert_eq!(format_utc_iso(ts), "2026-12-24T00:00:00Z");
    }

    #[test]
    fn parses_hosts_summary_without_leaking_entries() {
        let hosts = "\u{feff}# comment\n127.0.0.1 localhost WORKSTATION-01\n::1 localhost\n10.0.0.5 secret.internal.corp\n";
        let summary = parse_hosts_summary(hosts, Some("workstation-01"));
        assert_eq!(summary["exists"], true);
        assert_eq!(summary["hasLocalhostIpv4"], true);
        assert_eq!(summary["hasLocalhostIpv6"], true);
        assert_eq!(summary["hasComputerNameEntry"], true);
        assert_eq!(summary["computerNameMappedToLoopback"], true);
        let serialized = summary.to_string();
        assert!(!serialized.contains("secret.internal.corp"));

        let commented_only = "# 127.0.0.1 localhost\n10.0.0.9 OTHER-PC\n";
        let summary2 = parse_hosts_summary(commented_only, Some("OTHER-PC"));
        assert_eq!(summary2["hasLocalhostIpv4"], false);
        assert_eq!(summary2["hasComputerNameEntry"], true);
        assert_eq!(summary2["computerNameMappedToLoopback"], false);
    }

    #[test]
    fn inspects_discovery_dir_including_valid_and_corrupt_records() {
        let dir = env::temp_dir().join(format!(
            "bf_diag_disc_{}_{}",
            std::process::id(),
            SystemTime::now()
                .duration_since(UNIX_EPOCH)
                .unwrap_or_default()
                .as_nanos()
        ));
        fs::create_dir_all(&dir).unwrap();
        let valid_json = json!({
            "protocolVersion": 2,
            "authMode": "named-pipe-sid",
            "pipeName": r"\\.\pipe\boomflow-S-1-5-21-test-allegro-999999",
            "tcpPort": 8331,
            "bridge": "boomflow-allegro-bridge",
            "instanceId": "inst-1",
            "pid": 999_999,
            "runtimeId": "0.4.11-9a4e032e",
            "exePath": r"D:\BoomFlow\Cadence\runtime\0.4.11-9a4e032e\Cadence\boomflow_bridge_server.exe",
            "designName": "secret_customer_board.brd",
            "createdAtMs": 1_798_712_000_000i64
        });
        fs::write(
            dir.join("allegro-999999.json"),
            serde_json::to_vec(&valid_json).unwrap(),
        )
        .unwrap();
        fs::write(dir.join("corrupt.json"), b"{not valid json").unwrap();
        fs::write(dir.join("ignore.txt"), b"ignored").unwrap();

        let records = inspect_discovery_dir_records(&dir, 16);
        let _ = fs::remove_dir_all(&dir);

        assert_eq!(records.len(), 2);
        let valid = records
            .iter()
            .find(|r| r["fileName"] == "allegro-999999.json")
            .expect("valid discovery record present");
        assert_eq!(valid["parseOk"], true);
        assert_eq!(valid["tcpPort"], 8331);
        assert_eq!(valid["runtimeId"], "0.4.11-9a4e032e");
        assert_eq!(valid["pidAlive"], false);
        assert!(!valid.to_string().contains("secret_customer_board.brd"));

        let corrupt = records
            .iter()
            .find(|r| r["fileName"] == "corrupt.json")
            .expect("corrupt discovery record present");
        assert_eq!(corrupt["parseOk"], false);
    }

    #[test]
    fn finds_executable_in_path_env_entries() {
        let dir = env::temp_dir().join(format!(
            "bf_diag_path_{}_{}",
            std::process::id(),
            SystemTime::now()
                .duration_since(UNIX_EPOCH)
                .unwrap_or_default()
                .as_nanos()
        ));
        fs::create_dir_all(&dir).unwrap();
        let fake_exe = dir.join("cdsServIpc.exe");
        fs::write(&fake_exe, b"stub").unwrap();

        let path_env = format!(r"Z:\nonexistent_dir_12345;{}", dir.display());
        let found = find_executable_in_path_env("cdsServIpc.exe", &path_env);
        let _ = fs::remove_dir_all(&dir);

        assert_eq!(
            found.as_deref(),
            Some(system::normalize_windows_path(fake_exe.to_string_lossy()).as_str())
        );
    }
}
