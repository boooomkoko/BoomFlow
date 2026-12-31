//! Isolated WebUI custom URI scheme protocol (`bfplugin://`), session mount manager,
//! per-plugin bounded log ring buffer, and strictly allowlisted WebUI RPC dispatcher (P4).
//!
//! Security invariants:
//! - Mounted sessions bind a 32-char CSPRNG hex `sessionNonce`, a 64-char CSPRNG hex
//!   `channelToken`, a monotonic `mountGeneration`, and the plugin's verified `(sourceId,
//!   pluginId, version, packageDigest, installDir, fileHashes)`.
//! - `bfplugin://` serves ONLY regular files under `ui/` listed in the session's verified
//!   `fileHashes`, rejecting unknown nonces, path traversal, reparse points, unverified files,
//!   and tampered SHA-256 hashes with HTTP `403`.
//! - Every HTML document receives a strict `Content-Security-Policy` with `default-src 'none'`
//!   and `connect-src 'none'`, plus `X-Content-Type-Options: nosniff`, `Referrer-Policy: no-referrer`,
//!   `Cross-Origin-Resource-Policy: cross-origin`, and `Cache-Control: no-store`.
//! - `handle_webui_rpc` validates nonce, constant-time `channelToken`, exact `mountGeneration`,
//!   live `Enabled` status, and Safe Mode before dispatching strictly allowlisted `bf.*` methods.

use std::{
    collections::{BTreeMap, HashMap, VecDeque},
    fs,
    path::{Path, PathBuf},
};

use plugin_core::SurfaceRenderer;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use tauri::{AppHandle, Manager};

use crate::error::{CommandError, CommandResult};

use super::{
    fs_proxy::{
        infer_active_design_dir, read_clipboard_text, scoped_list_dir, scoped_read_file,
        scoped_stat, scoped_write_file, validate_external_https_url, verify_reveal_path_allowed,
        write_clipboard_text,
    },
    hotkey::{
        clear_all_sessions as clear_all_plugin_hotkeys, clear_session_hotkeys, get_session_status,
        set_session_paused, sync_session_hotkeys, unregister_plugin as unregister_plugin_hotkeys,
        unregister_session as unregister_session_hotkeys, PluginHotkeySyncPayload,
    },
    invoker::{cancel_inflight_command, invoke_plugin_command, PluginInvokePayload},
    ir_service::{collect_board_ir, collect_schematic_ir},
    journal::now_epoch_ms,
    mcp_gateway::constant_time_eq,
    mutation_engine::{
        get_frozen_plan_for_plugin, highlight_items_direct, plan_command_with_principal,
        PlanCommandRequest,
    },
    net_proxy::{proxied_fetch, NetProxyRequest},
    paths::is_reparse_point,
    pick_session::{cancel_pick_for_plugin, start_pick, PickStartRequest},
    registry::{verify_plugin_integrity_before_load, InstalledPluginRecord, PluginInstallStatus},
    storage_proxy::{storage_delete, storage_get, storage_list, storage_set, storage_usage},
    ExtensionRuntimeState,
};

pub const WEBUI_HTML_CSP: &str = "default-src 'none'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; font-src 'self'; connect-src 'none'; worker-src blob:; child-src 'none'; frame-src 'none'; object-src 'none'; form-action 'none'; base-uri 'none'; frame-ancestors 'self' http://tauri.localhost https://tauri.localhost tauri://localhost http://127.0.0.1:5173";

