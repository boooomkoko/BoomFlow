//! Tauri IPC thin routing commands for BoomFlow 2.5D DC IR Drop & Via Current Analyzer.

use tauri::{AppHandle, State};

use crate::{
    dc_ir::{
        self, DcIrBoardContext, DcIrDemoInfo, DcIrExtractNetPayload, DcIrFocusPayload,
        DcIrLoadDemoPayload, DcIrNetGeometry, DcIrSolvePayload, DcIrSolveResult, DcIrState,
    },
    error::CommandResult,
    util::run_blocking_command,
};

#[tauri::command]
pub async fn dc_ir_list_demos() -> CommandResult<Vec<DcIrDemoInfo>> {
    run_blocking_command(|| Ok(dc_ir::demos::list_demos())).await
}

#[tauri::command]
pub async fn dc_ir_load_demo(
    state: State<'_, DcIrState>,
    payload: DcIrLoadDemoPayload,
) -> CommandResult<DcIrNetGeometry> {
    let geom = dc_ir::load_demo_board(state.inner(), &payload.demo_id)?;
    Ok(geom.to_ipc_summary())
}

#[tauri::command]
pub async fn dc_ir_get_board_context(app: AppHandle) -> CommandResult<DcIrBoardContext> {
    run_blocking_command(move || dc_ir::get_board_context(&app)).await
}

#[tauri::command]
pub async fn dc_ir_extract_net(
    app: AppHandle,
    state: State<'_, DcIrState>,
    payload: DcIrExtractNetPayload,
) -> CommandResult<DcIrNetGeometry> {
    let net_name = payload.net_name;
    let geom = run_blocking_command(move || {
        let tmp_state = DcIrState::new();
        dc_ir::extract_live_net(&app, &tmp_state, &net_name)
    })
    .await?;
    let summary = geom.to_ipc_summary();
    if let Ok(mut guard) = state.cached_geometry.lock() {
        *guard = Some(geom);
    }
    Ok(summary)
}

#[tauri::command]
pub async fn dc_ir_solve(
    state: State<'_, DcIrState>,
    payload: DcIrSolvePayload,
) -> CommandResult<DcIrSolveResult> {
    let cached = state.cached_geometry.lock().ok().and_then(|g| g.clone());
    let mut owned_payload = payload;
    // Prefer full Rust-cached geometry whenever frontend sends summary/null geometry
    let frontend_has_raw = owned_payload
        .geometry
        .as_ref()
        .map(|g| !g.shapes.is_empty() || !g.traces.is_empty() || !g.pins.is_empty())
        .unwrap_or(false);
    if !frontend_has_raw {
        owned_payload.geometry = cached;
    } else if let Ok(mut guard) = state.cached_geometry.lock() {
        *guard = owned_payload.geometry.clone();
    }
    run_blocking_command(move || {
        let tmp_state = DcIrState::new();
        dc_ir::solve_request(&tmp_state, owned_payload)
    })
    .await
}

#[tauri::command]
pub async fn dc_ir_focus_point(
    app: AppHandle,
    payload: DcIrFocusPayload,
) -> CommandResult<()> {
    run_blocking_command(move || dc_ir::focus_point_in_allegro(&app, payload)).await
}

#[tauri::command]
pub async fn dc_ir_clear_highlight(app: AppHandle) -> CommandResult<()> {
    run_blocking_command(move || dc_ir::clear_highlight_in_allegro(&app)).await
}
