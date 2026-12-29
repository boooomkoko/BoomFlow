use std::{
    io::{BufRead, BufReader, Write},
    net::{Ipv4Addr, SocketAddr, SocketAddrV4, TcpStream},
    path::PathBuf,
    sync::{
        atomic::{AtomicU64, AtomicUsize, Ordering},
        LazyLock, Mutex,
    },
    time::{Duration, Instant, SystemTime, UNIX_EPOCH},
};

use rayon::prelude::*;

use hmac::{Hmac, Mac};
use regex::Regex;
use serde_json::{json, Map, Value};
use sha2::Sha256;
use tauri::{AppHandle, Emitter, Manager};

use crate::{
    error::{CommandError, CommandResult},
    models::{
        AllegroBridgeSession, BridgeCommandResult, BridgeStatus, CaptureBridgeStatus,
        CaptureDesignSession, SettingsState,
    },
    settings, system,
};

type HmacSha256 = Hmac<Sha256>;

const BRIDGE_HMAC_KEY: &str = "boomflow-bridge-hmac-v1-9f3a7c2e8d1b";
const ALLEGRO_BRIDGE_SIGNATURE: &str = "boomflow-allegro-bridge";
const CAPTURE_BRIDGE_SIGNATURE: &str = "boomflow-capture-bridge";
const CAPTURE_BRIDGE_PORT: u16 = 8330;
const BRIDGE_PROBE_TIMEOUT_MS: u64 = 250;
const ALLEGRO_BRIDGE_SCAN_TIMEOUT_MS: u64 = 180;
const BRIDGE_PROBE_CACHE_TTL: Duration = Duration::from_millis(600);
const ALLEGRO_SESSION_CACHE_TTL: Duration = Duration::from_millis(700);
const CAPTURE_DESIGN_QUERY_TIMEOUT_MS: u64 = 900;
const CAPTURE_DESIGN_CACHE_TTL: Duration = Duration::from_millis(1200);
const CAPTURE_RECENT_ACTIVITY_GRACE: Duration = Duration::from_secs(2);
const MAX_CHALLENGE_LINE_BYTES: usize = 16 * 1024;
const MAX_RESPONSE_LINE_BYTES: usize = 64 * 1024 * 1024;

/// Reads a single `\n`-terminated UTF-8 line from a TCP stream with strict memory and wall-clock
/// deadline bounds so malformed, binary, or slow-drip foreign services on local ports can never
/// OOM or stall bridge discovery. Preserves partial bytes in `buf` across `WouldBlock`/`TimedOut`
/// polls for lossless streaming.
pub(crate) fn read_bounded_line_into(
    reader: &mut BufReader<TcpStream>,
    buf: &mut Vec<u8>,
    max_bytes: usize,
    deadline: Option<Instant>,
) -> std::io::Result<Option<String>> {
    loop {
        if let Some(dl) = deadline {
            let now = Instant::now();
            if now >= dl {
                return Err(std::io::Error::new(
                    std::io::ErrorKind::TimedOut,
                    "bridge read deadline exceeded",
                ));
            }
            let remaining = dl
                .saturating_duration_since(now)
                .max(Duration::from_millis(1));
            let _ = reader.get_ref().set_read_timeout(Some(remaining));
        }

        let available = match reader.fill_buf() {
            Ok(bytes) => bytes,
            Err(err) if err.kind() == std::io::ErrorKind::Interrupted => continue,
            Err(err) => return Err(err),
        };

        if available.is_empty() {
            if buf.is_empty() {
                return Ok(None);
            }
            let taken = std::mem::take(buf);
            return String::from_utf8(taken)
                .map(Some)
                .map_err(|err| std::io::Error::new(std::io::ErrorKind::InvalidData, err));
        }

        if let Some(pos) = available.iter().position(|&b| b == b'\n') {
            let take = pos + 1;
            if buf.len().saturating_add(take) > max_bytes {
                buf.clear();
                reader.consume(take);
                return Err(std::io::Error::new(
                    std::io::ErrorKind::InvalidData,
                    format!("bridge line exceeded {} bytes", max_bytes),
                ));
            }
            buf.extend_from_slice(&available[..take]);
            reader.consume(take);
            let taken = std::mem::take(buf);
            return String::from_utf8(taken)
                .map(Some)
                .map_err(|err| std::io::Error::new(std::io::ErrorKind::InvalidData, err));
        }

        let take = available.len();
        if buf.len().saturating_add(take) > max_bytes {
            buf.clear();
            return Err(std::io::Error::new(
                std::io::ErrorKind::InvalidData,
                format!("bridge line exceeded {} bytes", max_bytes),
            ));
        }
        buf.extend_from_slice(available);
        reader.consume(take);
    }
}

#[derive(Debug, Clone)]
#[allow(dead_code)]
pub struct BridgeProbe {
    pub ready: bool,
    pub reason: String,
    pub mode: String,
    pub detail: String,
    pub busy: bool,
    pub runtime_id: String,
    pub node_pid: Option<u32>,
}

#[derive(Debug, Clone)]
pub struct AllegroRuntimeProbe {
    pub port: u16,
    pub runtime_id: String,
    pub busy: bool,
    pub node_pid: Option<u32>,
}

#[derive(Debug, Default)]
struct BridgeProbeCache {
    value: Option<BridgeProbe>,
    expires_at: Option<Instant>,
}

#[derive(Debug, Default)]
struct AllegroSessionCache {
    value: Option<Vec<AllegroBridgeSession>>,
    expires_at: Option<Instant>,
}

#[derive(Debug, Default)]
struct CaptureDesignCache {
    value: Option<Vec<CaptureDesignSession>>,
    expires_at: Option<Instant>,
}

static CAPTURE_BRIDGE_PROBE_CACHE: LazyLock<Mutex<BridgeProbeCache>> =
    LazyLock::new(|| Mutex::new(BridgeProbeCache::default()));
static ALLEGRO_SESSION_CACHE: LazyLock<Mutex<AllegroSessionCache>> =
    LazyLock::new(|| Mutex::new(AllegroSessionCache::default()));
static ALLEGRO_SESSION_SCAN_LOCK: LazyLock<Mutex<()>> = LazyLock::new(|| Mutex::new(()));
static CAPTURE_DESIGN_CACHE: LazyLock<Mutex<CaptureDesignCache>> =
    LazyLock::new(|| Mutex::new(CaptureDesignCache::default()));
static ALLEGRO_SELECTED_PORT: LazyLock<Mutex<Option<u16>>> = LazyLock::new(|| Mutex::new(None));
static CAPTURE_SELECTED_DESIGN: LazyLock<Mutex<Option<String>>> =
    LazyLock::new(|| Mutex::new(None));
static CAPTURE_ACTIVE_COMMANDS: AtomicUsize = AtomicUsize::new(0);
static BRIDGE_REQUEST_SEQ: AtomicU64 = AtomicU64::new(1);
static CAPTURE_LAST_COMMAND_ACTIVITY: LazyLock<Mutex<Option<Instant>>> =
    LazyLock::new(|| Mutex::new(None));

struct CaptureCommandActivity;

impl CaptureCommandActivity {
    fn begin() -> Self {
        CAPTURE_ACTIVE_COMMANDS.fetch_add(1, Ordering::SeqCst);
        mark_capture_command_activity();
        Self
    }
}

impl Drop for CaptureCommandActivity {
    fn drop(&mut self) {
        CAPTURE_ACTIVE_COMMANDS.fetch_sub(1, Ordering::SeqCst);
        mark_capture_command_activity();
    }
}

fn mark_capture_command_activity() {
    if let Ok(mut guard) = CAPTURE_LAST_COMMAND_ACTIVITY.lock() {
        *guard = Some(Instant::now());
    }
}

fn is_capture_command_active() -> bool {
    if CAPTURE_ACTIVE_COMMANDS.load(Ordering::SeqCst) > 0 {
        return true;
    }

    CAPTURE_LAST_COMMAND_ACTIVITY
        .lock()
        .ok()
        .and_then(|guard| *guard)
        .map(|last_activity| last_activity.elapsed() < CAPTURE_RECENT_ACTIVITY_GRACE)
        .unwrap_or(false)
}

