//! Windows Named Pipe v2 client, session discovery reader, and full-duplex JSON-lines
//! request/reconcile transport for `boomflow_bridge_server.exe` (v2 protocol).
//!
//! Pure Win32 FFI (`kernel32.dll`) with zero additional crate dependencies.
//! Legacy TCP v1 bridges remain detectable via `bridge.rs` so the UI can prompt users to
//! redeploy hooks and restart Allegro/Capture without silently downgrading plugin calls.

use std::{
    fs,
    path::{Path, PathBuf},
    time::{Duration, Instant},
};

use serde::{Deserialize, Serialize};
use serde_json::{json, Value};

use crate::error::{CommandError, CommandResult};

pub const BRIDGE_V2_PROTOCOL_VERSION: u32 = 2;
pub const DEFAULT_PIPE_CONNECT_TIMEOUT_MS: u64 = 1_500;
pub const MAX_PIPE_RESPONSE_LINE_BYTES: usize = 16 * 1024 * 1024;

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BridgeDiscoveryRecord {
    pub protocol_version: u32,
    #[serde(default)]
    pub auth_mode: String,
    #[serde(default)]
    pub pipe_name: String,
    #[serde(default)]
    pub tcp_port: u16,
    #[serde(default)]
    pub bridge: String,
    #[serde(default)]
    pub instance_id: String,
    #[serde(default)]
    pub pid: u32,
    #[serde(default)]
    pub install_id: String,
    #[serde(default)]
    pub runtime_id: String,
    #[serde(default)]
    pub exe_path: String,
    #[serde(default)]
    pub design_name: String,
    #[serde(default)]
    pub capabilities: Vec<String>,
    #[serde(default)]
    pub created_at_ms: i64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PipeHello {
    #[serde(rename = "type", default)]
    pub frame_type: String,
    #[serde(default)]
    pub protocol_version: u32,
    #[serde(default)]
    pub auth_mode: String,
    #[serde(default)]
    pub bridge: String,
    #[serde(default)]
    pub instance_id: String,
    #[serde(default)]
    pub pid: u32,
    #[serde(default)]
    pub pipe_name: String,
    #[serde(default)]
    pub tcp_port: u16,
    #[serde(default)]
    pub design_name: String,
    #[serde(default)]
    pub runtime_id: String,
    #[serde(default)]
    pub capabilities: Vec<String>,
}

/// Validates a BoomFlow v2 Windows Named Pipe path before opening.
pub fn is_valid_boomflow_pipe_name(pipe_name: &str) -> bool {
    let trimmed = pipe_name.trim();
    let Some(suffix) = trimmed.strip_prefix(r"\\.\pipe\boomflow-") else {
        return false;
    };
    !suffix.is_empty()
        && suffix.len() <= 180
        && suffix
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_' | b'.'))
}

/// Validates a Request Drop-box handle (`req_<32 lowercase hex chars>`).
pub fn is_valid_dropbox_handle(handle: &str) -> bool {
    let Some(hex_part) = handle.strip_prefix("req_") else {
        return false;
    };
    hex_part.len() == 32
        && hex_part
            .bytes()
            .all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f'))
}

/// Scans a single discovery directory for v2 bridge session records (`allegro-*.json`, `capture-*.json`).
/// Corrupt, non-v2, or malformed pipe records are ignored safely.
pub fn discover_v2_sessions(discovery_dir: &Path) -> Vec<BridgeDiscoveryRecord> {
    let Ok(entries) = fs::read_dir(discovery_dir) else {
        return Vec::new();
    };
    let mut records = Vec::new();
    for entry in entries.flatten() {
        let path = entry.path();
        if !path.is_file() {
            continue;
        }
        let ext_ok = path
            .extension()
            .and_then(|e| e.to_str())
            .map(|e| e.eq_ignore_ascii_case("json"))
            .unwrap_or(false);
        if !ext_ok {
            continue;
        }
        let Ok(bytes) = fs::read(&path) else {
            continue;
        };
        let Ok(rec) = serde_json::from_slice::<BridgeDiscoveryRecord>(&bytes) else {
            continue;
        };
        if rec.protocol_version < BRIDGE_V2_PROTOCOL_VERSION {
            continue;
        }
        if !is_valid_boomflow_pipe_name(&rec.pipe_name) {
            continue;
        }
        if rec.pid > 0 && !is_process_alive(rec.pid) {
            continue;
        }
        records.push(rec);
    }
    records.sort_by(|a, b| {
        a.bridge
            .cmp(&b.bridge)
            .then_with(|| a.pid.cmp(&b.pid))
            .then_with(|| a.pipe_name.cmp(&b.pipe_name))
    });
    records
}

/// Returns the ordered, deduplicated list of directories searched for v2 bridge discovery JSON
/// files (optional app-scoped dir, `BOOMFLOW_DISCOVERY_DIR`, and `%LOCALAPPDATA%\BoomFlow\bridge-sessions`).
pub(crate) fn collect_discovery_search_dirs(primary_discovery_dir: Option<&Path>) -> Vec<PathBuf> {
    let mut dirs = Vec::new();
    let mut seen = std::collections::HashSet::new();
    let mut push_unique = |path: PathBuf| {
        if path.as_os_str().is_empty() {
            return;
        }
        let key = path
            .to_string_lossy()
            .replace('/', "\\")
            .trim_end_matches('\\')
            .to_ascii_lowercase();
        if !key.is_empty() && seen.insert(key) {
            dirs.push(path);
        }
    };

    if let Some(primary) = primary_discovery_dir {
        push_unique(primary.to_path_buf());
    }
    if let Ok(env_dir) = std::env::var("BOOMFLOW_DISCOVERY_DIR") {
        let trimmed = env_dir.trim();
        if !trimmed.is_empty() {
            push_unique(PathBuf::from(trimmed));
        }
    }
    if let Ok(local_app_data) = std::env::var("LOCALAPPDATA") {
        let trimmed = local_app_data.trim();
        if !trimmed.is_empty() {
            push_unique(PathBuf::from(trimmed).join("BoomFlow").join("bridge-sessions"));
        }
    }
    dirs
}

/// Scans BOTH the plugin runtime's primary discovery dir AND the Go bridge server's default
/// `%LOCALAPPDATA%\BoomFlow\bridge-sessions` (and optional `BOOMFLOW_DISCOVERY_DIR` env)
/// so live v2 Named Pipe sessions started by Allegro / Capture are always discovered.
pub fn discover_all_v2_sessions(primary_discovery_dir: &Path) -> Vec<BridgeDiscoveryRecord> {
    let dirs = collect_discovery_search_dirs(Some(primary_discovery_dir));

    let mut seen_pipes = std::collections::HashSet::new();
    let mut combined = Vec::new();
    for dir in dirs {
        for rec in discover_v2_sessions(&dir) {
            if seen_pipes.insert(rec.pipe_name.clone()) {
                combined.push(rec);
            }
        }
    }
    combined.sort_by(|a, b| {
        a.bridge
            .cmp(&b.bridge)
            .then_with(|| a.pid.cmp(&b.pid))
            .then_with(|| a.pipe_name.cmp(&b.pipe_name))
    });
    combined
}

/// Resolves the default user-scoped discovery directory where v2 bridge servers write records.
#[allow(dead_code)]
pub fn default_discovery_dir(app_data_dir: &Path) -> PathBuf {
    app_data_dir.join("bridge-discovery")
}

#[cfg(windows)]
pub(crate) fn is_process_alive(pid: u32) -> bool {
    use std::ffi::c_void;
    const PROCESS_QUERY_LIMITED_INFORMATION: u32 = 0x1000;
    const STILL_ACTIVE: u32 = 259;

    #[link(name = "kernel32")]
    extern "system" {
        fn OpenProcess(desired_access: u32, inherit: i32, process_id: u32) -> *mut c_void;
        fn GetExitCodeProcess(handle: *mut c_void, exit_code: *mut u32) -> i32;
        fn CloseHandle(handle: *mut c_void) -> i32;
    }

    unsafe {
        let handle = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, 0, pid);
        if handle.is_null() {
            return false;
        }
        let mut exit_code: u32 = 0;
        let ok = GetExitCodeProcess(handle, &mut exit_code) != 0;
        CloseHandle(handle);
        ok && exit_code == STILL_ACTIVE
    }
}

