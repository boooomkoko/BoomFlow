use std::{
    fs,
    path::{Path, PathBuf},
    sync::{
        atomic::{AtomicU64, Ordering},
        LazyLock, Mutex,
    },
};

use tauri::AppHandle;

use crate::{
    error::{CommandError, CommandResult},
    models::{SettingsPatch, SettingsState},
    portable,
};

const SETTINGS_FILE: &str = "settings.json";
static SETTINGS_IO_LOCK: LazyLock<Mutex<()>> = LazyLock::new(|| Mutex::new(()));
static TEMP_WRITE_SEQ: AtomicU64 = AtomicU64::new(1);

fn app_data_dir(app: &AppHandle) -> CommandResult<PathBuf> {
    portable::app_data_dir(app)
}

pub fn settings_path(app: &AppHandle) -> CommandResult<PathBuf> {
    Ok(app_data_dir(app)?.join(SETTINGS_FILE))
}

pub fn bridge_dir(app: &AppHandle) -> CommandResult<PathBuf> {
    Ok(app_data_dir(app)?.join("bridge"))
}

pub fn ensure_parent_dir(target: &Path) -> CommandResult<()> {
    if let Some(parent) = target.parent() {
        fs::create_dir_all(parent).map_err(|error| {
            CommandError::new(
                "PARENT_DIR_CREATE_FAILED",
                "Failed to create parent directory.",
                format!("{}: {}", parent.display(), error),
            )
        })?;
    }
    Ok(())
}

#[cfg(windows)]
pub(crate) fn replace_file_atomic(tmp_path: &Path, target_path: &Path) -> std::io::Result<()> {
    use std::os::windows::ffi::OsStrExt;
    extern "system" {
        fn MoveFileExW(
            lp_existing_file_name: *const u16,
            lp_new_file_name: *const u16,
            dw_flags: u32,
        ) -> i32;
    }
    const MOVEFILE_REPLACE_EXISTING: u32 = 0x1;
    const MOVEFILE_WRITE_THROUGH: u32 = 0x8;

    let mut src: Vec<u16> = tmp_path.as_os_str().encode_wide().collect();
    src.push(0);
    let mut dst: Vec<u16> = target_path.as_os_str().encode_wide().collect();
    dst.push(0);

    let ok = unsafe {
        MoveFileExW(
            src.as_ptr(),
            dst.as_ptr(),
            MOVEFILE_REPLACE_EXISTING | MOVEFILE_WRITE_THROUGH,
        )
    };
    if ok != 0 {
        Ok(())
    } else {
        Err(std::io::Error::last_os_error())
    }
}

#[cfg(not(windows))]
pub(crate) fn replace_file_atomic(tmp_path: &Path, target_path: &Path) -> std::io::Result<()> {
    fs::rename(tmp_path, target_path)
}

fn read_settings_strict_unlocked(settings_path: &Path) -> CommandResult<SettingsState> {
    if !settings_path.is_file() {
        return Ok(SettingsState::default());
    }
    let raw = fs::read_to_string(settings_path).map_err(|error| {
        CommandError::new(
            "SETTINGS_READ_FAILED",
            "Failed to read settings file.",
            format!("{}: {}", settings_path.display(), error),
        )
    })?;
    let mut parsed: SettingsState = serde_json::from_str(&raw).map_err(|error| {
        CommandError::new(
            "SETTINGS_CORRUPT",
            "Settings file is corrupted and was preserved without overwriting.",
            format!("{}: {}", settings_path.display(), error),
        )
    })?;
    parsed.close_action = crate::models::normalize_close_action(&parsed.close_action);
    parsed.edge_auto_hide_edges =
        crate::models::normalize_edge_auto_hide_edges(&parsed.edge_auto_hide_edges);
    parsed.edge_auto_hide_trigger =
        crate::models::normalize_edge_auto_hide_trigger(&parsed.edge_auto_hide_trigger);
    parsed.edge_auto_hide_delay_ms =
        crate::models::normalize_edge_auto_hide_delay_ms(parsed.edge_auto_hide_delay_ms);
    Ok(parsed)
}