fn strip_extended_path_prefix(path: &std::path::Path) -> std::path::PathBuf {
    let s = path.to_string_lossy();
    if let Some(rest) = s.strip_prefix("\\\\?\\") {
        std::path::PathBuf::from(rest)
    } else {
        path.to_path_buf()
    }
}

pub fn get_boomflow_root(app: &AppHandle) -> CommandResult<std::path::PathBuf> {
    if let Some(portable_root) = crate::portable::portable_root() {
        if portable_root.join("Cadence").is_dir() {
            return Ok(portable_root);
        }
    }

    if cfg!(debug_assertions) {
        return Ok(std::path::PathBuf::from(env!("CARGO_MANIFEST_DIR"))
            .join("..")
            .join(".."));
    }

    let resource_dir = app.path().resource_dir().map_err(|error| {
        CommandError::new(
            "RESOURCE_DIR_UNAVAILABLE",
            "Application resource directory is unavailable.",
            error.to_string(),
        )
    })?;
    Ok(strip_extended_path_prefix(&resource_dir))
}

pub fn get_boomflow_runtime_root(app: &AppHandle) -> CommandResult<std::path::PathBuf> {
    let install_root = get_boomflow_root(app)?;
    Ok(crate::cadence_runtime::resolve_active_runtime_root(&install_root))
}

pub fn get_boomflow_main_path(app: &AppHandle) -> CommandResult<String> {
    Ok(get_boomflow_root(app)?
        .join("Cadence")
        .join("allegro")
        .join("boomflow_bridge.il")
        .to_string_lossy()
        .to_string())
}

pub fn get_boomflow_capture_bridge_path(app: &AppHandle) -> CommandResult<String> {
    Ok(get_boomflow_root(app)?
        .join("Cadence")
        .join("capture")
        .join("capture_bridge.tcl")
        .to_string_lossy()
        .to_string())
}

pub fn get_boomflow_bridge_server_path(app: &AppHandle) -> CommandResult<String> {
    Ok(get_boomflow_runtime_root(app)?
        .join("Cadence")
        .join("boomflow_bridge_server.exe")
        .to_string_lossy()
        .to_string())
}

fn get_boomflow_tool_path(app: &AppHandle, tool: &str) -> CommandResult<PathBuf> {
    Ok(get_boomflow_runtime_root(app)?
        .join("Cadence")
        .join("allegro")
        .join("tools")
        .join(format!("{tool}.il")))
}

fn build_tool_load_expression(tool_name: &str, load_path: &str, guard_fn: &str) -> String {
    let tool_lit = to_skill_literal(tool_name);
    format!(
        "if(getd('boomflow_ensure_tool_by_name) boomflow_ensure_tool_by_name({tool_lit} '{guard_fn}) if(getd('boomflow_ensure_tool_loaded) boomflow_ensure_tool_loaded({load_path} '{guard_fn}) unless(getd('{guard_fn}) boomflow_load_skill_file({load_path}))))"
    )
}

fn create_bridge_request_id() -> String {
    let now = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis();
    let seq = BRIDGE_REQUEST_SEQ.fetch_add(1, Ordering::Relaxed);
    format!("{}-{}-{}", now, std::process::id(), seq)
}

pub fn compute_hmac_for_challenge(challenge: &str) -> CommandResult<String> {
    compute_bridge_hmac(challenge)
}

pub fn peek_preferred_allegro_port() -> Option<u16> {
    if let Ok(guard) = ALLEGRO_SELECTED_PORT.lock() {
        if let Some(port) = *guard {
            return Some(port);
        }
    }
    if let Ok(guard) = ALLEGRO_SESSION_CACHE.lock() {
        if let Some(sessions) = guard.value.as_ref() {
            if let Some(first) = sessions.first() {
                return Some(first.port);
            }
        }
    }
    None
}

pub fn invalidate_allegro_session_cache() {
    if let Ok(mut guard) = ALLEGRO_SESSION_CACHE.lock() {
        guard.expires_at = None;
    }
}

pub fn invalidate_capture_design_cache() {
    if let Ok(mut guard) = CAPTURE_DESIGN_CACHE.lock() {
        guard.expires_at = None;
    }
}

pub fn invalidate_capture_probe_cache() {
    if let Ok(mut guard) = CAPTURE_BRIDGE_PROBE_CACHE.lock() {
        guard.value = None;
        guard.expires_at = None;
    }
}

pub fn is_capture_busy() -> bool {
    is_capture_command_active()
}

pub fn probe_allegro_sessions_with_runtime() -> Vec<AllegroRuntimeProbe> {
    let mut results: Vec<AllegroRuntimeProbe> = allegro_candidate_ports()
        .par_iter()
        .filter_map(|&port| {
            let request_id = create_bridge_request_id();
            let response = send_json_line_request(
                port,
                json!({
                    "id": request_id,
                    "command": "ping",
                    "timeout": ALLEGRO_BRIDGE_SCAN_TIMEOUT_MS
                }),
                ALLEGRO_BRIDGE_SCAN_TIMEOUT_MS,
            )
            .ok()?;
            if response.get("id").and_then(Value::as_str) != Some(request_id.as_str())
                || response.get("error").is_some()
            {
                return None;
            }
            let result = response.get("result")?;
            if extract_bridge_signature(result) != ALLEGRO_BRIDGE_SIGNATURE {
                return None;
            }
            let runtime_id = result
                .get("runtimeId")
                .and_then(Value::as_str)
                .map(str::trim)
                .unwrap_or_default()
                .to_string();
            let busy = result.get("busy").and_then(Value::as_bool).unwrap_or(false);
            let node_pid = result
                .get("nodePid")
                .or_else(|| result.get("pid"))
                .and_then(Value::as_u64)
                .and_then(|v| u32::try_from(v).ok());
            Some(AllegroRuntimeProbe {
                port,
                runtime_id,
                busy,
                node_pid,
            })
        })
        .collect();
    results.sort_by_key(|item| item.port);
    results
}

pub fn probe_capture_bridge_fresh() -> BridgeProbe {
    let probe = probe_bridge(CAPTURE_BRIDGE_PORT, CAPTURE_BRIDGE_SIGNATURE);
    store_probe(&CAPTURE_BRIDGE_PROBE_CACHE, probe)
}

pub fn send_capture_reload(restart: bool) -> CommandResult<Value> {
    capture_bridge_raw_command("reload", json!({ "restart": restart }), 4_000)
}

fn compute_bridge_hmac(challenge: &str) -> CommandResult<String> {
    let mut mac = HmacSha256::new_from_slice(BRIDGE_HMAC_KEY.as_bytes()).map_err(|error| {
        CommandError::new(
            "BRIDGE_HMAC_INIT_FAILED",
            "Failed to initialize bridge HMAC.",
            error.to_string(),
        )
    })?;
    mac.update(challenge.as_bytes());
    Ok(hex::encode(mac.finalize().into_bytes()))
}

fn localhost_socket(port: u16) -> SocketAddr {
    SocketAddr::V4(SocketAddrV4::new(Ipv4Addr::LOCALHOST, port))
}

fn allegro_candidate_ports() -> Vec<u16> {
    (8331..=8345).collect()
}

