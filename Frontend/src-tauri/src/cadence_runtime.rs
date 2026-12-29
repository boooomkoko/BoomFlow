//! Versioned Cadence runtime resolution, post-OTA hot-migration of open Allegro / OrCAD Capture
//! sessions, and lease-aware cleanup of superseded runtime directories and legacy flat files.
//!
//! Layout inside an installed or portable root (`$INSTDIR`):
//! ```text
//! $INSTDIR\
//!   Cadence\
//!     allegro\boomflow_bridge.il       <- stable stub loader (allegro.ilinit target)
//!     capture\capture_bridge.tcl       <- stable stub loader (capAutoLoad target)
//!     current.txt                      <- active pointer (`runtime=<id>`)
//!     runtime\
//!       <id>\Cadence\
//!         .complete
//!         boomflow_bridge_server.exe
//!         allegro\...
//!         capture\...
//! ```
//!
//! Because every OTA writes into a brand-new `Cadence\runtime\<new-id>\` folder and flips
//! `current.txt` atomically in `NSIS_HOOK_POSTINSTALL`, running Allegro / Capture processes never
//! block updates. Once an update completes, this module hot-migrates idle Cadence sessions onto the
//! new runtime and removes unmodified, unleased payloads and known v0.4.x flat files.

use std::{
    collections::HashSet,
    fs,
    path::{Path, PathBuf},
    sync::{Arc, Condvar, Mutex},
    thread,
    time::{Duration, SystemTime},
};

use serde_json::json;
use sha2::{Digest, Sha256};
use tauri::{AppHandle, Manager};

use crate::{bridge, bridge_pipe, portable, runtime::RuntimeModule};

const POINTER_FILENAME: &str = "current.txt";
const STAGED_POINTER_FILENAME: &str = "current.next.txt";
const COMPLETE_MARKER_FILENAME: &str = ".complete";
const INSTALL_LOCK: &str = ".boomflow-runtime.lock";
// v0.4.0 through v0.4.2 shipped the same scripts (dc_ir.il was added in v0.4.1).
// SHA-256 of the original v0.4.2 Git blobs, independent of the current build's tool set.
const LEGACY_RESOURCES: &str = include_str!("legacy-cadence-v0.4.sha256");
const TRASH_PREFIX: &str = ".trash-";
const POST_MIGRATION_SETTLE_DELAY: Duration = Duration::from_millis(1_400);
const CLEANUP_RETRY_INTERVAL: Duration = Duration::from_secs(30);
const MAX_CLEANUP_RETRY_ROUNDS: usize = 120; // up to ~1 hour if an old session stays open

#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct CadenceRuntimeLeases {
    pub runtime_ids: HashSet<String>,
    pub legacy_flat_leased: bool,
}

#[derive(Debug, Clone, Default)]
pub struct CadenceCleanupSummary {
    pub active_runtime_id: Option<String>,
    pub removed_runtimes: Vec<String>,
    pub skipped_busy_runtimes: Vec<String>,
    pub removed_legacy_entries: usize,
    pub skipped_busy_legacy_entries: usize,
}

impl CadenceCleanupSummary {
    pub fn has_remaining_old_items(&self) -> bool {
        !self.skipped_busy_runtimes.is_empty() || self.skipped_busy_legacy_entries > 0
    }
}

/// Validates a pure-ASCII runtime directory name (e.g. `0.4.2-42a03c6e`).
pub fn is_safe_runtime_id(id: &str) -> bool {
    let trimmed = id.trim();
    if trimmed.is_empty() || trimmed.len() > 128 || trimmed.starts_with('.') {
        return false;
    }
    if trimmed.contains("..") {
        return false;
    }
    let mut bytes = trimmed.bytes();
    let Some(first) = bytes.next() else {
        return false;
    };
    if !first.is_ascii_alphanumeric() {
        return false;
    }
    bytes.all(|b| b.is_ascii_alphanumeric() || matches!(b, b'.' | b'_' | b'-'))
}

/// Parses `runtime=<id>` from `Cadence/current.txt`.
pub fn parse_runtime_pointer_text(text: &str) -> Option<String> {
    let mut found = None;
    for raw_line in text.lines() {
        let line = raw_line.trim().trim_start_matches('\u{feff}');
        if let Some(rest) = line.strip_prefix("runtime=") {
            let candidate = rest.trim();
            if is_safe_runtime_id(candidate) {
                found = Some(candidate.to_string());
            }
        }
    }
    found
}

fn runtime_complete_marker(install_root: &Path, runtime_id: &str) -> PathBuf {
    install_root
        .join("Cadence")
        .join("runtime")
        .join(runtime_id)
        .join("Cadence")
        .join(COMPLETE_MARKER_FILENAME)
}

/// Lightweight resolution for launching tools. Never use this alone to authorize removal.
fn runtime_has_payload(install_root: &Path, runtime_id: &str) -> bool {
    if !is_safe_runtime_id(runtime_id) {
        return false;
    }
    let rt_cadence = install_root
        .join("Cadence")
        .join("runtime")
        .join(runtime_id)
        .join("Cadence");
    rt_cadence.join("boomflow_bridge_server.exe").is_file()
        && rt_cadence.join("allegro").join("boomflow_bridge.il").is_file()
        && rt_cadence.join("capture").join("capture_bridge.tcl").is_file()
}

fn is_valid_complete_runtime(install_root: &Path, runtime_id: &str) -> bool {
    runtime_has_payload(install_root, runtime_id)
        && fs::read_to_string(runtime_complete_marker(install_root, runtime_id))
            .is_ok_and(|marker| marker.trim() == runtime_id)
}

// NSIS holds the same exclusive file from PREINSTALL through promotion or rollback.
// CREATE_NEW + DELETE_ON_CLOSE also releases the lock after a process crash.
fn try_lock_runtime(cadence: &Path) -> Option<fs::File> {
    let mut options = fs::OpenOptions::new();
    options.write(true);
    #[cfg(windows)]
    {
        use std::os::windows::fs::OpenOptionsExt;
        options.create_new(true).share_mode(0).custom_flags(0x0400_0000);
    }
    #[cfg(not(windows))]
    options.create(true).truncate(false);
    let lock = options.open(cadence.join(INSTALL_LOCK)).ok()?;
    #[cfg(not(windows))]
    lock.try_lock().ok()?;
    Some(lock)
}

