//! Bridge status, target selection, deployment install, ping, and environment diagnostics commands.

use std::path::Path;

use serde_json::json;
use tauri::{AppHandle, Manager};

use crate::{
    bridge,
    bridge_events::BridgeEventHub,
    error::CommandResult,
    install,
    models::{
        BridgeCommandResult, BridgeStatus, CaptureBridgeStatus, DiagnoseCheck, DiagnoseResult,
        InstallResult, RunInstallPayload, SelectAllegroBridgePortPayload,
        SelectCaptureDesignPayload,
    },
    session_scope::SessionScopeManager,
    settings, system,
    util::run_blocking_command,
};

#[tauri::command]
pub async fn diagnose(app: AppHandle) -> DiagnoseResult {
    tauri::async_runtime::spawn_blocking(move || {
        let settings = settings::read_settings(&app);
        bridge::emit_log(&app, format!("[build] tauri-{}", app.package_info().version));

        let boomflow_main = bridge::get_boomflow_main_path(&app).unwrap_or_default();
        let capture_bridge = bridge::get_boomflow_capture_bridge_path(&app).unwrap_or_default();
        let bridge_server = bridge::get_boomflow_bridge_server_path(&app).unwrap_or_default();

        let cadence_env = system::resolve_cadence_env(&settings, None);

        let allegro_ok = system::is_valid_allegro_executable(&settings.allegro_exe);
        let capture_ok = system::is_valid_capture_executable(&settings.capture_exe);
        let boomflow_main_ok = !boomflow_main.trim().is_empty() && Path::new(&boomflow_main).is_file();
        let capture_bridge_ok_file =
            !capture_bridge.trim().is_empty() && Path::new(&capture_bridge).is_file();
        let bridge_server_ok = !bridge_server.trim().is_empty() && Path::new(&bridge_server).is_file();

        let (allegro_bridge_ok, allegro_bridge_msg) = if !allegro_ok {
            (
                false,
                "Allegro executable is not configured or does not exist.".to_string(),
            )
        } else if !boomflow_main_ok {
            (false, format!("Allegro bridge script missing: {}", boomflow_main))
        } else if !bridge_server_ok {
            (false, format!("Bridge server binary missing: {}", bridge_server))
        } else {
            install::check_allegro_bridge_configured(&settings.allegro_exe, &boomflow_main)
        };

        let (capture_bridge_ok, capture_bridge_msg) = if !capture_ok {
            (
                false,
                "Capture executable is not configured or does not exist.".to_string(),
            )
        } else if !capture_bridge_ok_file {
            (false, format!("Capture bridge script missing: {}", capture_bridge))
        } else if !bridge_server_ok {
            (false, format!("Bridge server binary missing: {}", bridge_server))
        } else {
            install::check_capture_bridge_configured(&settings.capture_exe, &capture_bridge)
        };

        let checks = vec![
            DiagnoseCheck {
                key: "allegroExe".to_string(),
                ok: allegro_ok,
                message: if allegro_ok {
                    format!("Allegro executable found: {}", settings.allegro_exe)
                } else if !cadence_env.allegro_exe.is_empty() {
                    format!(
                        "Allegro executable path is invalid or empty. Suggested: {}",
                        cadence_env.allegro_exe
                    )
                } else {
                    "Allegro executable path is empty.".to_string()
                },
            },
            DiagnoseCheck {
                key: "boomflowMainIl".to_string(),
                ok: allegro_bridge_ok,
                message: allegro_bridge_msg,
            },
            DiagnoseCheck {
                key: "captureExe".to_string(),
                ok: capture_ok,
                message: if capture_ok {
                    format!("Capture executable found: {}", settings.capture_exe)
                } else if !cadence_env.capture_exe.is_empty() {
                    format!(
                        "Capture executable path is invalid or empty. Suggested: {}",
                        cadence_env.capture_exe
                    )
                } else {
                    "Capture executable path is empty.".to_string()
                },
            },
            DiagnoseCheck {
                key: "captureBridgeTcl".to_string(),
                ok: capture_bridge_ok,
                message: capture_bridge_msg,
            },
        ];

        let hook_sync_reason = if bridge_server_ok && (boomflow_main_ok || capture_bridge_ok_file) {
            install::check_environment_hook_sync_needed(
                &cadence_env,
                if boomflow_main_ok { &boomflow_main } else { "" },
                if capture_bridge_ok_file {
                    &capture_bridge
                } else {
                    ""
                },
            )
        } else {
            None
        };
        let normalized_main_path = boomflow_main_ok
            .then(|| system::normalize_windows_path(&boomflow_main).replace('\\', "/"));

        DiagnoseResult {
            ok: checks.iter().all(|item| item.ok),
            checks,
            needs_hook_sync: hook_sync_reason.is_some(),
            hook_sync_reason,
            boomflow_main_path: normalized_main_path,
        }
    })
    .await
    .unwrap_or_else(|_| DiagnoseResult {
        ok: false,
        checks: Vec::new(),
        needs_hook_sync: false,
        hook_sync_reason: None,
        boomflow_main_path: None,
    })
}

