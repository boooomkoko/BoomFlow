//! Versioned IR Service (`ir_service`) — Immutable Board IR v1 & Schematic IR v1 snapshot
//! collection, response-file spill handling, structural validation, and bounded TTL caching.
//!
//! Design v6 §5.1:
//! - Cache entries are strictly keyed by `(sessionId, designIdentity, documentEpoch, projectionKey, scopeTag)`.
//! - Offline `ir_override` payloads are validated and wrapped with a fresh `snapshotId` without
//!   requiring a live Cadence bridge session (used by unit tests, fixtures, and dev tools).
//! - Live EDA exports invoke `bf_host_export_board_ir_v1` / `bf_host_export_schematic_ir_v1`
//!   over Drop-box + Named Pipe v2, transparently reading & cleaning up any `resp_<reqId>.json`
//!   response spill file strictly confined inside `paths.dropbox_dir`.

use std::{
    collections::{BTreeSet, HashMap},
    fs,
    path::{Path, PathBuf},
    time::{Duration, Instant},
};

use plugin_core::{
    validate_object_key, BoardIrSnapshot, DiagnosticSeverity, LengthUnit, SchematicIrSnapshot,
    IR_VERSION, MAX_DB_ACCURACY,
};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};

use crate::{
    bridge_pipe::{
        discover_all_v2_sessions, BridgeDiscoveryRecord, NamedPipeV2Client,
        DEFAULT_PIPE_CONNECT_TIMEOUT_MS,
    },
    error::{CommandError, CommandResult},
};

use super::{
    dropbox::{
        cancel_flag_path_for, cleanup_dropbox_request, generate_dropbox_handle,
        write_dropbox_request, DropBoxRequest,
    },
    journal::now_epoch_ms,
    paths::{is_reparse_point, PluginStoragePaths},
    ExtensionRuntimeState,
};

pub const IR_CACHE_MAX_ENTRIES: usize = 16;
pub const IR_CACHE_TTL: Duration = Duration::from_secs(5 * 60);
const MAX_SPILL_RESPONSE_BYTES: u64 = 64 * 1024 * 1024; // 64 MiB safety cap

#[derive(Debug, Clone, PartialEq, Eq, Hash)]
pub struct IrCacheKey {
    pub session_id: String,
    pub design_identity: String,
    pub document_epoch: u64,
    pub projection_key: String,
    pub scope_tag: String,
}

#[derive(Debug, Clone)]
pub struct CollectedIrSnapshot {
    pub snapshot_id: String,
    pub session_id: String,
    pub design_identity: String,
    pub document_epoch: u64,
    pub design_revision: u64,
    pub revision_source: String,
    pub host: String,
    pub target_pipe_name: Option<String>,
    pub raw: Value,
    pub read_set_digest: String,
}

#[derive(Debug, Clone)]
struct CachedIrEntry {
    snapshot: CollectedIrSnapshot,
    cached_at: Instant,
    last_accessed: Instant,
}

#[derive(Debug)]
pub struct IrService {
    entries: HashMap<IrCacheKey, CachedIrEntry>,
    max_entries: usize,
    ttl: Duration,
}

impl Default for IrService {
    fn default() -> Self {
        Self::new(IR_CACHE_MAX_ENTRIES, IR_CACHE_TTL)
    }
}

impl IrService {
    pub fn new(max_entries: usize, ttl: Duration) -> Self {
        Self {
            entries: HashMap::new(),
            max_entries: max_entries.max(1),
            ttl,
        }
    }

    pub fn prune_expired(&mut self) {
        let now = Instant::now();
        let ttl = self.ttl;
        self.entries
            .retain(|_, entry| now.saturating_duration_since(entry.cached_at) < ttl);
    }

    pub fn get(&mut self, key: &IrCacheKey) -> Option<CollectedIrSnapshot> {
        self.prune_expired();
        let entry = self.entries.get_mut(key)?;
        entry.last_accessed = Instant::now();
        Some(entry.snapshot.clone())
    }

    pub fn put(&mut self, key: IrCacheKey, snapshot: CollectedIrSnapshot) {
        self.prune_expired();
        let now = Instant::now();
        if !self.entries.contains_key(&key) && self.entries.len() >= self.max_entries {
            if let Some(evict_key) = self
                .entries
                .iter()
                .min_by_key(|(_, e)| e.last_accessed)
                .map(|(k, _)| k.clone())
            {
                self.entries.remove(&evict_key);
            }
        }
        self.entries.insert(
            key,
            CachedIrEntry {
                snapshot,
                cached_at: now,
                last_accessed: now,
            },
        );
    }

    pub fn invalidate_session(&mut self, session_id: &str) {
        self.entries.retain(|k, _| k.session_id != session_id);
    }

    #[allow(dead_code)]
    pub fn invalidate_design(&mut self, session_id: &str, design_identity: &str) {
        self.entries
            .retain(|k, _| !(k.session_id == session_id && k.design_identity == design_identity));
    }

    pub fn invalidate_all(&mut self) {
        self.entries.clear();
    }

    #[cfg(test)]
    pub fn len(&self) -> usize {
        self.entries.len()
    }
}