fn send_json_line_request(
    port: u16,
    request_payload: Value,
    timeout_ms: u64,
) -> CommandResult<Value> {
    let timeout = Duration::from_millis(timeout_ms.max(200));
    let deadline = Instant::now() + timeout;
    let socket = localhost_socket(port);
    let mut stream = TcpStream::connect_timeout(&socket, timeout).map_err(|error| {
        CommandError::new(
            "BRIDGE_CONNECTION_ERROR",
            "Failed to connect to bridge.",
            format!("127.0.0.1:{}: {}", port, error),
        )
    })?;
    stream.set_read_timeout(Some(timeout)).map_err(|error| {
        CommandError::new(
            "BRIDGE_TIMEOUT",
            "Failed to configure bridge socket timeout.",
            error.to_string(),
        )
    })?;
    stream.set_write_timeout(Some(timeout)).map_err(|error| {
        CommandError::new(
            "BRIDGE_TIMEOUT",
            "Failed to configure bridge socket timeout.",
            error.to_string(),
        )
    })?;

    let mut reader = BufReader::new(stream.try_clone().map_err(|error| {
        CommandError::new(
            "BRIDGE_CONNECTION_ERROR",
            "Failed to open bridge stream.",
            error.to_string(),
        )
    })?);

    let mut line_buf = Vec::new();
    let challenge_line = read_bounded_line_into(
        &mut reader,
        &mut line_buf,
        MAX_CHALLENGE_LINE_BYTES,
        Some(deadline),
    )
    .map_err(|error| {
        if error.kind() == std::io::ErrorKind::InvalidData {
            CommandError::new(
                "BRIDGE_PROTOCOL_MISMATCH",
                "Invalid bridge challenge frame.",
                error.to_string(),
            )
        } else {
            CommandError::new(
                "BRIDGE_TIMEOUT",
                "Bridge challenge read timed out.",
                error.to_string(),
            )
        }
    })?
    .ok_or_else(|| {
        CommandError::new(
            "BRIDGE_DISCONNECTED",
            "Bridge disconnected unexpectedly.",
            format!("127.0.0.1:{}", port),
        )
    })?;

    let challenge_payload: Value =
        serde_json::from_str(challenge_line.trim()).map_err(|error| {
            CommandError::new(
                "BRIDGE_PARSE_ERROR",
                "Failed to parse bridge challenge.",
                error.to_string(),
            )
        })?;
    let challenge = challenge_payload
        .get("challenge")
        .and_then(Value::as_str)
        .ok_or_else(|| {
            CommandError::new(
                "BRIDGE_PROTOCOL_MISMATCH",
                "Bridge did not return a challenge.",
                challenge_line.trim().to_string(),
            )
        })?;

    let mut payload_object = match request_payload {
        Value::Object(map) => map,
        _ => Map::new(),
    };
    payload_object.insert(
        "hmac".to_string(),
        Value::String(compute_bridge_hmac(challenge)?),
    );
    let payload = serde_json::to_string(&Value::Object(payload_object)).map_err(|error| {
        CommandError::new(
            "BRIDGE_SERIALIZE_ERROR",
            "Failed to serialize bridge request.",
            error.to_string(),
        )
    })?;
    let write_remaining = deadline
        .saturating_duration_since(Instant::now())
        .max(Duration::from_millis(1));
    let _ = stream.set_write_timeout(Some(write_remaining));
    stream
        .write_all(format!("{payload}\n").as_bytes())
        .map_err(|error| {
            CommandError::new(
                "BRIDGE_CONNECTION_ERROR",
                "Failed to write bridge request.",
                error.to_string(),
            )
        })?;
    stream.flush().map_err(|error| {
        CommandError::new(
            "BRIDGE_CONNECTION_ERROR",
            "Failed to flush bridge request.",
            error.to_string(),
        )
    })?;

    line_buf.clear();
    let response_line = read_bounded_line_into(
        &mut reader,
        &mut line_buf,
        MAX_RESPONSE_LINE_BYTES,
        Some(deadline),
    )
    .map_err(|error| {
        if error.kind() == std::io::ErrorKind::InvalidData {
            CommandError::new(
                "BRIDGE_PROTOCOL_MISMATCH",
                "Invalid bridge response frame.",
                error.to_string(),
            )
        } else {
            CommandError::new(
                "BRIDGE_TIMEOUT",
                "Bridge response timed out.",
                error.to_string(),
            )
        }
    })?
    .ok_or_else(|| {
        CommandError::new(
            "BRIDGE_DISCONNECTED",
            "Bridge disconnected unexpectedly.",
            format!("127.0.0.1:{}", port),
        )
    })?;

    serde_json::from_str(response_line.trim()).map_err(|error| {
        CommandError::new(
            "BRIDGE_PARSE_ERROR",
            "Failed to parse bridge response.",
            error.to_string(),
        )
    })
}

fn extract_bridge_signature(result: &Value) -> String {
    match result {
        Value::Object(map) => map
            .get("bridge")
            .and_then(Value::as_str)
            .or_else(|| map.get("signature").and_then(Value::as_str))
            .unwrap_or_default()
            .trim()
            .to_lowercase(),
        Value::String(value) => value.trim().to_lowercase(),
        _ => String::new(),
    }
}

fn extract_allegro_session(result: &Value, port: u16) -> Option<AllegroBridgeSession> {
    let Value::Object(map) = result else {
        return None;
    };
    if extract_bridge_signature(result) != ALLEGRO_BRIDGE_SIGNATURE {
        return None;
    }
    let instance_id = map
        .get("instanceId")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|value| !value.is_empty())
        .map(ToOwned::to_owned)
        .unwrap_or_else(|| format!("port-{}", port));
    let node_pid = map
        .get("nodePid")
        .or_else(|| map.get("pid"))
        .and_then(Value::as_u64)
        .and_then(|value| u32::try_from(value).ok());
    let design_name = map
        .get("designName")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|value| !value.is_empty())
        .map(ToOwned::to_owned);
    Some(AllegroBridgeSession {
        port,
        instance_id,
        node_pid,
        design_name,
    })
}

fn get_cached_allegro_sessions() -> Option<Vec<AllegroBridgeSession>> {
    let guard = ALLEGRO_SESSION_CACHE
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner());
    if guard
        .expires_at
        .map(|value| value > Instant::now())
        .unwrap_or(false)
    {
        return guard.value.clone();
    }
    None
}

fn store_allegro_sessions(sessions: Vec<AllegroBridgeSession>) -> Vec<AllegroBridgeSession> {
    let mut guard = ALLEGRO_SESSION_CACHE
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner());
    guard.value = Some(sessions.clone());
    guard.expires_at = Some(Instant::now() + ALLEGRO_SESSION_CACHE_TTL);
    sessions
}

fn invalidate_allegro_sessions_cache() {
    let mut guard = ALLEGRO_SESSION_CACHE
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner());
    guard.value = None;
    guard.expires_at = None;
}

fn scan_allegro_bridge_sessions() -> Vec<AllegroBridgeSession> {
    if let Some(cached) = get_cached_allegro_sessions() {
        return cached;
    }

    let _scan_guard = ALLEGRO_SESSION_SCAN_LOCK
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner());
    if let Some(cached) = get_cached_allegro_sessions() {
        return cached;
    }

    let mut sessions: Vec<AllegroBridgeSession> = allegro_candidate_ports()
        .par_iter()
        .filter_map(|&port| {
            let request_id = create_bridge_request_id();
            let response = send_json_line_request(
                port,
                json!({
                  "id": request_id,
                  "command": "ping",
                  "timeout": ALLEGRO_BRIDGE_SCAN_TIMEOUT_MS
                }),
                ALLEGRO_BRIDGE_SCAN_TIMEOUT_MS,
            )
            .ok()?;
            if response.get("id").and_then(Value::as_str) != Some(request_id.as_str()) {
                return None;
            }
            if response.get("error").is_some() {
                return None;
            }
            response
                .get("result")
                .and_then(|result| extract_allegro_session(result, port))
        })
        .collect();

    sessions.sort_by_key(|session| session.port);
    store_allegro_sessions(sessions)
}

fn current_selected_allegro_port() -> Option<u16> {
    ALLEGRO_SELECTED_PORT.lock().ok().and_then(|guard| *guard)
}

fn store_selected_allegro_port(port: Option<u16>) {
    let mut changed = false;
    if let Ok(mut guard) = ALLEGRO_SELECTED_PORT.lock() {
        if *guard != port {
            *guard = port;
            changed = true;
        }
    }
    if changed {
        invalidate_allegro_sessions_cache();
    }
}

fn resolve_selected_allegro_port(sessions: &[AllegroBridgeSession]) -> Option<u16> {
    let current = current_selected_allegro_port();
    if let Some(port) = current {
        if sessions.iter().any(|session| session.port == port) {
            return Some(port);
        }
    }
    if sessions.len() == 1 {
        let port = sessions[0].port;
        store_selected_allegro_port(Some(port));
        return Some(port);
    }
    store_selected_allegro_port(None);
    None
}

fn current_selected_capture_design() -> Option<String> {
    CAPTURE_SELECTED_DESIGN
        .lock()
        .ok()
        .and_then(|guard| guard.clone())
}

