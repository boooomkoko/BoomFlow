//! Local MCP Gateway (`mcp_gateway`) — §4.3 Windows Named Pipe + Optional Loopback Streamable HTTP.
//!
//! Works seamlessly with `boomflow-mcp-proxy.exe` (`Native/boomflow_mcp_proxy`):
//! - Primary transport: local Windows Named Pipe `\\.\pipe\boomflow-<CURRENT_USER_SID>-mcp`
//!   with Protected SID DACL (`D:P(A;;GA;;;<USER_SID>)(A;;GA;;;SY)(A;;GA;;;BA)`),
//!   `PIPE_REJECT_REMOTE_CLIENTS`, `FILE_FLAG_FIRST_PIPE_INSTANCE` on the first instance,
//!   and multi-client overlapped I/O accept loop cleanly stopped on `shutdown()`.
//! - Optional Loopback Streamable HTTP transport (OFF by default): binds strictly to
//!   `127.0.0.1:<port>`, validates `Host` and `Origin` (rejecting non-loopback `Origin` with
//!   HTTP `403 Forbidden`), and authenticates every request with a constant-time rotatable
//!   32-byte hex Bearer token (rejecting invalid/missing tokens with HTTP `401 Unauthorized`).
//! - Security guardrails:
//!   - Community / Local plugins default MCP exposure OFF (strict opt-in via `record.mcp_enabled`).
//!   - Write commands NEVER auto-apply over MCP (even when manifest says `requiresConfirm: false`):
//!     they create a frozen `PluginPlanDto` and return `status: "CONFIRMATION_REQUIRED"` with `planId`.
//!   - Read-only plugin outputs are redacted per `exportApprovedFields`, bounded in size, and
//!     prefixed with `"[Untrusted Plugin Output]"`.
//!   - Built-in AI Dev SDK Helper tools (`boomflow_dev.{search_api,get_recipe,validate_manifest,check_plugin}`)
//!     assist AI agents authoring BoomFlow plugins offline.

use std::{
    fs,
    io::{Read, Write},
    net::{TcpListener, TcpStream},
    path::{Path, PathBuf},
    sync::{
        atomic::{AtomicBool, Ordering},
        Arc, Mutex,
    },
    thread::{self, JoinHandle},
    time::Duration,
};

use plugin_core::{
    scan_plugin_dir, validate_manifest, ExecutionMode, PluginManifest, SpbApiMatrix, TrustTier,
};
use serde::{Deserialize, Serialize};
use serde_json::{json, Map, Value};
use sha2::{Digest, Sha256};

use crate::error::{CommandError, CommandResult};

use super::{
    journal::now_epoch_ms,
    mutation_engine::{
        command_requires_write_confirmation, discard_plan, plan_command_with_principal,
        PlanCommandRequest,
    },
    paths::{current_user_sid_string, is_reparse_point},
    registry::{InstalledPluginRecord, PluginInstallStatus},
    ExtensionRuntimeState,
};

