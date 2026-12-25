//! Portable (no-install) runtime mode detection and self-contained path resolution.
//!
//! Portable mode is enabled when any of the following holds:
//! 1. `BOOMFLOW_PORTABLE` environment variable is explicitly truthy (`1`, `true`, `on`, `yes`).
//! 2. A marker file (`.portable`, `portable.flag`, or `portable`) exists in the same
//!    directory as the running BoomFlow executable.
//!
//! Setting `BOOMFLOW_PORTABLE=0|false|off|no` explicitly forces standard installed mode.
//!
//! In portable mode, all BoomFlow user data (settings, bridge state, caches, custom skills,
//! Cadence hook manifest, telemetry identity, and WebView2 profile) are stored inside
//! `<exe_dir>/data/` instead of `%APPDATA%` / `%LOCALAPPDATA%`. If `<exe_dir>/data/` is not
//! writable (for example on a read-only share), path helpers gracefully fall back to Tauri's
//! standard OS directories.

use std::{
    env, fs,
    path::{Path, PathBuf},
    sync::OnceLock,
};

use tauri::{AppHandle, Manager};

use crate::error::{CommandError, CommandResult};

pub const PORTABLE_ENV_KEY: &str = "BOOMFLOW_PORTABLE";
pub const PORTABLE_MARKER_FILES: &[&str] = &[".portable", "portable.flag", "portable"];
pub const PORTABLE_DATA_DIR_NAME: &str = "data";
pub const PORTABLE_WEBVIEW_DIR_NAME: &str = "webview2";

static PORTABLE_ROOT: OnceLock<Option<PathBuf>> = OnceLock::new();
static PORTABLE_DATA_DIR: OnceLock<Option<PathBuf>> = OnceLock::new();

fn strip_extended_path_prefix(path: &Path) -> PathBuf {
    let text = path.to_string_lossy();
    if let Some(rest) = text.strip_prefix("\\\\?\\") {
        PathBuf::from(rest)
    } else {
        path.to_path_buf()
    }
}

fn parse_bool_env(raw: &str) -> Option<bool> {
    match raw.trim().to_ascii_lowercase().as_str() {
        "1" | "true" | "on" | "yes" => Some(true),
        "0" | "false" | "off" | "no" => Some(false),
        _ => None,
    }
}

pub fn has_portable_marker(dir: &Path) -> bool {
    PORTABLE_MARKER_FILES
        .iter()
        .any(|marker| dir.join(marker).is_file())
}

pub fn detect_portable_root_in(dir: &Path, env_override: Option<&str>) -> Option<PathBuf> {
    let cleaned = strip_extended_path_prefix(dir);
    if let Some(flag) = env_override.and_then(parse_bool_env) {
        return if flag { Some(cleaned) } else { None };
    }
    if has_portable_marker(&cleaned) {
        Some(cleaned)
    } else {
        None
    }
}

pub fn current_exe_dir() -> Option<PathBuf> {
    env::current_exe()
        .ok()
        .and_then(|exe| exe.parent().map(strip_extended_path_prefix))
}

/// Returns the portable root directory (the directory containing `BoomFlow.exe`) when running
/// in portable mode, or `None` in standard installed / development mode.
pub fn portable_root() -> Option<PathBuf> {
    PORTABLE_ROOT
        .get_or_init(|| {
            let exe_dir = current_exe_dir()?;
            let env_override = env::var(PORTABLE_ENV_KEY).ok();
            detect_portable_root_in(&exe_dir, env_override.as_deref())
        })
        .clone()
}

pub fn is_portable_mode() -> bool {
    portable_root().is_some()
}

/// Resolves the portable data directory (`<dir>/data`) if `dir` is a portable root
/// (identified strictly by a portable marker file, never by an incidental `data/` folder).
/// Does not depend on global process caching, making it suitable for `--uninstall-cleanup`.
pub fn portable_data_dir_for_root(dir: &Path) -> Option<PathBuf> {
    let cleaned = strip_extended_path_prefix(dir);
    if has_portable_marker(&cleaned) {
        Some(cleaned.join(PORTABLE_DATA_DIR_NAME))
    } else {
        None
    }
}

/// Dedicated fallback data directory used when portable mode runs from a read-only location.
/// Kept strictly separate from the installed edition's `com.boomflow.desktop` AppData folder
/// so portable runs can never read, corrupt, or delete installed settings/OTA caches/manifests.
pub fn portable_fallback_app_data_dir(base_app_data_dir: &Path) -> PathBuf {
    let cleaned = strip_extended_path_prefix(base_app_data_dir);
    if let (Some(parent), Some(name)) = (cleaned.parent(), cleaned.file_name()) {
        let name_str = name.to_string_lossy();
        if !name_str.is_empty() {
            return parent.join(format!("{name_str}-portable"));
        }
    }
    cleaned.join("portable-fallback")
}

fn ensure_writable_dir(dir: &Path) -> bool {
    if fs::create_dir_all(dir).is_err() {
        return false;
    }
    let probe = dir.join(format!(".bf_write_probe_{}", std::process::id()));
    match fs::write(&probe, b"ok") {
        Ok(()) => {
            let _ = fs::remove_file(&probe);
            true
        }
        Err(_) => false,
    }
}

