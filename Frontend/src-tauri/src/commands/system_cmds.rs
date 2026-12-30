//! System, settings, Cadence environment discovery, and local file I/O commands.

use std::{fs, path::Path};

use serde_json::Value;
use tauri::AppHandle;

use crate::{
    error::{CommandError, CommandResult},
    install,
    models::{
        AutoDetectPayload, AutoDetectResult, CadenceEnvStatus, RunInstallPayload, SettingsPatch,
        SettingsState, SwitchCadenceVersionPayload, SystemFontFamiliesResult,
    },
    settings, system,
    util::{run_blocking_command, string_field},
};

#[tauri::command]
pub fn get_settings(app: AppHandle) -> SettingsState {
    settings::read_settings(&app)
}

#[tauri::command]
pub fn save_settings(app: AppHandle, patch: SettingsPatch) -> CommandResult<SettingsState> {
    settings::save_settings(&app, patch)
}

#[tauri::command]
pub async fn auto_detect_allegro(payload: Option<AutoDetectPayload>) -> AutoDetectResult {
    let payload = payload.unwrap_or_default();
    tauri::async_runtime::spawn_blocking(move || system::discover_allegro_executables(&payload))
        .await
        .unwrap_or_default()
}

#[tauri::command]
pub async fn auto_detect_capture(payload: Option<AutoDetectPayload>) -> AutoDetectResult {
    let payload = payload.unwrap_or_default();
    tauri::async_runtime::spawn_blocking(move || system::discover_capture_executables(&payload))
        .await
        .unwrap_or_default()
}

#[tauri::command]
pub async fn get_system_font_families() -> SystemFontFamiliesResult {
    tauri::async_runtime::spawn_blocking(|| SystemFontFamiliesResult {
        fonts: system::query_system_font_families(),
    })
    .await
    .unwrap_or_else(|_| SystemFontFamiliesResult { fonts: Vec::new() })
}

#[tauri::command]
pub async fn get_cadence_env(app: AppHandle) -> CommandResult<CadenceEnvStatus> {
    run_blocking_command(move || {
        let settings_state = settings::read_settings(&app);
        Ok(system::resolve_cadence_env(&settings_state, None))
    })
    .await
}

#[tauri::command]
pub async fn switch_cadence_version(
    app: AppHandle,
    payload: SwitchCadenceVersionPayload,
) -> CommandResult<CadenceEnvStatus> {
    run_blocking_command(move || {
        let requested_root = system::normalize_windows_path(&payload.root);
        if requested_root.is_empty() || !system::is_existing_directory(&requested_root) {
            return Err(CommandError::new(
                "CADENCE_VERSION_NOT_FOUND",
                "Selected Cadence installation directory does not exist.",
                requested_root,
            ));
        }

        let settings_state = settings::read_settings(&app);
        let env_for_target = system::resolve_cadence_env(&settings_state, Some(&requested_root));
        let matched = env_for_target
            .installations
            .iter()
            .find(|inst| system::paths_equal_ignore_case(&inst.root, &requested_root))
            .cloned()
            .ok_or_else(|| {
                CommandError::new(
                    "CADENCE_VERSION_INVALID",
                    "Selected directory does not contain a valid Cadence installation.",
                    requested_root.clone(),
                )
            })?;

        let patch = SettingsPatch {
            cadence_root: Some(matched.root.clone()),
            allegro_exe: Some(matched.allegro_exe.clone().unwrap_or_default()),
            capture_exe: Some(matched.capture_exe.clone().unwrap_or_default()),
            ..SettingsPatch::default()
        };
        let saved = settings::save_settings(&app, patch)?;
        // Ensure startup hooks are deployed across the newly selected version (and any sibling
        // SPB versions / user pcbenv) so switching between coexisting versions never leaves hooks missing.
        let _ = install::run_install(
            &app,
            Some(&RunInstallPayload {
                cadence_root: Some(matched.root),
                allegro_exe: matched.allegro_exe,
                capture_exe: matched.capture_exe,
            }),
        );
        Ok(system::resolve_cadence_env(&saved, None))
    })
    .await
}

#[tauri::command]
pub async fn lcsc_get_cadence_env(app: AppHandle) -> CommandResult<CadenceEnvStatus> {
    run_blocking_command(move || {
        let settings_state = settings::read_settings(&app);
        Ok(system::resolve_cadence_env(&settings_state, None))
    })
    .await
}

#[tauri::command]
pub async fn write_text_file(path: String, content: String) -> CommandResult<()> {
    let dir = Path::new(&path)
        .parent()
        .ok_or_else(|| CommandError::new("INVALID_PATH", "Invalid file path.", path.clone()))?;
    if !dir.exists() {
        fs::create_dir_all(dir).map_err(|error| {
            CommandError::new(
                "WRITE_ERROR",
                "Failed to create output directory.",
                error.to_string(),
            )
        })?;
    }
    fs::write(&path, &content).map_err(|error| {
        CommandError::new("WRITE_ERROR", "Failed to write file.", error.to_string())
    })?;
    Ok(())
}

#[tauri::command]
pub async fn write_binary_file(path: String, bytes: Vec<u8>) -> CommandResult<()> {
    let dir = Path::new(&path)
        .parent()
        .ok_or_else(|| CommandError::new("INVALID_PATH", "Invalid file path.", path.clone()))?;
    if !dir.exists() {
        fs::create_dir_all(dir).map_err(|error| {
            CommandError::new(
                "WRITE_ERROR",
                "Failed to create output directory.",
                error.to_string(),
            )
        })?;
    }
    fs::write(&path, &bytes).map_err(|error| {
        CommandError::new(
            "WRITE_ERROR",
            "Failed to write binary file.",
            error.to_string(),
        )
    })?;
    Ok(())
}

#[tauri::command]
pub async fn open_local_path(payload: Value) -> CommandResult<()> {
    run_blocking_command(move || {
        let raw_target = string_field(&payload, "path", "");
        let target = system::normalize_windows_path(&raw_target);
        if target.is_empty() || !Path::new(&target).exists() {
            return Err(CommandError::new(
                "PATH_NOT_FOUND",
                "Target file or directory does not exist.",
                if target.is_empty() {
                    raw_target
                } else {
                    target
                },
            ));
        }
        #[cfg(windows)]
        {
            use std::process::Command;
            Command::new("explorer.exe")
                .arg(&target)
                .spawn()
                .map_err(|error| {
                    CommandError::new(
                        "OPEN_PATH_FAILED",
                        "Failed to open path in Explorer.",
                        error.to_string(),
                    )
                })?;
        }
        Ok(())
    })
    .await
}