#[cfg(not(windows))]
pub(crate) fn is_process_alive(_pid: u32) -> bool {
    true
}

#[cfg(windows)]
mod win_pipe {
    use super::*;
    use std::ffi::{c_void, OsStr};
    use std::os::windows::ffi::OsStrExt;

    const GENERIC_READ: u32 = 0x8000_0000;
    const GENERIC_WRITE: u32 = 0x4000_0000;
    const OPEN_EXISTING: u32 = 3;
    const INVALID_HANDLE_VALUE: *mut c_void = (-1isize) as *mut c_void;
    const ERROR_PIPE_BUSY: u32 = 231;

    #[link(name = "kernel32")]
    extern "system" {
        fn CreateFileW(
            file_name: *const u16,
            desired_access: u32,
            share_mode: u32,
            security_attributes: *const c_void,
            creation_disposition: u32,
            flags_and_attributes: u32,
            template_file: *mut c_void,
        ) -> *mut c_void;
        fn WaitNamedPipeW(pipe_name: *const u16, timeout_ms: u32) -> i32;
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
        fn PeekNamedPipe(
            pipe: *mut c_void,
            buffer: *mut u8,
            buffer_size: u32,
            bytes_read: *mut u32,
            total_bytes_avail: *mut u32,
            bytes_left: *mut u32,
        ) -> i32;
        fn CloseHandle(handle: *mut c_void) -> i32;
        fn GetLastError() -> u32;
    }