pub const MAX_WEBUI_SESSIONS: usize = 32;
pub const MAX_LOGS_PER_PLUGIN: usize = 200;
pub const MAX_LOG_MESSAGE_BYTES: usize = 2 * 1024; // 2 KiB
const MAX_REVEAL_PATHS_PER_SESSION: usize = 64;

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WebUiMountDto {
    pub session_nonce: String,
    pub channel_token: String,
    pub mount_generation: u64,
    pub entry_url: String,
    pub plugin_id: String,
    pub plugin_version: String,
    pub surface_id: String,
    pub entry_path: String,
    pub csp_header: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PluginLogEntryDto {
    pub timestamp_ms: u64,
    pub level: String,
    pub plugin_id: String,
    pub source: String,
    pub message: String,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WebUiRpcPayload {
    pub session_nonce: String,
    pub channel_token: String,
    pub mount_generation: u64,
    pub method: String,
    #[serde(default)]
    pub params: Value,
}

#[derive(Debug, Clone)]
pub struct ProtocolHttpResponse {
    pub status: u16,
    pub content_type: String,
    pub headers: Vec<(String, String)>,
    pub body: Vec<u8>,
}

#[derive(Debug, Clone)]
pub(crate) struct WebUiSession {
    pub(crate) session_nonce: String,
    pub(crate) channel_token: String,
    pub(crate) mount_generation: u64,
    pub(crate) source_id: String,
    pub(crate) plugin_id: String,
    pub(crate) plugin_version: String,
    pub(crate) package_digest: String,
    pub(crate) install_dir: PathBuf,
    pub(crate) file_hashes: BTreeMap<String, String>,
    pub(crate) mounted_at_ms: u64,
    pub(crate) allowed_reveal_paths: Vec<PathBuf>,
}

#[derive(Debug, Default)]
pub struct WebUiSessionManager {
    next_generation: u64,
    sessions: HashMap<String, WebUiSession>,
}

impl WebUiSessionManager {
    pub fn new() -> Self {
        Self::default()
    }

    pub fn mount(
        state: &ExtensionRuntimeState,
        plugin_id: &str,
        surface_id_opt: Option<&str>,
    ) -> CommandResult<WebUiMountDto> {
        if state.is_safe_mode() {
            return Err(CommandError::new(
                "SAFE_MODE_ACTIVE",
                "WebUI plugins are disabled while BoomFlow is running in Safe Mode.",
                plugin_id.to_string(),
            ));
        }

        let record = lookup_enabled_plugin(state, plugin_id)?;

        let requested_surface = surface_id_opt
            .map(str::trim)
            .filter(|s| !s.is_empty());

        let surface = record
            .manifest
            .contributes
            .surfaces
            .iter()
            .find(|s| {
                s.renderer == SurfaceRenderer::Webui
                    && requested_surface.map_or(true, |target| s.id == target)
            })
            .ok_or_else(|| {
                CommandError::new(
                    "WEBUI_SURFACE_NOT_FOUND",
                    "Plugin does not declare a matching WebUI surface.",
                    format!(
                        "pluginId={} surfaceId={}",
                        plugin_id,
                        requested_surface.unwrap_or("<default>")
                    ),
                )
            })?
            .clone();

        // Load-time full directory SHA-256 verification before mounting.
        verify_plugin_integrity_before_load(&record)?;

        let raw_entry = surface.entry.as_deref().ok_or_else(|| {
            CommandError::new(
                "WEBUI_ENTRY_MISSING",
                "WebUI surface is missing an entry path.",
                format!("{}:{}", record.plugin_id, surface.id),
            )
        })?;
        let entry_path = validate_ui_asset_path(raw_entry).ok_or_else(|| {
            CommandError::new(
                "WEBUI_ENTRY_INVALID",
                "WebUI surface entry path must be a safe relative path under ui/.",
                raw_entry.to_string(),
            )
        })?;
        if !record.file_hashes.contains_key(&entry_path) {
            return Err(CommandError::new(
                "WEBUI_ENTRY_NOT_FOUND",
                "WebUI surface entry file does not exist in the verified plugin manifest.",
                entry_path,
            ));
        }

        let session_nonce = generate_csprng_hex(16); // 32 hex chars
        let channel_token = generate_csprng_hex(32); // 64 hex chars

        let mount_generation = {
            let mut mgr = state.webui.lock().map_err(|_| {
                CommandError::new("WEBUI_LOCK_POISONED", "WebUI session lock poisoned.", "")
            })?;
            mgr.next_generation = mgr.next_generation.saturating_add(1);
            let gen = mgr.next_generation;

            if mgr.sessions.len() >= MAX_WEBUI_SESSIONS {
                if let Some(oldest_nonce) = mgr
                    .sessions
                    .values()
                    .min_by_key(|s| (s.mounted_at_ms, s.mount_generation))
                    .map(|s| s.session_nonce.clone())
                {
                    mgr.sessions.remove(&oldest_nonce);
                    unregister_session_hotkeys(&oldest_nonce);
                }
            }

            mgr.sessions.insert(
                session_nonce.clone(),
                WebUiSession {
                    session_nonce: session_nonce.clone(),
                    channel_token: channel_token.clone(),
                    mount_generation: gen,
                    source_id: record.source_id.clone(),
                    plugin_id: record.plugin_id.clone(),
                    plugin_version: record.version.clone(),
                    package_digest: record.package_digest.clone(),
                    install_dir: PathBuf::from(&record.install_dir),
                    file_hashes: record.file_hashes.clone(),
                    mounted_at_ms: now_epoch_ms(),
                    allowed_reveal_paths: Vec::new(),
                },
            );
            gen
        };

        #[cfg(windows)]
        let entry_url = format!("http://bfplugin.localhost/{session_nonce}/{entry_path}");
        #[cfg(not(windows))]
        let entry_url = format!("bfplugin://{session_nonce}/{entry_path}");

        Ok(WebUiMountDto {
            session_nonce,
            channel_token,
            mount_generation,
            entry_url,
            plugin_id: record.plugin_id,
            plugin_version: record.version,
            surface_id: surface.id,
            entry_path,
            csp_header: WEBUI_HTML_CSP.to_string(),
        })
    }

    pub fn unmount(&mut self, session_nonce: &str) -> bool {
        let removed = self.sessions.remove(session_nonce.trim()).is_some();
        unregister_session_hotkeys(session_nonce);
        removed
    }

    pub fn revoke_plugin_sessions(&mut self, plugin_id: &str) -> usize {
        let before = self.sessions.len();
        self.sessions.retain(|_, s| s.plugin_id != plugin_id);
        unregister_plugin_hotkeys(plugin_id);
        before.saturating_sub(self.sessions.len())
    }

    pub fn revoke_all_sessions(&mut self) {
        self.sessions.clear();
        clear_all_plugin_hotkeys();
    }

    /// Records a canonical path explicitly saved by the user via `bf.dialog.saveFile`
    /// so `bf.host.revealInExplorer` can safely open it in Windows Explorer for this session.
    pub fn register_saved_path(&mut self, session_nonce: &str, path: PathBuf) {
        if let Some(sess) = self.sessions.get_mut(session_nonce.trim()) {
            if !sess.allowed_reveal_paths.iter().any(|p| p == &path) {
                if sess.allowed_reveal_paths.len() >= MAX_REVEAL_PATHS_PER_SESSION {
                    sess.allowed_reveal_paths.remove(0);
                }
                sess.allowed_reveal_paths.push(path);
            }
        }
    }

    #[cfg(test)]
    pub fn active_session_count(&self) -> usize {
        self.sessions.len()
    }

    /// Resolves and serves a verified `ui/` static asset for an active mounted session.
    /// Rejects unknown nonces, path traversal, assets outside `ui/`, unverified files,
    /// reparse points, and tampered hashes with HTTP `403`.
    pub fn serve_protocol_request(&self, uri_path: &str) -> ProtocolHttpResponse {
        let raw_no_query = uri_path.split(['?', '#']).next().unwrap_or("");
        // Reject raw encoded traversal/NUL/backslash probes before decoding.
        let lower_raw = raw_no_query.to_ascii_lowercase();
        if lower_raw.contains("%00")
            || lower_raw.contains("%2e")
            || lower_raw.contains("%5c")
            || lower_raw.contains("%2f")
            || lower_raw.contains('\\')
            || lower_raw.contains('\0')
        {
            return forbidden_response("Blocked unsafe asset path.");
        }

        let decoded = match urlencoding::decode(raw_no_query) {
            Ok(cow) => cow.into_owned(),
            Err(_) => return forbidden_response("Malformed percent-encoding in asset path."),
        };

        let trimmed = decoded.trim_start_matches('/');
        let Some((nonce, rel_raw)) = trimmed.split_once('/') else {
            return forbidden_response("Missing session nonce or asset path.");
        };

        if nonce.len() != 32 || !nonce.bytes().all(|b| b.is_ascii_hexdigit()) {
            return forbidden_response("Invalid session nonce.");
        }

        let Some(session) = self.sessions.get(nonce) else {
            return forbidden_response("Unknown or expired WebUI session.");
        };

        let Some(rel_asset_path) = validate_ui_asset_path(rel_raw) else {
            return forbidden_response("Asset path outside ui/ or contains traversal.");
        };

        // Strictly require asset to be in the session's verified file_hashes map.
        let Some(expected_sha256) = session.file_hashes.get(&rel_asset_path) else {
            return forbidden_response("Asset is not present in verified plugin file manifest.");
        };

        if !session.install_dir.is_dir() || is_reparse_point(&session.install_dir) {
            return forbidden_response("Plugin install directory is missing or unsafe.");
        }

        // Verify no intermediate directory or target file is a symlink / NTFS reparse point.
        let mut cursor = session.install_dir.clone();
        for seg in rel_asset_path.split('/') {
            cursor.push(seg);
            if is_reparse_point(&cursor) {
                return forbidden_response("Reparse point rejected while serving WebUI asset.");
            }
            if let Ok(meta) = fs::symlink_metadata(&cursor) {
                if meta.file_type().is_symlink() {
                    return forbidden_response("Symlink rejected while serving WebUI asset.");
                }
            } else {
                return forbidden_response("Verified WebUI asset is missing on disk.");
            }
        }

        let bytes = match fs::read(&cursor) {
            Ok(b) => b,
            Err(_) => return forbidden_response("Failed to read verified WebUI asset."),
        };

        // Recompute SHA-256 on every serve to defeat TOCTOU disk tampering.
        let actual_sha256 = hex::encode(Sha256::digest(&bytes));
        if !actual_sha256.eq_ignore_ascii_case(expected_sha256) {
            return forbidden_response("WebUI asset SHA-256 integrity mismatch (tampered).");
        }

        let (content_type, is_html) = detect_mime_type(&rel_asset_path);
        let mut headers = base_security_headers();
        // Required for ES Module fetches from opaque-origin `sandbox="allow-scripts"` iframes
        // (without credentials; `Origin: null` is never trusted for authentication).
        headers.push(("Access-Control-Allow-Origin".to_string(), "*".to_string()));
        if is_html {
            headers.push((
                "Content-Security-Policy".to_string(),
                WEBUI_HTML_CSP.to_string(),
            ));
        }

        ProtocolHttpResponse {
            status: 200,
            content_type: content_type.to_string(),
            headers,
            body: bytes,
        }
    }
}

/// Extracts the canonical `/<session_nonce>/<ui_asset_path>` request path from a Tauri/wry
/// custom-protocol URI across platforms:
/// - **Windows WebView2 / Android (after `wry` workaround revert)**: WebView2 requests
///   `http(s)://bfplugin.localhost/<nonce>/<asset>`, which `wry` rewrites via
///   `revert_uri_work_around` (`http(s)://bfplugin.` -> `bfplugin://`) into
///   `bfplugin://localhost/<nonce>/<asset>` (`host = "localhost"`, `path = "/<nonce>/<asset>"`).
/// - **Windows WebView2 (un-reverted direct URI)**: `http(s)://bfplugin.localhost/<nonce>/<asset>`
///   (`host = "bfplugin.localhost"`, `path = "/<nonce>/<asset>"`).
/// - **macOS WKWebView / Linux WebKitGTK**: `bfplugin://<nonce>/<asset>` where `<nonce>` is
///   parsed as the URI authority/host (`host = "<nonce>"`, `path = "/<asset>"`), or
///   `bfplugin://localhost/<nonce>/<asset>`.
pub fn extract_bfplugin_request_path(uri: &tauri::http::Uri) -> String {
    let path = uri.path();
    match uri.host().map(|h| h.trim_end_matches('.')) {
        Some(host)
            if !host.is_empty()
                && !host.eq_ignore_ascii_case("localhost")
                && !host.eq_ignore_ascii_case("bfplugin.localhost") =>
        {
            if path.starts_with('/') {
                format!("/{host}{path}")
            } else if path.is_empty() {
                format!("/{host}")
            } else {
                format!("/{host}/{path}")
            }
        }
        _ => path.to_string(),
    }
}

/// Pure state-backed HTTP handler for `bfplugin://` protocol requests.
pub fn handle_bfplugin_http_request(
    state: &ExtensionRuntimeState,
    req: tauri::http::Request<Vec<u8>>,
) -> tauri::http::Response<Vec<u8>> {
    let method = req.method().as_str();
    if method != "GET" && method != "HEAD" {
        return build_tauri_http_response(
            ProtocolHttpResponse {
                status: 405,
                content_type: "text/plain; charset=utf-8".to_string(),
                headers: base_security_headers(),
                body: b"Method Not Allowed".to_vec(),
            },
            method == "HEAD",
        );
    }

    if state.is_safe_mode() {
        return build_tauri_http_response(
            forbidden_response("WebUI protocol disabled in Safe Mode."),
            method == "HEAD",
        );
    }

    let combined_path = extract_bfplugin_request_path(req.uri());

    let proto_resp = match state.webui.lock() {
        Ok(mgr) => mgr.serve_protocol_request(&combined_path),
        Err(_) => forbidden_response("WebUI session manager unavailable."),
    };

    build_tauri_http_response(proto_resp, method == "HEAD")
}

/// Tauri custom URI scheme handler for `bfplugin://` (registered in `lib.rs`).
pub fn handle_tauri_bfplugin_request(
    app: &AppHandle,
    req: tauri::http::Request<Vec<u8>>,
) -> tauri::http::Response<Vec<u8>> {
    let state = app.state::<ExtensionRuntimeState>();
    handle_bfplugin_http_request(&state, req)
}

fn build_tauri_http_response(
    proto: ProtocolHttpResponse,
    head_only: bool,
) -> tauri::http::Response<Vec<u8>> {
    let mut builder = tauri::http::Response::builder()
        .status(proto.status)
        .header("Content-Type", proto.content_type);
    for (k, v) in proto.headers {
        builder = builder.header(k, v);
    }
    let body = if head_only { Vec::new() } else { proto.body };
    builder.body(body).unwrap_or_else(|_| {
        tauri::http::Response::builder()
            .status(500)
            .body(b"Internal protocol response error".to_vec())
            .expect("fallback response must build")
    })
}

/// Per-plugin bounded ring buffer store for WebUI and runtime diagnostic logs.
#[derive(Debug, Default)]
pub struct PluginLogStore {
    by_plugin: HashMap<String, VecDeque<PluginLogEntryDto>>,
}

impl PluginLogStore {
    pub fn new() -> Self {
        Self::default()
    }

    pub fn append(
        &mut self,
        plugin_id: &str,
        level: &str,
        source: &str,
        message: &str,
    ) -> PluginLogEntryDto {
        let normalized_level = match level.trim().to_ascii_lowercase().as_str() {
            "debug" => "debug",
            "warn" | "warning" => "warn",
            "error" => "error",
            _ => "info",
        }
        .to_string();

        let clean_source = sanitize_log_text(
            if source.trim().is_empty() {
                "webui"
            } else {
                source.trim()
            },
            64,
        );
        let clean_msg = sanitize_log_text(message, MAX_LOG_MESSAGE_BYTES);

        let entry = PluginLogEntryDto {
            timestamp_ms: now_epoch_ms(),
            level: normalized_level,
            plugin_id: plugin_id.to_string(),
            source: clean_source,
            message: clean_msg,
        };

        let queue = self.by_plugin.entry(plugin_id.to_string()).or_default();
        while queue.len() >= MAX_LOGS_PER_PLUGIN {
            queue.pop_front();
        }
        queue.push_back(entry.clone());
        entry
    }

    pub fn get_logs(&self, plugin_id: Option<&str>) -> Vec<PluginLogEntryDto> {
        if let Some(pid) = plugin_id.map(str::trim).filter(|s| !s.is_empty()) {
            return self
                .by_plugin
                .get(pid)
                .map(|q| q.iter().cloned().collect())
                .unwrap_or_default();
        }
        let mut all: Vec<PluginLogEntryDto> = self
            .by_plugin
            .values()
            .flat_map(|q| q.iter().cloned())
            .collect();
        all.sort_by_key(|e| e.timestamp_ms);
        if all.len() > MAX_LOGS_PER_PLUGIN {
            let excess = all.len() - MAX_LOGS_PER_PLUGIN;
            all.drain(..excess);
        }
        all
    }
}

/// Authenticates a WebUI session (`sessionNonce`, constant-time `channelToken`, exact
/// `mountGeneration`, Safe Mode, live `Enabled` status, and unchanged package digest).
pub(crate) fn authenticate_webui_session(
    state: &ExtensionRuntimeState,
    session_nonce: &str,
    channel_token: &str,
    mount_generation: u64,
    context_detail: &str,
) -> CommandResult<(WebUiSession, InstalledPluginRecord)> {
    if state.is_safe_mode() {
        return Err(CommandError::new(
            "SAFE_MODE_ACTIVE",
            "WebUI RPC calls are blocked while BoomFlow is running in Safe Mode.",
            context_detail.to_string(),
        ));
    }

    let session = {
        let mgr = state.webui.lock().map_err(|_| {
            CommandError::new("WEBUI_LOCK_POISONED", "WebUI session lock poisoned.", "")
        })?;
        let Some(sess) = mgr.sessions.get(session_nonce.trim()) else {
            return Err(CommandError::new(
                "WEBUI_SESSION_INVALID",
                "WebUI session nonce is unknown or has been unmounted.",
                "",
            ));
        };
        if !constant_time_eq(channel_token.trim(), &sess.channel_token) {
            return Err(CommandError::new(
                "WEBUI_TOKEN_INVALID",
                "WebUI channel token verification failed.",
                "",
            ));
        }
        if mount_generation != sess.mount_generation {
            return Err(CommandError::new(
                "WEBUI_GENERATION_MISMATCH",
                "Stale WebUI mount generation rejected.",
                format!(
                    "provided={} active={}",
                    mount_generation, sess.mount_generation
                ),
            ));
        }
        sess.clone()
    };

    let record = match lookup_enabled_plugin(state, &session.plugin_id) {
        Ok(rec)
            if rec.package_digest == session.package_digest
                && rec.version == session.plugin_version =>
        {
            rec
        }
        Ok(_) => {
            if let Ok(mut mgr) = state.webui.lock() {
                mgr.revoke_plugin_sessions(&session.plugin_id);
            }
            return Err(CommandError::new(
                "WEBUI_SESSION_STALE",
                "Plugin package changed since WebUI mount; session invalidated.",
                session.plugin_id,
            ));
        }
        Err(err) => {
            if let Ok(mut mgr) = state.webui.lock() {
                mgr.revoke_plugin_sessions(&session.plugin_id);
            }
            return Err(err);
        }
    };

    Ok((session, record))
}

/// Strictly allowlisted RPC dispatcher for isolated WebUI iframes.
/// NEVER forwards raw Tauri commands and re-authenticates every call against the live session
/// and live plugin registry state.
pub fn handle_webui_rpc(
    state: &ExtensionRuntimeState,
    req: &WebUiRpcPayload,
) -> CommandResult<Value> {
    let (session, record) = authenticate_webui_session(
        state,
        &req.session_nonce,
        &req.channel_token,
        req.mount_generation,
        &req.method,
    )?;

    let params = &req.params;

    // 3. Dispatch ONLY explicitly allowlisted `bf.*` RPC methods.
    match req.method.trim() {
        "bf.host.info" => Ok(json!({
            "pluginId": record.plugin_id,
            "pluginVersion": record.version,
            "capabilities": state.host_capabilities(),
            "hostVersion": env!("CARGO_PKG_VERSION"),
        })),

        "bf.log" => {
            let level = params
                .get("level")
                .and_then(Value::as_str)
                .unwrap_or("info");
            let source = params
                .get("source")
                .and_then(Value::as_str)
                .unwrap_or("webui");
            let message_owned = match params.get("message") {
                Some(Value::String(s)) => s.clone(),
                Some(other) if !other.is_null() => other.to_string(),
                _ => String::new(),
            };
            let entry = {
                let mut logs = state.logs.lock().map_err(|_| {
                    CommandError::new("PLUGIN_LOGS_LOCKED", "Plugin log store lock poisoned.", "")
                })?;
                logs.append(&session.plugin_id, level, source, &message_owned)
            };
            serde_json::to_value(entry).map_err(|err| {
                CommandError::new(
                    "WEBUI_RPC_SERIALIZE_FAILED",
                    "Failed to serialize log entry.",
                    err.to_string(),
                )
            })
        }

        "bf.storage.get" => {
            let paths = state.storage_paths()?;
            let key = require_param_str(params, "key")?;
            let val = storage_get(&paths, &session.source_id, &session.plugin_id, key)?;
            Ok(json!({
                "key": key,
                "found": val.is_some(),
                "value": val.unwrap_or(Value::Null),
            }))
        }

        "bf.storage.set" => {
            let paths = state.storage_paths()?;
            let key = require_param_str(params, "key")?;
            let value = params.get("value").cloned().unwrap_or(Value::Null);
            let usage = storage_set(&paths, &session.source_id, &session.plugin_id, key, value)?;
            serde_json::to_value(usage).map_err(|err| {
                CommandError::new(
                    "WEBUI_RPC_SERIALIZE_FAILED",
                    "Failed to serialize storage usage.",
                    err.to_string(),
                )
            })
        }

        "bf.storage.delete" => {
            let paths = state.storage_paths()?;
            let key = require_param_str(params, "key")?;
            let deleted = storage_delete(&paths, &session.source_id, &session.plugin_id, key)?;
            Ok(json!({
                "key": key,
                "deleted": deleted,
            }))
        }

        "bf.storage.list" => {
            let paths = state.storage_paths()?;
            let prefix = params.get("prefix").and_then(Value::as_str);
            let keys = storage_list(&paths, &session.source_id, &session.plugin_id, prefix)?;
            Ok(json!({ "keys": keys }))
        }

        "bf.storage.usage" => {
            let paths = state.storage_paths()?;
            let usage = storage_usage(&paths, &session.source_id, &session.plugin_id)?;
            serde_json::to_value(usage).map_err(|err| {
                CommandError::new(
                    "WEBUI_RPC_SERIALIZE_FAILED",
                    "Failed to serialize storage usage.",
                    err.to_string(),
                )
            })
        }

        "bf.ir.getBoard" => {
            if !record.manifest.permissions.is_granted("allegro.read") {
                return Err(CommandError::new(
                    "PLUGIN_PERMISSION_DENIED",
                    "Plugin requires 'allegro.read' permission to read Board IR.",
                    record.plugin_id,
                ));
            }
            let projections = extract_string_vec(params, "projections");
            let target_pipe = params.get("targetPipeName").and_then(Value::as_str);
            let ir_override = params.get("irOverride");
            let snap = collect_board_ir(state, target_pipe, &projections, ir_override)?;
            Ok(json!({
                "snapshotId": snap.snapshot_id,
                "sessionId": snap.session_id,
                "designIdentity": snap.design_identity,
                "documentEpoch": snap.document_epoch,
                "designRevision": snap.design_revision,
                "revisionSource": snap.revision_source,
                "host": snap.host,
                "ir": snap.raw,
            }))
        }

        "bf.ir.getSchematic" => {
            if !record.manifest.permissions.is_granted("capture.read") {
                return Err(CommandError::new(
                    "PLUGIN_PERMISSION_DENIED",
                    "Plugin requires 'capture.read' permission to read Schematic IR.",
                    record.plugin_id,
                ));
            }
            let projections = extract_string_vec(params, "projections");
            let target_pipe = params.get("targetPipeName").and_then(Value::as_str);
            let ir_override = params.get("irOverride");
            let snap = collect_schematic_ir(state, target_pipe, &projections, ir_override)?;
            Ok(json!({
                "snapshotId": snap.snapshot_id,
                "sessionId": snap.session_id,
                "designIdentity": snap.design_identity,
                "documentEpoch": snap.document_epoch,
                "designRevision": snap.design_revision,
                "revisionSource": snap.revision_source,
                "host": snap.host,
                "ir": snap.raw,
            }))
        }

        "bf.command.plan" => {
            if let Some(target_pid) = params.get("pluginId").and_then(Value::as_str) {
                if !target_pid.trim().is_empty() && target_pid.trim() != session.plugin_id {
                    return Err(CommandError::new(
                        "WEBUI_CROSS_PLUGIN_FORBIDDEN",
                        "WebUI plugin cannot plan commands belonging to another plugin.",
                        format!(
                            "sessionPlugin={} requestedPlugin={}",
                            session.plugin_id, target_pid
                        ),
                    ));
                }
            }
            let command_id = require_param_str(params, "commandId")?.to_string();
            let args = params.get("args").cloned().unwrap_or_else(|| json!({}));
            let ir_override = params.get("irOverride").cloned();
            let target_pipe_name = params
                .get("targetPipeName")
                .and_then(Value::as_str)
                .map(String::from);

            let plan_req = PlanCommandRequest {
                plugin_id: session.plugin_id.clone(),
                command_id,
                args,
                ir_override,
                target_pipe_name,
            };
            let plan = plan_command_with_principal(state, &plan_req, "webui-iframe")?;
            serde_json::to_value(plan).map_err(|err| {
                CommandError::new(
                    "WEBUI_RPC_SERIALIZE_FAILED",
                    "Failed to serialize plugin plan.",
                    err.to_string(),
                )
            })
        }

        "bf.command.invoke" => {
            if let Some(target_pid) = params.get("pluginId").and_then(Value::as_str) {
                if !target_pid.trim().is_empty() && target_pid.trim() != session.plugin_id {
                    return Err(CommandError::new(
                        "WEBUI_CROSS_PLUGIN_FORBIDDEN",
                        "WebUI plugin cannot invoke commands belonging to another plugin.",
                        format!(
                            "sessionPlugin={} requestedPlugin={}",
                            session.plugin_id, target_pid
                        ),
                    ));
                }
            }
            let command_id = require_param_str(params, "commandId")?.to_string();
            let args = params.get("args").cloned().unwrap_or_else(|| json!({}));
            let operation_id = params
                .get("operationId")
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(String::from);
            let expected_design = params
                .get("expectedDesign")
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(String::from);
            let document_epoch = params.get("documentEpoch").and_then(Value::as_u64);
            let target_pipe_name = params
                .get("targetPipeName")
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(String::from);

            let invoke_req = PluginInvokePayload {
                plugin_id: session.plugin_id.clone(),
                command_id,
                args,
                operation_id,
                expected_design,
                document_epoch,
                target_pipe_name,
            };
            let invoke_res = invoke_plugin_command(state, &invoke_req)?;
            serde_json::to_value(invoke_res).map_err(|err| {
                CommandError::new(
                    "WEBUI_RPC_SERIALIZE_FAILED",
                    "Failed to serialize plugin command invocation result.",
                    err.to_string(),
                )
            })
        }

        "bf.command.getPlan" => {
            let plan_id = require_param_str(params, "planId")?;
            let plan = get_frozen_plan_for_plugin(state, &session.plugin_id, plan_id)?;
            serde_json::to_value(plan).map_err(|err| {
                CommandError::new(
                    "WEBUI_RPC_SERIALIZE_FAILED",
                    "Failed to serialize frozen plugin plan.",
                    err.to_string(),
                )
            })
        }

        "bf.command.requestApply" => Err(CommandError::new(
            "WEBUI_HOST_CONFIRMATION_REQUIRED",
            "Managed plans must be confirmed via BoomFlow's host UI PlanPreviewDialog (cannot bypass host confirmation).",
            session.plugin_id,
        )),

        "bf.command.cancel" => {
            let target_id = params
                .get("operationId")
                .and_then(Value::as_str)
                .or_else(|| params.get("requestId").and_then(Value::as_str));
            cancel_inflight_command(state, &session.plugin_id, target_id)
        }

        "bf.view.highlight" => {
            let host = params
                .get("host")
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .unwrap_or_else(|| {
                    if record.manifest.permissions.is_granted("capture.read")
                        && !record.manifest.permissions.is_granted("allegro.read")
                    {
                        "capture"
                    } else {
                        "allegro"
                    }
                });
            let object_keys = extract_string_vec(params, "objectKeys");
            let color = params
                .get("color")
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(String::from);
            let zoom = params
                .get("zoom")
                .and_then(Value::as_bool)
                .unwrap_or(true);
            let target_pipe_name = params
                .get("targetPipeName")
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|s| !s.is_empty());

            let res = highlight_items_direct(
                state,
                &session.plugin_id,
                host,
                object_keys,
                color,
                zoom,
                target_pipe_name,
            )?;
            serde_json::to_value(res).map_err(|err| {
                CommandError::new(
                    "WEBUI_RPC_SERIALIZE_FAILED",
                    "Failed to serialize highlight result.",
                    err.to_string(),
                )
            })
        }

        "bf.eda.getSessions" => {
            let paths = state.storage_paths()?;
            let host_filter = params
                .get("host")
                .and_then(Value::as_str)
                .map(|s| s.trim().to_ascii_lowercase())
                .filter(|s| !s.is_empty());
            let sessions = crate::bridge_pipe::discover_all_v2_sessions(&paths.discovery_dir);
            let mut allegro_ready = false;
            let mut capture_ready = false;
            let mut list = Vec::new();
            for s in sessions {
                let host = if s.bridge == "boomflow-capture-bridge" {
                    capture_ready = true;
                    "capture"
                } else if s.bridge == "boomflow-allegro-bridge" {
                    allegro_ready = true;
                    "allegro"
                } else {
                    "unknown"
                };
                if let Some(ref want) = host_filter {
                    if host != want {
                        continue;
                    }
                }
                list.push(json!({
                    "host": host,
                    "bridge": s.bridge,
                    "instanceId": s.instance_id,
                    "pipeName": s.pipe_name,
                    "pid": s.pid,
                    "designName": s.design_name,
                    "protocolVersion": s.protocol_version,
                    "capabilities": s.capabilities,
                }));
            }
            Ok(json!({
                "allegroReady": allegro_ready,
                "captureReady": capture_ready,
                "sessions": list,
            }))
        }

        "bf.fs.readText" => {
            let paths = state.storage_paths()?;
            let scope = params.get("scope").and_then(Value::as_str);
            let raw_path = require_param_str(params, "path")?;
            let encoding = params
                .get("encoding")
                .and_then(Value::as_str)
                .unwrap_or("utf8");
            let design_hint = params
                .get("designDir")
                .and_then(Value::as_str)
                .map(PathBuf::from)
                .or_else(|| infer_active_design_dir(&paths, None));
            let res = scoped_read_file(
                &paths,
                &record,
                scope,
                raw_path,
                encoding,
                design_hint.as_deref(),
            )?;
            serde_json::to_value(res).map_err(|err| {
                CommandError::new(
                    "WEBUI_RPC_SERIALIZE_FAILED",
                    "Failed to serialize bf.fs.readText result.",
                    err.to_string(),
                )
            })
        }

        "bf.fs.writeText" => {
            let paths = state.storage_paths()?;
            let scope = params.get("scope").and_then(Value::as_str);
            let raw_path = require_param_str(params, "path")?;
            let content = params
                .get("content")
                .and_then(Value::as_str)
                .ok_or_else(|| {
                    CommandError::new(
                        "WEBUI_RPC_INVALID_PARAMS",
                        "Missing or invalid string parameter 'content'.",
                        "content",
                    )
                })?;
            let encoding = params
                .get("encoding")
                .and_then(Value::as_str)
                .unwrap_or("utf8");
            let design_hint = params
                .get("designDir")
                .and_then(Value::as_str)
                .map(PathBuf::from)
                .or_else(|| infer_active_design_dir(&paths, None));
            let res = scoped_write_file(
                &paths,
                &record,
                scope,
                raw_path,
                content,
                encoding,
                design_hint.as_deref(),
            )?;
            serde_json::to_value(res).map_err(|err| {
                CommandError::new(
                    "WEBUI_RPC_SERIALIZE_FAILED",
                    "Failed to serialize bf.fs.writeText result.",
                    err.to_string(),
                )
            })
        }

        "bf.fs.listDir" => {
            let paths = state.storage_paths()?;
            let scope = params.get("scope").and_then(Value::as_str);
            let raw_path = params
                .get("path")
                .and_then(Value::as_str)
                .unwrap_or("");
            let design_hint = params
                .get("designDir")
                .and_then(Value::as_str)
                .map(PathBuf::from)
                .or_else(|| infer_active_design_dir(&paths, None));
            let entries = scoped_list_dir(
                &paths,
                &record,
                scope,
                raw_path,
                design_hint.as_deref(),
            )?;
            Ok(json!({ "entries": entries }))
        }

        "bf.fs.stat" => {
            let paths = state.storage_paths()?;
            let scope = params.get("scope").and_then(Value::as_str);
            let raw_path = require_param_str(params, "path")?;
            let design_hint = params
                .get("designDir")
                .and_then(Value::as_str)
                .map(PathBuf::from)
                .or_else(|| infer_active_design_dir(&paths, None));
            let stat = scoped_stat(
                &paths,
                &record,
                scope,
                raw_path,
                design_hint.as_deref(),
            )?;
            serde_json::to_value(stat).map_err(|err| {
                CommandError::new(
                    "WEBUI_RPC_SERIALIZE_FAILED",
                    "Failed to serialize bf.fs.stat result.",
                    err.to_string(),
                )
            })
        }

        "bf.clipboard.readText" => {
            if !record.manifest.permissions.is_granted("clipboard") {
                return Err(CommandError::new(
                    "PLUGIN_PERMISSION_DENIED",
                    "Plugin requires 'clipboard' permission to read system clipboard.",
                    record.plugin_id,
                ));
            }
            let text = read_clipboard_text()?;
            Ok(json!({ "text": text }))
        }

        "bf.clipboard.writeText" => {
            if !record.manifest.permissions.is_granted("clipboard") {
                return Err(CommandError::new(
                    "PLUGIN_PERMISSION_DENIED",
                    "Plugin requires 'clipboard' permission to write system clipboard.",
                    record.plugin_id,
                ));
            }
            let text = params
                .get("text")
                .and_then(Value::as_str)
                .ok_or_else(|| {
                    CommandError::new(
                        "WEBUI_RPC_INVALID_PARAMS",
                        "Missing or invalid string parameter 'text'.",
                        "text",
                    )
                })?;
            let bytes = write_clipboard_text(text)?;
            Ok(json!({ "ok": true, "bytesWritten": bytes }))
        }

        "bf.host.openExternal" => {
            let raw_url = require_param_str(params, "url")?;
            let validated_url = validate_external_https_url(raw_url)?;
            #[cfg(not(test))]
            {
                #[cfg(windows)]
                {
                    use std::process::Command;
                    Command::new("rundll32.exe")
                        .args(["url.dll,FileProtocolHandler", &validated_url])
                        .spawn()
                        .map_err(|err| {
                            CommandError::new(
                                "OPEN_EXTERNAL_FAILED",
                                "Failed to open external HTTPS URL in system browser.",
                                err.to_string(),
                            )
                        })?;
                }
            }
            Ok(json!({ "opened": true, "url": validated_url }))
        }

        "bf.host.revealInExplorer" => {
            let paths = state.storage_paths()?;
            let raw_path = require_param_str(params, "path")?;
            let design_hint = params
                .get("designDir")
                .and_then(Value::as_str)
                .map(PathBuf::from)
                .or_else(|| infer_active_design_dir(&paths, None));
            let target = verify_reveal_path_allowed(
                &paths,
                &record,
                raw_path,
                &session.allowed_reveal_paths,
                design_hint.as_deref(),
            )?;
            #[cfg(not(test))]
            {
                super::fs_proxy::reveal_path_in_explorer(&target)?;
            }
            let display_path = target.to_string_lossy().replace('\\', "/");
            let clean = display_path
                .strip_prefix("//?/")
                .unwrap_or(&display_path)
                .to_string();
            Ok(json!({ "revealed": true, "path": clean }))
        }

        "bf.pick.start" => {
            if !record.manifest.permissions.is_granted("allegro.read") {
                return Err(CommandError::new(
                    "PLUGIN_PERMISSION_DENIED",
                    "Plugin requires 'allegro.read' permission to start Allegro canvas picking.",
                    record.plugin_id,
                ));
            }
            let mode = params
                .get("mode")
                .and_then(Value::as_str)
                .unwrap_or("symbol")
                .to_string();
            let prompt = params
                .get("prompt")
                .and_then(Value::as_str)
                .map(String::from);
            let target_pipe_name = params
                .get("targetPipeName")
                .and_then(Value::as_str)
                .map(String::from);
            let res = start_pick(
                state,
                &PickStartRequest {
                    plugin_id: session.plugin_id.clone(),
                    mode,
                    prompt,
                    target_pipe_name,
                },
            )?;
            serde_json::to_value(res).map_err(|err| {
                CommandError::new(
                    "WEBUI_RPC_SERIALIZE_FAILED",
                    "Failed to serialize bf.pick.start result.",
                    err.to_string(),
                )
            })
        }

        "bf.pick.cancel" => {
            let pick_id = require_param_str(params, "pickId")?;
            let cancelled = cancel_pick_for_plugin(state, &session.plugin_id, pick_id)?;
            Ok(json!({ "cancelled": cancelled, "pickId": pick_id }))
        }

        "bf.hotkey.sync" => {
            let payload: PluginHotkeySyncPayload =
                serde_json::from_value(params.clone()).map_err(|err| {
                    CommandError::new(
                        "WEBUI_RPC_INVALID_PARAMS",
                        "Invalid parameters for bf.hotkey.sync.",
                        err.to_string(),
                    )
                })?;
            let app_opt = state.app_handle();
            let status = sync_session_hotkeys(
                app_opt.as_ref(),
                &session.session_nonce,
                &session.plugin_id,
                payload,
            )?;
            serde_json::to_value(status).map_err(|err| {
                CommandError::new(
                    "WEBUI_RPC_SERIALIZE_FAILED",
                    "Failed to serialize bf.hotkey.sync status.",
                    err.to_string(),
                )
            })
        }

        "bf.hotkey.clear" => {
            let app_opt = state.app_handle();
            let status = clear_session_hotkeys(app_opt.as_ref(), &session.session_nonce)?;
            serde_json::to_value(status).map_err(|err| {
                CommandError::new(
                    "WEBUI_RPC_SERIALIZE_FAILED",
                    "Failed to serialize bf.hotkey.clear status.",
                    err.to_string(),
                )
            })
        }

        "bf.hotkey.setPaused" => {
            let paused = params
                .get("paused")
                .and_then(Value::as_bool)
                .ok_or_else(|| {
                    CommandError::new(
                        "WEBUI_RPC_INVALID_PARAMS",
                        "Missing boolean parameter 'paused' for bf.hotkey.setPaused.",
                        "paused",
                    )
                })?;
            let app_opt = state.app_handle();
            let status = set_session_paused(app_opt.as_ref(), &session.session_nonce, paused)?;
            serde_json::to_value(status).map_err(|err| {
                CommandError::new(
                    "WEBUI_RPC_SERIALIZE_FAILED",
                    "Failed to serialize bf.hotkey.setPaused status.",
                    err.to_string(),
                )
            })
        }

        "bf.hotkey.status" => {
            let status = get_session_status(&session.session_nonce)?;
            serde_json::to_value(status).map_err(|err| {
                CommandError::new(
                    "WEBUI_RPC_SERIALIZE_FAILED",
                    "Failed to serialize bf.hotkey.status result.",
                    err.to_string(),
                )
            })
        }

        "bf.net.fetch" => {
            let net_req: NetProxyRequest =
                serde_json::from_value(params.clone()).map_err(|err| {
                    CommandError::new(
                        "WEBUI_RPC_INVALID_PARAMS",
                        "Invalid parameters for bf.net.fetch.",
                        err.to_string(),
                    )
                })?;
            let resp = proxied_fetch(&record, &net_req)?;
            serde_json::to_value(resp).map_err(|err| {
                CommandError::new(
                    "WEBUI_RPC_SERIALIZE_FAILED",
                    "Failed to serialize bf.net.fetch response.",
                    err.to_string(),
                )
            })
        }

        other => Err(CommandError::new(
            "WEBUI_RPC_METHOD_FORBIDDEN",
            "Requested WebUI RPC method is not in the allowlist.",
            other.to_string(),
        )),
    }
}

fn lookup_enabled_plugin(
    state: &ExtensionRuntimeState,
    plugin_id: &str,
) -> CommandResult<InstalledPluginRecord> {
    let reg = state.registry.lock().map_err(|_| {
        CommandError::new("PLUGIN_REGISTRY_LOCKED", "Plugin registry lock poisoned.", "")
    })?;
    let rec = reg.get_plugin(plugin_id).cloned().ok_or_else(|| {
        CommandError::new(
            "PLUGIN_NOT_FOUND",
            "Plugin is not installed.",
            plugin_id.to_string(),
        )
    })?;
    if rec.status == PluginInstallStatus::Revoked {
        return Err(CommandError::new(
            "PLUGIN_REVOKED",
            "Plugin has been revoked and cannot run.",
            rec.revocation_reason.unwrap_or_default(),
        ));
    }
    if rec.status != PluginInstallStatus::Enabled {
        return Err(CommandError::new(
            "PLUGIN_NOT_ENABLED",
            "Plugin is not enabled.",
            format!("id={} status={:?}", rec.plugin_id, rec.status),
        ));
    }
    Ok(rec)
}

fn require_param_str<'a>(params: &'a Value, field: &str) -> CommandResult<&'a str> {
    params
        .get(field)
        .and_then(Value::as_str)
        .filter(|s| !s.is_empty())
        .ok_or_else(|| {
            CommandError::new(
                "WEBUI_RPC_INVALID_PARAMS",
                format!("Missing or invalid string parameter '{field}'."),
                field.to_string(),
            )
        })
}