fn apply_selected_capture_design_to_params(params: Value) -> Value {
    let Some(selected_design) = current_selected_capture_design() else {
        return params;
    };
    if selected_design.trim().is_empty() {
        return params;
    }

    let mut object = match params {
        Value::Object(map) => map,
        _ => Map::new(),
    };
    let has_design_path = object
        .get("designPath")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|value| !value.is_empty())
        .is_some();
    if !has_design_path {
        object.insert("designPath".to_string(), Value::String(selected_design));
    }
    Value::Object(object)
}

fn store_selected_capture_design(path: Option<String>) {
    if let Ok(mut guard) = CAPTURE_SELECTED_DESIGN.lock() {
        *guard = path;
    }
}

fn resolve_selected_capture_design(designs: &[CaptureDesignSession]) -> Option<String> {
    // If user explicitly selected a design, honour it
    let current = current_selected_capture_design();
    if let Some(ref selected) = current {
        if designs.iter().any(|d| &d.path == selected) {
            return current;
        }
    }
    // Single open design: auto-select
    if designs.len() == 1 {
        let path = designs[0].path.clone();
        store_selected_capture_design(Some(path.clone()));
        return Some(path);
    }
    // Fall back to what Capture reports as active
    if let Some(active) = designs.iter().find(|d| d.is_active) {
        return Some(active.path.clone());
    }
    store_selected_capture_design(None);
    None
}

fn get_cached_probe(cache: &Mutex<BridgeProbeCache>) -> Option<BridgeProbe> {
    let guard = cache.lock().ok()?;
    if guard
        .expires_at
        .map(|value| value > Instant::now())
        .unwrap_or(false)
    {
        return guard.value.clone();
    }
    None
}

fn store_probe(cache: &Mutex<BridgeProbeCache>, value: BridgeProbe) -> BridgeProbe {
    if let Ok(mut guard) = cache.lock() {
        guard.value = Some(value.clone());
        guard.expires_at = Some(Instant::now() + BRIDGE_PROBE_CACHE_TTL);
    }
    value
}

fn get_cached_capture_designs() -> Option<Vec<CaptureDesignSession>> {
    let guard = CAPTURE_DESIGN_CACHE.lock().ok()?;
    if guard
        .expires_at
        .map(|value| value > Instant::now())
        .unwrap_or(false)
    {
        return guard.value.clone();
    }
    None
}

fn store_capture_designs(designs: Vec<CaptureDesignSession>) -> Vec<CaptureDesignSession> {
    if let Ok(mut guard) = CAPTURE_DESIGN_CACHE.lock() {
        guard.value = Some(designs.clone());
        guard.expires_at = Some(Instant::now() + CAPTURE_DESIGN_CACHE_TTL);
    }
    designs
}

fn invalidate_capture_designs_cache() {
    if let Ok(mut guard) = CAPTURE_DESIGN_CACHE.lock() {
        guard.value = None;
        guard.expires_at = None;
    }
}

fn probe_bridge(port: u16, signature: &str) -> BridgeProbe {
    let request_id = create_bridge_request_id();
    let response = send_json_line_request(
        port,
        json!({
          "id": request_id,
          "command": "ping",
          "timeout": BRIDGE_PROBE_TIMEOUT_MS
        }),
        BRIDGE_PROBE_TIMEOUT_MS,
    );

    let Ok(response) = response else {
        let error = response.err().expect("bridge error");
        let code = error.code.to_uppercase();
        let reason = if code.ends_with("_ERROR")
            || code.ends_with("_TIMEOUT")
            || code.ends_with("_DISCONNECTED")
        {
            "offline"
        } else {
            "unexpected"
        };
        return BridgeProbe {
            ready: false,
            reason: reason.to_string(),
            mode: "unknown".to_string(),
            detail: error.detail,
            busy: false,
            runtime_id: String::new(),
            node_pid: None,
        };
    };

    if response.get("id").and_then(Value::as_str) != Some(request_id.as_str()) {
        return BridgeProbe {
            ready: false,
            reason: "unexpected".to_string(),
            mode: "unknown".to_string(),
            detail: format!("127.0.0.1:{} responded with unexpected probe id.", port),
            busy: false,
            runtime_id: String::new(),
            node_pid: None,
        };
    }

    if response.get("error").is_some() {
        return BridgeProbe {
            ready: false,
            reason: "unexpected".to_string(),
            mode: "unknown".to_string(),
            detail: response
                .get("message")
                .and_then(Value::as_str)
                .unwrap_or("Unknown bridge probe error.")
                .to_string(),
            busy: false,
            runtime_id: String::new(),
            node_pid: None,
        };
    }

    let result = response.get("result").cloned().unwrap_or(Value::Null);
    let returned_signature = response
        .get("result")
        .map(extract_bridge_signature)
        .unwrap_or_default();
    if returned_signature != signature {
        return BridgeProbe {
            ready: false,
            reason: "unexpected".to_string(),
            mode: "unknown".to_string(),
            detail: format!(
                "127.0.0.1:{} is reachable but signature is {}.",
                port,
                if returned_signature.is_empty() {
                    "empty".to_string()
                } else {
                    returned_signature
                }
            ),
            busy: false,
            runtime_id: String::new(),
            node_pid: None,
        };
    }

    let mode = result
        .get("mode")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|value| !value.is_empty())
        .unwrap_or("tcp")
        .to_string();
    let busy = result.get("busy").and_then(Value::as_bool).unwrap_or(false);
    let runtime_id = result
        .get("runtimeId")
        .and_then(Value::as_str)
        .map(str::trim)
        .unwrap_or_default()
        .to_string();
    let node_pid = result
        .get("nodePid")
        .or_else(|| result.get("pid"))
        .and_then(Value::as_u64)
        .and_then(|v| u32::try_from(v).ok());

    BridgeProbe {
        ready: true,
        reason: "ok".to_string(),
        mode,
        detail: String::new(),
        busy,
        runtime_id,
        node_pid,
    }
}

pub fn probe_capture_bridge() -> BridgeProbe {
    if let Some(cached) = get_cached_probe(&CAPTURE_BRIDGE_PROBE_CACHE) {
        return cached;
    }
    store_probe(
        &CAPTURE_BRIDGE_PROBE_CACHE,
        probe_bridge(CAPTURE_BRIDGE_PORT, CAPTURE_BRIDGE_SIGNATURE),
    )
}

pub fn emit_log(app: &AppHandle, line: impl Into<String>) {
    let text = line.into();
    log::info!("[ui] {}", text);
    let _ = app.emit("allegro:log", text);
}

pub fn get_bridge_status(settings: &SettingsState) -> BridgeStatus {
    let sessions = scan_allegro_bridge_sessions();
    let selected_port = resolve_selected_allegro_port(&sessions);
    let bridge_ready = !sessions.is_empty();
    BridgeStatus {
        bridge_ready,
        allegro_running: if bridge_ready {
            true
        } else {
            system::is_allegro_process_running(if settings.allegro_exe.trim().is_empty() {
                "allegro.exe"
            } else {
                &settings.allegro_exe
            })
        },
        mode: if bridge_ready { "tcp-pool" } else { "unknown" }.to_string(),
        sessions,
        selected_port,
    }
}

pub fn set_allegro_target_port(
    settings: &SettingsState,
    port: Option<u16>,
) -> CommandResult<BridgeStatus> {
    let sessions = scan_allegro_bridge_sessions();
    match port {
        Some(port) => {
            if !sessions.iter().any(|session| session.port == port) {
                return Err(CommandError::new(
                    "SESSION_NOT_FOUND",
                    "Selected Allegro bridge port is offline.",
                    format!("port {}", port),
                ));
            }
            store_selected_allegro_port(Some(port));
        }
        None => {
            if sessions.len() == 1 {
                store_selected_allegro_port(Some(sessions[0].port));
            } else {
                store_selected_allegro_port(None);
            }
        }
    }
    Ok(get_bridge_status(settings))
}

