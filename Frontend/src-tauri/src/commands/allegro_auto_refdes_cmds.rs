//! Tauri IPC thin routing commands for BoomFlow Fast Auto RefDes Placement.

use tauri::AppHandle;

use crate::{
    auto_refdes::{
        self, AutoRefDesApplyResult, AutoRefDesClearOverlayPayload, AutoRefDesClearOverlayResult,
        AutoRefDesCompactTextBlocksResult, AutoRefDesDljlAutoPlacePayload,
        AutoRefDesDljlAutoPlaceResult, AutoRefDesDljlChangeLayerPayload, AutoRefDesDljlLayerInfo,
        AutoRefDesDljlLocatePayload, AutoRefDesDljlLocateResult,
        AutoRefDesDljlUpdateUnplacedPayload, AutoRefDesDljlUpdateUnplacedResult,
        AutoRefDesFocusPayload, AutoRefDesFocusResult, AutoRefDesLinksPayload,
        AutoRefDesLinksResult, AutoRefDesOptions, AutoRefDesPickResult, AutoRefDesRunPayload,
        AutoRefDesRunResult, AutoRefDesSolveResult, AutoRefDesSyncViewPayload,
        AutoRefDesSyncViewResult, AutoRefDesUndoResult, AutoRefDesUpsertTextBlockPayload,
        AutoRefDesUpsertTextBlockResult,
    },
    error::CommandResult,
    util::run_blocking_command,
};

#[tauri::command]
pub async fn auto_refdes_scan(
    app: AppHandle,
    options: AutoRefDesOptions,
) -> CommandResult<AutoRefDesSolveResult> {
    run_blocking_command(move || auto_refdes::scan_and_solve(&app, options)).await
}

#[tauri::command]
pub async fn auto_refdes_solve(
    app: AppHandle,
    options: AutoRefDesOptions,
) -> CommandResult<AutoRefDesSolveResult> {
    run_blocking_command(move || auto_refdes::solve_cached(&app, options)).await
}

#[tauri::command]
pub async fn auto_refdes_pick(app: AppHandle) -> CommandResult<AutoRefDesPickResult> {
    run_blocking_command(move || auto_refdes::pick_symbols(&app)).await
}

#[tauri::command]
pub async fn auto_refdes_run(
    app: AppHandle,
    payload: AutoRefDesRunPayload,
) -> CommandResult<AutoRefDesRunResult> {
    run_blocking_command(move || auto_refdes::run_place(&app, payload)).await
}

#[tauri::command]
pub async fn auto_refdes_run_font_only(
    app: AppHandle,
    payload: AutoRefDesRunPayload,
) -> CommandResult<AutoRefDesRunResult> {
    run_blocking_command(move || auto_refdes::run_font_only(&app, payload)).await
}

#[tauri::command]
pub async fn auto_refdes_apply(
    app: AppHandle,
    options: AutoRefDesOptions,
) -> CommandResult<AutoRefDesApplyResult> {
    run_blocking_command(move || auto_refdes::apply_plan(&app, options)).await
}

#[tauri::command]
pub async fn auto_refdes_apply_font_only(
    app: AppHandle,
    options: AutoRefDesOptions,
) -> CommandResult<AutoRefDesApplyResult> {
    run_blocking_command(move || auto_refdes::apply_font_only(&app, options)).await
}

#[tauri::command]
pub async fn auto_refdes_upsert_text_block(
    app: AppHandle,
    payload: AutoRefDesUpsertTextBlockPayload,
) -> CommandResult<AutoRefDesUpsertTextBlockResult> {
    run_blocking_command(move || auto_refdes::upsert_text_block(&app, payload)).await
}

#[tauri::command]
pub async fn auto_refdes_compact_text_blocks(
    app: AppHandle,
) -> CommandResult<AutoRefDesCompactTextBlocksResult> {
    run_blocking_command(move || auto_refdes::compact_text_blocks(&app)).await
}

#[tauri::command]
pub async fn auto_refdes_undo(app: AppHandle) -> CommandResult<AutoRefDesUndoResult> {
    run_blocking_command(move || auto_refdes::undo_last(&app)).await
}

#[tauri::command]
pub async fn auto_refdes_focus(
    app: AppHandle,
    payload: AutoRefDesFocusPayload,
) -> CommandResult<AutoRefDesFocusResult> {
    run_blocking_command(move || auto_refdes::focus_refdes(&app, payload)).await
}

#[tauri::command]
pub async fn auto_refdes_toggle_links(
    app: AppHandle,
    payload: AutoRefDesLinksPayload,
) -> CommandResult<AutoRefDesLinksResult> {
    run_blocking_command(move || auto_refdes::toggle_links(&app, payload)).await
}

#[tauri::command]
pub async fn auto_refdes_sync_view(
    app: AppHandle,
    payload: AutoRefDesSyncViewPayload,
) -> CommandResult<AutoRefDesSyncViewResult> {
    run_blocking_command(move || auto_refdes::sync_layer_view(&app, payload)).await
}

#[tauri::command]
pub async fn auto_refdes_clear_overlay(
    app: AppHandle,
    payload: AutoRefDesClearOverlayPayload,
) -> CommandResult<AutoRefDesClearOverlayResult> {
    run_blocking_command(move || auto_refdes::clear_overlay(&app, payload)).await
}

#[tauri::command]
pub async fn auto_refdes_dljl_change_layer(
    app: AppHandle,
    payload: AutoRefDesDljlChangeLayerPayload,
) -> CommandResult<AutoRefDesDljlLayerInfo> {
    run_blocking_command(move || auto_refdes::dljl_change_layer(&app, payload)).await
}

#[tauri::command]
pub async fn auto_refdes_dljl_auto_place(
    app: AppHandle,
    payload: AutoRefDesDljlAutoPlacePayload,
) -> CommandResult<AutoRefDesDljlAutoPlaceResult> {
    run_blocking_command(move || auto_refdes::dljl_auto_place(&app, payload)).await
}

#[tauri::command]
pub async fn auto_refdes_dljl_locate_place(
    app: AppHandle,
    payload: AutoRefDesDljlLocatePayload,
) -> CommandResult<AutoRefDesDljlLocateResult> {
    run_blocking_command(move || auto_refdes::dljl_locate_place(&app, payload)).await
}

#[tauri::command]
pub async fn auto_refdes_dljl_update_unplaced(
    app: AppHandle,
    payload: AutoRefDesDljlUpdateUnplacedPayload,
) -> CommandResult<AutoRefDesDljlUpdateUnplacedResult> {
    run_blocking_command(move || auto_refdes::dljl_update_unplaced(&app, payload)).await
}

#[tauri::command]
pub async fn auto_refdes_dljl_open_text_setup(app: AppHandle) -> CommandResult<()> {
    run_blocking_command(move || auto_refdes::dljl_open_text_setup(&app)).await
}

#[tauri::command]
pub async fn auto_refdes_dljl_exit(app: AppHandle) -> CommandResult<()> {
    run_blocking_command(move || auto_refdes::dljl_exit(&app)).await
}