/// Canonical normalized projection key (`"*"` when empty).
pub fn canonical_projection_key(projections: &[String]) -> String {
    if projections.is_empty() {
        return "*".to_string();
    }
    let set: BTreeSet<String> = projections
        .iter()
        .map(|p| p.trim().to_string())
        .filter(|p| !p.is_empty())
        .collect();
    if set.is_empty() {
        "*".to_string()
    } else {
        set.into_iter().collect::<Vec<_>>().join(",")
    }
}

/// Collects a validated Board IR v1 snapshot either from an offline `ir_override` or
/// from a live Allegro v2 Named Pipe bridge (`bf_host_export_board_ir_v1`).
pub fn collect_board_ir(
    state: &ExtensionRuntimeState,
    target_pipe_name: Option<&str>,
    projections: &[String],
    ir_override: Option<&Value>,
) -> CommandResult<CollectedIrSnapshot> {
    let proj_key = canonical_projection_key(projections);

    if let Some(raw_override) = ir_override {
        let snap = validate_and_wrap_ir(raw_override, "allegro", None, true)?;
        return Ok(snap);
    }

    let paths = state.storage_paths()?;
    let session = resolve_target_v2_session(&paths, "allegro", target_pipe_name)?;

    // Attempt cache lookup if we already have a fresh snapshot for this session & projection.
    // Note: live Allegro sessions can bump `designRevision` between writes, while explicit
    // `invalidate_session` runs after writes; we still verify exact `(sessionId, designIdentity,
    // documentEpoch, projectionKey, scopeTag)` after export and reuse when revision is unchanged.
    let args = if projections.is_empty() {
        json!({})
    } else {
        json!({ "projections": projections })
    };

    let envelope = invoke_host_dropbox_command(
        &paths,
        &session,
        "boomflow.host",
        "bf_host_export_board_ir_v1",
        args,
        None,
        30_000,
    )?;

    let raw_ir = unwrap_host_ok_data(&paths, &envelope, "IR_EXPORT_FAILED")?;
    let snap = validate_and_wrap_ir(&raw_ir, "allegro", Some(session.pipe_name.clone()), false)?;

    let cache_key = IrCacheKey {
        session_id: snap.session_id.clone(),
        design_identity: snap.design_identity.clone(),
        document_epoch: snap.document_epoch,
        projection_key: proj_key,
        scope_tag: "board".to_string(),
    };
    if let Ok(mut ir_cache) = state.ir.lock() {
        if let Some(existing) = ir_cache.get(&cache_key) {
            if existing.design_revision == snap.design_revision
                && existing.read_set_digest == snap.read_set_digest
            {
                return Ok(existing);
            }
        }
        ir_cache.put(cache_key, snap.clone());
    }

    Ok(snap)
}

/// Collects a validated Schematic IR v1 snapshot either from an offline `ir_override` or
/// from a live OrCAD Capture v2 Named Pipe bridge (`bf_host_export_schematic_ir_v1`).
pub fn collect_schematic_ir(
    state: &ExtensionRuntimeState,
    target_pipe_name: Option<&str>,
    projections: &[String],
    ir_override: Option<&Value>,
) -> CommandResult<CollectedIrSnapshot> {
    let proj_key = canonical_projection_key(projections);

    if let Some(raw_override) = ir_override {
        let snap = validate_and_wrap_ir(raw_override, "capture", None, true)?;
        return Ok(snap);
    }

    let paths = state.storage_paths()?;
    let session = resolve_target_v2_session(&paths, "capture", target_pipe_name)?;

    let args = if projections.is_empty() {
        json!({})
    } else {
        json!({ "projections": projections })
    };

    let envelope = invoke_host_dropbox_command(
        &paths,
        &session,
        "boomflow.host",
        "bf_host_export_schematic_ir_v1",
        args,
        None,
        30_000,
    )?;

    let raw_ir = unwrap_host_ok_data(&paths, &envelope, "IR_EXPORT_FAILED")?;
    let snap = validate_and_wrap_ir(&raw_ir, "capture", Some(session.pipe_name.clone()), false)?;

    let cache_key = IrCacheKey {
        session_id: snap.session_id.clone(),
        design_identity: snap.design_identity.clone(),
        document_epoch: snap.document_epoch,
        projection_key: proj_key,
        scope_tag: "schematic".to_string(),
    };
    if let Ok(mut ir_cache) = state.ir.lock() {
        if let Some(existing) = ir_cache.get(&cache_key) {
            if existing.design_revision == snap.design_revision
                && existing.read_set_digest == snap.read_set_digest
            {
                return Ok(existing);
            }
        }
        ir_cache.put(cache_key, snap.clone());
    }

    Ok(snap)
}

/// Wraps an optional standalone IR override (or empty standalone snapshot) for `standalone` commands.
pub fn collect_standalone_ir(ir_override: Option<&Value>) -> CommandResult<CollectedIrSnapshot> {
    let fallback = json!({
        "irVersion": IR_VERSION,
        "sessionId": "standalone",
        "designIdentity": "standalone",
        "documentEpoch": 1,
        "designRevision": 1,
        "revisionSource": "observed",
        "complete": true
    });
    let value = ir_override.unwrap_or(&fallback);
    validate_and_wrap_ir(value, "standalone", None, ir_override.is_some())
}