#[derive(serde::Deserialize)]
#[serde(rename_all = "camelCase")]
struct RuntimeManifest {
    runtime_id: String,
    payload_file_count: usize,
    payload_files: std::collections::BTreeMap<String, String>,
}

fn is_local_entry(path: &Path) -> bool {
    let Ok(meta) = path.symlink_metadata() else {
        return false;
    };
    #[cfg(windows)]
    {
        use std::os::windows::fs::MetadataExt;
        if meta.file_attributes() & 0x400 != 0 {
            return false; // junction/reparse point
        }
    }
    !meta.is_symlink()
}

fn matches_resource(root: &Path, relative: &str, expected: &str) -> bool {
    let mut path = root.to_path_buf();
    for part in relative.split('/') {
        if part.is_empty() || matches!(part, "." | "..") || part.contains([':', '\\']) {
            return false;
        }
        path.push(part);
        if !is_local_entry(&path) {
            return false;
        }
    }
    fs::read(path).is_ok_and(|bytes| hex::encode(Sha256::digest(bytes)) == expected)
}

// An interrupted portable extraction can already contain .complete before the last tool.
fn verified_manifest(runtime: &Path, id: &str) -> Option<RuntimeManifest> {
    let payload = runtime.join("Cadence");
    let metadata = payload.join("runtime_meta.json");
    if !is_local_entry(runtime) || !is_local_entry(&payload) || !is_local_entry(&metadata) {
        return None;
    }
    let manifest: RuntimeManifest = serde_json::from_slice(&fs::read(metadata).ok()?).ok()?;
    let required = [
        "boomflow_bridge_server.exe",
        "allegro/boomflow_bridge.il",
        "capture/capture_bridge.tcl",
        "capture/OFF-PAGE.OLB",
    ];
    if manifest.runtime_id != id
        || manifest.payload_file_count != manifest.payload_files.len()
        || required.iter().any(|key| !manifest.payload_files.contains_key(*key))
        || !manifest.payload_files.iter().all(|(name, hash)| matches_resource(&payload, name, hash))
    {
        return None;
    }
    Some(manifest)
}

/// Only an explicit, committed pointer may authorize migration and garbage collection.
fn verified_runtime_id(install_root: &Path) -> Option<String> {
    let cadence = install_root.join("Cadence");
    if cadence.join(STAGED_POINTER_FILENAME).try_exists().ok()? {
        return None;
    }
    let id = parse_runtime_pointer_text(&fs::read_to_string(cadence.join(POINTER_FILENAME)).ok()?)?;
    let runtime = cadence.join("runtime").join(&id);
    if !is_valid_complete_runtime(install_root, &id)
        || !is_local_entry(&cadence)
        || !is_local_entry(&cadence.join("runtime"))
        || !cadence.join("allegro/boomflow_bridge.il").is_file()
        || !cadence.join("capture/capture_bridge.tcl").is_file()
    {
        return None;
    }
    verified_manifest(&runtime, &id)?;
    Some(id)
}

/// Finds the newest complete runtime under `<install_root>/Cadence/runtime/` if `current.txt`
/// is missing or broken.
pub fn find_latest_complete_runtime_id(install_root: &Path) -> Option<String> {
    let rt_root = install_root.join("Cadence").join("runtime");
    let entries = fs::read_dir(&rt_root).ok()?;
    let mut best: Option<(String, SystemTime)> = None;
    for entry in entries.flatten() {
        let path = entry.path();
        if !path.is_dir() {
            continue;
        }
        let name = entry.file_name().to_string_lossy().to_string();
        if !is_valid_complete_runtime(install_root, &name) {
            continue;
        }
        let marker_mtime = fs::metadata(runtime_complete_marker(install_root, &name))
            .and_then(|m| m.modified())
            .unwrap_or(SystemTime::UNIX_EPOCH);
        match &best {
            Some((_, best_mtime)) if marker_mtime <= *best_mtime => {}
            _ => best = Some((name, marker_mtime)),
        }
    }
    best.map(|(id, _)| id)
}

/// Reads the active versioned runtime ID for `install_root` (`current.txt` first, then newest
/// `.complete` fallback). Returns `None` for dev repositories or legacy flat installations.
pub fn read_active_runtime_id(install_root: &Path) -> Option<String> {
    let pointer_path = install_root.join("Cadence").join(POINTER_FILENAME);
    if let Ok(content) = fs::read_to_string(&pointer_path) {
        if let Some(id) = parse_runtime_pointer_text(&content) {
            if runtime_has_payload(install_root, &id) {
                return Some(id);
            }
        }
    }
    find_latest_complete_runtime_id(install_root)
}

/// Resolves the root directory containing the active `Cadence\` payload (`runtime\<id>` for
/// versioned builds, or `install_root` itself for dev builds and legacy flat installs).
pub fn resolve_active_runtime_root(install_root: &Path) -> PathBuf {
    if let Some(active_id) = read_active_runtime_id(install_root) {
        let candidate = install_root
            .join("Cadence")
            .join("runtime")
            .join(active_id);
        if candidate.join("Cadence").is_dir() {
            return candidate;
        }
    }
    install_root.to_path_buf()
}

pub fn is_versioned_runtime_install(install_root: &Path) -> bool {
    read_active_runtime_id(install_root).is_some()
}

