//! Virtual Form Draft Export (`virtual_form`).
//!
//! Captures the active Allegro canvas context (`bf_host_virtual_form_draft_v1`) or
//! OrCAD Capture page/selection context (`bf_host_export_draft_v1`) over Drop-box + Named Pipe v2,
//! transparently resolving any spilled `resp_<reqId>.json` payload.

use serde::{Deserialize, Serialize};
use serde_json::{json, Value};

use crate::error::{CommandError, CommandResult};

use super::{
    ir_service::{
        invoke_host_dropbox_command, resolve_target_v2_session, unwrap_host_ok_data,
    },
    journal::now_epoch_ms,
    ExtensionRuntimeState,
};

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ExportDraftRequest {
    pub host: String,
    #[serde(default)]
    pub plugin_id: Option<String>,
    #[serde(default)]
    pub target_pipe_name: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct VirtualFormDraftDto {
    pub host: String,
    pub design_name: String,
    pub captured_at_ms: u64,
    pub draft: Value,
}

/// Captures a read-only virtual form draft from Allegro or OrCAD Capture over Named Pipe v2.
pub fn export_virtual_form_draft(
    state: &ExtensionRuntimeState,
    host: &str,
    plugin_id: Option<&str>,
    target_pipe_name: Option<&str>,
) -> CommandResult<VirtualFormDraftDto> {
    let norm_host = host.trim().to_ascii_lowercase();
    let host_fn = match norm_host.as_str() {
        "allegro" => "bf_host_virtual_form_draft_v1",
        "capture" => "bf_host_export_draft_v1",
        other => {
            return Err(CommandError::new(
                "INVALID_DRAFT_HOST",
                "Draft export host must be 'allegro' or 'capture'.",
                other.to_string(),
            ));
        }
    };

    let paths = state.storage_paths()?;
    let session = resolve_target_v2_session(&paths, &norm_host, target_pipe_name)?;
    let caller_plugin = plugin_id
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or("boomflow.host");

    let raw_frame = invoke_host_dropbox_command(
        &paths,
        &session,
        caller_plugin,
        host_fn,
        json!({}),
        None,
        20_000,
    )?;

    let draft = unwrap_host_ok_data(&paths, &raw_frame, "DRAFT_EXPORT_FAILED")?;

    let design_name = draft
        .get("designMeta")
        .and_then(|m| m.get("name").or_else(|| m.get("boardName")))
        .and_then(Value::as_str)
        .or_else(|| draft.get("dsnName").and_then(Value::as_str))
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(String::from)
        .unwrap_or_else(|| session.design_name.clone());

    Ok(VirtualFormDraftDto {
        host: norm_host,
        design_name,
        captured_at_ms: now_epoch_ms(),
        draft,
    })
}
