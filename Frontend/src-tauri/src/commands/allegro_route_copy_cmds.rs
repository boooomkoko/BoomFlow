//! Tauri IPC thin routing commands for BoomFlow Cross-Board Route Copy Workbench.

use tauri::AppHandle;

use crate::{
    error::CommandResult,
    route_copy::{
        self, RouteCopyCommitResult, RouteCopyExtractPayload, RouteCopyExtractResult,
        RouteCopyFocusPayload, RouteCopyPreviewPayload, RouteCopyPreviewResult,
        RouteCopySessionsPayload, RouteCopySessionsResult, RouteCopyUndoPayload,
        RouteCopyUndoResult,
    },
    util::run_blocking_command,
};

#[tauri::command]
pub async fn route_copy_get_sessions(
    app: AppHandle,
    payload: RouteCopySessionsPayload,
) -> CommandResult<RouteCopySessionsResult> {
    run_blocking_command(move || route_copy::get_sessions(&app, payload)).await
}

#[tauri::command]
pub async fn route_copy_extract(
    app: AppHandle,
    payload: RouteCopyExtractPayload,
) -> CommandResult<RouteCopyExtractResult> {
    run_blocking_command(move || route_copy::extract(&app, payload)).await
}

#[tauri::command]
pub async fn route_copy_preview(
    app: AppHandle,
    payload: RouteCopyPreviewPayload,
) -> CommandResult<RouteCopyPreviewResult> {
    run_blocking_command(move || route_copy::preview(&app, payload)).await
}

#[tauri::command]
pub async fn route_copy_commit(
    app: AppHandle,
    payload: RouteCopyPreviewPayload,
) -> CommandResult<RouteCopyCommitResult> {
    run_blocking_command(move || route_copy::commit(&app, payload)).await
}

#[tauri::command]
pub async fn route_copy_undo(
    app: AppHandle,
    payload: RouteCopyUndoPayload,
) -> CommandResult<RouteCopyUndoResult> {
    run_blocking_command(move || route_copy::undo(&app, payload)).await
}

#[tauri::command]
pub async fn route_copy_focus_bbox(
    app: AppHandle,
    payload: RouteCopyFocusPayload,
) -> CommandResult<bool> {
    run_blocking_command(move || route_copy::focus_bbox(&app, payload)).await
}