fn capture_bridge_raw_command(
    command: &str,
    params: Value,
    timeout_ms: u64,
) -> CommandResult<Value> {
    let request_id = create_bridge_request_id();
    let response = send_json_line_request(
        CAPTURE_BRIDGE_PORT,
        json!({
          "id": request_id,
          "command": command,
          "params": params,
          "timeout": timeout_ms
        }),
        timeout_ms,
    )?;

    if response.get("id").and_then(Value::as_str) != Some(request_id.as_str()) {
        return Err(CommandError::new(
            "CAPTURE_BRIDGE_PROTOCOL_MISMATCH",
            "Unexpected Capture bridge response id.",
            format!("Expected {}, got {:?}", request_id, response.get("id")),
        ));
    }

    if let Some(error_code) = response.get("error").and_then(Value::as_str) {
        return Err(CommandError::new(
            error_code.to_string(),
            "Capture bridge error",
            response
                .get("message")
                .and_then(Value::as_str)
                .unwrap_or("Unknown error")
                .to_string(),
        ));
    }

    Ok(response.get("result").cloned().unwrap_or(Value::Null))
}

fn fetch_capture_designs() -> Vec<CaptureDesignSession> {
    if let Some(cached) = get_cached_capture_designs() {
        return cached;
    }

    let Ok(result) =
        capture_bridge_raw_command("getOpenDesigns", json!({}), CAPTURE_DESIGN_QUERY_TIMEOUT_MS)
    else {
        return Vec::new();
    };

    let Some(designs) = result.get("designs").and_then(Value::as_array) else {
        return Vec::new();
    };

    store_capture_designs(
        designs
            .iter()
            .filter_map(|item| {
                let name = item.get("name")?.as_str()?.to_string();
                let path = item.get("path")?.as_str()?.to_string();
                let is_active = item
                    .get("isActive")
                    .and_then(Value::as_bool)
                    .unwrap_or(false);
                Some(CaptureDesignSession {
                    name,
                    path,
                    is_active,
                })
            })
            .collect(),
    )
}

pub fn get_capture_bridge_status(settings: &SettingsState) -> CaptureBridgeStatus {
    let capture_busy = is_capture_command_active();
    if capture_busy {
        let designs = get_cached_capture_designs().unwrap_or_default();
        let selected_design = if designs.is_empty() {
            current_selected_capture_design()
        } else {
            resolve_selected_capture_design(&designs)
        };
        return CaptureBridgeStatus {
            bridge_ready: true,
            capture_running: true,
            mode: "busy".to_string(),
            busy: true,
            designs,
            selected_design,
        };
    }

    let probe = probe_capture_bridge();
    let capture_running = if probe.ready {
        true
    } else {
        system::is_capture_process_running(if settings.capture_exe.trim().is_empty() {
            "capture.exe"
        } else {
            &settings.capture_exe
        })
    };

    let (designs, selected_design) = if probe.ready {
        let designs = fetch_capture_designs();
        let selected = resolve_selected_capture_design(&designs);
        (designs, selected)
    } else {
        (Vec::new(), None)
    };

    CaptureBridgeStatus {
        bridge_ready: probe.ready,
        capture_running,
        mode: if probe.ready {
            probe.mode
        } else {
            "unknown".to_string()
        },
        busy: probe.busy,
        designs,
        selected_design,
    }
}

pub fn set_capture_active_design(
    settings: &SettingsState,
    path: Option<String>,
) -> CommandResult<CaptureBridgeStatus> {
    invalidate_capture_designs_cache();

    let probe = probe_capture_bridge();
    if !probe.ready {
        return Err(CommandError::new(
            "CAPTURE_BRIDGE_OFFLINE",
            "OrCAD Capture bridge is offline.",
            String::new(),
        ));
    }

    match path {
        Some(ref p) => {
            let designs = fetch_capture_designs();
            if !designs.iter().any(|d| &d.path == p) {
                return Err(CommandError::new(
                    "DESIGN_NOT_FOUND",
                    "Selected design is not in the list of open designs.",
                    p.clone(),
                ));
            }
            store_selected_capture_design(Some(p.clone()));
        }
        None => {
            store_selected_capture_design(None);
        }
    }

    Ok(get_capture_bridge_status(settings))
}

fn resolve_allegro_target_port(status: &BridgeStatus) -> CommandResult<u16> {
    if let Some(port) = status.selected_port {
        return Ok(port);
    }
    if status.sessions.len() == 1 {
        return Ok(status.sessions[0].port);
    }
    Err(CommandError::new(
        "SESSION_AMBIGUOUS",
        "Multiple Allegro bridge sessions are online. Choose a target port in the footer.",
        status
            .sessions
            .iter()
            .map(|session| session.port.to_string())
            .collect::<Vec<_>>()
            .join(", "),
    ))
}

fn resolve_allegro_target_port_for_command(settings: &SettingsState) -> CommandResult<u16> {
    if let Some(port) = current_selected_allegro_port() {
        let probe = probe_bridge(port, ALLEGRO_BRIDGE_SIGNATURE);
        if probe.ready {
            return Ok(port);
        }
        store_selected_allegro_port(None);
    }

    let status = get_bridge_status(settings);
    if !status.allegro_running {
        return Err(CommandError::new(
            "NO_ACTIVE_ALLEGRO",
            "Allegro is not running.",
            String::new(),
        ));
    }
    if !status.bridge_ready {
        return Err(CommandError::new(
            "SESSION_BRIDGE_OFFLINE",
            "Allegro is running, but the current session bridge is offline.",
            String::new(),
        ));
    }

    resolve_allegro_target_port(&status)
}

pub fn capture_command(
    app: &AppHandle,
    command: &str,
    params: Value,
    timeout_ms: u64,
) -> CommandResult<BridgeCommandResult> {
    let probe = probe_capture_bridge();
    if !probe.ready {
        return Err(CommandError::new(
            "CAPTURE_BRIDGE_OFFLINE",
            "OrCAD Capture bridge is offline.",
            if probe.detail.is_empty() {
                format!(
          "Please load the BoomFlow Capture bridge in OrCAD Capture Command Window (127.0.0.1:{}).",
          CAPTURE_BRIDGE_PORT
        )
            } else {
                probe.detail
            },
        ));
    }

    let request_id = create_bridge_request_id();
    emit_log(
        app,
        format!("[capture-bridge] Sending request: {request_id}"),
    );
    let _activity = CaptureCommandActivity::begin();
    let response = send_json_line_request(
        CAPTURE_BRIDGE_PORT,
        json!({
          "id": request_id,
          "command": command,
          "params": params,
          "timeout": timeout_ms
        }),
        timeout_ms,
    )?;

    if response.get("id").and_then(Value::as_str) != Some(request_id.as_str()) {
        return Err(CommandError::new(
            "CAPTURE_BRIDGE_PROTOCOL_MISMATCH",
            "Unexpected Capture bridge response id.",
            format!("Expected {}, got {:?}", request_id, response.get("id")),
        ));
    }

    if let Some(error_code) = response.get("error").and_then(Value::as_str) {
        return Err(CommandError::new(
            error_code.to_string(),
            "Capture bridge error",
            response
                .get("message")
                .and_then(Value::as_str)
                .unwrap_or("Unknown error")
                .to_string(),
        ));
    }

    emit_log(app, format!("[capture-bridge] Request done: {request_id}"));
    Ok(BridgeCommandResult {
        ok: true,
        via: "capture-bridge".to_string(),
        status: response
            .get("status")
            .and_then(Value::as_str)
            .unwrap_or("OK")
            .to_string(),
        result: response.get("result").cloned(),
    })
}

pub fn capture_command_with_selected_design(
    app: &AppHandle,
    command: &str,
    params: Value,
    timeout_ms: u64,
) -> CommandResult<BridgeCommandResult> {
    capture_command(
        app,
        command,
        apply_selected_capture_design_to_params(params),
        timeout_ms,
    )
}

pub fn to_skill_path(input_path: &str) -> String {
    input_path.replace('\\', "/")
}

fn encode_skill_literal_inner(value: &str, preserve_newlines: bool) -> String {
    let normalized = if preserve_newlines {
        value.replace('\r', "")
    } else {
        value.replace(['\r', '\n'], " ")
    };
    let raw_bytes = crate::util::encode_allegro_text(&normalized);
    let mut out = String::with_capacity(raw_bytes.len() + 2);
    out.push('"');
    for b in raw_bytes {
        match b {
            b'\\' => out.push_str("\\\\"),
            b'"' => out.push_str("\\\""),
            b'\n' if preserve_newlines => out.push_str("\\n"),
            b'\t' => out.push_str("\\t"),
            0x20..=0x7E => out.push(b as char),
            _ => {
                use std::fmt::Write as _;
                let _ = write!(&mut out, "\\{:03o}", b);
            }
        }
    }
    out.push('"');
    out
}