fn read_settings_from_path_unlocked(settings_path: &Path) -> SettingsState {
    match read_settings_strict_unlocked(settings_path) {
        Ok(parsed) => parsed,
        Err(error) => {
            log::warn!(
                "[settings] {} ({}); falling back to defaults in memory without overwriting file",
                error.message,
                error.detail
            );
            SettingsState::default()
        }
    }
}

fn write_settings_to_path_unlocked(
    settings_path: &Path,
    settings: &SettingsState,
) -> CommandResult<SettingsState> {
    ensure_parent_dir(settings_path)?;
    let payload = serde_json::to_string_pretty(settings).map_err(|error| {
        CommandError::new(
            "SETTINGS_SERIALIZE_FAILED",
            "Failed to serialize settings.",
            error.to_string(),
        )
    })?;

    let seq = TEMP_WRITE_SEQ.fetch_add(1, Ordering::Relaxed);
    let tmp_name = format!(
        "{}.{}.{}.tmp",
        settings_path
            .file_name()
            .and_then(|n| n.to_str())
            .unwrap_or(SETTINGS_FILE),
        std::process::id(),
        seq
    );
    let tmp_path = settings_path.with_file_name(tmp_name);

    fs::write(&tmp_path, &payload).map_err(|error| {
        CommandError::new(
            "SETTINGS_WRITE_FAILED",
            "Failed to write temporary settings file.",
            format!("{}: {}", tmp_path.display(), error),
        )
    })?;

    if let Err(rename_err) = replace_file_atomic(&tmp_path, settings_path) {
        let _ = fs::remove_file(&tmp_path);
        // Fallback to direct write only if atomic move failed (e.g. exotic FS / AV lock)
        fs::write(settings_path, &payload).map_err(|error| {
            CommandError::new(
                "SETTINGS_WRITE_FAILED",
                "Failed to write settings.",
                format!(
                    "{}: atomic replace ({}) and direct write ({}) failed",
                    settings_path.display(),
                    rename_err,
                    error
                ),
            )
        })?;
    }

    Ok(settings.clone())
}

pub fn read_settings_from_path(settings_path: &Path) -> SettingsState {
    let _guard = SETTINGS_IO_LOCK
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner());
    read_settings_from_path_unlocked(settings_path)
}

pub fn save_settings_at_path(
    settings_path: &Path,
    patch: SettingsPatch,
) -> CommandResult<SettingsState> {
    let _guard = SETTINGS_IO_LOCK
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner());
    let mut current = read_settings_strict_unlocked(settings_path)?;
    current.apply_patch(patch);
    write_settings_to_path_unlocked(settings_path, &current)
}

pub fn read_settings(app: &AppHandle) -> SettingsState {
    let settings_path = match settings_path(app) {
        Ok(path) => path,
        Err(_) => return SettingsState::default(),
    };
    read_settings_from_path(&settings_path)
}