    fn to_wide_null(text: &str) -> Vec<u16> {
        OsStr::new(text).encode_wide().chain(Some(0)).collect()
    }

    pub struct NamedPipeV2Client {
        handle: *mut c_void,
        read_buf: Vec<u8>,
        pub hello: PipeHello,
    }

    impl Drop for NamedPipeV2Client {
        fn drop(&mut self) {
            if !self.handle.is_null() && self.handle != INVALID_HANDLE_VALUE {
                unsafe {
                    CloseHandle(self.handle);
                }
                self.handle = std::ptr::null_mut();
            }
        }
    }

    impl NamedPipeV2Client {
        pub fn connect(pipe_name: &str, timeout_ms: u64) -> CommandResult<Self> {
            if !is_valid_boomflow_pipe_name(pipe_name) {
                return Err(CommandError::new(
                    "BRIDGE_PIPE_INVALID_NAME",
                    "Invalid BoomFlow Named Pipe path.",
                    pipe_name.to_string(),
                ));
            }
            let wide = to_wide_null(pipe_name);
            let deadline = Instant::now() + Duration::from_millis(timeout_ms.max(200));

            let handle = loop {
                let h = unsafe {
                    CreateFileW(
                        wide.as_ptr(),
                        GENERIC_READ | GENERIC_WRITE,
                        0,
                        std::ptr::null(),
                        OPEN_EXISTING,
                        0,
                        std::ptr::null_mut(),
                    )
                };
                if h != INVALID_HANDLE_VALUE && !h.is_null() {
                    break h;
                }
                let err_code = unsafe { GetLastError() };
                if err_code == ERROR_PIPE_BUSY && Instant::now() < deadline {
                    let rem = deadline
                        .saturating_duration_since(Instant::now())
                        .as_millis()
                        .min(500) as u32;
                    let _ = unsafe { WaitNamedPipeW(wide.as_ptr(), rem.max(50)) };
                    continue;
                }
                return Err(CommandError::new(
                    "BRIDGE_PIPE_CONNECT_FAILED",
                    "Failed to connect to BoomFlow v2 Named Pipe bridge.",
                    format!("pipe={} win32_err={}", pipe_name, err_code),
                ));
            };

            let mut client = Self {
                handle,
                read_buf: Vec::with_capacity(4096),
                hello: PipeHello {
                    frame_type: String::new(),
                    protocol_version: 0,
                    auth_mode: String::new(),
                    bridge: String::new(),
                    instance_id: String::new(),
                    pid: 0,
                    pipe_name: pipe_name.to_string(),
                    tcp_port: 0,
                    design_name: String::new(),
                    runtime_id: String::new(),
                    capabilities: Vec::new(),
                },
            };

            let hello_line = client.read_json_line(deadline)?;
            let hello: PipeHello = serde_json::from_str(&hello_line).map_err(|err| {
                CommandError::new(
                    "BRIDGE_PIPE_HANDSHAKE_INVALID",
                    "Bridge Named Pipe returned an invalid hello frame.",
                    err.to_string(),
                )
            })?;
            if hello.frame_type != "hello" || hello.protocol_version < BRIDGE_V2_PROTOCOL_VERSION {
                return Err(CommandError::new(
                    "BRIDGE_PROTOCOL_TOO_OLD",
                    "Bridge server does not support BoomFlow v2 Named Pipe protocol.",
                    format!(
                        "type={} protocolVersion={}",
                        hello.frame_type, hello.protocol_version
                    ),
                ));
            }
            client.hello = hello;
            Ok(client)
        }