fn extract_string_vec(params: &Value, field: &str) -> Vec<String> {
    params
        .get(field)
        .and_then(Value::as_array)
        .map(|arr| {
            arr.iter()
                .filter_map(Value::as_str)
                .map(String::from)
                .collect()
        })
        .unwrap_or_default()
}

/// Validates and normalizes a relative WebUI asset path:
/// - Rejects backslashes, NUL, drive letters (`:`), leading `/`, empty segments, `.` and `..`.
/// - MUST start with `ui/` and contain at least one file segment after `ui/`.
pub fn validate_ui_asset_path(raw: &str) -> Option<String> {
    let trimmed = raw.trim();
    if trimmed.is_empty()
        || trimmed.starts_with('/')
        || trimmed.contains('\\')
        || trimmed.contains('\0')
        || trimmed.contains(':')
        || trimmed.bytes().any(|b| b < 0x20 || b == 0x7f)
    {
        return None;
    }
    let mut parts = Vec::new();
    for seg in trimmed.split('/') {
        if seg.is_empty() || seg == "." || seg == ".." {
            return None;
        }
        parts.push(seg);
    }
    if parts.len() < 2 || parts[0] != "ui" {
        return None;
    }
    Some(parts.join("/"))
}

fn detect_mime_type(rel_path: &str) -> (&'static str, bool) {
    let ext = Path::new(rel_path)
        .extension()
        .and_then(|e| e.to_str())
        .map(|e| e.to_ascii_lowercase());
    match ext.as_deref() {
        Some("html") | Some("htm") => ("text/html; charset=utf-8", true),
        Some("js") | Some("mjs") => ("text/javascript; charset=utf-8", false),
        Some("css") => ("text/css; charset=utf-8", false),
        Some("svg") => ("image/svg+xml", false),
        Some("png") => ("image/png", false),
        Some("jpg") | Some("jpeg") => ("image/jpeg", false),
        Some("webp") => ("image/webp", false),
        Some("json") => ("application/json; charset=utf-8", false),
        Some("woff2") => ("font/woff2", false),
        Some("wasm") => ("application/wasm", false),
        _ => ("application/octet-stream", false),
    }
}