fn normalize_path_for_match(path: &str) -> String {
    let trimmed = path.trim();
    let stripped = trimmed
        .strip_prefix(r"\\?\")
        .or_else(|| trimmed.strip_prefix("//?/"))
        .unwrap_or(trimmed);
    stripped.replace('\\', "/").trim_end_matches('/').to_ascii_lowercase()
}

/// Extracts `<runtimeId>` if `exe_path` lies inside `<install_root>/Cadence/runtime/<id>/Cadence/...`.
/// Returns `Ok(Some(id))` for a versioned runtime under `install_root`, `Ok(None)` if it is the
/// legacy flat `<install_root>/Cadence/boomflow_bridge_server.exe`, or `Err(())` if it belongs to
/// another installation directory.
fn classify_bridge_exe_for_install(
    install_root: &Path,
    exe_path: &str,
) -> Result<Option<String>, ()> {
    let norm_root = normalize_path_for_match(&install_root.to_string_lossy());
    let norm_exe = normalize_path_for_match(exe_path);
    if norm_root.is_empty() || norm_exe.is_empty() {
        return Err(());
    }
    let Some(rel) = norm_exe
        .strip_prefix(&norm_root)
        .and_then(|rest| rest.strip_prefix('/'))
    else {
        return Err(());
    };
    if rel == "cadence/boomflow_bridge_server.exe" {
        return Ok(None);
    }
    if let Some(after_runtime) = rel.strip_prefix("cadence/runtime/") {
        if let Some((rt_id, _)) = after_runtime.split_once('/') {
            if is_safe_runtime_id(rt_id) {
                return Ok(Some(rt_id.to_string()));
            }
        }
    }
    Err(())
}

#[cfg(windows)]
fn query_process_image_path(pid: u32) -> Option<String> {
    use std::ffi::c_void;

    const PROCESS_QUERY_LIMITED_INFORMATION: u32 = 0x1000;

    #[link(name = "kernel32")]
    extern "system" {
        fn OpenProcess(
            dw_desired_access: u32,
            b_inherit_handle: i32,
            dw_process_id: u32,
        ) -> *mut c_void;
        fn QueryFullProcessImageNameW(
            h_process: *mut c_void,
            dw_flags: u32,
            lp_exe_name: *mut u16,
            lpdw_size: *mut u32,
        ) -> i32;
        fn CloseHandle(h_object: *mut c_void) -> i32;
    }

    if pid == 0 {
        return None;
    }
    unsafe {
        let h = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, 0, pid);
        if h.is_null() {
            return None;
        }
        let mut buf = [0u16; 1024];
        let mut size = buf.len() as u32;
        let out = if QueryFullProcessImageNameW(h, 0, buf.as_mut_ptr(), &mut size) != 0 {
            Some(String::from_utf16_lossy(&buf[..size as usize]))
        } else {
            None
        };
        CloseHandle(h);
        out
    }
}

#[cfg(not(windows))]
fn query_process_image_path(_pid: u32) -> Option<String> {
    None
}

#[cfg(windows)]
fn list_running_bridge_exe_paths() -> Vec<String> {
    let mut paths = Vec::new();
    for (pid, name) in crate::system::list_cadence_related_processes() {
        if !name.eq_ignore_ascii_case("boomflow_bridge_server.exe") {
            continue;
        }
        if let Some(path) = query_process_image_path(pid) {
            paths.push(path);
        }
    }
    paths
}

/// Verifies whether a running bridge server PID belongs to `install_root` (preventing copy A
/// from hijacking or restarting a running Cadence session owned by portable copy B or dev repo).
/// If the OS image path cannot be queried (e.g. elevated process), returns `false` conservatively.
fn bridge_pid_belongs_to_install(install_root: &Path, pid: Option<u32>) -> bool {
    let Some(pid) = pid else {
        return false;
    };
    let Some(exe_path) = query_process_image_path(pid) else {
        return false;
    };
    classify_bridge_exe_for_install(install_root, &exe_path).is_ok()
}

#[cfg(not(windows))]
fn list_running_bridge_exe_paths() -> Vec<String> {
    Vec::new()
}

/// Collects live runtime leases from both OS running `boomflow_bridge_server.exe` process image
/// paths AND live v2 session discovery JSON records.
pub fn collect_live_runtime_leases(
    install_root: &Path,
    extra_discovery_dir: Option<&Path>,
) -> CadenceRuntimeLeases {
    let mut leases = CadenceRuntimeLeases::default();

    // 1) OS process snapshot scoped strictly to this install_root
    for exe_path in list_running_bridge_exe_paths() {
        match classify_bridge_exe_for_install(install_root, &exe_path) {
            Ok(Some(rt_id)) => {
                leases.runtime_ids.insert(rt_id);
            }
            Ok(None) => {
                leases.legacy_flat_leased = true;
            }
            Err(()) => {}
        }
    }

    // 2) Live v2 discovery records (PID-verified inside bridge_pipe)
    let fallback_dir = PathBuf::new();
    let primary_dir = extra_discovery_dir.unwrap_or(&fallback_dir);
    for rec in bridge_pipe::discover_all_v2_sessions(primary_dir) {
        let resolved_exe = if !rec.exe_path.trim().is_empty() {
            Some(rec.exe_path.clone())
        } else {
            query_process_image_path(rec.pid)
        };
        if let Some(exe_path) = resolved_exe {
            match classify_bridge_exe_for_install(install_root, &exe_path) {
                Ok(Some(rt_id)) => {
                    leases.runtime_ids.insert(rt_id);
                }
                Ok(None) => {
                    leases.legacy_flat_leased = true;
                }
                Err(()) => {}
            }
        } else if is_safe_runtime_id(&rec.runtime_id) {
            leases.runtime_ids.insert(rec.runtime_id.to_ascii_lowercase());
        }
    }

    leases
}

fn is_runtime_leased(leases: &CadenceRuntimeLeases, runtime_id: &str) -> bool {
    let lower = runtime_id.to_ascii_lowercase();
    leases
        .runtime_ids
        .iter()
        .any(|leased| leased.eq_ignore_ascii_case(&lower))
}

// A user may also have extended a versioned tools directory. Leave the whole runtime
// in place if any file differs from the packaged version or was added locally.
fn check_unmodified_runtime(dir: &Path, id: &str) -> Option<()> {
    let manifest = verified_manifest(dir, id)?;
    let mut pending = vec![dir.to_path_buf()];
    while let Some(parent) = pending.pop() {
        for entry in fs::read_dir(parent).ok()? {
            let path = entry.ok()?.path();
            if !is_local_entry(&path) {
                return None;
            }
            if path.is_dir() {
                pending.push(path);
                continue;
            }
            let name = path.strip_prefix(dir.join("Cadence")).ok()?
                .to_str()?.replace('\\', "/");
            if !matches!(name.as_str(), ".complete" | "runtime_meta.json")
                && !manifest.payload_files.contains_key(&name)
            {
                return None;
            }
        }
    }
    Some(())
}

fn try_rename_gate_remove_dir(dir: &Path, trash_parent: &Path) -> Result<(), String> {
    let trash_path = trash_parent.join(format!("{TRASH_PREFIX}{}", uuid::Uuid::new_v4()));
    fs::rename(dir, &trash_path).map_err(|e| format!("rename-gate busy/failed: {e}"))?;
    if let Err(err) = fs::remove_dir_all(&trash_path) {
        // Already isolated in .trash-* so it will be swept on the next pass
        return Err(format!("remove trashed dir failed: {err}"));
    }
    Ok(())
}

