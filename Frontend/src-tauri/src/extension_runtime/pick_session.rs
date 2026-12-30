//! Async Canvas Pick Session Manager (`pick_session`).
//!
//! Enforces strictly ONE active pick lease per EDA session `(pickId, sessionId, pluginId,
//! mode, documentEpoch)`, invokes Allegro `bf_host_pick_start_v1` / `bf_host_pick_cancel_v1`
//! over Drop-box + Named Pipe v2, and rejects stale/mismatched pick events.

use std::collections::HashMap;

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

pub const VALID_PICK_MODES: &[&str] = &["point", "symbol", "net", "refdes"];
pub const PLUGIN_PICK_EVENT_CHANNEL: &str = "plugin://pick-event";

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PickStartRequest {
    pub plugin_id: String,
    pub mode: String,
    #[serde(default)]
    pub prompt: Option<String>,
    #[serde(default)]
    pub target_pipe_name: Option<String>,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PickCancelRequest {
    pub pick_id: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PickStartResultDto {
    pub pick_id: String,
    pub status: String,
    pub session_id: String,
    pub document_epoch: u64,
    pub mode: String,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PickLease {
    pub pick_id: String,
    pub session_id: String,
    pub pipe_name: String,
    pub plugin_id: String,
    pub mode: String,
    pub document_epoch: u64,
    pub started_at_ms: u64,
}

#[derive(Debug, Default)]
pub struct PickSessionManager {
    /// Enforces strictly one active pick lease per EDA `session_id`.
    by_session: HashMap<String, PickLease>,
    /// Reverse index `pick_id -> session_id`.
    by_pick_id: HashMap<String, String>,
}

impl PickSessionManager {
    pub fn new() -> Self {
        Self::default()
    }

    pub fn active_lease_for_session(&self, session_id: &str) -> Option<&PickLease> {
        self.by_session.get(session_id)
    }

    pub fn acquire_lease(&mut self, lease: PickLease) -> CommandResult<PickLease> {
        if !VALID_PICK_MODES.contains(&lease.mode.as_str()) {
            return Err(CommandError::new(
                "INVALID_PICK_MODE",
                "Pick mode must be one of: point, symbol, net, refdes.",
                lease.mode,
            ));
        }
        if let Some(existing) = self.by_session.get(&lease.session_id) {
            return Err(CommandError::new(
                "PICK_LEASE_BUSY",
                "Another canvas pick operation is already active on this EDA session.",
                format!(
                    "sessionId={} activePickId={} activePlugin={}",
                    existing.session_id, existing.pick_id, existing.plugin_id
                ),
            ));
        }
        self.by_pick_id
            .insert(lease.pick_id.clone(), lease.session_id.clone());
        self.by_session
            .insert(lease.session_id.clone(), lease.clone());
        Ok(lease)
    }

    pub fn release_lease(&mut self, pick_id: &str) -> Option<PickLease> {
        let session_id = self.by_pick_id.remove(pick_id)?;
        self.by_session.remove(&session_id)
    }

    /// Validates an incoming asynchronous pick result event against the active lease.
    /// Rejects unknown `pickId`, mismatched `sessionId`, or stale `documentEpoch`
    /// (cleaning up stale leases on epoch mismatch).
    pub fn validate_pick_event(
        &mut self,
        pick_id: &str,
        session_id: &str,
        document_epoch: u64,
    ) -> CommandResult<PickLease> {
        let Some(expected_session) = self.by_pick_id.get(pick_id).cloned() else {
            return Err(CommandError::new(
                "STALE_PICK_UNKNOWN",
                "Received pick event for an unknown or already-completed pickId.",
                pick_id.to_string(),
            ));
        };
        if expected_session != session_id {
            return Err(CommandError::new(
                "STALE_PICK_SESSION_MISMATCH",
                "Pick event sessionId does not match the active pick lease.",
                format!("expected={} got={}", expected_session, session_id),
            ));
        }
        let Some(lease) = self.by_session.get(&expected_session).cloned() else {
            self.by_pick_id.remove(pick_id);
            return Err(CommandError::new(
                "STALE_PICK_UNKNOWN",
                "Active pick lease was already released.",
                pick_id.to_string(),
            ));
        };
        if lease.document_epoch != document_epoch {
            // Design switched mid-pick: drop stale lease and reject event.
            self.by_pick_id.remove(pick_id);
            self.by_session.remove(&expected_session);
            return Err(CommandError::new(
                "STALE_PICK_EPOCH_MISMATCH",
                "Pick event documentEpoch does not match active lease (design changed).",
                format!(
                    "pickId={} expectedEpoch={} gotEpoch={}",
                    pick_id, lease.document_epoch, document_epoch
                ),
            ));
        }
        // Valid terminal pick event consumes the lease.
        self.by_pick_id.remove(pick_id);
        self.by_session.remove(&expected_session);
        Ok(lease)
    }
}

/// Starts an asynchronous canvas pick operation in Allegro via `bf_host_pick_start_v1`,
/// enforcing single active pick lease per session.
pub fn start_pick(
    state: &ExtensionRuntimeState,
    req: &PickStartRequest,
) -> CommandResult<PickStartResultDto> {
    if state.is_safe_mode() {
        return Err(CommandError::new(
            "SAFE_MODE_ACTIVE",
            "Canvas picking is disabled while BoomFlow is in Safe Mode.",
            req.plugin_id.clone(),
        ));
    }

    let mode = req.mode.trim().to_ascii_lowercase();
    if !VALID_PICK_MODES.contains(&mode.as_str()) {
        return Err(CommandError::new(
            "INVALID_PICK_MODE",
            "Pick mode must be one of: point, symbol, net, refdes.",
            req.mode.clone(),
        ));
    }

    let paths = state.storage_paths()?;
    let session = resolve_target_v2_session(&paths, "allegro", req.target_pipe_name.as_deref())?;

    // Check single-lease constraint BEFORE calling Allegro.
    {
        let mgr = state.picks.lock().map_err(|_| {
            CommandError::new("PICK_MANAGER_LOCKED", "Pick session manager lock poisoned.", "")
        })?;
        if let Some(existing) = mgr.active_lease_for_session(&session.instance_id) {
            return Err(CommandError::new(
                "PICK_LEASE_BUSY",
                "Another canvas pick operation is already active on this Allegro session.",
                format!("activePickId={}", existing.pick_id),
            ));
        }
    }

    let pick_id = format!("pick_{}", uuid::Uuid::new_v4().simple());
    let prompt = req
        .prompt
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(String::from)
        .unwrap_or_else(|| format!("BoomFlow: Pick {} (right-click Cancel to abort)", mode));

    let raw_frame = invoke_host_dropbox_command(
        &paths,
        &session,
        &req.plugin_id,
        "bf_host_pick_start_v1",
        json!({
            "pickId": pick_id,
            "mode": mode,
            "prompt": prompt,
            "pluginId": req.plugin_id,
        }),
        None,
        10_000,
    )?;

    let data = unwrap_host_ok_data(&paths, &raw_frame, "PICK_START_FAILED")?;
    let confirmed_pick_id = data
        .get("pickId")
        .and_then(Value::as_str)
        .filter(|s| !s.is_empty())
        .unwrap_or(&pick_id)
        .to_string();
    let confirmed_session_id = data
        .get("sessionId")
        .and_then(Value::as_str)
        .filter(|s| !s.is_empty())
        .unwrap_or(&session.instance_id)
        .to_string();
    let confirmed_epoch = data
        .get("documentEpoch")
        .and_then(Value::as_u64)
        .filter(|&e| e > 0)
        .unwrap_or(1);
    let status = data
        .get("status")
        .and_then(Value::as_str)
        .unwrap_or("picking")
        .to_string();

    let lease = PickLease {
        pick_id: confirmed_pick_id.clone(),
        session_id: confirmed_session_id.clone(),
        pipe_name: session.pipe_name.clone(),
        plugin_id: req.plugin_id.clone(),
        mode: mode.clone(),
        document_epoch: confirmed_epoch,
        started_at_ms: now_epoch_ms(),
    };

    {
        let mut mgr = state.picks.lock().map_err(|_| {
            CommandError::new("PICK_MANAGER_LOCKED", "Pick session manager lock poisoned.", "")
        })?;
        mgr.acquire_lease(lease)?;
    }

    Ok(PickStartResultDto {
        pick_id: confirmed_pick_id,
        status,
        session_id: confirmed_session_id,
        document_epoch: confirmed_epoch,
        mode,
    })
}

/// Cancels an active canvas pick lease and notifies Allegro via `bf_host_pick_cancel_v1`.
pub fn cancel_pick(state: &ExtensionRuntimeState, pick_id: &str) -> CommandResult<bool> {
    let trimmed = pick_id.trim();
    if trimmed.is_empty() {
        return Ok(false);
    }

    let released = {
        let mut mgr = state.picks.lock().map_err(|_| {
            CommandError::new("PICK_MANAGER_LOCKED", "Pick session manager lock poisoned.", "")
        })?;
        mgr.release_lease(trimmed)
    };

    let Some(lease) = released else {
        return Ok(false);
    };

    if let Ok(paths) = state.storage_paths() {
        if let Ok(session) = resolve_target_v2_session(&paths, "allegro", Some(&lease.pipe_name)) {
            let _ = invoke_host_dropbox_command(
                &paths,
                &session,
                &lease.plugin_id,
                "bf_host_pick_cancel_v1",
                json!({
                    "pickId": lease.pick_id,
                    "reason": "USER_CANCELLED",
                }),
                None,
                5_000,
            );
        }
    }

    Ok(true)
}

/// Cancels an active canvas pick lease only if it belongs to `plugin_id` (same-plugin isolation
/// for WebUI RPC callers).
pub fn cancel_pick_for_plugin(
    state: &ExtensionRuntimeState,
    plugin_id: &str,
    pick_id: &str,
) -> CommandResult<bool> {
    let trimmed = pick_id.trim();
    if trimmed.is_empty() {
        return Ok(false);
    }
    {
        let mgr = state.picks.lock().map_err(|_| {
            CommandError::new("PICK_MANAGER_LOCKED", "Pick session manager lock poisoned.", "")
        })?;
        if let Some(session_id) = mgr.by_pick_id.get(trimmed) {
            if let Some(lease) = mgr.by_session.get(session_id) {
                if lease.plugin_id != plugin_id {
                    return Err(CommandError::new(
                        "WEBUI_CROSS_PLUGIN_FORBIDDEN",
                        "WebUI plugin cannot cancel a canvas pick lease belonging to another plugin.",
                        format!("caller={} owner={}", plugin_id, lease.plugin_id),
                    ));
                }
            }
        }
    }
    cancel_pick(state, trimmed)
}

/// Processes an incoming asynchronous bridge pick event (`pick.result`, `pick.cancelled`, etc.),
/// validates it against the active `PickLease`, consumes the lease, and returns a normalized
/// frontend/WebUI event payload if valid.
pub fn handle_incoming_pick_event(
    state: &ExtensionRuntimeState,
    envelope_session_id: &str,
    event_name: &str,
    payload: &Value,
) -> Option<Value> {
    let pick_id = payload
        .get("pickId")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())?;
    let session_id = payload
        .get("sessionId")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or(envelope_session_id);
    let doc_epoch = payload
        .get("documentEpoch")
        .and_then(Value::as_u64)
        .filter(|&e| e > 0)
        .unwrap_or(1);

    let lease = {
        let mut mgr = state.picks.lock().ok()?;
        let effective_session = if session_id.is_empty() {
            mgr.by_pick_id.get(pick_id).cloned().unwrap_or_default()
        } else {
            session_id.to_string()
        };
        let effective_epoch = if payload.get("documentEpoch").is_some() {
            doc_epoch
        } else {
            mgr.by_session
                .get(&effective_session)
                .map(|l| l.document_epoch)
                .unwrap_or(doc_epoch)
        };
        mgr.validate_pick_event(pick_id, &effective_session, effective_epoch)
            .ok()?
    };

    let status = payload
        .get("status")
        .and_then(Value::as_str)
        .map(str::to_string)
        .unwrap_or_else(|| {
            if event_name.contains("cancel") {
                "cancelled".to_string()
            } else {
                "picked".to_string()
            }
        });

    Some(json!({
        "pluginId": lease.plugin_id,
        "pickId": lease.pick_id,
        "sessionId": lease.session_id,
        "mode": lease.mode,
        "documentEpoch": lease.document_epoch,
        "status": status,
        "event": event_name,
        "data": payload.get("data").cloned().unwrap_or_else(|| payload.clone()),
    }))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn pick_session_manager_enforces_single_lease_and_rejects_stale_events() {
        let mut mgr = PickSessionManager::new();
        let lease1 = PickLease {
            pick_id: "pick_1".to_string(),
            session_id: "allegro-1".to_string(),
            pipe_name: r"\\.\pipe\boomflow-test-allegro-1".to_string(),
            plugin_id: "acme.align".to_string(),
            mode: "symbol".to_string(),
            document_epoch: 3,
            started_at_ms: 1000,
        };
        mgr.acquire_lease(lease1.clone()).unwrap();

        // Second concurrent pick on the same session must be rejected with PICK_LEASE_BUSY
        let lease2 = PickLease {
            pick_id: "pick_2".to_string(),
            ..lease1.clone()
        };
        let busy_err = mgr.acquire_lease(lease2).unwrap_err();
        assert_eq!(busy_err.code, "PICK_LEASE_BUSY");

        // Another session can still acquire a lease independently
        let other_session = PickLease {
            pick_id: "pick_other".to_string(),
            session_id: "allegro-2".to_string(),
            ..lease1.clone()
        };
        mgr.acquire_lease(other_session).unwrap();

        // Wrong sessionId rejected without dropping lease
        let sess_err = mgr.validate_pick_event("pick_1", "allegro-2", 3).unwrap_err();
        assert_eq!(sess_err.code, "STALE_PICK_SESSION_MISMATCH");

        // Wrong documentEpoch rejected AND drops stale lease
        let epoch_err = mgr.validate_pick_event("pick_1", "allegro-1", 4).unwrap_err();
        assert_eq!(epoch_err.code, "STALE_PICK_EPOCH_MISMATCH");
        assert!(mgr.active_lease_for_session("allegro-1").is_none());

        // Unknown pickId rejected
        let unk_err = mgr.validate_pick_event("pick_1", "allegro-1", 3).unwrap_err();
        assert_eq!(unk_err.code, "STALE_PICK_UNKNOWN");

        // Matching event succeeds and consumes lease
        let ok = mgr.validate_pick_event("pick_other", "allegro-2", 3).unwrap();
        assert_eq!(ok.pick_id, "pick_other");
        assert!(mgr.active_lease_for_session("allegro-2").is_none());
    }
}
