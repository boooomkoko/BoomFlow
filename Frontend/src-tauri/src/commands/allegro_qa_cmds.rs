//! Tauri IPC thin routing commands for BoomFlow Design QA Workbench.

use tauri::{AppHandle, Manager};

use crate::{
    design_qa::{
        self, DesignQaClearOverlayPayload, DesignQaClearOverlayResult, DesignQaContext,
        DesignQaExportReportPayload, DesignQaExportReportResult, DesignQaFixDanglingPayload,
        DesignQaFixDanglingResult, DesignQaFocusPayload, DesignQaFocusResult,
        DesignQaRefDesLinksPayload, DesignQaRefDesLinksResult, DesignQaReport,
        DesignQaRestoreViewResult, DesignQaRunPayload, DesignQaState, DesignQaWaiversPayload,
        DesignQaWaiversSnapshot,
    },
    error::CommandResult,
    util::run_blocking_command,
};

#[tauri::command]
pub async fn design_qa_get_context(app: AppHandle) -> CommandResult<DesignQaContext> {
    run_blocking_command(move || design_qa::get_context(&app)).await
}

#[tauri::command]
pub async fn design_qa_run(
    app: AppHandle,
    payload: DesignQaRunPayload,
) -> CommandResult<DesignQaReport> {
    run_blocking_command(move || design_qa::run_rules(&app, payload)).await
}

#[tauri::command]
pub fn design_qa_cancel(app: AppHandle) -> CommandResult<bool> {
    app.state::<DesignQaState>().request_cancel();
    Ok(true)
}

#[tauri::command]
pub async fn design_qa_focus_item(
    app: AppHandle,
    payload: DesignQaFocusPayload,
) -> CommandResult<DesignQaFocusResult> {
    run_blocking_command(move || design_qa::focus_item(&app, payload)).await
}

#[tauri::command]
pub async fn design_qa_restore_view(app: AppHandle) -> CommandResult<DesignQaRestoreViewResult> {
    run_blocking_command(move || design_qa::restore_view(&app)).await
}

#[tauri::command]
pub async fn design_qa_toggle_refdes_links(
    app: AppHandle,
    payload: DesignQaRefDesLinksPayload,
) -> CommandResult<DesignQaRefDesLinksResult> {
    run_blocking_command(move || design_qa::toggle_refdes_links(&app, payload)).await
}

#[tauri::command]
pub async fn design_qa_clear_overlay(
    app: AppHandle,
    payload: DesignQaClearOverlayPayload,
) -> CommandResult<DesignQaClearOverlayResult> {
    run_blocking_command(move || design_qa::clear_overlay(&app, payload)).await
}

#[tauri::command]
pub async fn design_qa_fix_dangling(
    app: AppHandle,
    payload: DesignQaFixDanglingPayload,
) -> CommandResult<DesignQaFixDanglingResult> {
    run_blocking_command(move || design_qa::fix_dangling(&app, payload)).await
}

#[tauri::command]
pub async fn design_qa_load_waivers(
    app: AppHandle,
    design_name: String,
) -> CommandResult<DesignQaWaiversSnapshot> {
    run_blocking_command(move || Ok(design_qa::load_waivers(&app, &design_name))).await
}

#[tauri::command]
pub async fn design_qa_save_waivers(
    app: AppHandle,
    payload: DesignQaWaiversPayload,
) -> CommandResult<DesignQaWaiversSnapshot> {
    run_blocking_command(move || design_qa::save_waivers(&app, payload)).await
}

#[tauri::command]
pub async fn design_qa_export_report(
    app: AppHandle,
    payload: DesignQaExportReportPayload,
) -> CommandResult<DesignQaExportReportResult> {
    run_blocking_command(move || design_qa::export_report(&app, payload)).await
}