fn clean_legacy_resources(cadence: &Path, leased: bool, summary: &mut CadenceCleanupSummary) {
    // Extra files, nested directories and locally edited copies are not installer-owned.
    let managed = LEGACY_RESOURCES.lines().filter_map(|line| {
        let (digest, relative) = line.split_once("  ")?;
        matches_resource(cadence, relative, digest).then(|| cadence.join(relative))
    });
    let fixed = [
        cadence.join("boomflow_bridge_server.exe"),
        cadence.join("capture/OFF-PAGE.OLBlck"),
    ];
    for file in managed.chain(fixed) {
        if !file.is_file() || !is_local_entry(&file) || !file.parent().is_some_and(is_local_entry) {
            continue;
        }
        if leased {
            summary.skipped_busy_legacy_entries += 1;
            continue;
        }
        #[cfg(windows)]
        if let Ok(meta) = fs::metadata(&file) {
            if meta.permissions().readonly() {
                let mut perms = meta.permissions();
                perms.set_readonly(false);
                let _ = fs::set_permissions(&file, perms);
            }
        }
        match fs::remove_file(&file) {
            Ok(()) => summary.removed_legacy_entries += 1,
            Err(_) => summary.skipped_busy_legacy_entries += 1,
        }
    }
    if !leased {
        for name in ["allegro/tools", "allegro/form", "capture/tools"] {
            let dir = cadence.join(name);
            if dir.parent().is_some_and(is_local_entry) && is_local_entry(&dir) {
                let _ = fs::remove_dir(dir); // Only empty directories.
            }
        }
    }
}

/// Preserve fallback and staged runtimes. The installer and GC must never mutate the tree
/// concurrently, even in the interval before NSIS extracts current.next.txt.
pub fn cleanup_old_cadence_runtimes_with_leases(
    install_root: &Path,
    leases: &CadenceRuntimeLeases,
) -> CadenceCleanupSummary {
    let mut summary = CadenceCleanupSummary::default();
    let cadence_dir = install_root.join("Cadence");
    let Some(_lock) = try_lock_runtime(&cadence_dir) else {
        return summary;
    };
    let Some(active_id) = verified_runtime_id(install_root) else {
        return summary;
    };
    summary.active_runtime_id = Some(active_id.clone());
    let runtime_root = cadence_dir.join("runtime");
    if let Ok(entries) = fs::read_dir(&runtime_root) {
        for entry in entries.flatten() {
            let path = entry.path();
            if !path.is_dir() || !is_local_entry(&path) {
                continue;
            }
            let name = entry.file_name().to_string_lossy().to_string();
            if name.strip_prefix(TRASH_PREFIX)
                .is_some_and(|suffix| uuid::Uuid::try_parse(suffix).is_ok())
            {
                let _ = fs::remove_dir_all(&path);
                continue;
            }
            if name.eq_ignore_ascii_case(&active_id)
                || !is_safe_runtime_id(&name)
                || !is_valid_complete_runtime(install_root, &name)
            {
                continue;
            }
            if is_runtime_leased(leases, &name) {
                summary.skipped_busy_runtimes.push(name);
                continue;
            }
            if check_unmodified_runtime(&path, &name).is_none() {
                continue;
            }
            match try_rename_gate_remove_dir(&path, &runtime_root) {
                Ok(()) => summary.removed_runtimes.push(name),
                Err(err) => {
                    log::debug!(
                        "[cadence-runtime] keeping busy old runtime '{}' for later cleanup: {}",
                        name,
                        err
                    );
                    summary.skipped_busy_runtimes.push(name);
                }
            }
        }
    }

    clean_legacy_resources(&cadence_dir, leases.legacy_flat_leased, &mut summary);

    summary
}

pub fn cleanup_old_cadence_runtimes(
    install_root: &Path,
    extra_discovery_dir: Option<&Path>,
) -> CadenceCleanupSummary {
    if !is_versioned_runtime_install(install_root) {
        return CadenceCleanupSummary::default();
    }
    let leases = collect_live_runtime_leases(install_root, extra_discovery_dir);
    cleanup_old_cadence_runtimes_with_leases(install_root, &leases)
}

/// CLI entrypoint called by `NSIS_HOOK_POSTINSTALL`:
/// `boomflow.exe --cleanup-cadence-runtimes "<install_dir>"`
pub fn run_cli_cleanup(install_dir: Option<&Path>) -> i32 {
    let resolved = install_dir
        .map(Path::to_path_buf)
        .or_else(portable::current_exe_dir);
    let Some(root) = resolved else {
        return 0;
    };
    let summary = cleanup_old_cadence_runtimes(&root, None);
    if !summary.removed_runtimes.is_empty() || summary.removed_legacy_entries > 0 {
        log::info!(
            "[cadence-runtime] CLI cleanup removed {:?} runtime(s) and {} legacy entry(ies)",
            summary.removed_runtimes,
            summary.removed_legacy_entries
        );
    }
    0
}

fn allegro_restart_scheduled(response: &crate::models::BridgeCommandResult, target: &str) -> bool {
    // A successful transport can still carry a SKILL evaluation error or a no-op.
    if !response.status.eq_ignore_ascii_case("OK") {
        return false;
    }
    response.result.as_ref()
        .map(bridge::normalize_skill_result_text)
        .and_then(|text| serde_json::from_str::<serde_json::Value>(&text).ok())
        .is_some_and(|result| result["runtimeId"] == target && result["restarting"] == true)
}