fn base_security_headers() -> Vec<(String, String)> {
    vec![
        ("X-Content-Type-Options".to_string(), "nosniff".to_string()),
        ("Referrer-Policy".to_string(), "no-referrer".to_string()),
        (
            "Cross-Origin-Resource-Policy".to_string(),
            "cross-origin".to_string(),
        ),
        ("Cache-Control".to_string(), "no-store".to_string()),
    ]
}

fn forbidden_response(reason: &str) -> ProtocolHttpResponse {
    ProtocolHttpResponse {
        status: 403,
        content_type: "text/plain; charset=utf-8".to_string(),
        headers: base_security_headers(),
        body: reason.as_bytes().to_vec(),
    }
}

fn generate_csprng_hex(num_bytes: usize) -> String {
    let mut hasher = Sha256::new();
    for _ in 0..4 {
        hasher.update(uuid::Uuid::new_v4().as_bytes());
    }
    let digest = hasher.finalize();
    let hex_full = hex::encode(digest);
    hex_full.chars().take(num_bytes * 2).collect()
}

fn sanitize_log_text(raw: &str, max_bytes: usize) -> String {
    let mut cleaned = String::with_capacity(raw.len().min(max_bytes));
    for ch in raw.chars() {
        let mapped = match ch {
            '\r' | '\n' | '\t' => Some(' '),
            c if (c as u32) < 0x20 || (c as u32) == 0x7f => None,
            c => Some(c),
        };
        if let Some(c) = mapped {
            if cleaned.len() + c.len_utf8() > max_bytes {
                break;
            }
            cleaned.push(c);
        }
    }
    cleaned
}