/// Returns `<exe_dir>/data` when in portable mode and writable (probed once per process).
pub fn portable_data_dir() -> Option<PathBuf> {
    let cached = PORTABLE_DATA_DIR.get_or_init(|| {
        let root = portable_root()?;
        let data_dir = root.join(PORTABLE_DATA_DIR_NAME);
        if ensure_writable_dir(&data_dir) {
            Some(data_dir)
        } else {
            log::warn!(
                "[portable] portable data directory '{}' is not writable; falling back to system app data dir",
                data_dir.display()
            );
            None
        }
    });
    if let Some(dir) = cached {
        let _ = fs::create_dir_all(dir);
    }
    cached.clone()
}

/// Returns `<exe_dir>/data/webview2` when in portable mode and writable.
pub fn webview_data_dir() -> Option<PathBuf> {
    let data_dir = portable_data_dir()?;
    let webview_dir = data_dir.join(PORTABLE_WEBVIEW_DIR_NAME);
    if ensure_writable_dir(&webview_dir) {
        Some(webview_dir)
    } else {
        log::warn!(
            "[portable] portable WebView2 directory '{}' is not writable; falling back to default WebView2 profile",
            webview_dir.display()
        );
        None
    }
}

/// Unified app data directory resolver: uses `<exe_dir>/data` in portable mode (when writable),
/// an isolated `<app_data_dir>-portable` fallback when running portable from a read-only folder,
/// and Tauri's standard `app.path().app_data_dir()` in normal installed mode.
pub fn app_data_dir(app: &AppHandle) -> CommandResult<PathBuf> {
    if let Some(dir) = portable_data_dir() {
        return Ok(dir);
    }
    let base = app.path().app_data_dir().map_err(|error| {
        CommandError::new(
            "APP_DATA_DIR_UNAVAILABLE",
            "App data directory is unavailable.",
            error.to_string(),
        )
    })?;
    if is_portable_mode() {
        let fallback = portable_fallback_app_data_dir(&base);
        let _ = fs::create_dir_all(&fallback);
        return Ok(fallback);
    }
    Ok(base)
}

/// Unified app log directory resolver: uses `<exe_dir>/data/logs` in portable mode (when writable),
/// `<app_data_dir>-portable/logs` when running portable from a read-only folder,
/// and Tauri's standard `app.path().app_log_dir()` otherwise.
pub fn app_log_dir(app: &AppHandle) -> CommandResult<PathBuf> {
    if let Some(dir) = portable_data_dir() {
        let log_dir = dir.join("logs");
        let _ = fs::create_dir_all(&log_dir);
        return Ok(log_dir);
    }
    if is_portable_mode() {
        let log_dir = app_data_dir(app)?.join("logs");
        let _ = fs::create_dir_all(&log_dir);
        return Ok(log_dir);
    }
    let log_dir = app.path().app_log_dir().map_err(|error| {
        CommandError::new(
            "APP_LOG_DIR_UNAVAILABLE",
            "App log directory is unavailable.",
            error.to_string(),
        )
    })?;
    let _ = fs::create_dir_all(&log_dir);
    Ok(log_dir)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::time::{SystemTime, UNIX_EPOCH};

    fn unique_temp_dir(name: &str) -> PathBuf {
        let stamp = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap_or_default()
            .as_nanos();
        env::temp_dir().join(format!("boomflow-portable-{name}-{stamp}"))
    }

    #[test]
    fn detects_portable_mode_from_marker_files_and_env_override() {
        let root = unique_temp_dir("markers");
        fs::create_dir_all(&root).unwrap();

        assert_eq!(detect_portable_root_in(&root, None), None);
        assert_eq!(detect_portable_root_in(&root, Some("1")), Some(root.clone()));
        assert_eq!(
            detect_portable_root_in(&root, Some("true")),
            Some(root.clone())
        );

        let marker = root.join(".portable");
        fs::write(&marker, "portable").unwrap();
        assert_eq!(detect_portable_root_in(&root, None), Some(root.clone()));
        assert_eq!(detect_portable_root_in(&root, Some("0")), None);
        assert_eq!(detect_portable_root_in(&root, Some("false")), None);

        fs::remove_file(&marker).unwrap();
        fs::write(root.join("portable.flag"), "").unwrap();
        assert_eq!(detect_portable_root_in(&root, None), Some(root.clone()));

        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn strips_windows_extended_path_prefix() {
        let stripped = strip_extended_path_prefix(Path::new(r"\\?\D:\Tools\BoomFlow"));
        assert_eq!(stripped, PathBuf::from(r"D:\Tools\BoomFlow"));

        let normal = strip_extended_path_prefix(Path::new(r"D:\Tools\BoomFlow"));
        assert_eq!(normal, PathBuf::from(r"D:\Tools\BoomFlow"));
    }

    #[test]
    fn resolves_portable_data_dir_for_cleanup_root() {
        let root = unique_temp_dir("cleanup-root");
        fs::create_dir_all(&root).unwrap();
        assert_eq!(portable_data_dir_for_root(&root), None);

        // An incidental `data` directory without a portable marker must NOT be treated as portable
        fs::create_dir_all(root.join("data")).unwrap();
        assert_eq!(portable_data_dir_for_root(&root), None);

        fs::write(root.join(".portable"), "").unwrap();
        assert_eq!(portable_data_dir_for_root(&root), Some(root.join("data")));

        let fallback = portable_fallback_app_data_dir(Path::new(
            r"C:\Users\demo\AppData\Roaming\com.boomflow.desktop",
        ));
        assert_eq!(
            fallback,
            PathBuf::from(r"C:\Users\demo\AppData\Roaming\com.boomflow.desktop-portable")
        );

        let _ = fs::remove_dir_all(&root);
    }
}