/// Attempts to hot-migrate any idle open Allegro or OrCAD Capture sessions currently running
/// an older runtime (or legacy v0.4.x flat layout) onto `active_runtime_id`, so their old bridge
/// processes exit cleanly and the superseded runtime directory can be removed immediately.
fn try_hot_migrate_open_cadence_sessions(
    app: &AppHandle,
    install_root: &Path,
    active_runtime_id: &str,
) -> bool {
    if verified_runtime_id(install_root).as_deref() != Some(active_runtime_id) {
        return false;
    }
    let mut migrated_any = false;

    // 1) Migrate idle Allegro sessions OWNED BY THIS install_root on older/legacy runtimes
    let allegro_sessions = bridge::probe_allegro_sessions_with_runtime();
    if let Ok(stub_main_path) = bridge::get_boomflow_main_path(app) {
        let stub_lit = bridge::to_skill_path_literal(&stub_main_path);
        for session in allegro_sessions {
            if session.busy {
                continue;
            }
            if session.runtime_id.eq_ignore_ascii_case(active_runtime_id) {
                continue;
            }
            if !bridge_pid_belongs_to_install(install_root, session.node_pid) {
                continue;
            }
            let expr = if session.runtime_id.is_empty() {
                // Legacy v0.4.x session: load the new stub entrypoint first, then trigger
                // deferred bridge restart so the old flat boomflow_bridge_server.exe exits.
                format!(
                    "progn(load({stub_lit}) if(getd('boomflow_runtime_switch_and_restart_bridge) boomflow_runtime_switch_and_restart_bridge() t))"
                )
            } else {
                "boomflow_runtime_switch_and_restart_bridge()".to_string()
            };
            match bridge::allegro_expression_on_port(app, session.port, &expr, 4_000) {
                Ok(response) if allegro_restart_scheduled(&response, active_runtime_id) => {
                    log::info!(
                        "[cadence-runtime] scheduled Allegro restart on port {} ({:?} -> {})",
                        session.port,
                        session.runtime_id,
                        active_runtime_id
                    );
                    migrated_any = true;
                }
                Ok(_) => log::debug!(
                    "[cadence-runtime] Allegro restart not confirmed on port {}", session.port
                ),
                Err(err) => {
                    log::debug!(
                        "[cadence-runtime] skipped Allegro hot-migration on port {}: {}",
                        session.port,
                        err.detail
                    );
                }
            }
        }
    }

    // 2) Migrate idle OrCAD Capture session OWNED BY THIS install_root on older/legacy runtime
    let capture_probe = bridge::probe_capture_bridge_fresh();
    if capture_probe.ready
        && !capture_probe.busy
        && !bridge::is_capture_busy()
        && !capture_probe.runtime_id.eq_ignore_ascii_case(active_runtime_id)
        && bridge_pid_belongs_to_install(install_root, capture_probe.node_pid)
    {
        let mut ok = true;
        if capture_probe.runtime_id.is_empty() {
            // Legacy v0.4.x Capture: step 1 reloads the new stub+core WITHOUT closing routerPipe,
            // upgrading the Tcl `reload` handler before step 2 schedules a clean deferred restart.
            if let Err(err) = bridge::send_capture_reload(false) {
                log::debug!(
                    "[cadence-runtime] legacy Capture script reload failed: {}",
                    err.detail
                );
                ok = false;
            }
        }
        if ok {
            match bridge::send_capture_reload(true) {
                Ok(result) if result["reloaded"] == true && result["mode"] == "restart"
                    && result["runtimeId"] == active_runtime_id => {
                    log::info!(
                        "[cadence-runtime] scheduled OrCAD Capture restart ({:?} -> {})",
                        capture_probe.runtime_id,
                        active_runtime_id
                    );
                    migrated_any = true;
                }
                Ok(_) => log::debug!("[cadence-runtime] Capture restart not confirmed"),
                Err(err) => {
                    log::debug!(
                        "[cadence-runtime] skipped Capture hot-migration: {}",
                        err.detail
                    );
                }
            }
        }
    }

    if migrated_any {
        bridge::invalidate_allegro_session_cache();
        bridge::invalidate_capture_probe_cache();
    }
    migrated_any
}

fn log_cleanup_summary(phase: &str, summary: &CadenceCleanupSummary) {
    if !summary.removed_runtimes.is_empty() || summary.removed_legacy_entries > 0 {
        log::info!(
            "[cadence-runtime] ({phase}) cleaned {} old runtime(s) {:?} and {} legacy item(s); remaining busy: runtimes={:?}, legacy={}",
            summary.removed_runtimes.len(),
            summary.removed_runtimes,
            summary.removed_legacy_entries,
            summary.skipped_busy_runtimes,
            summary.skipped_busy_legacy_entries
        );
    } else if summary.has_remaining_old_items() {
        log::info!(
            "[cadence-runtime] ({phase}) deferred cleanup for active session(s): runtimes={:?}, legacy={}",
            summary.skipped_busy_runtimes,
            summary.skipped_busy_legacy_entries
        );
    }
}

fn wait_or_stop(stop: &(Mutex<bool>, Condvar), duration: Duration) -> bool {
    let (lock, cvar) = stop;
    let guard = match lock.lock() {
        Ok(g) => g,
        Err(p) => p.into_inner(),
    };
    if *guard {
        return true;
    }
    let (guard, _) = match cvar.wait_timeout(guard, duration) {
        Ok(res) => res,
        Err(p) => p.into_inner(),
    };
    *guard
}

pub struct CadenceRuntimeState {
    stop: Arc<(Mutex<bool>, Condvar)>,
    worker: Mutex<Option<thread::JoinHandle<()>>>,
}

impl CadenceRuntimeState {
    pub fn new() -> Self {
        Self {
            stop: Arc::new((Mutex::new(false), Condvar::new())),
            worker: Mutex::new(None),
        }
    }