/// Formats a Rust string as a strictly 7-bit printable ASCII SKILL string literal (`"..."`).
///
/// - Normalizes `\r`/`\n` to spaces to preserve single-line `REQUEST:<id>:<cmd>\n` IPC framing.
/// - Encodes non-ASCII text using Windows `CP_ACP` (`crate::util::encode_allegro_text`) so
///   Allegro 16.6–25.1 (native ANSI/GBK processes) receive the exact OS code-page bytes rather
///   than UTF-8 mojibake.
/// - Escapes `\`, `"`, `\t`, control bytes (`< 0x20`), and all non-ASCII bytes (`>= 0x7F`) as
///   standard SKILL escapes / 3-digit zero-padded octal `\ooo` so the wire expression and `.il`
///   files stay pure 7-bit ASCII (preventing SPB 16.6 `evalstring` UTF-8 syntax errors and DBCS
///   `0x5C` trail-byte corruption).
pub fn to_skill_literal(value: &str) -> String {
    encode_skill_literal_inner(value, false)
}

/// Same as `to_skill_literal`, but preserves `\n` as a SKILL `\n` escape (stripping `\r`).
/// Suitable for multi-line string values emitted into `.il` files loaded by Allegro.
pub fn to_skill_literal_multiline(value: &str) -> String {
    encode_skill_literal_inner(value, true)
}

pub fn to_skill_path_literal(input_path: &str) -> String {
    to_skill_literal(&to_skill_path(input_path))
}

pub fn is_skill_nil_like(value: &Value) -> bool {
    if value.is_null() {
        return true;
    }
    value
        .as_str()
        .map(|text| {
            let normalized = text.trim().to_lowercase();
            normalized.is_empty()
                || normalized == "nil"
                || normalized == "unbound"
                || normalized == "\"\""
        })
        .unwrap_or(false)
}

fn decode_skill_quoted_inner_bytes(inner: &[u8]) -> Vec<u8> {
    let mut out = Vec::with_capacity(inner.len());
    let mut i = 0;
    while i < inner.len() {
        if inner[i] == b'\\' && i + 1 < inner.len() {
            let next = inner[i + 1];
            match next {
                b'\\' => {
                    out.push(b'\\');
                    i += 2;
                }
                b'"' => {
                    out.push(b'"');
                    i += 2;
                }
                b'n' => {
                    out.push(b'\n');
                    i += 2;
                }
                b'r' => {
                    out.push(b'\r');
                    i += 2;
                }
                b't' => {
                    out.push(b'\t');
                    i += 2;
                }
                b'b' => {
                    out.push(0x08);
                    i += 2;
                }
                b'f' => {
                    out.push(0x0C);
                    i += 2;
                }
                b'a' => {
                    out.push(0x07);
                    i += 2;
                }
                b'v' => {
                    out.push(0x0B);
                    i += 2;
                }
                b'0'..=b'7' => {
                    let mut val: u16 = (next - b'0') as u16;
                    let mut consumed = 1usize;
                    while consumed < 3 && i + 1 + consumed < inner.len() {
                        let d = inner[i + 1 + consumed];
                        if (b'0'..=b'7').contains(&d) {
                            let candidate = val * 8 + (d - b'0') as u16;
                            if candidate <= 0xFF {
                                val = candidate;
                                consumed += 1;
                                continue;
                            }
                        }
                        break;
                    }
                    out.push(val as u8);
                    i += 1 + consumed;
                }
                _ => {
                    out.push(next);
                    i += 2;
                }
            }
        } else {
            out.push(inner[i]);
            i += 1;
        }
    }
    out
}

/// Decodes a SKILL `%L` printed string literal (including standard C/SKILL escapes and
/// 3-digit `\ooo` octal byte escapes emitted for Windows CP936/GBK/DBCS non-ASCII bytes)
/// into its exact raw byte sequence without corrupting nested JSON `\"` / `\\` escapes.
pub fn decode_skill_result_bytes(value: &Value) -> Vec<u8> {
    let raw = if let Some(text) = value.as_str() {
        text.to_string()
    } else {
        value.to_string()
    };
    let trimmed = raw.trim();
    if trimmed.starts_with('"') && trimmed.ends_with('"') && trimmed.len() >= 2 {
        decode_skill_quoted_inner_bytes(&trimmed.as_bytes()[1..trimmed.len() - 1])
    } else {
        trimmed.as_bytes().to_vec()
    }
}

pub fn normalize_skill_result_text(value: &Value) -> String {
    let bytes = decode_skill_result_bytes(value);
    crate::util::decode_allegro_text_bytes(&bytes)
        .trim()
        .to_string()
}

pub fn normalize_skill_result_path(value: &Value) -> String {
    normalize_skill_result_text(value).replace('/', "\\")
}

fn to_skill_value_literal(value: &Value) -> String {
    match value {
        Value::Null => "nil".to_string(),
        Value::Bool(flag) => {
            if *flag {
                "t".to_string()
            } else {
                "nil".to_string()
            }
        }
        Value::Number(number) => number.to_string(),
        Value::String(text) => to_skill_literal(text),
        Value::Array(items) => {
            if items.is_empty() {
                "nil".to_string()
            } else {
                format!(
                    "list({})",
                    items
                        .iter()
                        .map(to_skill_value_literal)
                        .collect::<Vec<_>>()
                        .join(" ")
                )
            }
        }
        Value::Object(entries) => {
            if entries.is_empty() {
                "nil".to_string()
            } else {
                entries
                    .iter()
                    .map(|(key, value)| format!("?{} {}", key, to_skill_value_literal(value)))
                    .collect::<Vec<_>>()
                    .join(" ")
            }
        }
    }
}

fn build_skill_call_expression(func_name: &str, params: &[Value]) -> Option<String> {
    let normalized = func_name.trim();
    let valid_name = Regex::new(r"^[A-Za-z_][A-Za-z0-9_]*$").expect("valid regex");
    if normalized.is_empty() || !valid_name.is_match(normalized) {
        return None;
    }
    if params.is_empty() {
        return Some(format!("{}()", normalized));
    }
    Some(format!(
        "{}({})",
        normalized,
        params
            .iter()
            .map(to_skill_value_literal)
            .collect::<Vec<_>>()
            .join(" ")
    ))
}

/// Returns connected Allegro TCP bridge ports that may host a layout (`.brd`/`.mcm`/`.sip`/`.mdd`)
/// design, preferring the user-selected port and excluding obvious symbol-editor sessions (`.dra`, etc.).
pub fn candidate_allegro_layout_ports() -> Vec<u16> {
    let sessions = scan_allegro_bridge_sessions();
    if sessions.is_empty() {
        return Vec::new();
    }
    let selected = current_selected_allegro_port();
    let mut ranked: Vec<(u8, u16)> = sessions
        .into_iter()
        .filter_map(|s| {
            let name = s.design_name.as_deref().unwrap_or("").trim().to_ascii_lowercase();
            if [".dra", ".bsm", ".fsm", ".ssm", ".osm"]
                .iter()
                .any(|ext| name.ends_with(ext))
            {
                return None;
            }
            let is_layout_ext = [".brd", ".mcm", ".sip", ".mdd"]
                .iter()
                .any(|ext| name.ends_with(ext));
            let rank = match (selected == Some(s.port), is_layout_ext) {
                (true, true) => 0,
                (false, true) => 1,
                (true, false) => 2,
                (false, false) => 3,
            };
            Some((rank, s.port))
        })
        .collect();
    ranked.sort_by_key(|&(rank, port)| (rank, port));
    ranked.into_iter().map(|(_, port)| port).collect()
}