/// Resolves an active BoomFlow v2 Named Pipe bridge session for `host` (`"allegro"` or `"capture"`).
pub fn resolve_target_v2_session(
    paths: &PluginStoragePaths,
    host: &str,
    target_pipe_name: Option<&str>,
) -> CommandResult<BridgeDiscoveryRecord> {
    let sessions = discover_all_v2_sessions(&paths.discovery_dir);
    let expected_bridge = match host {
        "allegro" => "boomflow-allegro-bridge",
        "capture" => "boomflow-capture-bridge",
        other => {
            return Err(CommandError::new(
                "BRIDGE_HOST_UNSUPPORTED",
                "Unsupported EDA host for v2 bridge lookup.",
                other.to_string(),
            ));
        }
    };

    if let Some(explicit_pipe) = target_pipe_name.map(str::trim).filter(|s| !s.is_empty()) {
        sessions
            .into_iter()
            .find(|s| s.pipe_name == explicit_pipe)
            .ok_or_else(|| {
                CommandError::new(
                    "BRIDGE_V2_PIPE_NOT_FOUND",
                    "Target v2 Named Pipe bridge session was not found.",
                    explicit_pipe.to_string(),
                )
            })
    } else {
        sessions
            .into_iter()
            .find(|s| s.bridge == expected_bridge)
            .ok_or_else(|| {
                CommandError::new(
                    "BRIDGE_V2_REQUIRED",
                    "No BoomFlow v2 Named Pipe bridge session is running for this EDA host. Redeploy Cadence hooks and restart Allegro/Capture.",
                    host.to_string(),
                )
            })
    }
}

/// Configures the active EDA session's Drop-box directory via the `builtin` channel on the
/// already-open v2 Named Pipe connection before dispatching a `PLUGIN:` request handle.
pub fn bootstrap_session_dropbox(
    client: &mut NamedPipeV2Client,
    session: &BridgeDiscoveryRecord,
    dropbox_dir: &Path,
) -> CommandResult<()> {
    let raw = dropbox_dir.to_string_lossy();
    let trimmed = raw
        .strip_prefix(r"\\?\")
        .or_else(|| raw.strip_prefix("//?/"))
        .unwrap_or(&raw);
    let norm = trimmed.replace('\\', "/");
    let boot_req_id = format!("boot_{}", uuid::Uuid::new_v4().simple());
    if session.bridge == "boomflow-allegro-bridge" {
        let escaped = norm.replace('\\', "\\\\").replace('"', "\\\"");
        let cmd = format!(r#"boomflow_plugin_bootstrap_dropbox("{}")"#, escaped);
        let _ = client.send_builtin_command(&boot_req_id, &cmd, None, 5_000)?;
    } else if session.bridge == "boomflow-capture-bridge" {
        let _ = client.send_builtin_command(
            &boot_req_id,
            "pluginSetDropboxDir",
            Some(json!({ "dropboxDir": norm })),
            5_000,
        )?;
    }
    Ok(())
}

/// Sends a fixed internal `bf_host_*` command over Drop-box + Named Pipe v2, cleaning up
/// the Drop-box request file immediately after receiving the bridge reply.
pub fn invoke_host_dropbox_command(
    paths: &PluginStoragePaths,
    session: &BridgeDiscoveryRecord,
    plugin_id: &str,
    host_function: &str,
    args: Value,
    operation_id: Option<&str>,
    timeout_ms: u64,
) -> CommandResult<Value> {
    let op_id = operation_id
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(String::from)
        .unwrap_or_else(|| format!("hostop_{}", uuid::Uuid::new_v4().simple()));
    let request_id = format!("req_{}", uuid::Uuid::new_v4().simple());
    let handle = generate_dropbox_handle();
    let now = now_epoch_ms();
    let bounded_timeout = timeout_ms.clamp(500, 120_000);
    let deadline_ms = now.saturating_add(bounded_timeout);

    let dropbox_req = DropBoxRequest {
        protocol_version: 2,
        handle: handle.clone(),
        request_id: request_id.clone(),
        operation_id: op_id.clone(),
        session_id: session.instance_id.clone(),
        document_epoch: 1,
        expected_design: String::new(),
        plugin_id: plugin_id.to_string(),
        plugin_digest: String::new(),
        command_id: host_function.to_string(),
        function: host_function.to_string(),
        args,
        deadline_ms,
        cancel_flag_path: cancel_flag_path_for(&paths.dropbox_dir, &request_id)
            .to_string_lossy()
            .to_string(),
    };

    write_dropbox_request(&paths.dropbox_dir, &dropbox_req)?;

    let call_res = (|| -> CommandResult<Value> {
        let mut client =
            NamedPipeV2Client::connect(&session.pipe_name, DEFAULT_PIPE_CONNECT_TIMEOUT_MS)?;
        bootstrap_session_dropbox(&mut client, session, &paths.dropbox_dir)?;
        client.invoke_plugin_dropbox(&request_id, &handle, Some(&op_id), bounded_timeout)
    })();

    cleanup_dropbox_request(&paths.dropbox_dir, &handle, &request_id);
    call_res
}

/// Extracts the inner `{ ok, code, data, error }` JSON payload from a Named Pipe v2 bridge frame.
pub fn parse_bridge_result_envelope(raw_frame: &Value) -> CommandResult<Value> {
    if raw_frame.get("error").and_then(Value::as_str) == Some("TIMEOUT_UNKNOWN")
        || raw_frame
            .get("sessionBlocked")
            .and_then(Value::as_bool)
            .unwrap_or(false)
    {
        return Err(CommandError::new(
            "TIMEOUT_UNKNOWN",
            "EDA bridge timed out while executing a host operation; session state requires reconciliation.",
            raw_frame.to_string(),
        ));
    }

    if let Some(err_str) = raw_frame.get("error").and_then(Value::as_str) {
        let msg = raw_frame
            .get("message")
            .and_then(Value::as_str)
            .unwrap_or(err_str);
        return Err(CommandError::new("BRIDGE_HOST_ERROR", msg, err_str));
    }

    if let Some(status_str) = raw_frame.get("status").and_then(Value::as_str) {
        if status_str.to_ascii_uppercase().starts_with("ERROR") {
            let detail = raw_frame
                .get("result")
                .and_then(Value::as_str)
                .unwrap_or(status_str);
            return Err(CommandError::new(
                "BRIDGE_HOST_ERROR",
                "EDA host returned an error status.",
                detail.to_string(),
            ));
        }
    }

    let mut inner = match raw_frame.get("result") {
        Some(Value::String(s)) => parse_possibly_quoted_eda_json(s)?,
        Some(v) => v.clone(),
        None => raw_frame.clone(),
    };

    // Allegro SKILL's `boomflow_bridge_format_result` wraps SKILL strings in outer ASCII quotes
    // (`"{\"ok\":true,...}"`), so one JSON decode yields a `Value::String` containing the actual
    // `{ "ok": ..., "data": ... }` JSON object. Unwrap one additional string layer safely.
    if let Value::String(ref nested) = inner {
        let trimmed = nested.trim();
        if trimmed.starts_with('{') || trimmed.starts_with('[') {
            if let Ok(parsed_nested) = serde_json::from_str::<Value>(trimmed) {
                inner = parsed_nested;
            }
        }
    }

    Ok(inner)
}

fn parse_possibly_quoted_eda_json(raw: &str) -> CommandResult<Value> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return Ok(Value::Null);
    }
    if let Ok(val) = serde_json::from_str::<Value>(trimmed) {
        return Ok(val);
    }
    // Decode SKILL-quoted / octal-escaped / GBK strings using BoomFlow's standard Allegro decoder.
    let decoded_bytes = crate::bridge::decode_skill_result_bytes(&Value::String(trimmed.to_string()));
    if !decoded_bytes.is_empty() {
        if let Ok(val) = crate::util::parse_allegro_json_bytes::<Value>(&decoded_bytes) {
            return Ok(val);
        }
    }
    if let Ok(val) = crate::util::parse_allegro_json_bytes::<Value>(trimmed.as_bytes()) {
        return Ok(val);
    }
    Err(CommandError::new(
        "BRIDGE_RESULT_INVALID_JSON",
        "EDA host returned malformed JSON payload.",
        format!("raw={}", truncate_detail(trimmed, 240)),
    ))
}