    fn start(&self, app: &AppHandle) {
        let Ok(install_root) = bridge::get_boomflow_root(app) else {
            return;
        };
        let Some(active_id) = read_active_runtime_id(&install_root) else {
            // Dev repository or non-versioned layout: nothing to migrate or clean.
            return;
        };
        let discovery_dir = portable::app_data_dir(app)
            .ok()
            .map(|dir| bridge_pipe::default_discovery_dir(&dir));

        let mut worker_guard = match self.worker.lock() {
            Ok(g) => g,
            Err(p) => p.into_inner(),
        };
        if worker_guard.is_some() {
            return;
        }
        {
            let (lock, _) = &*self.stop;
            let mut stopped = match lock.lock() {
                Ok(g) => g,
                Err(p) => p.into_inner(),
            };
            *stopped = false;
        }

        let app_handle = app.clone();
        let stop = Arc::clone(&self.stop);
        let spawned = thread::Builder::new()
            .name("boomflow-cadence-runtime-gc".into())
            .spawn(move || {
                // Pass 1: clean anything already unlocked right after update
                let mut summary =
                    cleanup_old_cadence_runtimes(&install_root, discovery_dir.as_deref());
                log_cleanup_summary("startup-pass1", &summary);

                // Pass 2: hot-migrate any idle open Allegro/Capture sessions onto the new runtime,
                // wait briefly for old bridge binaries to exit, then sweep again immediately.
                if try_hot_migrate_open_cadence_sessions(&app_handle, &install_root, &active_id) {
                    if wait_or_stop(&stop, POST_MIGRATION_SETTLE_DELAY)
                        || crate::lifecycle::is_exiting()
                    {
                        return;
                    }
                    bridge::invalidate_allegro_session_cache();
                    bridge::invalidate_capture_probe_cache();
                    summary =
                        cleanup_old_cadence_runtimes(&install_root, discovery_dir.as_deref());
                    log_cleanup_summary("post-migration", &summary);
                }

                // Pass 3: if an old session was mid-command or locked legacy OLB, retry cleanly
                // every 30s until every old version directory is gone, then stop the thread.
                let mut round = 0usize;
                while summary.has_remaining_old_items() && round < MAX_CLEANUP_RETRY_ROUNDS {
                    if wait_or_stop(&stop, CLEANUP_RETRY_INTERVAL)
                        || crate::lifecycle::is_exiting()
                    {
                        break;
                    }
                    round += 1;
                    if try_hot_migrate_open_cadence_sessions(&app_handle, &install_root, &active_id)
                    {
                        if wait_or_stop(&stop, POST_MIGRATION_SETTLE_DELAY)
                            || crate::lifecycle::is_exiting()
                        {
                            break;
                        }
                    }
                    summary =
                        cleanup_old_cadence_runtimes(&install_root, discovery_dir.as_deref());
                    log_cleanup_summary("retry-cleanup", &summary);
                }
            });

        if let Ok(handle) = spawned {
            *worker_guard = Some(handle);
        }
    }

    fn shutdown(&self, app: &AppHandle) {
        let (lock, cvar) = &*self.stop;
        if let Ok(mut stopped) = lock.lock() {
            *stopped = true;
            cvar.notify_all();
        }
        let handle = match self.worker.lock() {
            Ok(mut g) => g.take(),
            Err(p) => p.into_inner().take(),
        };
        if let Some(worker) = handle {
            let _ = worker.join();
        }
        // Final fast cleanup pass on exit for any old runtimes released during this session
        if let Ok(install_root) = bridge::get_boomflow_root(app) {
            let discovery_dir = portable::app_data_dir(app)
                .ok()
                .map(|dir| bridge_pipe::default_discovery_dir(&dir));
            let summary = cleanup_old_cadence_runtimes(&install_root, discovery_dir.as_deref());
            log_cleanup_summary("shutdown", &summary);
        }
    }
}

pub struct CadenceRuntimeModule;

impl RuntimeModule for CadenceRuntimeModule {
    fn name(&self) -> &'static str {
        "cadence-runtime"
    }

    fn on_setup(&self, app: &AppHandle) -> Result<(), String> {
        if let Some(state) = app.try_state::<CadenceRuntimeState>() {
            state.start(app);
        }
        Ok(())
    }

    fn on_shutdown(&self, app: &AppHandle) {
        if let Some(state) = app.try_state::<CadenceRuntimeState>() {
            state.shutdown(app);
        }
    }
}