        pub fn send_json_line(&mut self, payload: &Value) -> CommandResult<()> {
            let mut bytes = serde_json::to_vec(payload).map_err(|err| {
                CommandError::new(
                    "BRIDGE_PIPE_SERIALIZE_FAILED",
                    "Failed to encode Named Pipe request JSON.",
                    err.to_string(),
                )
            })?;
            bytes.push(b'\n');

            let mut offset = 0usize;
            while offset < bytes.len() {
                let mut written: u32 = 0;
                let chunk = &bytes[offset..];
                let ok = unsafe {
                    WriteFile(
                        self.handle,
                        chunk.as_ptr(),
                        chunk.len() as u32,
                        &mut written,
                        std::ptr::null_mut(),
                    )
                };
                if ok == 0 || written == 0 {
                    let err_code = unsafe { GetLastError() };
                    return Err(CommandError::new(
                        "BRIDGE_PIPE_WRITE_FAILED",
                        "Failed to write to BoomFlow Named Pipe bridge.",
                        format!("win32_err={}", err_code),
                    ));
                }
                offset += written as usize;
            }
            Ok(())
        }

        pub fn read_json_line(&mut self, deadline: Instant) -> CommandResult<String> {
            let mut scratch = [0u8; 4096];
            loop {
                if let Some(pos) = self.read_buf.iter().position(|&b| b == b'\n') {
                    let line_bytes: Vec<u8> = self.read_buf.drain(..=pos).collect();
                    let text = String::from_utf8(line_bytes).map_err(|err| {
                        CommandError::new(
                            "BRIDGE_PIPE_INVALID_UTF8",
                            "Named Pipe frame contained invalid UTF-8.",
                            err.to_string(),
                        )
                    })?;
                    return Ok(text.trim_end_matches(['\r', '\n']).to_string());
                }

                if Instant::now() >= deadline {
                    return Err(CommandError::new(
                        "BRIDGE_PIPE_TIMEOUT",
                        "Timed out waiting for Named Pipe response.",
                        "deadline exceeded".to_string(),
                    ));
                }

                let mut avail: u32 = 0;
                let peek_ok = unsafe {
                    PeekNamedPipe(
                        self.handle,
                        std::ptr::null_mut(),
                        0,
                        std::ptr::null_mut(),
                        &mut avail,
                        std::ptr::null_mut(),
                    )
                };
                if peek_ok == 0 {
                    let err_code = unsafe { GetLastError() };
                    return Err(CommandError::new(
                        "BRIDGE_PIPE_DISCONNECTED",
                        "BoomFlow Named Pipe bridge disconnected.",
                        format!("win32_err={}", err_code),
                    ));
                }
                if avail == 0 {
                    std::thread::sleep(Duration::from_millis(8));
                    continue;
                }

                let to_read = (avail as usize).min(scratch.len()) as u32;
                let mut read_len: u32 = 0;
                let read_ok = unsafe {
                    ReadFile(
                        self.handle,
                        scratch.as_mut_ptr(),
                        to_read,
                        &mut read_len,
                        std::ptr::null_mut(),
                    )
                };
                if read_ok == 0 || read_len == 0 {
                    let err_code = unsafe { GetLastError() };
                    return Err(CommandError::new(
                        "BRIDGE_PIPE_READ_FAILED",
                        "Failed to read from BoomFlow Named Pipe bridge.",
                        format!("win32_err={}", err_code),
                    ));
                }
                if self.read_buf.len() + (read_len as usize) > MAX_PIPE_RESPONSE_LINE_BYTES {
                    return Err(CommandError::new(
                        "BRIDGE_PIPE_FRAME_TOO_LARGE",
                        "Named Pipe response frame exceeded maximum byte budget.",
                        format!("max={}", MAX_PIPE_RESPONSE_LINE_BYTES),
                    ));
                }
                self.read_buf.extend_from_slice(&scratch[..read_len as usize]);
            }
        }

