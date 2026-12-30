//! Unified `CommandInvoker` routing managed sandbox commands and native EDA Drop-box commands
//! through a single Safe Mode -> Policy -> Consent -> Capability -> SHA-256 Integrity ->
//! RecoveryJournal -> Named Pipe v2 pipeline.

use std::collections::HashSet;

use plugin_core::{
    check_capabilities, CommandContribution, ExecutionMode, PluginHost, PluginRuntime,
};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use sha2::{Digest, Sha256};

use crate::{
    bridge_pipe::{discover_all_v2_sessions, NamedPipeV2Client, DEFAULT_PIPE_CONNECT_TIMEOUT_MS},
    error::{CommandError, CommandResult},
};

use super::{
    dropbox::{
        cancel_flag_path_for, cleanup_dropbox_request, generate_dropbox_handle, write_cancel_flag,
        write_dropbox_request, DropBoxRequest,
    },
    journal::{now_epoch_ms, OperationStatus, RecoveryJournalEntry},
    registry::{
        verify_plugin_integrity_before_load, InstalledPluginRecord, PluginInstallStatus,
        SessionPluginState,
    },
    ExtensionRuntimeState,
};

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PluginInvokePayload {
    pub plugin_id: String,
    pub command_id: String,
    #[serde(default)]
    pub args: Value,
    #[serde(default)]
    pub operation_id: Option<String>,
    #[serde(default)]
    pub expected_design: Option<String>,
    #[serde(default)]
    pub document_epoch: Option<u64>,
    #[serde(default)]
    pub target_pipe_name: Option<String>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PluginInvokeResult {
    pub operation_id: String,
    pub request_id: String,
    pub status: OperationStatus,
    pub response: Value,
    pub session_blocked: bool,
}

pub fn invoke_plugin_command(
    state: &ExtensionRuntimeState,
    payload: &PluginInvokePayload,
) -> CommandResult<PluginInvokeResult> {
    if state.is_safe_mode() {
        return Err(CommandError::new(
            "SAFE_MODE_ACTIVE",
            "Plugin execution is paused because BoomFlow is running in Safe Mode.",
            payload.plugin_id.clone(),
        ));
    }

    let paths = state.storage_paths()?;
    let capabilities: HashSet<String> = state.host_capabilities().into_iter().collect();

    let record = {
        let reg = state.registry.lock().map_err(|_| {
            CommandError::new(
                "PLUGIN_REGISTRY_LOCKED",
                "Plugin registry lock poisoned.",
                "",
            )
        })?;
        reg.get_plugin(&payload.plugin_id).cloned().ok_or_else(|| {
            CommandError::new(
                "PLUGIN_NOT_FOUND",
                "Requested plugin is not installed.",
                payload.plugin_id.clone(),
            )
        })?
    };

    if record.status != PluginInstallStatus::Enabled {
        return Err(CommandError::new(
            "PLUGIN_NOT_ENABLED",
            "Plugin is not enabled.",
            format!("id={} status={:?}", record.plugin_id, record.status),
        ));
    }

    let missing_caps = check_capabilities(&record.manifest.requires_capabilities, &capabilities);
    if !missing_caps.is_empty() {
        return Err(CommandError::new(
            "PLUGIN_MISSING_CAPABILITIES",
            "Current BoomFlow host does not provide all capabilities required by this plugin.",
            missing_caps.join(", "),
        ));
    }

    let cmd = record
        .manifest
        .contributes
        .commands
        .iter()
        .find(|c| c.id == payload.command_id)
        .ok_or_else(|| {
            CommandError::new(
                "PLUGIN_COMMAND_NOT_FOUND",
                "Command is not declared in plugin manifest.",
                format!("{}:{}", payload.plugin_id, payload.command_id),
            )
        })?
        .clone();

    let missing_cmd_caps = check_capabilities(&cmd.requires_capabilities, &capabilities);
    if !missing_cmd_caps.is_empty() {
        return Err(CommandError::new(
            "PLUGIN_MISSING_CAPABILITIES",
            "Current BoomFlow host does not provide all capabilities required by this command.",
            missing_cmd_caps.join(", "),
        ));
    }

    for req_perm in &cmd.permissions {
        if !record.manifest.permissions.is_granted(req_perm) {
            return Err(CommandError::new(
                "PLUGIN_PERMISSION_DENIED",
                format!(
                    "Command '{}' requires '{}' permission which is not granted in the plugin manifest.",
                    cmd.id, req_perm
                ),
                format!("plugin={} command={} permission={}", record.plugin_id, cmd.id, req_perm),
            ));
        }
    }

    // Load-time SHA-256 verification before any execution.
    verify_plugin_integrity_before_load(&record)?;

    // Route managed QuickJS / WASM commands through the SandboxRuntime trait.
    if cmd.execution == ExecutionMode::Managed
        && matches!(cmd.runtime, PluginRuntime::Quickjs | PluginRuntime::Wasm)
    {
        let entry_rel = cmd.entry.as_deref().ok_or_else(|| {
            CommandError::new(
                "PLUGIN_ENTRY_MISSING",
                "Managed sandbox command is missing an entrypoint path.",
                cmd.id.clone(),
            )
        })?;
        let entry_path = std::path::Path::new(&record.install_dir).join(entry_rel);
        let entry_bytes = std::fs::read(&entry_path).map_err(|err| {
            CommandError::new(
                "PLUGIN_ENTRY_READ_FAILED",
                "Failed to read sandbox plugin entrypoint.",
                err.to_string(),
            )
        })?;
        let sb_guard = state.sandboxes.lock().map_err(|_| {
            CommandError::new("SANDBOX_LOCK_POISONED", "Sandbox registry lock poisoned.", "")
        })?;
        let engine = sb_guard.get(cmd.runtime).ok_or_else(|| {
            CommandError::new(
                "SANDBOX_ENGINE_UNAVAILABLE",
                "Requested sandbox engine is not registered.",
                format!("{:?}", cmd.runtime),
            )
        })?;
        let exec = engine.execute_managed(&super::sandbox::SandboxExecRequest {
            plugin_id: record.plugin_id.clone(),
            plugin_digest: record.package_digest.clone(),
            entry_bytes,
            command_id: cmd.id.clone(),
            args: payload.args.clone(),
            ir_snapshot: Value::Null,
            hook_event: None,
            payload: None,
            budget: Default::default(),
        })?;
        if exec.operations.iter().any(|op| op.is_write_op()) {
            return Err(CommandError::new(
                "MANAGED_PLAN_REQUIRED",
                "Managed commands that propose write operations must run through plugin_plan_command and plugin_apply_plan.",
                format!("{}:{}", record.plugin_id, cmd.id),
            ));
        }
        let op_id = payload
            .operation_id
            .clone()
            .filter(|s| !s.trim().is_empty())
            .unwrap_or_else(|| format!("op_{}", uuid::Uuid::new_v4().simple()));
        let request_id = format!("req_{}", uuid::Uuid::new_v4().simple());
        return Ok(PluginInvokeResult {
            operation_id: op_id,
            request_id,
            status: OperationStatus::Committed,
            response: exec.raw_output,
            session_blocked: false,
        });
    }

    // Native SKILL / Tcl Drop-box execution over Named Pipe v2.
    match cmd.runtime {
        PluginRuntime::Process => {
            return Err(CommandError::new(
                "PLUGIN_PROCESS_UNSUPPORTED",
                "Direct native process command invocation is not enabled in BoomFlow v1.",
                cmd.id,
            ));
        }
        PluginRuntime::None => {
            return Err(CommandError::new(
                "PLUGIN_COMMAND_NO_RUNTIME",
                "Command declares runtime 'none' and cannot be directly invoked.",
                cmd.id,
            ));
        }
        PluginRuntime::Skill if cmd.host != PluginHost::Allegro => {
            return Err(CommandError::new(
                "PLUGIN_RUNTIME_HOST_MISMATCH",
                "SKILL commands must target the 'allegro' host.",
                format!("{}:{} (host={:?})", record.plugin_id, cmd.id, cmd.host),
            ));
        }
        PluginRuntime::Tcl if cmd.host != PluginHost::Capture => {
            return Err(CommandError::new(
                "PLUGIN_RUNTIME_HOST_MISMATCH",
                "Capture Tcl commands must target the 'capture' host.",
                format!("{}:{} (host={:?})", record.plugin_id, cmd.id, cmd.host),
            ));
        }
        _ => {}
    }

    let host_name = match cmd.host {
        PluginHost::Allegro => "allegro",
        PluginHost::Capture => "capture",
        PluginHost::Standalone => {
            return Err(CommandError::new(
                "PLUGIN_STANDALONE_UNSUPPORTED_P0",
                "Standalone command execution is not enabled in P0.",
                cmd.id,
            ));
        }
    };

    let target_session = {
        let sessions = discover_all_v2_sessions(&paths.discovery_dir);
        let expected_bridge = if host_name == "allegro" {
            "boomflow-allegro-bridge"
        } else {
            "boomflow-capture-bridge"
        };
        if let Some(ref explicit_pipe) = payload.target_pipe_name {
            sessions
                .into_iter()
                .find(|s| s.pipe_name == *explicit_pipe)
                .ok_or_else(|| {
                    CommandError::new(
                        "BRIDGE_V2_PIPE_NOT_FOUND",
                        "Target v2 Named Pipe bridge session was not found.",
                        explicit_pipe.clone(),
                    )
                })?
        } else {
            sessions
                .into_iter()
                .find(|s| s.bridge == expected_bridge)
                .ok_or_else(|| {
                    CommandError::new(
                        "BRIDGE_V2_REQUIRED",
                        "No BoomFlow v2 Named Pipe bridge session is running for this EDA host. Redeploy Cadence hooks and restart Allegro/Capture.",
                        host_name.to_string(),
                    )
                })?
        }
    };

    let op_id = payload
        .operation_id
        .clone()
        .filter(|s| !s.trim().is_empty())
        .unwrap_or_else(|| format!("op_{}", uuid::Uuid::new_v4().simple()));
    let request_id = format!("req_{}", uuid::Uuid::new_v4().simple());
    let handle = generate_dropbox_handle();
    let args_digest = hash_json_value(&payload.args);
    let timeout_ms = cmd.timeout_ms.unwrap_or(30_000).clamp(500, 120_000);
    let now = now_epoch_ms();
    let deadline_ms = now.saturating_add(timeout_ms);

    // Record idempotency & intent BEFORE dispatching to EDA.
    {
        let mut journal = state.journal.lock().map_err(|_| {
            CommandError::new("JOURNAL_LOCKED", "Recovery journal lock poisoned.", "")
        })?;
        let existing = journal.begin_operation(RecoveryJournalEntry {
            operation_id: op_id.clone(),
            request_id: request_id.clone(),
            plan_id: None,
            source_id: record.source_id.clone(),
            plugin_id: record.plugin_id.clone(),
            plugin_version: record.version.clone(),
            plugin_digest: record.package_digest.clone(),
            command_id: cmd.id.clone(),
            host: host_name.to_string(),
            session_id: target_session.instance_id.clone(),
            document_epoch: payload.document_epoch.unwrap_or(1),
            args_digest,
            status: OperationStatus::Running,
            created_at_ms: now,
            updated_at_ms: now,
            detail: String::new(),
            backup_path: None,
        })?;
        if let Some(prev) = existing {
            return Ok(PluginInvokeResult {
                operation_id: prev.operation_id,
                request_id: prev.request_id,
                status: prev.status,
                response: serde_json::json!({
                    "idempotentReplay": true,
                    "detail": prev.detail,
                }),
                session_blocked: prev.status == OperationStatus::Unknown,
            });
        }
    }

    let resolved_fn = resolve_native_function_name(&record, &cmd);
    let dropbox_req = DropBoxRequest {
        protocol_version: 2,
        handle: handle.clone(),
        request_id: request_id.clone(),
        operation_id: op_id.clone(),
        session_id: target_session.instance_id.clone(),
        document_epoch: payload.document_epoch.unwrap_or(1),
        expected_design: payload.expected_design.clone().unwrap_or_default(),
        plugin_id: record.plugin_id.clone(),
        plugin_digest: record.package_digest.clone(),
        command_id: cmd.id.clone(),
        function: resolved_fn,
        args: payload.args.clone(),
        deadline_ms,
        cancel_flag_path: cancel_flag_path_for(&paths.dropbox_dir, &request_id)
            .to_string_lossy()
            .to_string(),
    };

    write_dropbox_request(&paths.dropbox_dir, &dropbox_req)?;

    if let Ok(mut reg) = state.registry.lock() {
        reg.set_session_state(
            host_name,
            &target_session.instance_id,
            &record.plugin_id,
            SessionPluginState::Inflight {
                request_id: request_id.clone(),
                operation_id: op_id.clone(),
                started_at_ms: now,
            },
        );
    }

    let entry_rel = cmd.entry.clone().unwrap_or_default();
    let fn_name = dropbox_req.function.clone();
    let capture_reg_commands = collect_capture_plugin_commands(&record, &fn_name);
    let call_res = (|| -> CommandResult<Value> {
        let mut client =
            NamedPipeV2Client::connect(&target_session.pipe_name, DEFAULT_PIPE_CONNECT_TIMEOUT_MS)?;
        super::ir_service::bootstrap_session_dropbox(&mut client, &target_session, &paths.dropbox_dir)?;
        let reg_req_id = format!("reg_{}", uuid::Uuid::new_v4().simple());
        let norm_plugin_dir = normalize_eda_path(&record.install_dir);
        let norm_entry = entry_rel.replace('\\', "/");
        let norm_dropbox = normalize_eda_path(&paths.dropbox_dir.to_string_lossy());
        if target_session.bridge == "boomflow-allegro-bridge" && !norm_entry.is_empty() {
            let esc = |s: &str| s.replace('\\', "\\\\").replace('"', "\\\"");
            let reg_cmd = format!(
                r#"boomflow_plugin_bootstrap_register("{}" "{}" "{}" "{}" "{}")"#,
                esc(&record.plugin_id),
                esc(&record.version),
                esc(&norm_plugin_dir),
                esc(&norm_entry),
                esc(&fn_name),
            );
            let reg_resp = client.send_builtin_command(&reg_req_id, &reg_cmd, None, 8_000)?;
            let _ = super::ir_service::unwrap_host_ok_data(
                &paths,
                &reg_resp,
                "PLUGIN_BOOTSTRAP_REGISTER_FAILED",
            )?;
        } else if target_session.bridge == "boomflow-capture-bridge" && !norm_entry.is_empty() {
            let reg_resp = client.send_builtin_command(
                &reg_req_id,
                "pluginRegister",
                Some(serde_json::json!({
                    "pluginId": record.plugin_id,
                    "version": record.version,
                    "pluginDir": norm_plugin_dir,
                    "entry": norm_entry,
                    "commands": capture_reg_commands,
                    "dropboxDir": norm_dropbox,
                })),
                8_000,
            )?;
            let _ = super::ir_service::unwrap_host_ok_data(
                &paths,
                &reg_resp,
                "PLUGIN_BOOTSTRAP_REGISTER_FAILED",
            )?;
        }
        client.invoke_plugin_dropbox(&request_id, &handle, Some(&op_id), timeout_ms)
    })();

    cleanup_dropbox_request(&paths.dropbox_dir, &handle, &request_id);

    match call_res {
        Ok(resp) => {
            let is_timeout_unknown = resp.get("error").and_then(Value::as_str)
                == Some("TIMEOUT_UNKNOWN")
                || resp
                    .get("sessionBlocked")
                    .and_then(Value::as_bool)
                    .unwrap_or(false);

            if is_timeout_unknown {
                if let Ok(mut journal) = state.journal.lock() {
                    let _ = journal.update_status(&op_id, OperationStatus::Unknown, "");
                }
                if let Ok(mut reg) = state.registry.lock() {
                    reg.set_session_state(
                        host_name,
                        &target_session.instance_id,
                        &record.plugin_id,
                        SessionPluginState::BlockedUnknown {
                            request_id: request_id.clone(),
                            operation_id: op_id.clone(),
                        },
                    );
                }
                return Ok(PluginInvokeResult {
                    operation_id: op_id,
                    request_id,
                    status: OperationStatus::Unknown,
                    response: resp,
                    session_blocked: true,
                });
            }

            let unwrapped =
                super::ir_service::unwrap_host_ok_data(&paths, &resp, "PLUGIN_EXEC_FAILED");

            match unwrapped {
                Ok(data) => {
                    if let Ok(mut ir_cache) = state.ir.lock() {
                        ir_cache.invalidate_session(&target_session.instance_id);
                    }
                    if let Ok(mut journal) = state.journal.lock() {
                        let _ = journal.update_status(&op_id, OperationStatus::Committed, "");
                    }
                    if let Ok(mut reg) = state.registry.lock() {
                        reg.set_session_state(
                            host_name,
                            &target_session.instance_id,
                            &record.plugin_id,
                            SessionPluginState::Loaded {
                                loaded_digest: record.package_digest.clone(),
                                registered_functions: vec![dropbox_req.function],
                                loaded_at_ms: now_epoch_ms(),
                            },
                        );
                    }
                    Ok(PluginInvokeResult {
                        operation_id: op_id,
                        request_id,
                        status: OperationStatus::Committed,
                        response: data,
                        session_blocked: false,
                    })
                }
                Err(err) => {
                    if let Ok(mut journal) = state.journal.lock() {
                        let _ = journal.update_status(
                            &op_id,
                            OperationStatus::Failed,
                            &format!("{}: {}", err.code, err.message),
                        );
                    }
                    if let Ok(mut reg) = state.registry.lock() {
                        reg.set_session_state(
                            host_name,
                            &target_session.instance_id,
                            &record.plugin_id,
                            SessionPluginState::Loaded {
                                loaded_digest: record.package_digest.clone(),
                                registered_functions: vec![dropbox_req.function],
                                loaded_at_ms: now_epoch_ms(),
                            },
                        );
                    }
                    Err(err)
                }
            }
        }
        Err(err) => {
            if let Ok(mut journal) = state.journal.lock() {
                if err.code == "BRIDGE_PIPE_DISCONNECTED" || err.code == "BRIDGE_PIPE_TIMEOUT" {
                    let _ = journal.record_unexpected_disconnect(
                        host_name,
                        &target_session.instance_id,
                        now_epoch_ms(),
                        &err.code,
                    );
                } else {
                    let _ = journal.update_status(&op_id, OperationStatus::Failed, &err.message);
                }
            }
            Err(err)
        }
    }
}

fn hash_json_value(v: &Value) -> String {
    let bytes = serde_json::to_vec(v).unwrap_or_default();
    let mut hasher = Sha256::new();
    hasher.update(&bytes);
    hex::encode(hasher.finalize())
}

fn normalize_eda_path(raw: &str) -> String {
    let trimmed = raw.trim();
    let without_verbatim = trimmed
        .strip_prefix(r"\\?\")
        .or_else(|| trimmed.strip_prefix("//?/"))
        .unwrap_or(trimmed);
    without_verbatim.replace('\\', "/")
}

fn is_valid_tcl_leaf_ident(name: &str) -> bool {
    let mut chars = name.chars();
    let Some(first) = chars.next() else {
        return false;
    };
    (first.is_ascii_alphabetic() || first == '_')
        && chars.all(|c| c.is_ascii_alphanumeric() || c == '_')
}

/// Resolves the target EDA function/proc name for a native command.
///
/// For OrCAD Capture Tcl commands, normalizes:
/// - `::BoomFlowPlugin::<pub>_<name>::<leaf>` -> unchanged
/// - `BoomFlowPlugin::<pub>_<name>::<leaf>` -> prepends leading `::`
/// - bare `<leaf>` (or omitted `function`, falling back to `cmd.id`) -> qualifies inside
///   `::BoomFlowPlugin::<pub>_<name>::<leaf>`
/// Any explicit foreign namespace (e.g. `::other::proc`) is preserved verbatim so Capture's
/// `NAMESPACE_VIOLATION` guard rejects it cleanly.
pub(crate) fn resolve_native_function_name(
    record: &InstalledPluginRecord,
    cmd: &CommandContribution,
) -> String {
    let raw = cmd
        .function
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty());

    if cmd.host == PluginHost::Capture && cmd.runtime == PluginRuntime::Tcl {
        let ns_prefix = format!("::BoomFlowPlugin::{}::", record.manifest.symbol_namespace_prefix());
        let bare_ns_prefix = format!("BoomFlowPlugin::{}::", record.manifest.symbol_namespace_prefix());

        match raw {
            Some(f) if f.starts_with(&ns_prefix) => f.to_string(),
            Some(f) if f.starts_with(&bare_ns_prefix) => format!("::{f}"),
            Some(f) if !f.contains("::") && is_valid_tcl_leaf_ident(f) => {
                format!("{ns_prefix}{f}")
            }
            Some(f) => f.to_string(),
            None => {
                let fallback_leaf = cmd.id.replace('-', "_");
                if is_valid_tcl_leaf_ident(&fallback_leaf) {
                    format!("{ns_prefix}{fallback_leaf}")
                } else {
                    cmd.id.clone()
                }
            }
        }
    } else {
        raw.unwrap_or(&cmd.id).to_string()
    }
}

/// Collects all Capture Tcl proc names declared by the same plugin (always including `active_fn`)
/// so invoking one WebUI button command does not clobber registration of sibling commands.
fn collect_capture_plugin_commands(
    record: &InstalledPluginRecord,
    active_fn: &str,
) -> Vec<String> {
    let ns_prefix = format!("::BoomFlowPlugin::{}::", record.manifest.symbol_namespace_prefix());
    let mut cmds = vec![active_fn.to_string()];
    for c in &record.manifest.contributes.commands {
        if c.host == PluginHost::Capture
            && c.runtime == PluginRuntime::Tcl
            && c.execution == ExecutionMode::Native
        {
            let resolved = resolve_native_function_name(record, c);
            if resolved.starts_with(&ns_prefix) && !cmds.iter().any(|existing| existing == &resolved)
            {
                cmds.push(resolved);
            }
        }
    }
    cmds
}

/// Signals out-of-band cancellation (`cancel_<requestId>.flag`) for an inflight native command
/// belonging to `plugin_id`. Both Allegro SKILL and OrCAD Capture Tcl poll this flag via
/// `bf_should_cancel()`.
pub fn cancel_inflight_command(
    state: &ExtensionRuntimeState,
    plugin_id: &str,
    target_id: Option<&str>,
) -> CommandResult<Value> {
    let paths = state.storage_paths()?;
    let inflight = {
        let reg = state.registry.lock().map_err(|_| {
            CommandError::new("PLUGIN_REGISTRY_LOCKED", "Plugin registry lock poisoned.", "")
        })?;
        reg.inflight_requests_for_plugin(plugin_id)
    };

    let filter = target_id.map(str::trim).filter(|s| !s.is_empty());
    let mut cancelled_req_ids = Vec::new();
    for (req_id, op_id) in inflight {
        if let Some(target) = filter {
            if req_id != target && op_id != target {
                continue;
            }
        }
        write_cancel_flag(&paths.dropbox_dir, &req_id)?;
        cancelled_req_ids.push(req_id);
    }

    Ok(serde_json::json!({
        "cancelled": !cancelled_req_ids.is_empty(),
        "cancelledCount": cancelled_req_ids.len(),
        "requestIds": cancelled_req_ids,
    }))
}
