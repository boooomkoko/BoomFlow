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

#[derive(Debug, Clone)]
#[allow(dead_code)]
pub struct BridgeProbe {
    pub ready: bool,
    pub reason: String,
    pub mode: String,
    pub detail: String,
    pub busy: bool,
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

fn get_boomflow_tool_path(app: &AppHandle, tool: &str) -> CommandResult<PathBuf> {
    Ok(get_boomflow_root(app)?
        .join("Cadence")
        .join("allegro")
        .join("tools")
        .join(format!("{tool}.il")))
}

fn build_tool_load_expression(load_path: &str, guard_fn: &str) -> String {
    format!(
        "if(getd('boomflow_ensure_tool_loaded) boomflow_ensure_tool_loaded({load_path} '{guard_fn}) unless(getd('{guard_fn}) boomflow_load_skill_file({load_path})))"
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

    let mut challenge_line = String::new();
    let read = reader.read_line(&mut challenge_line).map_err(|error| {
        CommandError::new(
            "BRIDGE_TIMEOUT",
            "Bridge challenge read timed out.",
            error.to_string(),
        )
    })?;
    if read == 0 {
        return Err(CommandError::new(
            "BRIDGE_DISCONNECTED",
            "Bridge disconnected unexpectedly.",
            format!("127.0.0.1:{}", port),
        ));
    }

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

    let mut response_line = String::new();
    let read = reader.read_line(&mut response_line).map_err(|error| {
        CommandError::new(
            "BRIDGE_TIMEOUT",
            "Bridge response timed out.",
            error.to_string(),
        )
    })?;
    if read == 0 {
        return Err(CommandError::new(
            "BRIDGE_DISCONNECTED",
            "Bridge disconnected unexpectedly.",
            format!("127.0.0.1:{}", port),
        ));
    }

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
    let guard = ALLEGRO_SESSION_CACHE.lock().ok()?;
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
    if let Ok(mut guard) = ALLEGRO_SESSION_CACHE.lock() {
        guard.value = Some(sessions.clone());
        guard.expires_at = Some(Instant::now() + ALLEGRO_SESSION_CACHE_TTL);
    }
    sessions
}

fn invalidate_allegro_sessions_cache() {
    if let Ok(mut guard) = ALLEGRO_SESSION_CACHE.lock() {
        guard.value = None;
        guard.expires_at = None;
    }
}

fn scan_allegro_bridge_sessions() -> Vec<AllegroBridgeSession> {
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
    if let Ok(mut guard) = ALLEGRO_SELECTED_PORT.lock() {
        *guard = port;
    }
    invalidate_allegro_sessions_cache();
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
        };
    };

    if response.get("id").and_then(Value::as_str) != Some(request_id.as_str()) {
        return BridgeProbe {
            ready: false,
            reason: "unexpected".to_string(),
            mode: "unknown".to_string(),
            detail: format!("127.0.0.1:{} responded with unexpected probe id.", port),
            busy: false,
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

    BridgeProbe {
        ready: true,
        reason: "ok".to_string(),
        mode,
        detail: String::new(),
        busy,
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
    let _ = app.emit("allegro:log", line.into());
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

pub fn to_skill_literal(value: &str) -> String {
    format!(
        "\"{}\"",
        value.replace(['\r', '\n'], " ").replace('"', "\\\"")
    )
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

pub fn normalize_skill_result_text(value: &Value) -> String {
    let raw = if let Some(text) = value.as_str() {
        text.to_string()
    } else {
        value.to_string()
    };
    let mut normalized = raw.trim().to_string();
    if normalized.starts_with('"') && normalized.ends_with('"') && normalized.len() >= 2 {
        normalized = normalized[1..normalized.len() - 1].to_string();
    }
    normalized
        .replace("\\\\", "\\")
        .replace("\\\"", "\"")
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
    emit_log(
        app,
        format!("[tcp-bridge] Request done: {request_id} ({status_text})"),
    );
    Ok(BridgeCommandResult {
        ok: true,
        via: "tcp-bridge".to_string(),
        status: status_text,
        result: response.get("result").cloned(),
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
        let load_expr = build_tool_load_expression(&load_path, load_guard_function);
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
        let load_expr = build_tool_load_expression(&load_path, guard);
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