        /// Sends a Request Drop-box plugin invocation (`channel: "plugin"`) and waits for
        /// the matching response `id`, skipping any interleaved async `event` frames.
        pub fn invoke_plugin_dropbox(
            &mut self,
            request_id: &str,
            dropbox_handle: &str,
            operation_id: Option<&str>,
            timeout_ms: u64,
        ) -> CommandResult<Value> {
            if !is_valid_dropbox_handle(dropbox_handle) {
                return Err(CommandError::new(
                    "PLUGIN_INVALID_DROPBOX_HANDLE",
                    "Invalid Request Drop-box handle.",
                    dropbox_handle.to_string(),
                ));
            }
            let mut req = json!({
                "id": request_id,
                "channel": "plugin",
                "dropboxHandle": dropbox_handle,
                "timeout": timeout_ms,
            });
            if let Some(op_id) = operation_id.filter(|s| !s.trim().is_empty()) {
                req["operationId"] = Value::String(op_id.to_string());
            }
            self.send_json_line(&req)?;
            self.wait_for_response_id(request_id, timeout_ms.saturating_add(1_500))
        }

        /// Sends a `builtin` channel command over the authenticated v2 Named Pipe (used for
        /// automatic Drop-box directory setup and native plugin registration before `PLUGIN:` calls).
        pub fn send_builtin_command(
            &mut self,
            request_id: &str,
            command: &str,
            params: Option<Value>,
            timeout_ms: u64,
        ) -> CommandResult<Value> {
            let mut req = json!({
                "id": request_id,
                "channel": "builtin",
                "command": command,
                "timeout": timeout_ms,
            });
            if let Some(p) = params {
                req["params"] = p;
            }
            self.send_json_line(&req)?;
            self.wait_for_response_id(request_id, timeout_ms.saturating_add(1_500))
        }

        /// Sends an explicit `__reconcile__` control command to clear a `sessionBlockedUnknown`
        /// guard after confirming EDA state.
        pub fn send_reconcile(
            &mut self,
            request_id: &str,
            operation_id: Option<&str>,
            reason: &str,
            drop_queued: bool,
        ) -> CommandResult<Value> {
            let req = json!({
                "id": request_id,
                "command": "__reconcile__",
                "params": {
                    "operationId": operation_id.unwrap_or(""),
                    "reason": reason,
                    "dropQueued": drop_queued,
                }
            });
            self.send_json_line(&req)?;
            self.wait_for_response_id(request_id, 5_000)
        }

        fn wait_for_response_id(&mut self, request_id: &str, timeout_ms: u64) -> CommandResult<Value> {
            let deadline = Instant::now() + Duration::from_millis(timeout_ms.max(500));
            loop {
                let raw = self.read_json_line(deadline)?;
                let parsed: Value = serde_json::from_str(&raw).map_err(|err| {
                    CommandError::new(
                        "BRIDGE_PIPE_INVALID_JSON",
                        "Bridge Named Pipe returned malformed JSON.",
                        err.to_string(),
                    )
                })?;
                // Skip async event frames while waiting for our RPC response.
                if parsed.get("event").is_some() && parsed.get("id").is_none() {
                    continue;
                }
                if parsed.get("id").and_then(Value::as_str) == Some(request_id) {
                    return Ok(parsed);
                }
            }
        }
    }
}

