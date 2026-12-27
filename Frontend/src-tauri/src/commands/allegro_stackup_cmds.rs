//! Tauri IPC thin routing commands for BoomFlow Stackup & Impedance Manager.

use tauri::AppHandle;

use crate::{
    error::CommandResult,
    stackup::{
        self, ImpedanceSolvedCell, StackupApplyPayload, StackupApplyResult, StackupBoardContext,
        StackupDeleteTemplatePayload, StackupExportPayload, StackupImportFilePayload,
        StackupImportResult, StackupImportTextPayload, StackupPreset, StackupPresetsBundle,
        StackupSaveTemplatePayload, StackupSolveMatrixPayload, StackupSolveMatrixResult,
        StackupSolveSinglePayload, StackupUndoResult,
    },
    util::run_blocking_command,
};

#[tauri::command]
pub async fn stackup_get_presets(app: AppHandle) -> CommandResult<StackupPresetsBundle> {
    run_blocking_command(move || Ok(stackup::get_presets_bundle(Some(&app)))).await
}

#[tauri::command]
pub async fn stackup_save_custom_template(
    app: AppHandle,
    payload: StackupSaveTemplatePayload,
) -> CommandResult<Vec<StackupPreset>> {
    run_blocking_command(move || stackup::save_custom_template(&app, payload)).await
}

#[tauri::command]
pub async fn stackup_delete_custom_template(
    app: AppHandle,
    payload: StackupDeleteTemplatePayload,
) -> CommandResult<Vec<StackupPreset>> {
    run_blocking_command(move || stackup::delete_custom_template(&app, payload)).await
}

#[tauri::command]
pub async fn stackup_get_board_context(app: AppHandle) -> CommandResult<StackupBoardContext> {
    run_blocking_command(move || stackup::get_board_context(&app)).await
}

#[tauri::command]
pub async fn stackup_import_file(
    payload: StackupImportFilePayload,
) -> CommandResult<StackupImportResult> {
    run_blocking_command(move || stackup::importer::import_from_file(&payload.path)).await
}

#[tauri::command]
pub async fn stackup_import_text(
    payload: StackupImportTextPayload,
) -> CommandResult<StackupImportResult> {
    run_blocking_command(move || {
        stackup::importer::import_from_text(&payload.text, payload.source_name.as_deref())
    })
    .await
}

#[tauri::command]
pub async fn stackup_solve_matrix(
    payload: StackupSolveMatrixPayload,
) -> CommandResult<StackupSolveMatrixResult> {
    run_blocking_command(move || stackup::solve_matrix(payload)).await
}

#[tauri::command]
pub async fn stackup_solve_single(
    payload: StackupSolveSinglePayload,
) -> CommandResult<ImpedanceSolvedCell> {
    run_blocking_command(move || stackup::solve_single(payload)).await
}

#[tauri::command]
pub async fn stackup_apply_to_allegro(
    app: AppHandle,
    payload: StackupApplyPayload,
) -> CommandResult<StackupApplyResult> {
    run_blocking_command(move || stackup::apply_to_allegro(&app, payload)).await
}

#[tauri::command]
pub async fn stackup_undo_last(app: AppHandle) -> CommandResult<StackupUndoResult> {
    run_blocking_command(move || stackup::undo_last(&app)).await
}

#[tauri::command]
pub async fn stackup_export_profile(payload: StackupExportPayload) -> CommandResult<String> {
    run_blocking_command(move || stackup::export_profile(payload)).await
}