/// Unwraps `{ ok: true, data: ... }` and transparently resolves any `responseFile` spill file
/// inside `paths.dropbox_dir`, deleting the spill file immediately after reading.
pub fn unwrap_host_ok_data(
    paths: &PluginStoragePaths,
    raw_frame: &Value,
    fallback_err_code: &str,
) -> CommandResult<Value> {
    let envelope = parse_bridge_result_envelope(raw_frame)?;

    if envelope.get("ok").and_then(Value::as_bool) == Some(false) {
        let code = envelope
            .get("error")
            .and_then(|e| e.get("code"))
            .and_then(Value::as_str)
            .or_else(|| envelope.get("code").and_then(Value::as_str))
            .unwrap_or(fallback_err_code);
        let msg = envelope
            .get("error")
            .and_then(|e| e.get("message"))
            .and_then(Value::as_str)
            .unwrap_or("EDA host operation returned an error.");
        return Err(CommandError::new(code, msg, envelope.to_string()));
    }

    let data = if envelope.get("data").is_some() {
        envelope.get("data").cloned().unwrap_or(Value::Null)
    } else {
        envelope
    };

    resolve_response_file_if_spilled(&paths.dropbox_dir, data)
}

/// If `data` contains `{ "responseFile": "<path>" }`, verifies that the file resides strictly
/// within `dropbox_dir` (non-reparse), reads and parses it as JSON, and deletes the temp spill file.
pub fn resolve_response_file_if_spilled(dropbox_dir: &Path, data: Value) -> CommandResult<Value> {
    let Some(resp_file) = data
        .as_object()
        .and_then(|obj| obj.get("responseFile"))
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
    else {
        return Ok(data);
    };

    let candidate = PathBuf::from(resp_file);
    if is_reparse_point(&candidate) {
        return Err(CommandError::new(
            "IR_SPILL_UNSAFE_PATH",
            "Refused to read responseFile because it is a symlink or reparse point.",
            resp_file.to_string(),
        ));
    }

    let canon_dropbox = fs::canonicalize(dropbox_dir).map_err(|err| {
        CommandError::new(
            "IR_SPILL_DIR_INVALID",
            "Failed to resolve dropbox directory for responseFile verification.",
            err.to_string(),
        )
    })?;
    let canon_file = fs::canonicalize(&candidate).map_err(|err| {
        CommandError::new(
            "IR_SPILL_READ_FAILED",
            "Response spill file does not exist or cannot be resolved.",
            format!("{}: {}", resp_file, err),
        )
    })?;

    if !canon_file.starts_with(&canon_dropbox) {
        return Err(CommandError::new(
            "IR_SPILL_OUTSIDE_DROPBOX",
            "Refused to read responseFile outside the plugin dropbox directory.",
            resp_file.to_string(),
        ));
    }

    let file_name = canon_file
        .file_name()
        .and_then(|n| n.to_str())
        .unwrap_or_default();
    if !file_name.starts_with("resp_") || !file_name.ends_with(".json") {
        return Err(CommandError::new(
            "IR_SPILL_INVALID_FILENAME",
            "Response spill filename does not match resp_*.json.",
            file_name.to_string(),
        ));
    }

    let read_res = (|| -> CommandResult<Value> {
        let meta = fs::metadata(&canon_file).map_err(|err| {
            CommandError::new(
                "IR_SPILL_READ_FAILED",
                "Failed to inspect response spill file metadata.",
                err.to_string(),
            )
        })?;
        if meta.len() > MAX_SPILL_RESPONSE_BYTES {
            return Err(CommandError::new(
                "IR_SPILL_TOO_LARGE",
                "Response spill file exceeded maximum allowed byte size.",
                format!("bytes={} max={}", meta.len(), MAX_SPILL_RESPONSE_BYTES),
            ));
        }
        let bytes = fs::read(&canon_file).map_err(|err| {
            CommandError::new(
                "IR_SPILL_READ_FAILED",
                "Failed to read spilled IR response file.",
                err.to_string(),
            )
        })?;
        serde_json::from_slice::<Value>(&bytes).map_err(|err| {
            CommandError::new(
                "IR_SPILL_INVALID_JSON",
                "Spilled response file contained invalid JSON.",
                err.to_string(),
            )
        })
    })();

    // Always clean up temp response spill file after reading.
    let _ = fs::remove_file(&canon_file);
    read_res
}

