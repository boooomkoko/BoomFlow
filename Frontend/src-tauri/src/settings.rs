use std::{
    fs,
    path::{Path, PathBuf},
};

use tauri::AppHandle;

use crate::{
    error::{CommandError, CommandResult},
    models::{SettingsPatch, SettingsState},
    portable,
};

const SETTINGS_FILE: &str = "settings.json";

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

pub fn read_settings(app: &AppHandle) -> SettingsState {
    let settings_path = match settings_path(app) {
        Ok(path) => path,
        Err(_) => return SettingsState::default(),
    };
    if !settings_path.is_file() {
        return SettingsState::default();
    }
    let raw = match fs::read_to_string(&settings_path) {
        Ok(value) => value,
        Err(_) => return SettingsState::default(),
    };
    serde_json::from_str(&raw).unwrap_or_default()
}

pub fn write_settings(app: &AppHandle, settings: &SettingsState) -> CommandResult<SettingsState> {
    let settings_path = settings_path(app)?;
    ensure_parent_dir(&settings_path)?;
    let payload = serde_json::to_string_pretty(settings).map_err(|error| {
        CommandError::new(
            "SETTINGS_SERIALIZE_FAILED",
            "Failed to serialize settings.",
            error.to_string(),
        )
    })?;
    fs::write(&settings_path, payload).map_err(|error| {
        CommandError::new(
            "SETTINGS_WRITE_FAILED",
            "Failed to write settings.",
            format!("{}: {}", settings_path.display(), error),
        )
    })?;
    Ok(settings.clone())
}

pub fn save_settings(app: &AppHandle, patch: SettingsPatch) -> CommandResult<SettingsState> {
    let mut current = read_settings(app);
    current.apply_patch(patch);
    write_settings(app, &current)
}