pub fn diagnostics_snapshot(install_root: &Path) -> serde_json::Value {
    let active_id = read_active_runtime_id(install_root);
    let runtime_root = resolve_active_runtime_root(install_root);
    let mut installed_runtimes = Vec::new();
    let rt_dir = install_root.join("Cadence").join("runtime");
    if let Ok(entries) = fs::read_dir(&rt_dir) {
        for entry in entries.flatten() {
            if entry.path().is_dir() {
                installed_runtimes.push(entry.file_name().to_string_lossy().to_string());
            }
        }
        installed_runtimes.sort();
    }
    json!({
        "versioned": active_id.is_some(),
        "activeRuntimeId": active_id,
        "runtimeRoot": runtime_root.to_string_lossy(),
        "installedRuntimes": installed_runtimes,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    fn create_fake_runtime(install_root: &Path, runtime_id: &str, complete: bool) -> PathBuf {
        create_fake_runtime_ex(install_root, runtime_id, complete, true)
    }

    fn create_fake_runtime_ex(
        install_root: &Path,
        runtime_id: &str,
        complete: bool,
        with_exe: bool,
    ) -> PathBuf {
        let rt_cadence = install_root
            .join("Cadence")
            .join("runtime")
            .join(runtime_id)
            .join("Cadence");
        fs::create_dir_all(rt_cadence.join("allegro").join("tools")).unwrap();
        fs::create_dir_all(rt_cadence.join("capture").join("tools")).unwrap();
        if with_exe {
            fs::write(rt_cadence.join("boomflow_bridge_server.exe"), b"MZ-fake").unwrap();
        }
        fs::write(rt_cadence.join("allegro").join("boomflow_bridge.il"), b"; core").unwrap();
        fs::write(rt_cadence.join("capture").join("capture_bridge.tcl"), b"# core").unwrap();
        fs::write(rt_cadence.join("capture").join("OFF-PAGE.OLB"), b"olb").unwrap();
        fs::write(rt_cadence.join("allegro/tools/silk.il"), b"silk").unwrap();
        let mut files = serde_json::Map::new();
        for name in ["boomflow_bridge_server.exe", "allegro/boomflow_bridge.il",
            "capture/capture_bridge.tcl", "capture/OFF-PAGE.OLB", "allegro/tools/silk.il"] {
            if let Ok(bytes) = fs::read(rt_cadence.join(name)) {
                files.insert(name.into(), json!(hex::encode(Sha256::digest(bytes))));
            }
        }
        fs::write(rt_cadence.join("runtime_meta.json"), json!({
            "runtimeId": runtime_id,
            "payloadFileCount": files.len(),
            "payloadFiles": files
        }).to_string()).unwrap();
        if complete {
            fs::write(rt_cadence.join(".complete"), runtime_id.as_bytes()).unwrap();
        }
        install_root.join("Cadence").join("runtime").join(runtime_id)
    }

    fn write_stubs_and_pointer(install_root: &Path, runtime_id: &str) {
        fs::create_dir_all(install_root.join("Cadence").join("allegro")).unwrap();
        fs::create_dir_all(install_root.join("Cadence").join("capture")).unwrap();
        fs::write(
            install_root.join("Cadence").join("allegro").join("boomflow_bridge.il"),
            b"; stub",
        )
        .unwrap();
        fs::write(
            install_root.join("Cadence").join("capture").join("capture_bridge.tcl"),
            b"# stub",
        )
        .unwrap();
        fs::write(
            install_root.join("Cadence").join("current.txt"),
            format!("runtime={runtime_id}\r\nversion=0.4.3\r\nbridge_wire=2\r\n"),
        )
        .unwrap();
    }

    #[test]
    fn migration_requires_acknowledgement_from_the_target_runtime() {
        let mut response = crate::models::BridgeCommandResult {
            ok: true,
            via: "tcp-bridge".into(),
            status: "OK".into(),
            result: Some(json!("t")),
        };
        assert!(!allegro_restart_scheduled(&response, "new"));
        let payload = json!({"runtimeId":"new","restarting":true}).to_string();
        response.result = Some(json!(bridge::to_skill_literal(&payload)));
        assert!(allegro_restart_scheduled(&response, "new"));
        assert!(!allegro_restart_scheduled(&response, "other"));
        response.status = "ERROR".into();
        assert!(!allegro_restart_scheduled(&response, "new"));
    }

    #[test]
    fn pointer_parsing_and_safe_id_validation() {
        assert_eq!(
            parse_runtime_pointer_text("runtime=0.4.3-a1b2c3d4\r\nversion=0.4.3\r\n"),
            Some("0.4.3-a1b2c3d4".to_string())
        );
        assert_eq!(
            parse_runtime_pointer_text("\u{feff}runtime=0.4.3-deadbeef\n"),
            Some("0.4.3-deadbeef".to_string())
        );
        assert_eq!(parse_runtime_pointer_text("runtime=../escape\n"), None);
        assert_eq!(parse_runtime_pointer_text("runtime=.hidden\n"), None);
        assert_eq!(parse_runtime_pointer_text("runtime=a\\b\n"), None);
        assert_eq!(parse_runtime_pointer_text("runtime=a/b\n"), None);
    }

    #[test]
    fn resolves_active_runtime_and_falls_back_when_pointer_missing() {
        let dir = std::env::temp_dir().join(format!("bf-rt-resolve-{}", uuid::Uuid::new_v4()));
        let rt1 = create_fake_runtime(&dir, "0.4.2-11111111", true);
        let rt2 = create_fake_runtime(&dir, "0.4.3-22222222", true);
        let _broken = create_fake_runtime_ex(&dir, "0.4.4-33333333", false, false);
        let no_marker = create_fake_runtime(&dir, "0.4.5-44444444", false);
        write_stubs_and_pointer(&dir, "0.4.3-22222222");

        assert_eq!(read_active_runtime_id(&dir).as_deref(), Some("0.4.3-22222222"));
        assert_eq!(resolve_active_runtime_root(&dir), rt2);

        // Pointer is authoritative: a target with full payload is trusted even without .complete
        fs::write(dir.join("Cadence").join("current.txt"), "runtime=0.4.5-44444444\n").unwrap();
        assert_eq!(read_active_runtime_id(&dir).as_deref(), Some("0.4.5-44444444"));
        assert_eq!(resolve_active_runtime_root(&dir), no_marker);

        // Broken pointer target (missing bridge exe) -> falls back to a .complete runtime only
        fs::write(dir.join("Cadence").join("current.txt"), "runtime=0.4.4-33333333\n").unwrap();
        let fallback = read_active_runtime_id(&dir).expect("fallback runtime");
        assert!(fallback == "0.4.2-11111111" || fallback == "0.4.3-22222222");
        assert!(rt1.is_dir());

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn cleanup_removes_unleased_old_runtimes_and_legacy_files_while_preserving_active_and_leased() {
        let dir = std::env::temp_dir().join(format!("bf-rt-gc-{}", uuid::Uuid::new_v4()));
        let old_unused = create_fake_runtime(&dir, "0.4.1-aaaaaaaa", true);
        let old_leased = create_fake_runtime(&dir, "0.4.2-bbbbbbbb", true);
        let active = create_fake_runtime(&dir, "0.4.3-cccccccc", true);
        write_stubs_and_pointer(&dir, "0.4.3-cccccccc");

        // Populate legacy flat v0.4.2 files alongside stubs
        fs::create_dir_all(dir.join("Cadence").join("allegro").join("tools")).unwrap();
        fs::create_dir_all(dir.join("Cadence").join("capture").join("tools")).unwrap();
        fs::write(dir.join("Cadence").join("boomflow_bridge_server.exe"), b"old-exe").unwrap();
        fs::write(
            dir.join("Cadence").join("allegro").join("tools").join("silk.il"),
            include_bytes!("../../../Cadence/allegro/tools/silk.il"),
        )
        .unwrap();
        fs::write(
            dir.join("Cadence").join("capture").join("OFF-PAGE.OLB"),
            include_bytes!("../../../Cadence/capture/OFF-PAGE.OLB"),
        )
        .unwrap();

        let mut leases = CadenceRuntimeLeases::default();
        leases.runtime_ids.insert("0.4.2-bbbbbbbb".to_string());

        let summary = cleanup_old_cadence_runtimes_with_leases(&dir, &leases);
        assert_eq!(summary.active_runtime_id.as_deref(), Some("0.4.3-cccccccc"));
        assert_eq!(summary.removed_runtimes, vec!["0.4.1-aaaaaaaa".to_string()]);
        assert_eq!(summary.skipped_busy_runtimes, vec!["0.4.2-bbbbbbbb".to_string()]);
        assert_eq!(summary.removed_legacy_entries, 3);
        assert!(summary.has_remaining_old_items());

        // Verify disk state
        assert!(!old_unused.exists(), "unleased old runtime must be deleted");
        assert!(old_leased.is_dir(), "leased old runtime must be preserved");
        assert!(active.is_dir(), "active runtime must be preserved");
        assert!(
            dir.join("Cadence").join("allegro").join("boomflow_bridge.il").is_file(),
            "allegro stub must be preserved"
        );
        assert!(
            dir.join("Cadence").join("capture").join("capture_bridge.tcl").is_file(),
            "capture stub must be preserved"
        );
        assert!(
            dir.join("Cadence").join("current.txt").is_file(),
            "current.txt must be preserved"
        );
        assert!(
            !dir.join("Cadence").join("boomflow_bridge_server.exe").exists(),
            "legacy flat bridge exe must be cleaned"
        );
        assert!(
            !dir.join("Cadence").join("allegro").join("tools").exists(),
            "legacy flat allegro tools dir must be cleaned"
        );

        // Once the lease is released, the second pass deletes the last old runtime completely
        let summary2 =
            cleanup_old_cadence_runtimes_with_leases(&dir, &CadenceRuntimeLeases::default());
        assert_eq!(summary2.removed_runtimes, vec!["0.4.2-bbbbbbbb".to_string()]);
        assert!(!summary2.has_remaining_old_items());
        assert!(!old_leased.exists());
        assert!(active.is_dir());

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn cleanup_preserves_user_additions_edits_and_unmanaged_directories() {
        let dir = std::env::temp_dir().join(format!("bf-user-{}", uuid::Uuid::new_v4()));
        create_fake_runtime(&dir, "active", true);
        create_fake_runtime(&dir, "extended", true);
        create_fake_runtime(&dir, "edited", true);
        write_stubs_and_pointer(&dir, "active");
        let user_files = [
            "allegro/tools/local_extension.il",
            "allegro/tools/silk.il",
            "allegro/form/custom.form",
            "capture/tools/local/tool.tcl",
            "runtime/other/my.txt",
            "runtime/.trash-local/custom.txt",
            "runtime/extended/Cadence/allegro/tools/local.il",
            "runtime/edited/Cadence/allegro/tools/silk.il",
        ];
        for file in user_files {
            let path = dir.join("Cadence").join(file);
            fs::create_dir_all(path.parent().unwrap()).unwrap();
            fs::write(path, b"user content").unwrap();
        }
        let managed = dir.join("Cadence/allegro/tools/auto_via.il");
        fs::write(&managed, include_bytes!("../../../Cadence/allegro/tools/auto_via.il")).unwrap();
        let summary = cleanup_old_cadence_runtimes_with_leases(&dir, &Default::default());
        assert!(!summary.has_remaining_old_items());
        assert!(!managed.exists());
        for file in user_files {
            assert_eq!(fs::read(dir.join("Cadence").join(file)).unwrap(), b"user content");
        }
        fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn cleanup_yields_to_installer_before_and_after_staging() {
        let dir = std::env::temp_dir().join(format!("bf-stage-{}", uuid::Uuid::new_v4()));
        let a = create_fake_runtime(&dir, "a", true);
        let b = create_fake_runtime(&dir, "b", true);
        write_stubs_and_pointer(&dir, "a");
        let lock = try_lock_runtime(&dir.join("Cadence")).unwrap();
        let run = || cleanup_old_cadence_runtimes_with_leases(&dir, &Default::default());
        assert!(run().active_runtime_id.is_none());
        assert!(b.is_dir());
        let pending = dir.join("Cadence/current.next.txt");
        fs::write(&pending, "runtime=b\r\n").unwrap();
        drop(lock);
        assert!(run().active_runtime_id.is_none());
        assert!(pending.is_file() && a.is_dir() && b.is_dir());
        fs::remove_file(pending).unwrap();
        write_stubs_and_pointer(&dir, "b");
        assert_eq!(run().removed_runtimes, ["a"]);
        assert!(b.is_dir());
        fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn cleanup_never_uses_fallback_or_unverified_payload_to_delete_previous_version() {
        let dir = std::env::temp_dir().join(format!("bf-partial-{}", uuid::Uuid::new_v4()));
        let old = create_fake_runtime(&dir, "old", true);
        let active = create_fake_runtime(&dir, "new", false).join("Cadence");
        write_stubs_and_pointer(&dir, "new");
        let run = || {
            assert!(cleanup_old_cadence_runtimes_with_leases(&dir, &Default::default()).active_runtime_id.is_none());
            assert!(old.is_dir() && active.is_dir());
        };
        run();
        fs::write(active.join(".complete"), "wrong").unwrap();
        run();
        fs::write(active.join(".complete"), "new\r\n").unwrap();
        fs::remove_file(active.join("capture/OFF-PAGE.OLB")).unwrap();
        run();
        fs::write(active.join("capture/OFF-PAGE.OLB"), b"olb").unwrap();
        fs::write(active.join("allegro/tools/silk.il"), b"oops").unwrap();
        run();
        fs::write(active.join("allegro/tools/silk.il"), b"silk").unwrap();
        fs::remove_file(dir.join("Cadence/current.txt")).unwrap();
        run();
        write_stubs_and_pointer(&dir, "missing");
        run();
        fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn cleanup_preserves_legacy_files_while_legacy_bridge_is_leased() {
        let dir = std::env::temp_dir().join(format!("bf-rt-legacy-{}", uuid::Uuid::new_v4()));
        let _active = create_fake_runtime(&dir, "0.4.3-cccccccc", true);
        write_stubs_and_pointer(&dir, "0.4.3-cccccccc");
        fs::create_dir_all(dir.join("Cadence").join("allegro").join("tools")).unwrap();
        fs::write(
            dir.join("Cadence").join("allegro").join("tools").join("silk.il"),
            include_bytes!("../../../Cadence/allegro/tools/silk.il"),
        )
        .unwrap();
        fs::write(dir.join("Cadence").join("boomflow_bridge_server.exe"), b"old-exe").unwrap();

        let leases = CadenceRuntimeLeases {
            runtime_ids: HashSet::new(),
            legacy_flat_leased: true,
        };
        let summary = cleanup_old_cadence_runtimes_with_leases(&dir, &leases);
        assert_eq!(summary.removed_legacy_entries, 0);
        assert!(summary.skipped_busy_legacy_entries >= 2);
        assert!(dir.join("Cadence").join("allegro").join("tools").join("silk.il").is_file());

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn classify_bridge_exe_distinguishes_own_runtimes_legacy_and_foreign_copies() {
        let root = Path::new(r"C:\BoomFlow");
        assert_eq!(
            classify_bridge_exe_for_install(
                root,
                r"C:\BoomFlow\Cadence\runtime\0.4.3-a1b2c3d4\Cadence\boomflow_bridge_server.exe"
            ),
            Ok(Some("0.4.3-a1b2c3d4".to_string()))
        );
        assert_eq!(
            classify_bridge_exe_for_install(root, r"C:\BoomFlow\Cadence\boomflow_bridge_server.exe"),
            Ok(None)
        );
        assert_eq!(
            classify_bridge_exe_for_install(
                root,
                r"D:\BoomFlowPortable\Cadence\runtime\0.4.3-a1b2c3d4\Cadence\boomflow_bridge_server.exe"
            ),
            Err(())
        );
    }
}