/// Validates an IR snapshot JSON object (supporting both strict `BoardIrSnapshot`/`SchematicIrSnapshot`,
/// live `bf_ir_applier.{il,tcl}` output, and offline plugin test fixtures) and wraps it with a
/// fresh `snapshotId` and canonical `readSetDigest`.
pub fn validate_and_wrap_ir(
    raw: &Value,
    host: &str,
    target_pipe_name: Option<String>,
    from_override: bool,
) -> CommandResult<CollectedIrSnapshot> {
    let Some(obj) = raw.as_object() else {
        return Err(CommandError::new(
            "IR_INVALID_STRUCTURE",
            "IR snapshot must be a JSON object.",
            "expected object",
        ));
    };

    // 1. Run strict `plugin-core` validator when the snapshot matches full struct shape.
    if host == "allegro" {
        if let Ok(typed) = serde_json::from_value::<BoardIrSnapshot>(raw.clone()) {
            let errors: Vec<String> = typed
                .validate()
                .into_iter()
                .filter(|d| d.severity == DiagnosticSeverity::Error)
                .map(|d| format!("[{}] {}", d.code, d.message))
                .collect();
            if !errors.is_empty() {
                return Err(CommandError::new(
                    "IR_VALIDATION_FAILED",
                    "Board IR snapshot failed structural validation.",
                    errors.join("; "),
                ));
            }
        }
    } else if host == "capture" {
        if let Ok(typed) = serde_json::from_value::<SchematicIrSnapshot>(raw.clone()) {
            let errors: Vec<String> = typed
                .validate()
                .into_iter()
                .filter(|d| d.severity == DiagnosticSeverity::Error)
                .map(|d| format!("[{}] {}", d.code, d.message))
                .collect();
            if !errors.is_empty() {
                return Err(CommandError::new(
                    "IR_VALIDATION_FAILED",
                    "Schematic IR snapshot failed structural validation.",
                    errors.join("; "),
                ));
            }
        }
    }

    // 2. Always enforce universal security & numerical invariants regardless of optional fields.
    validate_ir_object_invariants(obj, host)?;

    let mut wrapped = obj.clone();
    let snapshot_id = format!("snap_{}", uuid::Uuid::new_v4().simple());
    wrapped.insert("snapshotId".to_string(), Value::String(snapshot_id.clone()));

    let session_id = wrapped
        .get("sessionId")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(String::from)
        .unwrap_or_else(|| {
            if from_override {
                format!("offline-{host}")
            } else {
                format!("{host}-local")
            }
        });
    wrapped
        .entry("sessionId".to_string())
        .or_insert_with(|| Value::String(session_id.clone()));

    let design_identity = wrapped
        .get("designIdentity")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(String::from)
        .or_else(|| {
            wrapped
                .get("designMeta")
                .and_then(|m| {
                    m.get("boardName")
                        .or_else(|| m.get("name"))
                        .and_then(Value::as_str)
                })
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(String::from)
        })
        .or_else(|| {
            wrapped
                .get("projectMeta")
                .and_then(|m| {
                    m.get("projectName")
                        .or_else(|| m.get("dsnName"))
                        .and_then(Value::as_str)
                })
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(String::from)
        })
        .unwrap_or_else(|| format!("offline-{host}-design"));
    wrapped
        .entry("designIdentity".to_string())
        .or_insert_with(|| Value::String(design_identity.clone()));

    let document_epoch = wrapped
        .get("documentEpoch")
        .and_then(Value::as_u64)
        .filter(|&e| e > 0)
        .unwrap_or(1);
    wrapped
        .entry("documentEpoch".to_string())
        .or_insert_with(|| json!(document_epoch));

    let design_revision = wrapped
        .get("designRevision")
        .and_then(Value::as_u64)
        .filter(|&r| r > 0)
        .unwrap_or(1);
    wrapped
        .entry("designRevision".to_string())
        .or_insert_with(|| json!(design_revision));

    let revision_source = wrapped
        .get("revisionSource")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or("observed")
        .to_string();
    wrapped
        .entry("revisionSource".to_string())
        .or_insert_with(|| Value::String(revision_source.clone()));

    wrapped
        .entry("irVersion".to_string())
        .or_insert_with(|| json!(IR_VERSION));

    let wrapped_val = Value::Object(wrapped);
    // Digest is computed over the underlying design payload (excluding freshly generated snapshotId)
    // so identical design snapshots produce a stable `readSetDigest`.
    let read_set_digest = compute_ir_read_set_digest(raw);

    Ok(CollectedIrSnapshot {
        snapshot_id,
        session_id,
        design_identity,
        document_epoch,
        design_revision,
        revision_source,
        host: host.to_string(),
        target_pipe_name,
        raw: wrapped_val,
        read_set_digest,
    })
}