#[tauri::command]
pub async fn get_bridge_status(app: AppHandle) -> BridgeStatus {
    tauri::async_runtime::spawn_blocking(move || {
        let settings = settings::read_settings(&app);
        let status = bridge::get_bridge_status(&settings);
        let hub_port = status
            .selected_port
            .or_else(|| status.sessions.first().map(|s| s.port));
        app.state::<BridgeEventHub>().set_allegro_port(hub_port);
        status
    })
    .await
    .unwrap_or_else(|_| BridgeStatus {
        bridge_ready: false,
        allegro_running: false,
        mode: "unknown".to_string(),
        sessions: Vec::new(),
        selected_port: None,
    })
}

#[tauri::command]
pub async fn get_capture_bridge_status(app: AppHandle) -> CaptureBridgeStatus {
    tauri::async_runtime::spawn_blocking(move || {
        let settings = settings::read_settings(&app);
        bridge::get_capture_bridge_status(&settings)
    })
    .await
    .unwrap_or_else(|_| CaptureBridgeStatus {
        bridge_ready: false,
        capture_running: false,
        mode: "unknown".to_string(),
        busy: false,
        designs: Vec::new(),
        selected_design: None,
    })
}

#[tauri::command]
pub async fn set_allegro_bridge_target_port(
    app: AppHandle,
    payload: SelectAllegroBridgePortPayload,
) -> CommandResult<BridgeStatus> {
    run_blocking_command(move || {
        let settings = settings::read_settings(&app);
        let status = bridge::set_allegro_target_port(&settings, payload.port)?;
        let _ = app.state::<SessionScopeManager>().dispose_prefix("allegro:");
        let hub_port = status
            .selected_port
            .or_else(|| status.sessions.first().map(|s| s.port));
        app.state::<BridgeEventHub>().set_allegro_port(hub_port);
        Ok(status)
    })
    .await
}

#[tauri::command]
pub async fn set_capture_active_design(
    app: AppHandle,
    payload: SelectCaptureDesignPayload,
) -> CommandResult<CaptureBridgeStatus> {
    run_blocking_command(move || {
        let settings = settings::read_settings(&app);
        bridge::set_capture_active_design(&settings, payload.path)
    })
    .await
}

#[tauri::command]
pub async fn capture_ping(app: AppHandle) -> CommandResult<BridgeCommandResult> {
    run_blocking_command(move || bridge::capture_command(&app, "ping", json!({}), 45_000)).await
}

#[tauri::command]
pub async fn run_install(
    app: AppHandle,
    payload: Option<RunInstallPayload>,
) -> CommandResult<InstallResult> {
    run_blocking_command(move || install::run_install(&app, payload.as_ref())).await
}