pub fn allegro_expression_on_port(
    app: &AppHandle,
    target_port: u16,
    expression: &str,
    timeout_ms: u64,
) -> CommandResult<BridgeCommandResult> {
    let request_id = create_bridge_request_id();
    emit_log(
        app,
        format!("[tcp-bridge] Sending request: {request_id} @ {target_port}"),
    );
    let response = send_json_line_request(
        target_port,
        json!({
          "id": request_id,
          "command": expression,
          "timeout": timeout_ms
        }),
        timeout_ms,
    )?;

    if response.get("id").and_then(Value::as_str) != Some(request_id.as_str()) {
        return Err(CommandError::new(
            "BRIDGE_PROTOCOL_MISMATCH",
            "Unexpected TCP bridge response id.",
            format!("Expected {}, got {:?}", request_id, response.get("id")),
        ));
    }
    if let Some(error_code) = response.get("error").and_then(Value::as_str) {
        return Err(CommandError::new(
            error_code.to_string(),
            "TCP bridge error",
            response
                .get("message")
                .and_then(Value::as_str)
                .unwrap_or("Unknown error")
                .to_string(),
        ));
    }

    let status_text = response
        .get("status")
        .and_then(Value::as_str)
        .unwrap_or("OK")
        .to_string();
    let result_val = response.get("result").cloned();
    if status_text.eq_ignore_ascii_case("ERROR") {
        let preview = result_val
            .as_ref()
            .map(normalize_skill_result_text)
            .unwrap_or_default();
        let compact: String = preview
            .replace(['\r', '\n'], " ")
            .chars()
            .take(240)
            .collect();
        if compact.is_empty() {
            emit_log(
                app,
                format!("[tcp-bridge] Request done: {request_id} ({status_text})"),
            );
        } else {
            emit_log(
                app,
                format!("[tcp-bridge] Request done: {request_id} ({status_text}: {compact})"),
            );
        }
    } else {
        emit_log(
            app,
            format!("[tcp-bridge] Request done: {request_id} ({status_text})"),
        );
    }
    Ok(BridgeCommandResult {
        ok: true,
        via: "tcp-bridge".to_string(),
        status: status_text,
        result: result_val,
    })
}

pub fn allegro_expression(
    app: &AppHandle,
    expression: &str,
    timeout_ms: u64,
) -> CommandResult<BridgeCommandResult> {
    let settings = settings::read_settings(app);
    let target_port = match resolve_allegro_target_port_for_command(&settings) {
        Ok(port) => port,
        Err(error) if error.code == "NO_ACTIVE_ALLEGRO" => {
            return Err(CommandError::new(
                "NO_ACTIVE_ALLEGRO",
                "Allegro is not running.",
                format!(
                    "Please start Allegro manually, then run: skill load(\"{}\")",
                    get_boomflow_main_path(app)?
                ),
            ));
        }
        Err(error) if error.code == "SESSION_BRIDGE_OFFLINE" => {
            return Err(CommandError::new(
                "SESSION_BRIDGE_OFFLINE",
                "Allegro is running, but the current session bridge is offline.",
                format!(
                    "In the open Allegro session, run: skill load(\"{}\")",
                    get_boomflow_main_path(app)?
                ),
            ));
        }
        Err(error) => return Err(error),
    };

    allegro_expression_on_port(app, target_port, expression, timeout_ms)
}

pub fn execute_allegro_command_on_port(
    app: &AppHandle,
    target_port: u16,
    command: &str,
    params: Vec<Value>,
    tool_file: Option<&str>,
    load_main: bool,
    timeout_ms: u64,
) -> CommandResult<BridgeCommandResult> {
    let built_expr = build_skill_call_expression(command, &params).ok_or_else(|| {
        CommandError::new(
            "COMMAND_PARAMS_INVALID",
            "Command with parameters must be a function name like foo_bar.",
            format!("Received command: {}", command),
        )
    })?;
    let load_guard_function = command.trim();
    let final_expression = if let Some(tool) = tool_file {
        let load_path =
            to_skill_path_literal(&get_boomflow_tool_path(app, tool)?.to_string_lossy());
        let load_expr = build_tool_load_expression(tool, &load_path, load_guard_function);
        format!("progn({} {})", load_expr, built_expr)
    } else if load_main {
        let load_path = to_skill_path_literal(&get_boomflow_main_path(app)?);
        format!(
            "progn(unless(getd('{}) load({})) {})",
            load_guard_function, load_path, built_expr
        )
    } else {
        built_expr
    };

    allegro_expression_on_port(app, target_port, &final_expression, timeout_ms)
}

pub fn execute_allegro_command(
    app: &AppHandle,
    command: &str,
    params: Vec<Value>,
    tool_file: Option<&str>,
    load_main: bool,
    timeout_ms: u64,
) -> CommandResult<BridgeCommandResult> {
    let built_expr = build_skill_call_expression(command, &params).ok_or_else(|| {
        CommandError::new(
            "COMMAND_PARAMS_INVALID",
            "Command with parameters must be a function name like foo_bar.",
            format!("Received command: {}", command),
        )
    })?;
    let load_guard_function = command.trim();
    let final_expression = if let Some(tool) = tool_file {
        let load_path =
            to_skill_path_literal(&get_boomflow_tool_path(app, tool)?.to_string_lossy());
        let load_expr = build_tool_load_expression(tool, &load_path, load_guard_function);
        format!("progn({} {})", load_expr, built_expr)
    } else if load_main {
        let load_path = to_skill_path_literal(&get_boomflow_main_path(app)?);
        format!(
            "progn(unless(getd('{}) load({})) {})",
            load_guard_function, load_path, built_expr
        )
    } else {
        built_expr
    };

    allegro_expression(app, &final_expression, timeout_ms)
}

pub fn execute_allegro_expression(
    app: &AppHandle,
    expression: &str,
    tool_file: Option<&str>,
    load_guard_function: Option<&str>,
    load_main: bool,
    timeout_ms: u64,
) -> CommandResult<BridgeCommandResult> {
    let final_expression = if let Some(tool) = tool_file {
        let load_path =
            to_skill_path_literal(&get_boomflow_tool_path(app, tool)?.to_string_lossy());
        let guard = load_guard_function.unwrap_or("boomflow_bridge_init");
        let load_expr = build_tool_load_expression(tool, &load_path, guard);
        format!("progn({} {})", load_expr, expression)
    } else if load_main {
        let guard = load_guard_function.unwrap_or("boomflow_bridge_init");
        let load_path = to_skill_path_literal(&get_boomflow_main_path(app)?);
        format!(
            "progn(unless(getd('{}) load({})) {})",
            guard, load_path, expression
        )
    } else {
        expression.to_string()
    };

    allegro_expression(app, &final_expression, timeout_ms)
}