#[cfg(windows)]
pub use win_pipe::NamedPipeV2Client;

#[cfg(not(windows))]
pub struct NamedPipeV2Client {
    pub hello: PipeHello,
}

#[cfg(not(windows))]
impl NamedPipeV2Client {
    pub fn connect(_pipe_name: &str, _timeout_ms: u64) -> CommandResult<Self> {
        Err(CommandError::new(
            "BRIDGE_PIPE_UNSUPPORTED_OS",
            "Windows Named Pipe v2 bridge is only supported on Windows.",
            "",
        ))
    }

    pub fn invoke_plugin_dropbox(
        &mut self,
        _request_id: &str,
        _dropbox_handle: &str,
        _operation_id: Option<&str>,
        _timeout_ms: u64,
    ) -> CommandResult<Value> {
        Err(CommandError::new(
            "BRIDGE_PIPE_UNSUPPORTED_OS",
            "Windows Named Pipe v2 bridge is only supported on Windows.",
            "",
        ))
    }

    pub fn send_builtin_command(
        &mut self,
        _request_id: &str,
        _command: &str,
        _params: Option<Value>,
        _timeout_ms: u64,
    ) -> CommandResult<Value> {
        Err(CommandError::new(
            "BRIDGE_PIPE_UNSUPPORTED_OS",
            "Windows Named Pipe v2 bridge is only supported on Windows.",
            "",
        ))
    }

    pub fn send_reconcile(
        &mut self,
        _request_id: &str,
        _operation_id: Option<&str>,
        _reason: &str,
        _drop_queued: bool,
    ) -> CommandResult<Value> {
        Err(CommandError::new(
            "BRIDGE_PIPE_UNSUPPORTED_OS",
            "Windows Named Pipe v2 bridge is only supported on Windows.",
            "",
        ))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn validates_pipe_names_and_dropbox_handles_strictly() {
        assert!(is_valid_boomflow_pipe_name(
            r"\\.\pipe\boomflow-S-1-5-21-123-allegro-4567"
        ));
        assert!(!is_valid_boomflow_pipe_name(r"\\evilhost\pipe\boomflow-a"));
        assert!(!is_valid_boomflow_pipe_name(r"\\.\pipe\other-service"));
        assert!(!is_valid_boomflow_pipe_name(r"\\.\pipe\boomflow-a\..\b"));

        assert!(is_valid_dropbox_handle(
            "req_0123456789abcdef0123456789abcdef"
        ));
        assert!(!is_valid_dropbox_handle(
            "req_0123456789ABCDEF0123456789abcdef"
        ));
        assert!(!is_valid_dropbox_handle("req_short"));
        assert!(!is_valid_dropbox_handle("progn(load(\"x\"))"));
    }

    #[test]
    fn discovers_valid_v2_records_and_skips_invalid_entries() {
        let dir = std::env::temp_dir().join(format!(
            "bf_pipe_discover_test_{}",
            uuid::Uuid::new_v4().simple()
        ));
        fs::create_dir_all(&dir).unwrap();

        let valid = json!({
            "protocolVersion": 2,
            "authMode": "named-pipe-sid",
            "pipeName": r"\\.\pipe\boomflow-test-allegro-1",
            "tcpPort": 8331,
            "bridge": "boomflow-allegro-bridge",
            "instanceId": "inst-1",
            "pid": std::process::id(),
            "capabilities": ["named-pipe-v2", "dropbox-v1"]
        });
        fs::write(dir.join("allegro-1.json"), valid.to_string()).unwrap();

        let legacy = json!({
            "protocolVersion": 1,
            "pipeName": r"\\.\pipe\boomflow-test-allegro-2",
            "pid": std::process::id()
        });
        fs::write(dir.join("allegro-2.json"), legacy.to_string()).unwrap();
        fs::write(dir.join("corrupt.json"), "{bad json").unwrap();

        let found = discover_v2_sessions(&dir);
        let _ = fs::remove_dir_all(&dir);

        assert_eq!(found.len(), 1);
        assert_eq!(found[0].instance_id, "inst-1");
        assert_eq!(found[0].protocol_version, 2);
    }
}