pub fn save_settings(app: &AppHandle, patch: SettingsPatch) -> CommandResult<SettingsState> {
    let settings_path = settings_path(app)?;
    let saved = save_settings_at_path(&settings_path, patch)?;
    crate::lifecycle::sync_from_settings(&saved);
    crate::lifecycle::sync_tray_edge_hide_checked(app, saved.edge_auto_hide);
    crate::edge_hide::apply_settings(app, &saved);
    Ok(saved)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::{
        sync::Arc,
        thread,
        time::{SystemTime, UNIX_EPOCH},
    };

    #[test]
    fn concurrent_atomic_read_and_patch_never_corrupts_or_loses_fields() {
        let stamp = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap_or_default()
            .as_nanos();
        let dir = std::env::temp_dir().join(format!("boomflow-settings-stress-{stamp}"));
        fs::create_dir_all(&dir).unwrap();
        let path = Arc::new(dir.join("settings.json"));

        save_settings_at_path(
            &path,
            SettingsPatch {
                cadence_root: Some(r"C:\Cadence\SPB_17.4".to_string()),
                ai_api_key: Some("secret-preserve-key-999".to_string()),
                ai_model: Some("claude-3-7".to_string()),
                ..SettingsPatch::default()
            },
        )
        .expect("seed settings");

        let mut handles = Vec::new();
        for writer_idx in 0..4usize {
            let p = Arc::clone(&path);
            handles.push(thread::spawn(move || {
                for iter in 0..40usize {
                    let patch = if writer_idx % 2 == 0 {
                        SettingsPatch {
                            allegro_exe: Some(format!(
                                r"C:\Cadence\SPB_17.4\tools\bin\allegro_{writer_idx}_{iter}.exe"
                            )),
                            ..SettingsPatch::default()
                        }
                    } else {
                        SettingsPatch {
                            capture_exe: Some(format!(
                                r"C:\Cadence\SPB_17.4\tools\capture\capture_{writer_idx}_{iter}.exe"
                            )),
                            ..SettingsPatch::default()
                        }
                    };
                    let saved = save_settings_at_path(&p, patch).expect("save_settings_at_path");
                    assert_eq!(saved.ai_api_key, "secret-preserve-key-999");
                    assert_eq!(saved.cadence_root, r"C:\Cadence\SPB_17.4");
                }
            }));
        }

        for _ in 0..8usize {
            let p = Arc::clone(&path);
            handles.push(thread::spawn(move || {
                for _ in 0..80usize {
                    let snap = read_settings_from_path(&p);
                    assert_eq!(
                        snap.ai_api_key, "secret-preserve-key-999",
                        "concurrent reader observed torn/default settings!"
                    );
                    assert_eq!(snap.cadence_root, r"C:\Cadence\SPB_17.4");
                }
            }));
        }

        for h in handles {
            h.join().expect("worker panicked");
        }

        let final_state = read_settings_from_path(&path);
        assert_eq!(final_state.ai_api_key, "secret-preserve-key-999");
        assert_eq!(final_state.ai_model, "claude-3-7");
        assert!(!final_state.allegro_exe.is_empty());
        assert!(!final_state.capture_exe.is_empty());

        let leftover_tmps: Vec<_> = fs::read_dir(&dir)
            .unwrap()
            .flatten()
            .filter(|e| e.file_name().to_string_lossy().ends_with(".tmp"))
            .collect();
        assert!(
            leftover_tmps.is_empty(),
            "leftover temp files found: {:?}",
            leftover_tmps
        );

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn legacy_settings_without_close_action_defaults_to_ask_and_patches_cleanly() {
        let stamp = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap_or_default()
            .as_nanos();
        let dir = std::env::temp_dir().join(format!("boomflow-settings-tray-{stamp}"));
        fs::create_dir_all(&dir).unwrap();
        let path = dir.join("settings.json");

        let legacy_json = r#"{
            "cadenceRoot": "C:\\Cadence\\SPB_17.4",
            "allegroExe": "",
            "captureExe": "",
            "aiProvider": "claude",
            "aiBaseUrl": "",
            "aiApiKey": "",
            "aiModel": ""
        }"#;
        fs::write(&path, legacy_json).unwrap();

        let loaded = read_settings_from_path(&path);
        assert_eq!(loaded.close_action, "ask");
        assert_eq!(loaded.cadence_root, r"C:\Cadence\SPB_17.4");

        let updated = save_settings_at_path(
            &path,
            SettingsPatch {
                close_action: Some("tray".to_string()),
                ..SettingsPatch::default()
            },
        )
        .expect("set close_action to tray");
        assert_eq!(updated.close_action, "tray");
        assert_eq!(updated.cadence_root, r"C:\Cadence\SPB_17.4");

        let reloaded = read_settings_from_path(&path);
        assert_eq!(reloaded.close_action, "tray");

        let normalized = save_settings_at_path(
            &path,
            SettingsPatch {
                close_action: Some("invalid-mode".to_string()),
                ..SettingsPatch::default()
            },
        )
        .expect("normalize invalid close_action");
        assert_eq!(normalized.close_action, "ask");

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn partial_json_missing_optional_fields_preserves_cadence_root_and_corrupt_file_is_not_overwritten() {
        let stamp = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap_or_default()
            .as_nanos();
        let dir = std::env::temp_dir().join(format!("boomflow-settings-compat-{stamp}"));
        fs::create_dir_all(&dir).unwrap();
        let path = dir.join("settings.json");

        // Missing aiModel, aiBaseUrl, aiApiKey, closeAction must still deserialize cleanly
        fs::write(
            &path,
            r#"{ "cadenceRoot": "D:\\Cadence\\SPB_17.4", "allegroExe": "D:\\Cadence\\SPB_17.4\\tools\\bin\\allegro.exe" }"#,
        )
        .unwrap();

        let loaded = read_settings_from_path(&path);
        assert_eq!(loaded.cadence_root, r"D:\Cadence\SPB_17.4");
        assert_eq!(loaded.allegro_exe, r"D:\Cadence\SPB_17.4\tools\bin\allegro.exe");
        assert_eq!(loaded.ai_provider, "claude");
        assert_eq!(loaded.ai_model, "");
        assert_eq!(loaded.close_action, "ask");

        // Patching closeAction preserves cadenceRoot and allegroExe
        let patched = save_settings_at_path(
            &path,
            SettingsPatch {
                close_action: Some("tray".to_string()),
                ..SettingsPatch::default()
            },
        )
        .expect("patch should succeed on valid partial json");
        assert_eq!(patched.cadence_root, r"D:\Cadence\SPB_17.4");
        assert_eq!(patched.allegro_exe, r"D:\Cadence\SPB_17.4\tools\bin\allegro.exe");
        assert_eq!(patched.close_action, "tray");

        // Corrupt JSON must NOT be silently overwritten with defaults on save
        let corrupt_raw = r#"{ "cadenceRoot": "D:\\Cadence\\SPB_17.4", INVALID_JSON"#;
        fs::write(&path, corrupt_raw).unwrap();
        let err = save_settings_at_path(
            &path,
            SettingsPatch {
                close_action: Some("quit".to_string()),
                ..SettingsPatch::default()
            },
        )
        .expect_err("corrupt settings.json must refuse partial overwrite");
        assert_eq!(err.code, "SETTINGS_CORRUPT");
        assert_eq!(
            fs::read_to_string(&path).unwrap(),
            corrupt_raw,
            "original corrupt settings file must be preserved untouched"
        );

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn legacy_settings_default_edge_auto_hide_enabled_all_three_edges_and_patches_normalize() {
        let stamp = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap_or_default()
            .as_nanos();
        let dir = std::env::temp_dir().join(format!("boomflow-settings-edge-hide-{stamp}"));
        fs::create_dir_all(&dir).unwrap();
        let path = dir.join("settings.json");

        fs::write(&path, r#"{ "cadenceRoot": "C:\\Cadence\\SPB_17.4" }"#).unwrap();

        let loaded = read_settings_from_path(&path);
        assert!(loaded.edge_auto_hide);
        assert_eq!(loaded.edge_auto_hide_edges, vec!["left", "right", "top"]);
        assert_eq!(loaded.edge_auto_hide_trigger, "hover");
        assert_eq!(loaded.edge_auto_hide_delay_ms, 320);
        assert!(loaded.edge_auto_hide_only_compact);

        let updated = save_settings_at_path(
            &path,
            SettingsPatch {
                edge_auto_hide: Some(false),
                edge_auto_hide_edges: Some(vec![
                    "TOP".to_string(),
                    "left".to_string(),
                    "invalid".to_string(),
                    "top".to_string(),
                ]),
                edge_auto_hide_trigger: Some("CLICK".to_string()),
                edge_auto_hide_delay_ms: Some(15),
                edge_auto_hide_only_compact: Some(false),
                ..SettingsPatch::default()
            },
        )
        .expect("patch edge auto-hide settings");

        assert!(!updated.edge_auto_hide);
        assert_eq!(updated.edge_auto_hide_edges, vec!["left", "top"]);
        assert_eq!(updated.edge_auto_hide_trigger, "click");
        assert_eq!(updated.edge_auto_hide_delay_ms, 80);
        assert!(!updated.edge_auto_hide_only_compact);
        assert_eq!(updated.cadence_root, r"C:\Cadence\SPB_17.4");

        let _ = fs::remove_dir_all(&dir);
    }
}