pub fn save_temp_bmp_path(app: &AppHandle) -> CommandResult<std::path::PathBuf> {
    Ok(settings::bridge_dir(app)?.join("renderer_bmp"))
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::{net::TcpListener, thread};

    #[test]
    fn send_json_line_request_enforces_wall_clock_deadline_against_slowloris_peer() {
        let listener = TcpListener::bind("127.0.0.1:0").expect("bind slowloris listener");
        let port = listener.local_addr().unwrap().port();
        let stop = std::sync::Arc::new(std::sync::atomic::AtomicBool::new(false));
        let stop_srv = std::sync::Arc::clone(&stop);

        let server = thread::spawn(move || {
            if let Ok((mut sock, _)) = listener.accept() {
                // Drip 1 byte every 40ms with no newline — defeats per-recv read timeouts.
                for _ in 0..40 {
                    if stop_srv.load(Ordering::Relaxed) {
                        break;
                    }
                    if sock.write_all(b"{").is_err() {
                        break;
                    }
                    thread::sleep(Duration::from_millis(40));
                }
            }
        });

        let started = Instant::now();
        let err = send_json_line_request(
            port,
            json!({ "id": "slow-1", "command": "ping" }),
            250,
        )
        .expect_err("slowloris peer must time out");
        let elapsed = started.elapsed();
        stop.store(true, Ordering::Relaxed);
        let _ = server.join();

        assert_eq!(err.code, "BRIDGE_TIMEOUT");
        assert!(
            elapsed < Duration::from_millis(900),
            "slowloris should abort near 250ms deadline, took {:?}",
            elapsed
        );
    }

    #[test]
    fn send_json_line_request_rejects_oversized_and_binary_garbage_and_eof() {
        // 1) Oversized challenge (> MAX_CHALLENGE_LINE_BYTES)
        let listener = TcpListener::bind("127.0.0.1:0").expect("bind flood listener");
        let port = listener.local_addr().unwrap().port();
        let server = thread::spawn(move || {
            if let Ok((mut sock, _)) = listener.accept() {
                let flood = vec![b'A'; MAX_CHALLENGE_LINE_BYTES + 8192];
                let _ = sock.write_all(&flood);
            }
        });
        let err = send_json_line_request(port, json!({ "id": "f1", "command": "ping" }), 500)
            .expect_err("oversized frame must be rejected");
        let _ = server.join();
        assert_eq!(err.code, "BRIDGE_PROTOCOL_MISMATCH");

        // 2) Non-UTF-8 binary garbage (e.g. TLS/SSH/binary daemon on local port)
        let listener2 = TcpListener::bind("127.0.0.1:0").expect("bind binary listener");
        let port2 = listener2.local_addr().unwrap().port();
        let server2 = thread::spawn(move || {
            if let Ok((mut sock, _)) = listener2.accept() {
                let _ = sock.write_all(&[0x16, 0x03, 0x01, 0xFF, 0xFE, b'\n']);
            }
        });
        let err2 = send_json_line_request(port2, json!({ "id": "b1", "command": "ping" }), 500)
            .expect_err("binary garbage must be rejected");
        let _ = server2.join();
        assert_eq!(err2.code, "BRIDGE_PROTOCOL_MISMATCH");

        // 3) Immediate disconnect (0 bytes EOF)
        let listener3 = TcpListener::bind("127.0.0.1:0").expect("bind eof listener");
        let port3 = listener3.local_addr().unwrap().port();
        let server3 = thread::spawn(move || {
            let _ = listener3.accept();
        });
        let err3 = send_json_line_request(port3, json!({ "id": "e1", "command": "ping" }), 500)
            .expect_err("immediate EOF must error");
        let _ = server3.join();
        assert_eq!(err3.code, "BRIDGE_DISCONNECTED");
    }

    #[test]
    fn probe_bridge_handles_fragmented_tcp_chunks_and_rejects_wrong_signature() {
        // 1) Fragmented valid Capture bridge handshake
        let listener = TcpListener::bind("127.0.0.1:0").expect("bind chunked listener");
        let port = listener.local_addr().unwrap().port();
        let server = thread::spawn(move || {
            let (mut sock, _) = listener.accept().expect("accept");
            for chunk in [b"{\"chal".as_slice(), b"lenge\":\"frag".as_slice(), b"123\"}\n".as_slice()] {
                sock.write_all(chunk).unwrap();
                sock.flush().unwrap();
                thread::sleep(Duration::from_millis(10));
            }
            let mut reader = BufReader::new(sock.try_clone().unwrap());
            let mut req_line = String::new();
            reader.read_line(&mut req_line).unwrap();
            let req: Value = serde_json::from_str(req_line.trim()).unwrap();
            let id = req["id"].as_str().unwrap();
            let resp = format!(
                "{{\"id\":\"{}\",\"status\":\"OK\",\"result\":{{\"bridge\":\"{}\",\"mode\":\"tcp\",\"busy\":false}}}}\n",
                id, CAPTURE_BRIDGE_SIGNATURE
            );
            let bytes = resp.as_bytes();
            let mid = bytes.len() / 2;
            sock.write_all(&bytes[..mid]).unwrap();
            sock.flush().unwrap();
            thread::sleep(Duration::from_millis(10));
            sock.write_all(&bytes[mid..]).unwrap();
            sock.flush().unwrap();
        });

        let probe = probe_bridge(port, CAPTURE_BRIDGE_SIGNATURE);
        let _ = server.join();
        assert!(probe.ready, "chunked valid bridge must probe ready: {:?}", probe);
        assert_eq!(probe.mode, "tcp");

        // 2) Valid framing but wrong bridge signature
        let listener2 = TcpListener::bind("127.0.0.1:0").expect("bind wrong-sig listener");
        let port2 = listener2.local_addr().unwrap().port();
        let server2 = thread::spawn(move || {
            let (mut sock, _) = listener2.accept().expect("accept");
            sock.write_all(b"{\"challenge\":\"sig999\"}\n").unwrap();
            let mut reader = BufReader::new(sock.try_clone().unwrap());
            let mut req_line = String::new();
            reader.read_line(&mut req_line).unwrap();
            let req: Value = serde_json::from_str(req_line.trim()).unwrap();
            let id = req["id"].as_str().unwrap();
            let resp = format!(
                "{{\"id\":\"{}\",\"status\":\"OK\",\"result\":{{\"bridge\":\"wrong-service\"}}}}\n",
                id
            );
            sock.write_all(resp.as_bytes()).unwrap();
        });

        let bad_probe = probe_bridge(port2, CAPTURE_BRIDGE_SIGNATURE);
        let _ = server2.join();
        assert!(!bad_probe.ready);
        assert_eq!(bad_probe.reason, "unexpected");
    }

    #[test]
    fn empty_session_resolution_preserves_cache_and_concurrent_scans_do_not_deadlock() {
        store_selected_allegro_port(None);
        store_allegro_sessions(Vec::new());
        for _ in 0..10 {
            assert_eq!(resolve_selected_allegro_port(&[]), None);
        }
        assert!(
            get_cached_allegro_sessions().is_some(),
            "resolving empty sessions must NOT invalidate the session cache"
        );

        // Concurrent cold-cache scans must serialize via ALLEGRO_SESSION_SCAN_LOCK without deadlocking
        invalidate_allegro_sessions_cache();
        let started = Instant::now();
        let handles: Vec<_> = (0..12)
            .map(|_| thread::spawn(|| scan_allegro_bridge_sessions()))
            .collect();
        for handle in handles {
            let _ = handle.join().expect("scan thread should not panic");
        }
        assert!(
            started.elapsed() < Duration::from_secs(6),
            "12 concurrent scans should reuse single-flight cache quickly, took {:?}",
            started.elapsed()
        );
    }

    #[test]
    fn to_skill_literal_escapes_ascii_backslashes_quotes_and_newlines() {
        assert_eq!(
            to_skill_literal("C:/Cadence/BoomFlow/quick_export.il"),
            "\"C:/Cadence/BoomFlow/quick_export.il\""
        );
        assert_eq!(
            to_skill_literal("line1\r\nline2\t\"q\"\\end"),
            "\"line1  line2\\t\\\"q\\\"\\\\end\""
        );
        let json_str = r#"{"a":"x\"y","p":"C:\\foo"}"#;
        let lit = to_skill_literal(json_str);
        assert!(lit.is_ascii());
        let decoded = normalize_skill_result_text(&Value::String(lit));
        assert_eq!(decoded, json_str);
    }

    #[test]
    fn to_skill_literal_encodes_chinese_paths_as_pure_ascii_acp_octal_and_roundtrips() {
        // Covers spaces + CJK + trailing octal digits + GBK 0x5C trail byte ('廫')
        let cases = [
            "D:/My Projects/Sample_Dir/测试工程/Demo_Board_V01/Output/Demo_Board_V01_CAM",
            "D:/项目/测试123/Output",
            "D:/项/廫/new_board",
        ];
        for sample in cases {
            let lit = to_skill_literal(sample);
            assert!(
                lit.bytes().all(|b| (0x20..=0x7E).contains(&b)),
                "SKILL literal must be strictly 7-bit printable ASCII: {lit}"
            );
            assert!(lit.starts_with('"') && lit.ends_with('"'));
            let roundtrip = normalize_skill_result_text(&Value::String(lit));
            assert_eq!(roundtrip, sample);
        }
    }

    #[test]
    fn to_skill_literal_multiline_preserves_newlines_and_encodes_acp_octal() {
        let sample = "第一行\r\n第二行\\廫\t\"ok\"";
        let lit = to_skill_literal_multiline(sample);
        assert!(lit.is_ascii(), "multiline SKILL literal must be pure ASCII: {lit}");
        assert!(lit.contains("\\n"), "must preserve newline escape: {lit}");
        assert!(!lit.contains('\n') && !lit.contains('\r'));
        assert_eq!(
            normalize_skill_result_text(&Value::String(lit)),
            "第一行\n第二行\\廫\t\"ok\""
        );
    }
}