fn validate_ir_object_invariants(
    obj: &serde_json::Map<String, Value>,
    host: &str,
) -> CommandResult<()> {
    let mut errors = Vec::new();

    if let Some(ver) = obj.get("irVersion") {
        if ver.as_u64() != Some(IR_VERSION as u64) {
            errors.push(format!("Unsupported irVersion: expected {IR_VERSION}, got {ver}"));
        }
    }

    if host == "allegro" {
        if let Some(units_val) = obj.get("units").and_then(Value::as_str) {
            if let Err(err) = LengthUnit::from_str_loose(units_val) {
                errors.push(format!("Invalid units: {err}"));
            }
        }
        if let Some(acc) = obj.get("accuracy").and_then(Value::as_u64) {
            if acc > MAX_DB_ACCURACY as u64 {
                errors.push(format!(
                    "Board accuracy {acc} exceeds max supported {MAX_DB_ACCURACY}"
                ));
            }
        }
        if let Some(stackup) = obj.get("stackup").and_then(Value::as_array) {
            for (idx, layer) in stackup.iter().enumerate() {
                if let Some(thk) = layer.get("thicknessMm") {
                    if !thk.is_null() {
                        match thk.as_f64() {
                            Some(v) if v.is_finite() && v >= 0.0 => {}
                            _ => errors.push(format!(
                                "stackup[{idx}].thicknessMm must be null or a finite non-negative number"
                            )),
                        }
                    }
                }
            }
        }
    }

    // Validate all objectKeys anywhere inside known IR collections to guarantee ZERO raw dbids/pointers.
    for array_key in [
        "nets",
        "components",
        "vias",
        "tracks",
        "diffPairs",
        "pages",
        "parts",
        "selection",
    ] {
        if let Some(items) = obj.get(array_key).and_then(Value::as_array) {
            for (idx, item) in items.iter().enumerate() {
                match item {
                    Value::String(key) => {
                        if let Err(err) = validate_object_key(key) {
                            errors.push(format!("{array_key}[{idx}] invalid objectKey: {err}"));
                        }
                    }
                    Value::Object(map) => {
                        if let Some(key) = map.get("objectKey").and_then(Value::as_str) {
                            if let Err(err) = validate_object_key(key) {
                                errors.push(format!(
                                    "{array_key}[{idx}].objectKey invalid: {err}"
                                ));
                            }
                        }
                        if let Some(rt) = map.get("refdesText").and_then(Value::as_object) {
                            if let Some(key) = rt.get("objectKey").and_then(Value::as_str) {
                                if let Err(err) = validate_object_key(key) {
                                    errors.push(format!(
                                        "{array_key}[{idx}].refdesText.objectKey invalid: {err}"
                                    ));
                                }
                            }
                        }
                    }
                    _ => {}
                }
            }
        }
    }

    if !errors.is_empty() {
        return Err(CommandError::new(
            "IR_VALIDATION_FAILED",
            "IR snapshot failed structural and security validation.",
            errors.join("; "),
        ));
    }
    Ok(())
}

fn compute_ir_read_set_digest(raw: &Value) -> String {
    let mut normalized = raw.clone();
    if let Some(map) = normalized.as_object_mut() {
        map.remove("snapshotId");
    }
    let bytes = serde_json::to_vec(&normalized).unwrap_or_default();
    let mut hasher = Sha256::new();
    hasher.update(&bytes);
    hex::encode(hasher.finalize())
}