pub const DEFAULT_MCP_HTTP_PORT: u16 = 41937;
pub const MCP_PROTOCOL_VERSION: &str = "2025-11-25";
pub const MAX_MCP_FRAME_BYTES: usize = 4 * 1024 * 1024; // 4 MiB
const MAX_HTTP_HEADER_BYTES: usize = 16 * 1024;
const MAX_TOOL_DESC_CHARS: usize = 240;
const MAX_MCP_PLUGIN_OUTPUT_BYTES: usize = 128 * 1024;

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct McpToolInfoDto {
    pub name: String,
    pub plugin_id: String,
    pub command_id: String,
    pub description: String,
    pub requires_confirm: bool,
    pub is_builtin_helper: bool,
    pub execution: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct McpGatewayStatusDto {
    pub running: bool,
    pub pipe_name: String,
    pub pipe_listening: bool,
    pub http_enabled: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub http_bind_addr: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub http_port: Option<u16>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub token_preview: Option<String>,
    pub proxy_executable_hint: String,
    pub exposed_tool_count: usize,
    pub export_approved_fields: Vec<String>,
    pub safe_mode: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub last_error: Option<String>,
}

#[derive(Debug, Clone, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct McpConfigurePayload {
    #[serde(default)]
    pub http_enabled: Option<bool>,
    #[serde(default)]
    pub http_port: Option<u16>,
    #[serde(default)]
    pub export_approved_fields: Option<Vec<String>>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct McpRotateTokenResult {
    pub token: String,
    pub status: McpGatewayStatusDto,
}

#[derive(Debug, Clone)]
pub struct ConnectedMcpClientInfo {
    pub client_name: String,
    pub pid: Option<u64>,
    pub proxy_version: Option<String>,
    pub seen_at_ms: u64,
}

struct PipeServerHandle {
    stop_flag: Arc<AtomicBool>,
    #[cfg(windows)]
    stop_event: Arc<win_mcp_pipe::SendableEventHandle>,
    join_handle: Option<JoinHandle<()>>,
}

impl PipeServerHandle {
    fn stop(&mut self) {
        self.stop_flag.store(true, Ordering::SeqCst);
        #[cfg(windows)]
        self.stop_event.signal();
        if let Some(handle) = self.join_handle.take() {
            let _ = handle.join();
        }
    }
}

struct HttpServerHandle {
    stop_flag: Arc<AtomicBool>,
    bind_addr: String,
    port: u16,
    join_handle: Option<JoinHandle<()>>,
}

impl HttpServerHandle {
    fn stop(&mut self) {
        self.stop_flag.store(true, Ordering::SeqCst);
        if let Some(handle) = self.join_handle.take() {
            let _ = handle.join();
        }
    }
}

pub struct LocalMcpGateway {
    pipe_name: String,
    pipe_listening: Arc<AtomicBool>,
    pipe_server: Option<PipeServerHandle>,
    http_enabled: bool,
    http_port: u16,
    http_server: Option<HttpServerHandle>,
    bearer_token: Arc<Mutex<String>>,
    export_approved_fields: Vec<String>,
    last_clients: Arc<Mutex<Vec<ConnectedMcpClientInfo>>>,
    last_error: Option<String>,
}

impl Default for LocalMcpGateway {
    fn default() -> Self {
        Self::new()
    }
}

impl LocalMcpGateway {
    pub fn new() -> Self {
        Self {
            pipe_name: default_mcp_pipe_name(),
            pipe_listening: Arc::new(AtomicBool::new(false)),
            pipe_server: None,
            http_enabled: false,
            http_port: DEFAULT_MCP_HTTP_PORT,
            http_server: None,
            bearer_token: Arc::new(Mutex::new(generate_random_bearer_token())),
            export_approved_fields: Vec::new(),
            last_clients: Arc::new(Mutex::new(Vec::new())),
            last_error: None,
        }
    }

    pub fn pipe_name(&self) -> &str {
        &self.pipe_name
    }

    pub fn current_token(&self) -> String {
        self.bearer_token
            .lock()
            .map(|g| g.clone())
            .unwrap_or_default()
    }

    pub fn token_preview(&self) -> String {
        let tok = self.current_token();
        if tok.len() <= 12 {
            return "***".to_string();
        }
        format!("{}...{}", &tok[..6], &tok[tok.len() - 4..])
    }

    pub fn export_approved_fields(&self) -> Vec<String> {
        self.export_approved_fields.clone()
    }

    pub fn record_client_hello(&self, client: String, pid: Option<u64>, proxy_version: Option<String>) {
        let info = ConnectedMcpClientInfo {
            client_name: client,
            pid,
            proxy_version,
            seen_at_ms: now_epoch_ms(),
        };
        log::debug!(
            "[mcp-gateway] clientHello client={} pid={:?} proxyVersion={:?} seenAtMs={}",
            info.client_name,
            info.pid,
            info.proxy_version,
            info.seen_at_ms
        );
        if let Ok(mut guard) = self.last_clients.lock() {
            guard.push(info);
            if guard.len() > 32 {
                let excess = guard.len() - 32;
                guard.drain(..excess);
            }
        }
    }

    #[cfg(test)]
    pub fn recorded_clients(&self) -> Vec<ConnectedMcpClientInfo> {
        self.last_clients
            .lock()
            .map(|g| g.clone())
            .unwrap_or_default()
    }

    /// Starts the local Windows Named Pipe MCP server on the default SID-scoped pipe.
    pub fn start_named_pipe(&mut self, state: ExtensionRuntimeState) -> CommandResult<()> {
        let pipe_name = self.pipe_name.clone();
        self.start_named_pipe_with_name(state, pipe_name)
    }

    /// Starts the local Windows Named Pipe MCP server on a specific pipe path (used by tests
    /// to avoid colliding with a running BoomFlow Desktop instance).
    pub fn start_named_pipe_with_name(
        &mut self,
        state: ExtensionRuntimeState,
        pipe_name: String,
    ) -> CommandResult<()> {
        self.stop_named_pipe();
        self.pipe_name = pipe_name.clone();
        self.last_error = None;

        #[cfg(windows)]
        {
            let user_sid = current_user_sid_string().unwrap_or_else(|| "S-1-5-18".to_string());
            let stop_flag = Arc::new(AtomicBool::new(false));
            let stop_event = Arc::new(win_mcp_pipe::SendableEventHandle::create().map_err(|err| {
                self.last_error = Some(err.clone());
                CommandError::new(
                    "MCP_PIPE_INIT_FAILED",
                    "Failed to create Named Pipe shutdown event.",
                    err,
                )
            })?);

            // Create the first pipe instance synchronously so any permission/collision error
            // is surfaced immediately and the pipe is listening BEFORE returning.
            let first_handle = win_mcp_pipe::create_mcp_pipe_instance(&pipe_name, &user_sid, true)
                .map_err(|err| {
                    self.last_error = Some(err.clone());
                    CommandError::new(
                        "MCP_PIPE_BIND_FAILED",
                        "Failed to create BoomFlow Local MCP Named Pipe.",
                        err,
                    )
                })?;

            let listening_flag = Arc::clone(&self.pipe_listening);
            listening_flag.store(true, Ordering::SeqCst);
            let listening_flag_err = Arc::clone(&self.pipe_listening);

            let stop_flag_bg = Arc::clone(&stop_flag);
            let stop_event_bg = Arc::clone(&stop_event);
            let pipe_name_bg = pipe_name.clone();

            let join = thread::Builder::new()
                .name("boomflow-mcp-pipe".to_string())
                .spawn(move || {
                    win_mcp_pipe::run_pipe_accept_loop(
                        state,
                        pipe_name_bg,
                        user_sid,
                        first_handle,
                        stop_flag_bg,
                        stop_event_bg,
                    );
                    listening_flag.store(false, Ordering::SeqCst);
                })
                .map_err(|err| {
                    listening_flag_err.store(false, Ordering::SeqCst);
                    win_mcp_pipe::close_raw_handle(first_handle);
                    CommandError::new(
                        "MCP_PIPE_THREAD_FAILED",
                        "Failed to spawn Named Pipe MCP server thread.",
                        err.to_string(),
                    )
                })?;

            self.pipe_server = Some(PipeServerHandle {
                stop_flag,
                stop_event,
                join_handle: Some(join),
            });
            Ok(())
        }

        #[cfg(not(windows))]
        {
            let _ = state;
            self.pipe_listening.store(false, Ordering::SeqCst);
            Ok(())
        }
    }

    pub fn stop_named_pipe(&mut self) {
        if let Some(mut srv) = self.pipe_server.take() {
            srv.stop();
        }
        self.pipe_listening.store(false, Ordering::SeqCst);
    }

    pub fn start_http(&mut self, state: ExtensionRuntimeState, port: u16) -> CommandResult<()> {
        self.stop_http();
        let listener = TcpListener::bind(("127.0.0.1", port)).map_err(|err| {
            self.last_error = Some(err.to_string());
            CommandError::new(
                "MCP_HTTP_BIND_FAILED",
                "Failed to bind Local MCP loopback HTTP listener on 127.0.0.1.",
                format!("127.0.0.1:{port}: {err}"),
            )
        })?;
        listener.set_nonblocking(true).map_err(|err| {
            CommandError::new(
                "MCP_HTTP_INIT_FAILED",
                "Failed to configure non-blocking mode on MCP HTTP listener.",
                err.to_string(),
            )
        })?;
        let local_addr = listener.local_addr().map_err(|err| {
            CommandError::new(
                "MCP_HTTP_INIT_FAILED",
                "Failed to read bound loopback address.",
                err.to_string(),
            )
        })?;
        let actual_port = local_addr.port();
        let bind_addr = format!("127.0.0.1:{actual_port}");

        let stop_flag = Arc::new(AtomicBool::new(false));
        let stop_bg = Arc::clone(&stop_flag);
        let token_arc = Arc::clone(&self.bearer_token);

        let join = thread::Builder::new()
            .name("boomflow-mcp-http".to_string())
            .spawn(move || {
                run_loopback_http_loop(state, listener, token_arc, stop_bg);
            })
            .map_err(|err| {
                CommandError::new(
                    "MCP_HTTP_THREAD_FAILED",
                    "Failed to spawn MCP loopback HTTP server thread.",
                    err.to_string(),
                )
            })?;

        self.http_enabled = true;
        self.http_port = actual_port;
        self.last_error = None;
        self.http_server = Some(HttpServerHandle {
            stop_flag,
            bind_addr,
            port: actual_port,
            join_handle: Some(join),
        });
        Ok(())
    }

    pub fn stop_http(&mut self) {
        if let Some(mut srv) = self.http_server.take() {
            srv.stop();
        }
        self.http_enabled = false;
    }

    pub fn shutdown(&mut self) {
        self.stop_http();
        self.stop_named_pipe();
    }
}

impl Drop for LocalMcpGateway {
    fn drop(&mut self) {
        self.shutdown();
    }
}

/// Computes `\\.\pipe\boomflow-<CURRENT_USER_SID>-mcp`.
pub fn default_mcp_pipe_name() -> String {
    let sid = current_user_sid_string().unwrap_or_else(|| "local-user".to_string());
    format!(r"\\.\pipe\boomflow-{sid}-mcp")
}

/// Returns the current `McpGatewayStatusDto` snapshot.
pub fn mcp_status(state: &ExtensionRuntimeState) -> CommandResult<McpGatewayStatusDto> {
    let safe_mode = state.is_safe_mode();
    let exposed_tool_count = list_mcp_tools(state)?.len();
    let proxy_hint = resolve_proxy_executable_hint(state);

    let gw = state.mcp.lock().map_err(|_| {
        CommandError::new("MCP_GATEWAY_LOCKED", "MCP gateway lock poisoned.", "")
    })?;

    let pipe_listening = gw.pipe_listening.load(Ordering::SeqCst);
    let (http_bind_addr, http_port) = match gw.http_server.as_ref() {
        Some(srv) => (Some(srv.bind_addr.clone()), Some(srv.port)),
        None => (None, Some(gw.http_port)),
    };

    Ok(McpGatewayStatusDto {
        running: pipe_listening || gw.http_server.is_some(),
        pipe_name: gw.pipe_name.clone(),
        pipe_listening,
        http_enabled: gw.http_enabled && gw.http_server.is_some(),
        http_bind_addr,
        http_port,
        token_preview: Some(gw.token_preview()),
        proxy_executable_hint: proxy_hint,
        exposed_tool_count,
        export_approved_fields: gw.export_approved_fields.clone(),
        safe_mode,
        last_error: gw.last_error.clone(),
    })
}

/// Configures optional loopback HTTP listener and approved export fields.
pub fn mcp_configure(
    state: &ExtensionRuntimeState,
    payload: &McpConfigurePayload,
) -> CommandResult<McpGatewayStatusDto> {
    {
        let mut gw = state.mcp.lock().map_err(|_| {
            CommandError::new("MCP_GATEWAY_LOCKED", "MCP gateway lock poisoned.", "")
        })?;

        if let Some(ref fields) = payload.export_approved_fields {
            let mut clean: Vec<String> = fields
                .iter()
                .map(|f| f.trim().to_string())
                .filter(|f| !f.is_empty() && f.len() <= 64)
                .collect();
            clean.sort();
            clean.dedup();
            gw.export_approved_fields = clean;
        }

        if let Some(port) = payload.http_port {
            gw.http_port = port;
        }

        match payload.http_enabled {
            Some(true) => {
                let port = payload.http_port.unwrap_or(gw.http_port);
                gw.start_http(state.clone(), port)?;
            }
            Some(false) => {
                gw.stop_http();
            }
            None => {
                if payload.http_port.is_some() && gw.http_server.is_some() {
                    let port = gw.http_port;
                    gw.start_http(state.clone(), port)?;
                }
            }
        }
    }

    mcp_status(state)
}

/// Rotates the loopback HTTP Bearer token immediately and returns the new secret + status.
pub fn mcp_rotate_token(state: &ExtensionRuntimeState) -> CommandResult<McpRotateTokenResult> {
    let new_token = generate_random_bearer_token();
    {
        let gw = state.mcp.lock().map_err(|_| {
            CommandError::new("MCP_GATEWAY_LOCKED", "MCP gateway lock poisoned.", "")
        })?;
        let mut tok = gw.bearer_token.lock().map_err(|_| {
            CommandError::new("MCP_TOKEN_LOCKED", "MCP bearer token lock poisoned.", "")
        })?;
        *tok = new_token.clone();
    }

    let status = mcp_status(state)?;
    Ok(McpRotateTokenResult {
        token: new_token,
        status,
    })
}

/// Lists all MCP tools currently exposed (built-in AI Dev SDK Helpers + eligible plugin commands).
pub fn list_mcp_tools(state: &ExtensionRuntimeState) -> CommandResult<Vec<McpToolInfoDto>> {
    let mut tools = builtin_dev_tools();

    if state.is_safe_mode() {
        return Ok(tools);
    }

    let plugins = {
        let reg = state.registry.lock().map_err(|_| {
            CommandError::new("PLUGIN_REGISTRY_LOCKED", "Plugin registry lock poisoned.", "")
        })?;
        reg.list_plugins()
    };

    for rec in plugins {
        if !is_plugin_eligible_for_mcp(&rec) {
            continue;
        }
        for cmd in &rec.manifest.contributes.commands {
            let expose = cmd.mcp.as_ref().map(|m| m.expose).unwrap_or(false);
            if !expose {
                continue;
            }
            let write_capable = command_requires_write_confirmation(&rec, cmd);
            let manifest_confirm = cmd
                .mcp
                .as_ref()
                .map(|m| m.requires_confirm)
                .unwrap_or(true);
            let requires_confirm = write_capable || manifest_confirm;

            let raw_desc = format!(
                "{} ({}) - {}",
                rec.manifest.display_name.best("en"),
                cmd.id,
                rec.manifest.description.best("en")
            );
            let description = sanitize_tool_description(&raw_desc);

            tools.push(McpToolInfoDto {
                name: format!("{}.{}", rec.plugin_id, cmd.id),
                plugin_id: rec.plugin_id.clone(),
                command_id: cmd.id.clone(),
                description,
                requires_confirm,
                is_builtin_helper: false,
                execution: match cmd.execution {
                    ExecutionMode::Managed => "managed".to_string(),
                    ExecutionMode::Native => "native".to_string(),
                },
            });
        }
    }

    Ok(tools)
}

fn is_plugin_eligible_for_mcp(rec: &InstalledPluginRecord) -> bool {
    if rec.status != PluginInstallStatus::Enabled {
        return false;
    }
    match rec.trust_tier {
        // Community / Local / Private strictly require explicit opt-in (`mcp_enabled == true`).
        TrustTier::Community | TrustTier::Local | TrustTier::Private => rec.mcp_enabled,
        // Official / Verified default to `mcp_enabled == true` on install and remain toggleable.
        TrustTier::Official | TrustTier::Verified => rec.mcp_enabled,
    }
}

fn builtin_dev_tools() -> Vec<McpToolInfoDto> {
    vec![
        McpToolInfoDto {
            name: "boomflow_dev.search_api".to_string(),
            plugin_id: "boomflow.dev".to_string(),
            command_id: "search_api".to_string(),
            description: "Search Cadence SPB 16.6-25.1 SKILL/Tcl API compatibility matrix and BoomFlow Plugin SDK v1 capabilities.".to_string(),
            requires_confirm: false,
            is_builtin_helper: true,
            execution: "builtin".to_string(),
        },
        McpToolInfoDto {
            name: "boomflow_dev.get_recipe".to_string(),
            plugin_id: "boomflow.dev".to_string(),
            command_id: "get_recipe".to_string(),
            description: "Retrieve BoomFlow Plugin SDK v1 engineering cookbook recipes (Board/Schematic IR, MutationOps, Declarative Form, Hooks, SKILL/Tcl).".to_string(),
            requires_confirm: false,
            is_builtin_helper: true,
            execution: "builtin".to_string(),
        },
        McpToolInfoDto {
            name: "boomflow_dev.validate_manifest".to_string(),
            plugin_id: "boomflow.dev".to_string(),
            command_id: "validate_manifest".to_string(),
            description: "Validate a boomflow-plugin.json manifest string against Manifest v1 schema, security boundaries, and capability rules.".to_string(),
            requires_confirm: false,
            is_builtin_helper: true,
            execution: "builtin".to_string(),
        },
        McpToolInfoDto {
            name: "boomflow_dev.check_plugin".to_string(),
            plugin_id: "boomflow.dev".to_string(),
            command_id: "check_plugin".to_string(),
            description: "Run BoomFlow static security, ASCII, SPB API compatibility, and permission inference scanner on a local plugin directory.".to_string(),
            requires_confirm: false,
            is_builtin_helper: true,
            execution: "builtin".to_string(),
        },
    ]
}

/// Processes a single JSON-RPC 2.0 MCP message line. Returns `Ok(None)` for notifications
/// (no response should be sent) and `Ok(Some(json_line))` for requests.
pub fn handle_mcp_jsonrpc_line(
    state: &ExtensionRuntimeState,
    raw_line: &str,
    client_label: &str,
) -> Option<String> {
    let trimmed = raw_line.trim();
    if trimmed.is_empty() {
        return None;
    }
    let msg: Value = match serde_json::from_str(trimmed) {
        Ok(v) => v,
        Err(err) => {
            let resp = jsonrpc_error(Value::Null, -32700, &format!("Parse error: {err}"), None);
            return Some(resp.to_string());
        }
    };
    handle_mcp_jsonrpc_value(state, &msg, client_label).map(|v| v.to_string())
}

/// Processes a parsed JSON-RPC 2.0 MCP request/notification value.
pub fn handle_mcp_jsonrpc_value(
    state: &ExtensionRuntimeState,
    msg: &Value,
    client_label: &str,
) -> Option<Value> {
    let Some(obj) = msg.as_object() else {
        return Some(jsonrpc_error(
            Value::Null,
            -32600,
            "Invalid Request: expected JSON object",
            None,
        ));
    };

    let method = obj
        .get("method")
        .and_then(Value::as_str)
        .unwrap_or("")
        .trim();
    let id = obj.get("id").cloned();
    let params = obj.get("params").cloned().unwrap_or_else(|| json!({}));

    // Handle notifications cleanly with NO response frame.
    if method == "boomflow/clientHello" {
        let client = params
            .get("client")
            .and_then(Value::as_str)
            .unwrap_or(client_label)
            .to_string();
        let pid = params.get("pid").and_then(Value::as_u64);
        let ver = params
            .get("proxyVersion")
            .and_then(Value::as_str)
            .map(String::from);
        if let Ok(gw) = state.mcp.lock() {
            gw.record_client_hello(client, pid, ver);
        }
        return None;
    }
    if method == "notifications/initialized"
        || method == "notifications/cancelled"
        || (id.is_none() && method.starts_with("notifications/"))
    {
        return None;
    }

    let req_id = match id {
        Some(v) => v,
        None => return None,
    };

    match method {
        "initialize" => Some(json!({
            "jsonrpc": "2.0",
            "id": req_id,
            "result": {
                "protocolVersion": MCP_PROTOCOL_VERSION,
                "capabilities": {
                    "tools": { "listChanged": true }
                },
                "serverInfo": {
                    "name": "boomflow-local-mcp",
                    "version": env!("CARGO_PKG_VERSION")
                }
            }
        })),
        "ping" => Some(json!({
            "jsonrpc": "2.0",
            "id": req_id,
            "result": {}
        })),
        "tools/list" => {
            match list_mcp_tools(state) {
                Ok(list) => {
                    let mcp_tools: Vec<Value> = list
                        .into_iter()
                        .map(|t| {
                            json!({
                                "name": t.name,
                                "description": t.description,
                                "inputSchema": input_schema_for_tool(&t),
                                "annotations": {
                                    "readOnlyHint": !t.requires_confirm,
                                    "destructiveHint": t.requires_confirm,
                                    "requiresConfirm": t.requires_confirm
                                }
                            })
                        })
                        .collect();
                    Some(json!({
                        "jsonrpc": "2.0",
                        "id": req_id,
                        "result": { "tools": mcp_tools }
                    }))
                }
                Err(err) => Some(jsonrpc_error(req_id, -32603, &err.message, Some(json!(err)))),
            }
        }
        "tools/call" => {
            let tool_name = params
                .get("name")
                .and_then(Value::as_str)
                .unwrap_or("")
                .trim();
            if tool_name.is_empty() {
                return Some(jsonrpc_error(
                    req_id,
                    -32602,
                    "tools/call requires a non-empty params.name",
                    None,
                ));
            }
            let arguments = params
                .get("arguments")
                .cloned()
                .unwrap_or_else(|| json!({}));

            match dispatch_tool_call(state, tool_name, arguments, client_label) {
                Ok(result) => Some(json!({
                    "jsonrpc": "2.0",
                    "id": req_id,
                    "result": result
                })),
                Err((code, msg, data)) => Some(jsonrpc_error(req_id, code, &msg, data)),
            }
        }
        _ => Some(jsonrpc_error(
            req_id,
            -32601,
            &format!("Method not found: {method}"),
            None,
        )),
    }
}

fn dispatch_tool_call(
    state: &ExtensionRuntimeState,
    tool_name: &str,
    arguments: Value,
    client_label: &str,
) -> Result<Value, (i32, String, Option<Value>)> {
    // 1. Built-in AI Dev SDK Helper tools
    match tool_name {
        "boomflow_dev.search_api" => return Ok(exec_dev_search_api(state, &arguments)),
        "boomflow_dev.get_recipe" => return Ok(exec_dev_get_recipe(state, &arguments)),
        "boomflow_dev.validate_manifest" => return Ok(exec_dev_validate_manifest(&arguments)),
        "boomflow_dev.check_plugin" => return Ok(exec_dev_check_plugin(&arguments)),
        _ => {}
    }

    // 2. Exposed Plugin tools
    if state.is_safe_mode() {
        return Err((
            -32004,
            "Plugin MCP tools are paused because BoomFlow is running in Safe Mode.".to_string(),
            None,
        ));
    }

    let (record, cmd) = {
        let reg = state
            .registry
            .lock()
            .map_err(|_| (-32603, "Plugin registry lock poisoned.".to_string(), None))?;
        let mut found = None;
        for rec in reg.list_plugins() {
            if !is_plugin_eligible_for_mcp(&rec) {
                continue;
            }
            for c in &rec.manifest.contributes.commands {
                if !c.mcp.as_ref().map(|m| m.expose).unwrap_or(false) {
                    continue;
                }
                let full_name = format!("{}.{}", rec.plugin_id, c.id);
                if full_name == tool_name {
                    found = Some((rec.clone(), c.clone()));
                    break;
                }
            }
            if found.is_some() {
                break;
            }
        }
        found.ok_or_else(|| {
            (
                -32602,
                format!("MCP tool '{}' is not registered or not enabled for MCP exposure.", tool_name),
                None,
            )
        })?
    };

    let write_capable = command_requires_write_confirmation(&record, &cmd);

    // Native commands are NEVER auto-executed via MCP without desktop confirmation.
    if cmd.execution != ExecutionMode::Managed {
        let payload = json!({
            "status": "CONFIRMATION_REQUIRED",
            "pluginId": record.plugin_id,
            "commandId": cmd.id,
            "execution": "native",
            "message": "Native SKILL/Tcl/Process commands cannot auto-execute over MCP; confirm and run in BoomFlow Desktop UI."
        });
        return Ok(mcp_text_result(
            &format!("[Untrusted Plugin Output]\n{}", payload),
            payload,
            false,
        ));
    }

    // Split optional `irOverride` / `targetPipeName` from plugin args.
    let (plugin_args, ir_override, target_pipe_name) = split_mcp_plan_arguments(arguments);

    let plan_req = PlanCommandRequest {
        plugin_id: record.plugin_id.clone(),
        command_id: cmd.id.clone(),
        args: plugin_args,
        ir_override,
        target_pipe_name,
    };

    let principal = format!("mcp:{}", sanitize_tool_description(client_label));
    let plan = plan_command_with_principal(state, &plan_req, &principal).map_err(|err| {
        (
            -32000,
            format!("[{}] {}", err.code, err.message),
            Some(json!(err)),
        )
    })?;

    // CRITICAL SECURITY RULE: Write commands NEVER auto-apply over MCP (even if manifest says
    // `requiresConfirm: false`). Keep frozen plan in PlanStore and require Desktop UI confirmation.
    if write_capable || plan.has_writes {
        let approved_fields = state
            .mcp
            .lock()
            .map(|gw| gw.export_approved_fields())
            .unwrap_or_default();
        let redacted_report = plan
            .report
            .as_ref()
            .map(|r| redact_value_for_mcp(r, &approved_fields));

        let payload = json!({
            "status": "CONFIRMATION_REQUIRED",
            "planId": plan.plan_id,
            "mutationDigest": plan.mutation_digest,
            "pluginId": plan.plugin_id,
            "commandId": plan.command_id,
            "hasWrites": plan.has_writes,
            "operationCount": plan.operations.len(),
            "recoveryLevel": plan.recovery_level,
            "expiresAtMs": plan.expires_at_ms,
            "previewRows": plan.preview_rows,
            "report": redacted_report,
            "warnings": plan.warnings,
            "message": "Write operations were frozen as a Plan and require explicit user confirmation in BoomFlow Desktop UI before Apply."
        });
        let text = format!(
            "[Untrusted Plugin Output]\n{}",
            bounded_json_string(&payload, MAX_MCP_PLUGIN_OUTPUT_BYTES)
        );
        return Ok(mcp_text_result(&text, payload, false));
    }

    // Read-only managed command: discard plan from PlanStore, redact sensitive fields, bound size,
    // and wrap with `[Untrusted Plugin Output]`.
    let _ = discard_plan(state, &plan.plan_id);
    let approved_fields = state
        .mcp
        .lock()
        .map(|gw| gw.export_approved_fields())
        .unwrap_or_default();

    let raw_payload = json!({
        "status": "OK",
        "pluginId": plan.plugin_id,
        "commandId": plan.command_id,
        "snapshotId": plan.snapshot_id,
        "report": plan.report,
        "previewRows": plan.preview_rows,
        "warnings": plan.warnings,
    });
    let redacted = redact_value_for_mcp(&raw_payload, &approved_fields);
    let text = format!(
        "[Untrusted Plugin Output]\n{}",
        bounded_json_string(&redacted, MAX_MCP_PLUGIN_OUTPUT_BYTES)
    );
    Ok(mcp_text_result(&text, redacted, false))
}

fn split_mcp_plan_arguments(arguments: Value) -> (Value, Option<Value>, Option<String>) {
    match arguments {
        Value::Object(mut map) => {
            let ir_override = map.remove("irOverride");
            let target_pipe_name = map
                .remove("targetPipeName")
                .and_then(|v| v.as_str().map(String::from));
            let args = if let Some(inner) = map.remove("args") {
                inner
            } else {
                Value::Object(map)
            };
            (args, ir_override, target_pipe_name)
        }
        other => (other, None, None),
    }
}

fn exec_dev_search_api(state: &ExtensionRuntimeState, arguments: &Value) -> Value {
    let query = arguments
        .get("query")
        .and_then(Value::as_str)
        .unwrap_or("")
        .trim()
        .to_ascii_lowercase();
    let host_filter = arguments
        .get("host")
        .and_then(Value::as_str)
        .map(|s| s.trim().to_ascii_lowercase())
        .filter(|s| !s.is_empty());

    // Load matrix from docs/plugin-sdk/spb-api-matrix.v1.json if available, else builtin.
    let matrix = load_spb_api_matrix(state);

    let mut matches: Vec<Value> = matrix
        .entries
        .into_iter()
        .filter(|e| {
            let host_str = match e.host {
                plugin_core::PluginHost::Allegro => "allegro",
                plugin_core::PluginHost::Capture => "capture",
                plugin_core::PluginHost::Standalone => "standalone",
            };
            if let Some(ref hf) = host_filter {
                if host_str != hf {
                    return false;
                }
            }
            if query.is_empty() {
                return true;
            }
            e.symbol.to_ascii_lowercase().contains(&query)
                || e.notes.to_ascii_lowercase().contains(&query)
                || e.alternative
                    .as_deref()
                    .unwrap_or("")
                    .to_ascii_lowercase()
                    .contains(&query)
        })
        .map(|e| serde_json::to_value(e).unwrap_or(Value::Null))
        .collect();

    // Also include BoomFlow managed SDK capabilities / MutationOps when query matches them.
    let sdk_docs = [
        (
            "ir.board.v1",
            "allegro",
            "Canonical Board IR v1 read-only snapshot (stackup, nets, components, vias, tracks, diffPairs, selection). Missing thicknessMm is null, never 0.",
        ),
        (
            "ir.schematic.v1",
            "capture",
            "Canonical Schematic IR v1 read-only snapshot (projectMeta, pages, parts with explicit instanceProps vs occOverrides & propSources).",
        ),
        (
            "moveRefdes.v1",
            "allegro",
            "MutationOp v1: moves unlocked refdes text with exact expect {xDb, yDb, locked: false} precondition inside Allegro DB transaction.",
        ),
        (
            "createVia.v1",
            "allegro",
            "MutationOp v1: creates a via on an existing net/padstack inside Allegro DB transaction.",
        ),
        (
            "addKeepout.v1",
            "allegro",
            "MutationOp v1: creates a keepout polygon (>=3 finite vertices) on target layer.",
        ),
        (
            "createDiffPair.v1",
            "allegro",
            "MutationOp v1: creates a differential pair in Constraint Manager with postcondition verification.",
        ),
        (
            "setPartProp.v1",
            "capture",
            "MutationOp v1: updates a Capture part property on explicit targetScope ('instance' or 'occurrence') with expectExists/expectValue preflight and reverse compensation.",
        ),
        (
            "highlightItems.v1",
            "allegro",
            "Read-only view MutationOp v1: highlights logical objectKeys in the EDA canvas without requiring write permission.",
        ),
    ];

    for (sym, host, notes) in sdk_docs {
        if let Some(ref hf) = host_filter {
            if host != hf {
                continue;
            }
        }
        if query.is_empty()
            || sym.to_ascii_lowercase().contains(&query)
            || notes.to_ascii_lowercase().contains(&query)
        {
            matches.push(json!({
                "symbol": sym,
                "host": host,
                "minVersion": "16.6",
                "severity": "info",
                "notes": notes,
                "verificationStatus": "sdk_contract"
            }));
        }
    }

    let payload = json!({
        "targetRange": matrix.target_range,
        "query": query,
        "count": matches.len(),
        "matches": matches
    });
    mcp_text_result(&payload.to_string(), payload, false)
}

fn exec_dev_get_recipe(state: &ExtensionRuntimeState, arguments: &Value) -> Value {
    let topic = arguments
        .get("topic")
        .and_then(Value::as_str)
        .unwrap_or("")
        .trim()
        .to_ascii_lowercase();
    let recipe_num = arguments.get("recipe").and_then(Value::as_u64);

    if let Some(cookbook_md) = load_cookbook_markdown(state) {
        let sections: Vec<&str> = cookbook_md.split("\n## Recipe ").collect();
        let mut matched = Vec::new();
        for (idx, sec) in sections.iter().enumerate().skip(1) {
            let full_sec = format!("## Recipe {sec}");
            let num_ok = recipe_num.map(|n| n as usize == idx).unwrap_or(true);
            let topic_ok = topic.is_empty() || full_sec.to_ascii_lowercase().contains(&topic);
            if num_ok && topic_ok {
                matched.push(full_sec);
            }
        }
        if !matched.is_empty() {
            let text = matched.join("\n---\n");
            let payload = json!({
                "source": "docs/plugin-sdk/cookbook.md",
                "count": matched.len(),
                "content": text
            });
            return mcp_text_result(&text, payload, false);
        }
    }

    // Embedded fallback cookbook summaries (works in packaged/offline builds).
    let embedded = [
        (1u64, "board-ir-trace-length", "Recipe 1: QuickJS-ng Board IR Read — Stackup & Net Trace Length Report. Read ctx.ir.{stackup,tracks,vias}, keep planar and via Z lengths separate, and treat thicknessMm === null as unknown (never 0)."),
        (2u64, "refdes-align-mutation", "Recipe 2: QuickJS-ng MutationOps Plan/Apply — Propose moveRefdes.v1 with expect {xDb, yDb, locked: false} and let host MutationEngine preview, backup, and apply atomically."),
        (3u64, "diffpair-auto-detect", "Recipe 3: QuickJS-ng Diff-Pair Discovery — Detect _P/_N, _DP/_DN, +/- pairs from ctx.ir.nets, skip existing ir.diffPairs, emit createDiffPair.v1 when supported or degrade to read-only report."),
        (4u64, "schematic-ir-scope", "Recipe 4: QuickJS-ng Schematic IR — Use setPartProp.v1 with explicit targetScope ('instance' or 'occurrence'), expectExists, and expectValue."),
        (5u64, "declarative-form", "Recipe 5: Declarative Form v1 — Pure shadcn/ui controls (14 types) with bounded acyclic JSON visibleWhen/disabledWhen predicates (depth <= 16, zero eval)."),
        (6u64, "managed-hooks", "Recipe 6: Managed Hooks — Implement hook(ctx) in QuickJS-ng for before:*, check:*, enrich:*, and after:* events."),
        (7u64, "allegro-skill", "Recipe 7: Allegro Native SKILL — Pure 7-bit ASCII, <publisher>_<name>_ prefix, bf_<publisher>_ nativeCommand, isCallable() guards for SPB 17.2+ APIs, bf_should_cancel() polling."),
        (8u64, "capture-tcl", "Recipe 8: OrCAD Capture Native Tcl — Pure 7-bit ASCII, Tcl 8.4 syntax, namespace ::BoomFlowPlugin::<publisher>_<name>, scoped iterators ONLY (never DboTclHelper_sReleaseAllCreatedPtrs)."),
        (9u64, "offline-testing", "Recipe 9: Offline Fixture Testing — Place JSON fixtures in tests/fixtures/*.json and run bfpm test."),
    ];

    let matched: Vec<Value> = embedded
        .iter()
        .filter(|(num, slug, desc)| {
            let num_ok = recipe_num.map(|n| n == *num).unwrap_or(true);
            let topic_ok = topic.is_empty()
                || slug.contains(&topic)
                || desc.to_ascii_lowercase().contains(&topic);
            num_ok && topic_ok
        })
        .map(|(num, slug, desc)| json!({ "recipe": num, "slug": slug, "summary": desc }))
        .collect();

    let payload = json!({
        "source": "embedded",
        "count": matched.len(),
        "recipes": matched
    });
    mcp_text_result(&payload.to_string(), payload, false)
}

fn exec_dev_validate_manifest(arguments: &Value) -> Value {
    let raw_manifest_res: Result<PluginManifest, String> =
        if let Some(s) = arguments.get("manifestJson").and_then(Value::as_str) {
            PluginManifest::from_json_str(s).map_err(|e| e.to_string())
        } else if let Some(obj) = arguments.get("manifest") {
            serde_json::from_value::<PluginManifest>(obj.clone()).map_err(|e| e.to_string())
        } else {
            Err("Provide 'manifestJson' (string) or 'manifest' (object).".to_string())
        };

    match raw_manifest_res {
        Ok(manifest) => {
            let diags = validate_manifest(&manifest);
            let valid = diags
                .iter()
                .all(|d| d.severity != plugin_core::DiagnosticSeverity::Error);
            let payload = json!({
                "valid": valid,
                "pluginId": manifest.id,
                "version": manifest.version,
                "diagnostics": diags
            });
            mcp_text_result(&payload.to_string(), payload, false)
        }
        Err(err) => {
            let payload = json!({
                "valid": false,
                "parseError": err,
                "diagnostics": []
            });
            mcp_text_result(&payload.to_string(), payload, true)
        }
    }
}

fn exec_dev_check_plugin(arguments: &Value) -> Value {
    let Some(dir_str) = arguments
        .get("pluginDir")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
    else {
        let payload = json!({ "ok": false, "error": "Missing required argument 'pluginDir'." });
        return mcp_text_result(&payload.to_string(), payload, true);
    };

    let dir = Path::new(dir_str);
    if is_reparse_point(dir) {
        let payload = json!({
            "ok": false,
            "error": "Refused to scan pluginDir because it is a symlink or reparse point."
        });
        return mcp_text_result(&payload.to_string(), payload, true);
    }

    match scan_plugin_dir(dir) {
        Ok(report) => {
            let payload = serde_json::to_value(&report).unwrap_or_else(|_| json!({ "ok": false }));
            mcp_text_result(&payload.to_string(), payload, false)
        }
        Err(err) => {
            let payload = json!({
                "ok": false,
                "code": err.code(),
                "error": err.to_string()
            });
            mcp_text_result(&payload.to_string(), payload, true)
        }
    }
}

fn mcp_text_result(text: &str, structured: Value, is_error: bool) -> Value {
    json!({
        "content": [
            {
                "type": "text",
                "text": text
            }
        ],
        "structuredContent": structured,
        "isError": is_error
    })
}

fn jsonrpc_error(id: Value, code: i32, message: &str, data: Option<Value>) -> Value {
    let mut err_obj = Map::new();
    err_obj.insert("code".to_string(), json!(code));
    err_obj.insert("message".to_string(), Value::String(message.to_string()));
    if let Some(d) = data {
        err_obj.insert("data".to_string(), d);
    }
    json!({
        "jsonrpc": "2.0",
        "id": id,
        "error": Value::Object(err_obj)
    })
}

fn input_schema_for_tool(tool: &McpToolInfoDto) -> Value {
    match tool.name.as_str() {
        "boomflow_dev.search_api" => json!({
            "type": "object",
            "properties": {
                "query": { "type": "string", "description": "Symbol or keyword to search" },
                "host": { "type": "string", "enum": ["allegro", "capture"] }
            }
        }),
        "boomflow_dev.get_recipe" => json!({
            "type": "object",
            "properties": {
                "topic": { "type": "string", "description": "Topic keyword (e.g. refdes, stackup, hooks, tcl)" },
                "recipe": { "type": "integer", "minimum": 1, "maximum": 9 }
            }
        }),
        "boomflow_dev.validate_manifest" => json!({
            "type": "object",
            "properties": {
                "manifestJson": { "type": "string", "description": "Raw JSON string of boomflow-plugin.json" }
            },
            "required": ["manifestJson"]
        }),
        "boomflow_dev.check_plugin" => json!({
            "type": "object",
            "properties": {
                "pluginDir": { "type": "string", "description": "Local filesystem path to plugin directory" }
            },
            "required": ["pluginDir"]
        }),
        _ => json!({
            "type": "object",
            "additionalProperties": true
        }),
    }
}

/// Sanitizes plugin tool descriptions: strips ASCII control chars, collapses whitespace, max 240 chars.
pub fn sanitize_tool_description(raw: &str) -> String {
    let cleaned: String = raw
        .chars()
        .map(|c| {
            if c.is_control() {
                ' '
            } else {
                c
            }
        })
        .collect();
    let collapsed = cleaned.split_whitespace().collect::<Vec<_>>().join(" ");
    collapsed.chars().take(MAX_TOOL_DESC_CHARS).collect()
}

/// Redacts sensitive/unapproved fields (paths, secrets, costs, PII) from plugin outputs before
/// leaving BoomFlow over MCP unless the key is explicitly listed in `export_approved_fields`.
pub fn redact_value_for_mcp(value: &Value, approved_fields: &[String]) -> Value {
    let approved_lower: Vec<String> = approved_fields
        .iter()
        .map(|f| f.trim().to_ascii_lowercase())
        .collect();
    redact_recursive(value, &approved_lower)
}

fn is_sensitive_field_name(key: &str) -> bool {
    let lower = key.to_ascii_lowercase();
    const SENSITIVE_EXACT: &[&str] = &[
        "boardpath",
        "projectpath",
        "dsnpath",
        "filepath",
        "localpath",
        "fullpath",
        "secret",
        "token",
        "password",
        "apikey",
        "credential",
        "credentials",
        "authorization",
        "cookie",
        "unitpriceusd",
        "price",
        "cost",
        "suppliercost",
        "customer",
        "customername",
        "username",
        "usersid",
        "email",
        "phone",
    ];
    SENSITIVE_EXACT.contains(&lower.as_str())
        || lower.ends_with("secret")
        || lower.ends_with("token")
        || lower.ends_with("password")
        || lower.ends_with("apikey")
}

fn looks_like_host_filesystem_path(s: &str) -> bool {
    let trimmed = s.trim();
    let bytes = trimmed.as_bytes();
    if bytes.len() >= 3
        && bytes[0].is_ascii_alphabetic()
        && bytes[1] == b':'
        && (bytes[2] == b'\\' || bytes[2] == b'/')
    {
        return true;
    }
    trimmed.starts_with(r"\\")
}

fn redact_recursive(val: &Value, approved_lower: &[String]) -> Value {
    match val {
        Value::Object(map) => {
            let mut out = Map::with_capacity(map.len());
            for (k, v) in map {
                let k_low = k.to_ascii_lowercase();
                let is_approved = approved_lower.iter().any(|a| a == &k_low);
                if is_sensitive_field_name(k) && !is_approved {
                    out.insert(k.clone(), Value::String("[REDACTED]".to_string()));
                } else {
                    out.insert(k.clone(), redact_recursive(v, approved_lower));
                }
            }
            Value::Object(out)
        }
        Value::Array(arr) => Value::Array(
            arr.iter()
                .map(|item| redact_recursive(item, approved_lower))
                .collect(),
        ),
        Value::String(s) => {
            if looks_like_host_filesystem_path(s)
                && !approved_lower
                    .iter()
                    .any(|a| a == "paths" || a == "boardpath" || a == "filepath")
            {
                Value::String("[REDACTED_PATH]".to_string())
            } else {
                Value::String(s.clone())
            }
        }
        other => other.clone(),
    }
}

fn bounded_json_string(val: &Value, max_bytes: usize) -> String {
    let s = serde_json::to_string(val).unwrap_or_else(|_| "{}".to_string());
    if s.len() <= max_bytes {
        return s;
    }
    let mut end = max_bytes.saturating_sub(32);
    while end > 0 && !s.is_char_boundary(end) {
        end -= 1;
    }
    format!("{}...[TRUNCATED]", &s[..end])
}

fn generate_random_bearer_token() -> String {
    // Combine 4 CSPRNG UUIDv4s through SHA-256 -> 32 random bytes (64 hex chars).
    let mut hasher = Sha256::new();
    for _ in 0..4 {
        hasher.update(uuid::Uuid::new_v4().as_bytes());
    }
    hex::encode(hasher.finalize())
}

/// Constant-time string comparison to prevent timing side-channels on Bearer token verification.
pub fn constant_time_eq(a: &str, b: &str) -> bool {
    let ab = a.as_bytes();
    let bb = b.as_bytes();
    if ab.len() != bb.len() {
        return false;
    }
    let mut diff: u8 = 0;
    for (&x, &y) in ab.iter().zip(bb.iter()) {
        diff |= x ^ y;
    }
    diff == 0
}

fn load_spb_api_matrix(state: &ExtensionRuntimeState) -> SpbApiMatrix {
    for root in state.resource_roots() {
        let candidate = root
            .join("docs")
            .join("plugin-sdk")
            .join("spb-api-matrix.v1.json");
        if let Ok(bytes) = fs::read(&candidate) {
            if let Ok(parsed) = serde_json::from_slice::<SpbApiMatrix>(&bytes) {
                return parsed;
            }
        }
    }
    SpbApiMatrix::builtin()
}

fn load_cookbook_markdown(state: &ExtensionRuntimeState) -> Option<String> {
    for root in state.resource_roots() {
        let candidate = root.join("docs").join("plugin-sdk").join("cookbook.md");
        if let Ok(text) = fs::read_to_string(&candidate) {
            return Some(text);
        }
    }
    None
}

fn resolve_proxy_executable_hint(state: &ExtensionRuntimeState) -> String {
    for root in state.resource_roots() {
        for rel in [
            Path::new("Native")
                .join("boomflow_mcp_proxy")
                .join("boomflow-mcp-proxy.exe"),
            PathBuf::from("boomflow-mcp-proxy.exe"),
            Path::new("resources").join("boomflow-mcp-proxy.exe"),
        ] {
            let cand: PathBuf = root.join(rel);
            if cand.is_file() {
                return cand.to_string_lossy().to_string();
            }
        }
    }
    "boomflow-mcp-proxy.exe".to_string()
}

// =============================================================================
// Optional Loopback Streamable HTTP Server (127.0.0.1 only, Host/Origin/Bearer)
// =============================================================================

fn run_loopback_http_loop(
    state: ExtensionRuntimeState,
    listener: TcpListener,
    bearer_token: Arc<Mutex<String>>,
    stop_flag: Arc<AtomicBool>,
) {
    while !stop_flag.load(Ordering::SeqCst) {
        match listener.accept() {
            Ok((stream, _peer)) => {
                let st = state.clone();
                let tok = Arc::clone(&bearer_token);
                let _ = thread::Builder::new()
                    .name("boomflow-mcp-http-conn".to_string())
                    .spawn(move || {
                        handle_http_connection(st, stream, tok);
                    });
            }
            Err(err) if err.kind() == std::io::ErrorKind::WouldBlock => {
                thread::sleep(Duration::from_millis(20));
            }
            Err(_) => {
                if stop_flag.load(Ordering::SeqCst) {
                    break;
                }
                thread::sleep(Duration::from_millis(50));
            }
        }
    }
}

fn handle_http_connection(
    state: ExtensionRuntimeState,
    mut stream: TcpStream,
    bearer_token: Arc<Mutex<String>>,
) {
    let _ = stream.set_nonblocking(false);
    let _ = stream.set_read_timeout(Some(Duration::from_secs(10)));
    let _ = stream.set_write_timeout(Some(Duration::from_secs(10)));

    let req = match read_http_request(&mut stream) {
        Ok(r) => r,
        Err((status, msg)) => {
            let _ = write_http_response(&mut stream, status, "text/plain; charset=utf-8", msg.as_bytes());
            return;
        }
    };

    // 1. Strict Host header check (loopback only)
    let Some(host_hdr) = req.header("host") else {
        let _ = write_http_response(&mut stream, "403 Forbidden", "text/plain", b"Missing Host header");
        return;
    };
    if !is_valid_loopback_host(host_hdr) {
        let _ = write_http_response(&mut stream, "403 Forbidden", "text/plain", b"Non-loopback Host header rejected");
        return;
    }

    // 2. Strict Origin header check (DNS rebinding / browser CSRF protection)
    if let Some(origin_hdr) = req.header("origin") {
        if !is_valid_loopback_origin(origin_hdr) {
            let _ = write_http_response(
                &mut stream,
                "403 Forbidden",
                "text/plain",
                b"Non-loopback Origin header rejected",
            );
            return;
        }
    }

    // 3. Constant-time Bearer token check
    let expected_token = bearer_token
        .lock()
        .map(|g| g.clone())
        .unwrap_or_default();
    let auth_ok = req
        .header("authorization")
        .and_then(|v| v.strip_prefix("Bearer ").or_else(|| v.strip_prefix("bearer ")))
        .map(|provided| !expected_token.is_empty() && constant_time_eq(provided.trim(), &expected_token))
        .unwrap_or(false);
    if !auth_ok {
        let _ = write_http_response(
            &mut stream,
            "401 Unauthorized",
            "text/plain",
            b"Invalid or missing Bearer token",
        );
        return;
    }

    if !req.method.eq_ignore_ascii_case("POST") {
        let _ = write_http_response(
            &mut stream,
            "405 Method Not Allowed",
            "text/plain",
            b"Only POST is supported on MCP Streamable HTTP endpoint",
        );
        return;
    }

    let client_label = req
        .header("x-boomflow-client")
        .unwrap_or("http-client");

    let body_str = match std::str::from_utf8(&req.body) {
        Ok(s) => s,
        Err(_) => {
            let _ = write_http_response(&mut stream, "400 Bad Request", "text/plain", b"Request body must be valid UTF-8");
            return;
        }
    };

    match handle_mcp_jsonrpc_line(&state, body_str, client_label) {
        Some(resp_json) => {
            let _ = write_http_response(
                &mut stream,
                "200 OK",
                "application/json; charset=utf-8",
                resp_json.as_bytes(),
            );
        }
        None => {
            let _ = write_http_response(&mut stream, "202 Accepted", "application/json", b"");
        }
    }
}

struct ParsedHttpRequest {
    method: String,
    headers: Vec<(String, String)>,
    body: Vec<u8>,
}

impl ParsedHttpRequest {
    fn header(&self, name: &str) -> Option<&str> {
        self.headers
            .iter()
            .find(|(k, _)| k.eq_ignore_ascii_case(name))
            .map(|(_, v)| v.as_str())
    }
}

fn read_http_request(stream: &mut TcpStream) -> Result<ParsedHttpRequest, (&'static str, String)> {
    let mut buf = Vec::with_capacity(4096);
    let mut chunk = [0u8; 4096];
    let header_end = loop {
        if let Some(pos) = find_header_end(&buf) {
            break pos;
        }
        if buf.len() > MAX_HTTP_HEADER_BYTES {
            return Err(("431 Request Header Fields Too Large", "Headers too large".to_string()));
        }
        let n = stream
            .read(&mut chunk)
            .map_err(|e| ("400 Bad Request", format!("Read error: {e}")))?;
        if n == 0 {
            return Err(("400 Bad Request", "Unexpected EOF reading headers".to_string()));
        }
        buf.extend_from_slice(&chunk[..n]);
    };

    let header_str = std::str::from_utf8(&buf[..header_end])
        .map_err(|_| ("400 Bad Request", "Invalid UTF-8 in HTTP headers".to_string()))?;
    let mut lines = header_str.split("\r\n");
    let request_line = lines
        .next()
        .ok_or(("400 Bad Request", "Empty HTTP request".to_string()))?;
    let mut parts = request_line.split_whitespace();
    let method = parts
        .next()
        .ok_or(("400 Bad Request", "Missing HTTP method".to_string()))?
        .to_string();
    let _path = parts
        .next()
        .ok_or(("400 Bad Request", "Missing HTTP target".to_string()))?;

    let mut headers = Vec::new();
    let mut content_length: usize = 0;
    for line in lines {
        if line.is_empty() {
            continue;
        }
        if let Some((k, v)) = line.split_once(':') {
            let key = k.trim().to_string();
            let val = v.trim().to_string();
            if key.eq_ignore_ascii_case("content-length") {
                content_length = val
                    .parse::<usize>()
                    .map_err(|_| ("400 Bad Request", "Invalid Content-Length".to_string()))?;
                if content_length > MAX_MCP_FRAME_BYTES {
                    return Err(("413 Payload Too Large", "Body exceeds 4 MiB limit".to_string()));
                }
            }
            headers.push((key, val));
        }
    }

    let body_start = header_end + 4;
    let mut body = buf[body_start..].to_vec();
    while body.len() < content_length {
        let remaining = content_length - body.len();
        let to_read = remaining.min(chunk.len());
        let n = stream
            .read(&mut chunk[..to_read])
            .map_err(|e| ("400 Bad Request", format!("Body read error: {e}")))?;
        if n == 0 {
            return Err(("400 Bad Request", "Unexpected EOF reading body".to_string()));
        }
        body.extend_from_slice(&chunk[..n]);
    }
    body.truncate(content_length);

    Ok(ParsedHttpRequest {
        method,
        headers,
        body,
    })
}

fn find_header_end(buf: &[u8]) -> Option<usize> {
    buf.windows(4).position(|w| w == b"\r\n\r\n")
}

fn write_http_response(
    stream: &mut TcpStream,
    status: &str,
    content_type: &str,
    body: &[u8],
) -> std::io::Result<()> {
    let header = format!(
        "HTTP/1.1 {status}\r\nContent-Type: {content_type}\r\nContent-Length: {}\r\nCache-Control: no-store\r\nConnection: close\r\n\r\n",
        body.len()
    );
    stream.write_all(header.as_bytes())?;
    stream.write_all(body)?;
    stream.flush()
}

pub fn is_valid_loopback_host(host: &str) -> bool {
    let h = host.trim().to_ascii_lowercase();
    if h == "127.0.0.1" || h == "localhost" || h == "[::1]" {
        return true;
    }
    if let Some(port) = h.strip_prefix("127.0.0.1:") {
        return !port.is_empty() && port.bytes().all(|b| b.is_ascii_digit());
    }
    if let Some(port) = h.strip_prefix("localhost:") {
        return !port.is_empty() && port.bytes().all(|b| b.is_ascii_digit());
    }
    if let Some(port) = h.strip_prefix("[::1]:") {
        return !port.is_empty() && port.bytes().all(|b| b.is_ascii_digit());
    }
    false
}

pub fn is_valid_loopback_origin(origin: &str) -> bool {
    let o = origin.trim().to_ascii_lowercase();
    let rest = if let Some(r) = o.strip_prefix("http://") {
        r
    } else if let Some(r) = o.strip_prefix("https://") {
        r
    } else {
        return false;
    };
    // Reject any path/userinfo/query/evil suffix like `localhost.evil.com`
    let host_port = rest.trim_end_matches('/');
    if host_port.contains('/') || host_port.contains('@') || host_port.contains('?') {
        return false;
    }
    is_valid_loopback_host(host_port)
}

// =============================================================================
// Windows Named Pipe MCP Server (Protected SID DACL, Overlapped Multi-Client)
// =============================================================================

#[cfg(windows)]
mod win_mcp_pipe {
    use super::*;
    use std::ffi::{c_void, OsStr};
    use std::os::windows::ffi::OsStrExt;

    const PIPE_ACCESS_DUPLEX: u32 = 0x0000_0003;
    const FILE_FLAG_OVERLAPPED: u32 = 0x4000_0000;
    const FILE_FLAG_FIRST_PIPE_INSTANCE: u32 = 0x0008_0000;
    const PIPE_TYPE_BYTE: u32 = 0x0000_0000;
    const PIPE_READMODE_BYTE: u32 = 0x0000_0000;
    const PIPE_WAIT: u32 = 0x0000_0000;
    const PIPE_REJECT_REMOTE_CLIENTS: u32 = 0x0000_0008;
    const PIPE_UNLIMITED_INSTANCES: u32 = 255;
    const PIPE_BUFFER_SIZE: u32 = 65536;
    const PIPE_DEFAULT_TIMEOUT_MS: u32 = 5000;

    const SDDL_REVISION_1: u32 = 1;
    const WAIT_OBJECT_0: u32 = 0x0000_0000;
    const WAIT_INFINITE: u32 = 0xFFFF_FFFF;

    const ERROR_BROKEN_PIPE: u32 = 109;
    const ERROR_NO_DATA: u32 = 232;
    const ERROR_PIPE_NOT_CONNECTED: u32 = 233;
    const ERROR_PIPE_CONNECTED: u32 = 535;
    const ERROR_OPERATION_ABORTED: u32 = 995;
    const ERROR_IO_PENDING: u32 = 997;

    const INVALID_HANDLE_VALUE: *mut c_void = (-1isize) as *mut c_void;

    #[repr(C)]
    struct SecurityAttributes {
        n_length: u32,
        lp_security_descriptor: *mut c_void,
        b_inherit_handle: i32,
    }

    #[repr(C)]
    struct Overlapped {
        internal: usize,
        internal_high: usize,
        offset: u32,
        offset_high: u32,
        h_event: *mut c_void,
    }

    impl Overlapped {
        fn with_event(h_event: *mut c_void) -> Self {
            Self {
                internal: 0,
                internal_high: 0,
                offset: 0,
                offset_high: 0,
                h_event,
            }
        }
    }

    #[link(name = "kernel32")]
    extern "system" {
        fn CreateNamedPipeW(
            name: *const u16,
            open_mode: u32,
            pipe_mode: u32,
            max_instances: u32,
            out_buf_size: u32,
            in_buf_size: u32,
            default_timeout: u32,
            security_attributes: *const SecurityAttributes,
        ) -> *mut c_void;
        fn ConnectNamedPipe(pipe: *mut c_void, overlapped: *mut Overlapped) -> i32;
        fn DisconnectNamedPipe(pipe: *mut c_void) -> i32;
        fn CreateEventW(
            attrs: *const c_void,
            manual_reset: i32,
            initial_state: i32,
            name: *const u16,
        ) -> *mut c_void;
        fn SetEvent(handle: *mut c_void) -> i32;
        fn ResetEvent(handle: *mut c_void) -> i32;
        fn WaitForMultipleObjects(
            count: u32,
            handles: *const *mut c_void,
            wait_all: i32,
            timeout_ms: u32,
        ) -> u32;
        fn GetOverlappedResult(
            file: *mut c_void,
            overlapped: *mut Overlapped,
            bytes_transferred: *mut u32,
            wait: i32,
        ) -> i32;
        fn CancelIoEx(file: *mut c_void, overlapped: *mut Overlapped) -> i32;
        fn ReadFile(
            file: *mut c_void,
            buffer: *mut u8,
            bytes_to_read: u32,
            bytes_read: *mut u32,
            overlapped: *mut c_void,
        ) -> i32;
        fn WriteFile(
            file: *mut c_void,
            buffer: *const u8,
            bytes_to_write: u32,
            bytes_written: *mut u32,
            overlapped: *mut c_void,
        ) -> i32;
        fn CloseHandle(handle: *mut c_void) -> i32;
        fn LocalFree(mem: *mut c_void) -> *mut c_void;
        fn GetLastError() -> u32;
    }

    #[link(name = "advapi32")]
    extern "system" {
        fn ConvertStringSecurityDescriptorToSecurityDescriptorW(
            sddl: *const u16,
            revision: u32,
            sd: *mut *mut c_void,
            sd_size: *mut u32,
        ) -> i32;
    }

    fn to_wide_null(text: &str) -> Vec<u16> {
        OsStr::new(text).encode_wide().chain(Some(0)).collect()
    }

    /// Thread-safe RAII wrapper around a Win32 manual-reset Event HANDLE.
    /// Shared via `Arc` across accept & client threads so `CloseHandle` only runs after all waiters exit.
    pub struct SendableEventHandle {
        raw: *mut c_void,
    }

    unsafe impl Send for SendableEventHandle {}
    unsafe impl Sync for SendableEventHandle {}

    impl SendableEventHandle {
        pub fn create() -> Result<Self, String> {
            let h = unsafe { CreateEventW(std::ptr::null(), 1, 0, std::ptr::null()) };
            if h.is_null() || h == INVALID_HANDLE_VALUE {
                return Err(format!("CreateEventW failed win32_err={}", unsafe {
                    GetLastError()
                }));
            }
            Ok(Self { raw: h })
        }

        pub fn as_ptr(&self) -> *mut c_void {
            self.raw
        }

        pub fn signal(&self) {
            if !self.raw.is_null() {
                unsafe {
                    SetEvent(self.raw);
                }
            }
        }
    }

    impl Drop for SendableEventHandle {
        fn drop(&mut self) {
            if !self.raw.is_null() && self.raw != INVALID_HANDLE_VALUE {
                unsafe {
                    CloseHandle(self.raw);
                }
                self.raw = std::ptr::null_mut();
            }
        }
    }

    pub fn close_raw_handle(raw: usize) {
        let h = raw as *mut c_void;
        if !h.is_null() && h != INVALID_HANDLE_VALUE {
            unsafe {
                CloseHandle(h);
            }
        }
    }

    pub fn create_mcp_pipe_instance(
        pipe_name: &str,
        user_sid: &str,
        first_instance: bool,
    ) -> Result<usize, String> {
        let sddl = format!("D:P(A;;GA;;;{user_sid})(A;;GA;;;SY)(A;;GA;;;BA)");
        let sddl_wide = to_wide_null(&sddl);
        let pipe_wide = to_wide_null(pipe_name);

        unsafe {
            let mut sd: *mut c_void = std::ptr::null_mut();
            if ConvertStringSecurityDescriptorToSecurityDescriptorW(
                sddl_wide.as_ptr(),
                SDDL_REVISION_1,
                &mut sd,
                std::ptr::null_mut(),
            ) == 0
                || sd.is_null()
            {
                return Err(format!(
                    "ConvertStringSecurityDescriptorToSecurityDescriptorW failed win32_err={}",
                    GetLastError()
                ));
            }

            let sa = SecurityAttributes {
                n_length: std::mem::size_of::<SecurityAttributes>() as u32,
                lp_security_descriptor: sd,
                b_inherit_handle: 0,
            };

            let mut open_mode = PIPE_ACCESS_DUPLEX | FILE_FLAG_OVERLAPPED;
            if first_instance {
                open_mode |= FILE_FLAG_FIRST_PIPE_INSTANCE;
            }
            let pipe_mode =
                PIPE_TYPE_BYTE | PIPE_READMODE_BYTE | PIPE_WAIT | PIPE_REJECT_REMOTE_CLIENTS;

            let handle = CreateNamedPipeW(
                pipe_wide.as_ptr(),
                open_mode,
                pipe_mode,
                PIPE_UNLIMITED_INSTANCES,
                PIPE_BUFFER_SIZE,
                PIPE_BUFFER_SIZE,
                PIPE_DEFAULT_TIMEOUT_MS,
                &sa,
            );
            let err_code = GetLastError();
            LocalFree(sd);

            if handle == INVALID_HANDLE_VALUE || handle.is_null() {
                return Err(format!(
                    "CreateNamedPipeW({}) failed win32_err={}",
                    pipe_name, err_code
                ));
            }
            Ok(handle as usize)
        }
    }

    pub fn run_pipe_accept_loop(
        state: ExtensionRuntimeState,
        pipe_name: String,
        user_sid: String,
        first_handle: usize,
        stop_flag: Arc<AtomicBool>,
        stop_event: Arc<SendableEventHandle>,
    ) {
        let accept_ev = unsafe { CreateEventW(std::ptr::null(), 1, 0, std::ptr::null()) };
        if accept_ev.is_null() || accept_ev == INVALID_HANDLE_VALUE {
            close_raw_handle(first_handle);
            return;
        }
        let stop_ev = stop_event.as_ptr();

        let mut next_handle = first_handle;

        while !stop_flag.load(Ordering::SeqCst) {
            let cur_handle = if next_handle != 0 {
                let h = next_handle;
                next_handle = 0;
                h
            } else {
                match create_mcp_pipe_instance(&pipe_name, &user_sid, false) {
                    Ok(h) => h,
                    Err(_) => {
                        thread::sleep(Duration::from_millis(50));
                        continue;
                    }
                }
            };

            let pipe_ptr = cur_handle as *mut c_void;
            unsafe {
                ResetEvent(accept_ev);
            }
            let mut ov = Overlapped::with_event(accept_ev);
            let connected = unsafe {
                let ok = ConnectNamedPipe(pipe_ptr, &mut ov);
                if ok != 0 {
                    true
                } else {
                    match GetLastError() {
                        ERROR_PIPE_CONNECTED => true,
                        ERROR_IO_PENDING => {
                            let handles = [accept_ev, stop_ev];
                            let wait_res =
                                WaitForMultipleObjects(2, handles.as_ptr(), 0, WAIT_INFINITE);
                            if wait_res == WAIT_OBJECT_0 {
                                let mut dummy: u32 = 0;
                                GetOverlappedResult(pipe_ptr, &mut ov, &mut dummy, 0) != 0
                            } else {
                                CancelIoEx(pipe_ptr, &mut ov);
                                let mut dummy: u32 = 0;
                                GetOverlappedResult(pipe_ptr, &mut ov, &mut dummy, 1);
                                false
                            }
                        }
                        _ => false,
                    }
                }
            };

            if !connected || stop_flag.load(Ordering::SeqCst) {
                unsafe {
                    DisconnectNamedPipe(pipe_ptr);
                    CloseHandle(pipe_ptr);
                }
                if stop_flag.load(Ordering::SeqCst) {
                    break;
                }
                continue;
            }

            // Immediately prepare the next listening pipe instance so concurrent clients connect seamlessly.
            if let Ok(nh) = create_mcp_pipe_instance(&pipe_name, &user_sid, false) {
                next_handle = nh;
            }

            let st_clone = state.clone();
            let stop_clone = Arc::clone(&stop_flag);
            let stop_ev_clone = Arc::clone(&stop_event);
            let _ = thread::Builder::new()
                .name("boomflow-mcp-pipe-client".to_string())
                .spawn(move || {
                    serve_pipe_client(st_clone, cur_handle, stop_clone, stop_ev_clone);
                });
        }

        if next_handle != 0 {
            close_raw_handle(next_handle);
        }
        unsafe {
            CloseHandle(accept_ev);
        }
    }

    fn serve_pipe_client(
        state: ExtensionRuntimeState,
        pipe_raw: usize,
        stop_flag: Arc<AtomicBool>,
        stop_event: Arc<SendableEventHandle>,
    ) {
        let pipe_ptr = pipe_raw as *mut c_void;
        let stop_ev = stop_event.as_ptr();
        let read_ev = unsafe { CreateEventW(std::ptr::null(), 1, 0, std::ptr::null()) };
        let write_ev = unsafe { CreateEventW(std::ptr::null(), 1, 0, std::ptr::null()) };
        if read_ev.is_null() || write_ev.is_null() {
            if !read_ev.is_null() {
                unsafe { CloseHandle(read_ev) };
            }
            if !write_ev.is_null() {
                unsafe { CloseHandle(write_ev) };
            }
            unsafe {
                DisconnectNamedPipe(pipe_ptr);
                CloseHandle(pipe_ptr);
            }
            return;
        }

        let mut read_buf: Vec<u8> = Vec::with_capacity(8192);
        let mut scratch = [0u8; 4096];

        'client_loop: while !stop_flag.load(Ordering::SeqCst) {
            while let Some(pos) = read_buf.iter().position(|&b| b == b'\n') {
                let line_bytes: Vec<u8> = read_buf.drain(..=pos).collect();
                if line_bytes.len() > MAX_MCP_FRAME_BYTES {
                    let err_resp = jsonrpc_error(
                        Value::Null,
                        -32600,
                        "Frame exceeded maximum allowed size (4 MiB)",
                        None,
                    );
                    let mut out = err_resp.to_string().into_bytes();
                    out.push(b'\n');
                    if !write_overlapped_all(pipe_ptr, &out, write_ev, stop_ev) {
                        break 'client_loop;
                    }
                    continue;
                }
                let Ok(line_str) = std::str::from_utf8(&line_bytes) else {
                    let err_resp = jsonrpc_error(
                        Value::Null,
                        -32700,
                        "Invalid UTF-8 in JSON-RPC line",
                        None,
                    );
                    let mut out = err_resp.to_string().into_bytes();
                    out.push(b'\n');
                    if !write_overlapped_all(pipe_ptr, &out, write_ev, stop_ev) {
                        break 'client_loop;
                    }
                    continue;
                };

                if let Some(reply) = handle_mcp_jsonrpc_line(&state, line_str, "named-pipe") {
                    let mut out = reply.into_bytes();
                    out.push(b'\n');
                    if !write_overlapped_all(pipe_ptr, &out, write_ev, stop_ev) {
                        break 'client_loop;
                    }
                }
            }

            if read_buf.len() > MAX_MCP_FRAME_BYTES {
                break 'client_loop;
            }

            match read_overlapped_chunk(pipe_ptr, &mut scratch, read_ev, stop_ev) {
                Some(n) if n > 0 => {
                    read_buf.extend_from_slice(&scratch[..n]);
                }
                _ => break 'client_loop,
            }
        }

        unsafe {
            CloseHandle(read_ev);
            CloseHandle(write_ev);
            DisconnectNamedPipe(pipe_ptr);
            CloseHandle(pipe_ptr);
        }
    }

    fn read_overlapped_chunk(
        pipe_ptr: *mut c_void,
        buf: &mut [u8],
        read_ev: *mut c_void,
        stop_ev: *mut c_void,
    ) -> Option<usize> {
        unsafe {
            ResetEvent(read_ev);
            let mut ov = Overlapped::with_event(read_ev);
            let mut bytes_read: u32 = 0;
            let ok = ReadFile(
                pipe_ptr,
                buf.as_mut_ptr(),
                buf.len() as u32,
                &mut bytes_read,
                (&mut ov as *mut Overlapped).cast::<c_void>(),
            );
            if ok != 0 {
                return Some(bytes_read as usize);
            }
            match GetLastError() {
                ERROR_IO_PENDING => {
                    let handles = [read_ev, stop_ev];
                    let wait_res = WaitForMultipleObjects(2, handles.as_ptr(), 0, WAIT_INFINITE);
                    if wait_res == WAIT_OBJECT_0 {
                        let mut transferred: u32 = 0;
                        if GetOverlappedResult(pipe_ptr, &mut ov, &mut transferred, 0) != 0 {
                            Some(transferred as usize)
                        } else {
                            None
                        }
                    } else {
                        CancelIoEx(pipe_ptr, &mut ov);
                        let mut transferred: u32 = 0;
                        GetOverlappedResult(pipe_ptr, &mut ov, &mut transferred, 1);
                        None
                    }
                }
                ERROR_BROKEN_PIPE | ERROR_PIPE_NOT_CONNECTED | ERROR_OPERATION_ABORTED => None,
                _ => None,
            }
        }
    }

    fn write_overlapped_all(
        pipe_ptr: *mut c_void,
        data: &[u8],
        write_ev: *mut c_void,
        stop_ev: *mut c_void,
    ) -> bool {
        let mut offset = 0usize;
        while offset < data.len() {
            let chunk = &data[offset..];
            unsafe {
                ResetEvent(write_ev);
                let mut ov = Overlapped::with_event(write_ev);
                let mut written: u32 = 0;
                let ok = WriteFile(
                    pipe_ptr,
                    chunk.as_ptr(),
                    chunk.len() as u32,
                    &mut written,
                    (&mut ov as *mut Overlapped).cast::<c_void>(),
                );
                if ok != 0 {
                    if written == 0 {
                        return false;
                    }
                    offset += written as usize;
                    continue;
                }
                match GetLastError() {
                    ERROR_IO_PENDING => {
                        let handles = [write_ev, stop_ev];
                        let wait_res =
                            WaitForMultipleObjects(2, handles.as_ptr(), 0, WAIT_INFINITE);
                        if wait_res == WAIT_OBJECT_0 {
                            let mut transferred: u32 = 0;
                            if GetOverlappedResult(pipe_ptr, &mut ov, &mut transferred, 0) != 0
                                && transferred > 0
                            {
                                offset += transferred as usize;
                                continue;
                            }
                            return false;
                        } else {
                            CancelIoEx(pipe_ptr, &mut ov);
                            let mut transferred: u32 = 0;
                            GetOverlappedResult(pipe_ptr, &mut ov, &mut transferred, 1);
                            return false;
                        }
                    }
                    ERROR_BROKEN_PIPE | ERROR_NO_DATA | ERROR_PIPE_NOT_CONNECTED => return false,
                    _ => return false,
                }
            }
        }
        true
    }
}