fn truncate_detail(s: &str, max_bytes: usize) -> &str {
    if s.len() <= max_bytes {
        return s;
    }
    let mut end = max_bytes;
    while end > 0 && !s.is_char_boundary(end) {
        end -= 1;
    }
    &s[..end]
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn ir_service_caches_and_invalidates_by_session_and_design() {
        let mut svc = IrService::new(2, Duration::from_secs(60));
        let k1 = IrCacheKey {
            session_id: "s1".to_string(),
            design_identity: "board_a.brd".to_string(),
            document_epoch: 1,
            projection_key: "components,nets".to_string(),
            scope_tag: "board".to_string(),
        };
        let k2 = IrCacheKey {
            session_id: "s1".to_string(),
            design_identity: "board_b.brd".to_string(),
            document_epoch: 1,
            projection_key: "*".to_string(),
            scope_tag: "board".to_string(),
        };
        let k3 = IrCacheKey {
            session_id: "s2".to_string(),
            design_identity: "sch_a.dsn".to_string(),
            document_epoch: 1,
            projection_key: "parts".to_string(),
            scope_tag: "schematic".to_string(),
        };

        let s1 = validate_and_wrap_ir(&json!({"irVersion": 1, "units": "mm"}), "allegro", None, true).unwrap();
        let s2 = validate_and_wrap_ir(&json!({"irVersion": 1, "units": "mil"}), "allegro", None, true).unwrap();
        let s3 = validate_and_wrap_ir(&json!({"irVersion": 1, "parts": []}), "capture", None, true).unwrap();

        svc.put(k1.clone(), s1);
        svc.put(k2.clone(), s2);
        assert_eq!(svc.len(), 2);
        // Touch k1 so k2 is LRU
        assert!(svc.get(&k1).is_some());
        svc.put(k3.clone(), s3);
        assert_eq!(svc.len(), 2);
        assert!(svc.get(&k1).is_some());
        assert!(svc.get(&k2).is_none());
        assert!(svc.get(&k3).is_some());

        svc.invalidate_design("s1", "board_a.brd");
        assert!(svc.get(&k1).is_none());
        assert!(svc.get(&k3).is_some());

        svc.invalidate_session("s2");
        assert_eq!(svc.len(), 0);
    }

    #[test]
    fn ir_validation_rejects_raw_dbid_and_resolves_response_spill_file() {
        let bad_ir = json!({
            "irVersion": 1,
            "units": "mm",
            "components": [
                { "objectKey": "dbid:12345", "refdes": "U1" }
            ]
        });
        let err = validate_and_wrap_ir(&bad_ir, "allegro", None, true).unwrap_err();
        assert_eq!(err.code, "IR_VALIDATION_FAILED");

        // Response spill read + cleanup
        let dir = std::env::temp_dir().join(format!(
            "bf_ir_spill_test_{}",
            uuid::Uuid::new_v4().simple()
        ));
        fs::create_dir_all(&dir).unwrap();
        let spill_path = dir.join("resp_req_abc123.json");
        fs::write(&spill_path, r#"{"irVersion":1,"units":"mm","nets":[]}"#).unwrap();

        let resolved = resolve_response_file_if_spilled(
            &dir,
            json!({ "responseFile": spill_path.to_string_lossy().to_string(), "byteLength": 36 }),
        )
        .unwrap();
        assert_eq!(resolved["units"], "mm");
        assert!(!spill_path.exists(), "spill file must be deleted after reading");

        // Outside-dropbox spill path must be rejected
        let outside = std::env::temp_dir().join(format!(
            "resp_outside_{}.json",
            uuid::Uuid::new_v4().simple()
        ));
        fs::write(&outside, r#"{"irVersion":1}"#).unwrap();
        let err_out = resolve_response_file_if_spilled(
            &dir,
            json!({ "responseFile": outside.to_string_lossy().to_string() }),
        )
        .unwrap_err();
        assert_eq!(err_out.code, "IR_SPILL_OUTSIDE_DROPBOX");

        let _ = fs::remove_file(&outside);
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn unwraps_double_quoted_allegro_skill_json_envelope_and_surfaces_inner_errors() {
        let dir = std::env::temp_dir().join(format!(
            "bf_skill_unwrap_test_{}",
            uuid::Uuid::new_v4().simple()
        ));
        let paths = PluginStoragePaths::from_root(dir.clone(), "custom", true, vec![]);
        paths.ensure_all_dirs().unwrap();

        // Exact wire shape produced by boomflow_bridge_format_result(bf_ok(...)) over Go Bridge
        let ok_frame = json!({
            "id": "req_1",
            "status": "OK",
            "result": "\"{\\\"ok\\\":true,\\\"data\\\":{\\\"designName\\\":\\\"RK3588S\\\",\\\"totalNets\\\":42,\\\"rows\\\":[{\\\"name\\\":\\\"GND\\\",\\\"pinCount\\\":12}]}}\""
        });
        let data = unwrap_host_ok_data(&paths, &ok_frame, "PLUGIN_EXEC_FAILED").unwrap();
        assert_eq!(data["designName"], "RK3588S");
        assert_eq!(data["totalNets"], 42);
        assert_eq!(data["rows"][0]["name"], "GND");

        let err_frame = json!({
            "id": "req_2",
            "status": "OK",
            "result": "\"{\\\"ok\\\":false,\\\"error\\\":{\\\"code\\\":\\\"NO_ACTIVE_DESIGN\\\",\\\"message\\\":\\\"No active board\\\"}}\""
        });
        let err = unwrap_host_ok_data(&paths, &err_frame, "PLUGIN_EXEC_FAILED").unwrap_err();
        assert_eq!(err.code, "NO_ACTIVE_DESIGN");
        assert_eq!(err.message, "No active board");

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn validates_real_spb172_allegro_and_capture_wire_shapes() {
        // Golden wire fixture captured from live Allegro SPB 17.2 (AIR surface + CONDUCTOR + mil accuracy 2)
        let allegro_live = json!({
            "irVersion": 1,
            "sessionId": "allegro-26536",
            "designIdentity": "d:/boards/rk3588_evb.brd",
            "documentEpoch": 3,
            "designRevision": 3,
            "revisionSource": "observed",
            "units": "mil",
            "accuracy": 2,
            "designMeta": {
                "name": "RK_EVB7_RK3588",
                "path": "D:/boards/rk3588_evb.brd",
                "units": "mil",
                "accuracy": 2,
                "extentsDb": { "minX": -15000.0, "minY": -15000.0, "maxX": 25000.0, "maxY": 15000.0 }
            },
            "stackup": [
                { "index": 0, "name": "", "layerType": "", "subclass": null, "material": "AIR", "thicknessMm": null, "negative": false },
                { "index": 1, "name": "", "layerType": "DIELECTRIC", "subclass": null, "material": "FR-4", "thicknessMm": 0.03048, "negative": false },
                { "index": 2, "name": "TOP", "layerType": "CONDUCTOR", "subclass": "ETCH/TOP", "material": "COPPER", "thicknessMm": 0.03048, "negative": false }
            ],
            "nets": [{ "objectKey": "net/GND", "name": "GND", "pinCount": 1671, "viaCount": 6810 }],
            "components": [{
                "objectKey": "comp/C1741",
                "refdes": "C1741",
                "footprint": "C0201",
                "xDb": 355.46,
                "yDb": 191.92,
                "rotation": 180.0,
                "mirrored": true,
                "layer": "BOTTOM",
                "locked": false,
                "refdesText": {
                    "objectKey": "comp/C1741/refdes",
                    "text": "C1741",
                    "xDb": 382.47,
                    "yDb": 188.59,
                    "rotation": 0.0,
                    "mirrored": false,
                    "layer": "REF DES/SILKSCREEN_BOTTOM",
                    "locked": false,
                    "textBlock": "2",
                    "justify": "LEFT"
                }
            }],
            "vias": [{
                "objectKey": "via/GND/0",
                "net": "GND",
                "xDb": 100.0,
                "yDb": 200.0,
                "startLayer": "TOP",
                "endLayer": "BOTTOM",
                "padstack": "VIA8D16"
            }],
            "tracks": [{
                "kind": "line",
                "x1Db": 102.36,
                "y1Db": -179.13,
                "x2Db": 102.36,
                "y2Db": -179.12,
                "cxDb": null,
                "cyDb": null,
                "sweepDeg": null,
                "widthDb": 10.0,
                "net": "VDD_DDR_S0",
                "layer": "ETCH/TOP"
            }],
            "diffPairs": [{
                "objectKey": "diffpair/DDR_CLK0",
                "name": "DDR_CLK0",
                "posNet": "DDR_CLK0_P",
                "negNet": "DDR_CLK0_N"
            }],
            "selection": [],
            "supportedFields": ["designMeta", "stackup", "nets", "components", "vias", "tracks", "diffPairs", "selection"],
            "complete": true
        });
        let allegro_snap = validate_and_wrap_ir(&allegro_live, "allegro", None, false).unwrap();
        assert_eq!(allegro_snap.host, "allegro");
        assert_eq!(allegro_snap.design_identity, "d:/boards/rk3588_evb.brd");

        // Golden wire fixture captured from live OrCAD Capture (sanitized pageKeys without `//`)
        let capture_live = json!({
            "irVersion": 1,
            "host": "capture",
            "sessionId": "capture-6208",
            "designIdentity": "e:/myproject/test.dsn",
            "documentEpoch": 2,
            "designRevision": 2,
            "revisionSource": "observed",
            "projectMeta": {
                "dsnPath": "E:\\MYPROJECT\\TEST.DSN",
                "dsnName": "TEST.DSN",
                "rootSchematic": "SCHEMATIC1",
                "preferOccurrence": false
            },
            "dsn": {
                "path": "E:\\MYPROJECT\\TEST.DSN",
                "name": "TEST.DSN",
                "rootSchematic": "SCHEMATIC1"
            },
            "rootSchematic": "SCHEMATIC1",
            "pages": [
                {
                    "objectKey": "page/root/SCHEMATIC1_Connector",
                    "pageName": "SCHEMATIC1/Connector",
                    "schematicName": "SCHEMATIC1",
                    "rawPageName": "Connector",
                    "hierPath": "",
                    "schOccId": "0",
                    "isReusedSchematic": false
                }
            ],
            "parts": [
                {
                    "objectKey": "part/occ/427",
                    "objectId": "49997",
                    "occId": "427",
                    "schOccId": "0",
                    "occCount": 1,
                    "refdes": "U1704",
                    "value": "RS0102YH8",
                    "footprint": "SOT23-8"
                }
            ],
            "selection": [],
            "supportedFields": ["projectMeta", "dsn", "rootSchematic", "pages", "parts", "selection"],
            "complete": true
        });
        let capture_snap = validate_and_wrap_ir(&capture_live, "capture", None, false).unwrap();
        assert_eq!(capture_snap.host, "capture");

        // Regression guard: empty segment `page//SCHEMATIC1/Connector` must always be rejected
        let mut bad_capture = capture_live.clone();
        bad_capture["pages"][0]["objectKey"] = json!("page//SCHEMATIC1/Connector");
        let err = validate_and_wrap_ir(&bad_capture, "capture", None, false).unwrap_err();
        assert_eq!(err.code, "IR_VALIDATION_FAILED");
    }
}
