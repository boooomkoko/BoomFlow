//! Persistent TCP event subscriber for Allegro and OrCAD Capture bridges.
//!
//! Connects to Go bridge servers (`protocol >= 2`) using the `subscribe` command
//! after HMAC challenge-response auth and relays `EVENT:<topic>:<json>` frames
//! to the frontend via Tauri events:
//! - `bridge://allegro-event`
//! - `bridge://capture-event`
//!
//! Gracefully degrades (silent backoff) when talking to legacy v1 Go bridges or
//! legacy Capture Tcl sockets that do not implement `subscribe`.

use std::{
    io::{BufReader, ErrorKind, Write},
    net::{Ipv4Addr, SocketAddr, SocketAddrV4, TcpStream},
    sync::{
        atomic::{AtomicBool, AtomicU16, Ordering},
        Arc, Mutex,
    },
    thread::{self, JoinHandle},
    time::{Duration, Instant, SystemTime, UNIX_EPOCH},
};

use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use tauri::{AppHandle, Emitter, Manager};

use crate::{bridge, runtime::RuntimeModule, session_scope::SessionScopeManager};

pub const ALLEGRO_BRIDGE_EVENT_CHANNEL: &str = "bridge://allegro-event";
pub const CAPTURE_BRIDGE_EVENT_CHANNEL: &str = "bridge://capture-event";

const CAPTURE_BRIDGE_PORT: u16 = 8330;
const CONNECT_TIMEOUT: Duration = Duration::from_millis(400);
const READ_POLL_TIMEOUT: Duration = Duration::from_millis(600);
const HANDSHAKE_TIMEOUT: Duration = Duration::from_millis(1500);
const LEGACY_BACKOFF: Duration = Duration::from_secs(15);
const MAX_HANDSHAKE_LINE_BYTES: usize = 64 * 1024;
const MAX_EVENT_LINE_BYTES: usize = 4 * 1024 * 1024;

#[derive(Debug, Clone, Serialize, Deserialize)]
#[cfg_attr(feature = "ts-export", derive(ts_rs::TS))]
#[serde(rename_all = "camelCase")]
pub struct BridgeEventEnvelope {
    pub event: String,
    #[cfg_attr(feature = "ts-export", ts(type = "number"))]
    pub ts: u64,
    pub bridge: String,
    pub port: u16,
    pub instance_id: String,
    pub payload: Value,
}

pub struct BridgeEventHub {
    stop_flag: Arc<AtomicBool>,
    allegro_port: Arc<AtomicU16>,
    workers: Mutex<Vec<JoinHandle<()>>>,
}

impl BridgeEventHub {
    pub fn new() -> Self {
        Self {
            stop_flag: Arc::new(AtomicBool::new(false)),
            allegro_port: Arc::new(AtomicU16::new(0)),
            workers: Mutex::new(Vec::new()),
        }
    }

    pub fn set_allegro_port(&self, port: Option<u16>) {
        self.allegro_port.store(port.unwrap_or(0), Ordering::SeqCst);
    }

    pub fn start(&self, app: AppHandle) {
        let Ok(mut guard) = self.workers.lock() else {
            return;
        };
        if !guard.is_empty() {
            return;
        }

        let stop_allegro = Arc::clone(&self.stop_flag);
        let allegro_port = Arc::clone(&self.allegro_port);
        let app_allegro = app.clone();
        if let Ok(handle) = thread::Builder::new()
            .name("boomflow-allegro-events".into())
            .spawn(move || run_allegro_event_loop(app_allegro, stop_allegro, allegro_port))
        {
            guard.push(handle);
        }

        let stop_capture = Arc::clone(&self.stop_flag);
        let app_capture = app;
        if let Ok(handle) = thread::Builder::new()
            .name("boomflow-capture-events".into())
            .spawn(move || run_capture_event_loop(app_capture, stop_capture))
        {
            guard.push(handle);
        }
    }

    pub fn shutdown(&self) {
        self.stop_flag.store(true, Ordering::SeqCst);
        let handles = match self.workers.lock() {
            Ok(mut guard) => guard.drain(..).collect::<Vec<_>>(),
            Err(poisoned) => poisoned.into_inner().drain(..).collect::<Vec<_>>(),
        };
        if handles.is_empty() {
            return;
        }
        // Wait briefly for graceful socket close, never block app exit indefinitely.
        let deadline = Instant::now() + Duration::from_millis(350);
        for handle in handles {
            while !handle.is_finished() && Instant::now() < deadline {
                thread::sleep(Duration::from_millis(15));
            }
            if handle.is_finished() {
                let _ = handle.join();
            }
        }
    }
}

impl Default for BridgeEventHub {
    fn default() -> Self {
        Self::new()
    }
}

pub struct BridgeEventHubModule;

impl RuntimeModule for BridgeEventHubModule {
    fn name(&self) -> &'static str {
        "bridge-event-hub"
    }

    fn on_setup(&self, app: &AppHandle) -> Result<(), String> {
        app.state::<BridgeEventHub>().start(app.clone());
        Ok(())
    }

    fn on_shutdown(&self, app: &AppHandle) {
        app.state::<BridgeEventHub>().shutdown();
    }
}

fn sleep_interruptible(stop: &AtomicBool, total: Duration) {
    let step = Duration::from_millis(120);
    let mut elapsed = Duration::ZERO;
    while elapsed < total && !stop.load(Ordering::SeqCst) {
        let nap = (total - elapsed).min(step);
        thread::sleep(nap);
        elapsed += nap;
    }
}

enum SubscribeOutcome {
    /// Stream disconnected normally or port changed; retry with short backoff.
    Disconnected,
    /// Peer does not support `subscribe` (v1 bridge / legacy Tcl socket); back off longer.
    Unsupported,
    /// Connect failed (bridge not running); retry with backoff.
    Unreachable,
}

fn current_unix_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0)
}

fn connect_and_stream(
    port: u16,
    stop: &AtomicBool,
    watch_port: Option<&AtomicU16>,
    mut on_connected: impl FnMut(),
    mut on_event: impl FnMut(BridgeEventEnvelope),
) -> SubscribeOutcome {
    let addr = SocketAddr::V4(SocketAddrV4::new(Ipv4Addr::LOCALHOST, port));
    let Ok(mut stream) = TcpStream::connect_timeout(&addr, CONNECT_TIMEOUT) else {
        return SubscribeOutcome::Unreachable;
    };
    let _ = stream.set_read_timeout(Some(HANDSHAKE_TIMEOUT));
    let _ = stream.set_write_timeout(Some(HANDSHAKE_TIMEOUT));

    let Ok(reader_stream) = stream.try_clone() else {
        return SubscribeOutcome::Disconnected;
    };
    let mut reader = BufReader::new(reader_stream);
    let handshake_deadline = Instant::now() + HANDSHAKE_TIMEOUT;
    let mut line_buf = Vec::new();

    // 1. Read HMAC challenge
    let Some(challenge_line) = bridge::read_bounded_line_into(
        &mut reader,
        &mut line_buf,
        MAX_HANDSHAKE_LINE_BYTES,
        Some(handshake_deadline),
    )
    .ok()
    .flatten() else {
        return SubscribeOutcome::Disconnected;
    };
    let challenge = serde_json::from_str::<Value>(challenge_line.trim())
        .ok()
        .and_then(|v| v.get("challenge").and_then(Value::as_str).map(str::to_string))
        .unwrap_or_default();
    if challenge.is_empty() {
        return SubscribeOutcome::Unsupported;
    }
    let Ok(hmac_hex) = bridge::compute_hmac_for_challenge(&challenge) else {
        return SubscribeOutcome::Disconnected;
    };

    // 2. Preflight `ping` capability check before sending `subscribe` so legacy v1
    //    bridges (which forward unknown commands to Allegro SKILL) never see `subscribe`.
    let ping_req = json!({
        "id": format!("cap-{}-{}", port, std::process::id()),
        "command": "ping",
        "hmac": hmac_hex
    });
    let Ok(mut ping_bytes) = serde_json::to_vec(&ping_req) else {
        return SubscribeOutcome::Disconnected;
    };
    ping_bytes.push(b'\n');
    if stream.write_all(&ping_bytes).is_err() {
        return SubscribeOutcome::Disconnected;
    }

    line_buf.clear();
    let Some(ping_line) = bridge::read_bounded_line_into(
        &mut reader,
        &mut line_buf,
        MAX_HANDSHAKE_LINE_BYTES,
        Some(handshake_deadline),
    )
    .ok()
    .flatten() else {
        return SubscribeOutcome::Disconnected;
    };
    let ping_resp = serde_json::from_str::<Value>(ping_line.trim()).ok();
    let protocol_ver = ping_resp
        .as_ref()
        .and_then(|v| v.get("result"))
        .and_then(|r| r.get("protocol"))
        .and_then(Value::as_u64)
        .unwrap_or(1);
    if protocol_ver < 2 {
        return SubscribeOutcome::Unsupported;
    }

    // 3. Peer advertises protocol >= 2: send `subscribe` on the authenticated connection
    let req = json!({
        "id": format!("sub-{}-{}", port, std::process::id()),
        "command": "subscribe",
        "params": { "topics": ["*"] }
    });
    let Ok(mut line_bytes) = serde_json::to_vec(&req) else {
        return SubscribeOutcome::Disconnected;
    };
    line_bytes.push(b'\n');
    if stream.write_all(&line_bytes).is_err() {
        return SubscribeOutcome::Disconnected;
    }

    // 4. Read subscribe ack
    line_buf.clear();
    let Some(ack_line) = bridge::read_bounded_line_into(
        &mut reader,
        &mut line_buf,
        MAX_HANDSHAKE_LINE_BYTES,
        Some(handshake_deadline),
    )
    .ok()
    .flatten() else {
        return SubscribeOutcome::Disconnected;
    };
    let ack = serde_json::from_str::<Value>(ack_line.trim()).ok();
    let subscribed_ok = ack
        .as_ref()
        .and_then(|v| v.get("status").and_then(Value::as_str))
        .map(|s| s.eq_ignore_ascii_case("OK"))
        .unwrap_or(false);
    if !subscribed_ok {
        return SubscribeOutcome::Unsupported;
    }

    on_connected();

    // 5. Switch to short read timeout for responsive shutdown & port switching
    let _ = reader.get_ref().set_read_timeout(Some(READ_POLL_TIMEOUT));
    line_buf.clear();
    while !stop.load(Ordering::SeqCst) {
        if let Some(target_port) = watch_port {
            let current = target_port.load(Ordering::SeqCst);
            if current != 0 && current != port {
                return SubscribeOutcome::Disconnected;
            }
        }
        match bridge::read_bounded_line_into(&mut reader, &mut line_buf, MAX_EVENT_LINE_BYTES, None) {
            Ok(None) => return SubscribeOutcome::Disconnected,
            Ok(Some(line)) => {
                let trimmed = line.trim();
                if trimmed.is_empty() {
                    continue;
                }
                if let Ok(envelope) = serde_json::from_str::<BridgeEventEnvelope>(trimmed) {
                    on_event(envelope);
                }
            }
            Err(err)
                if matches!(
                    err.kind(),
                    ErrorKind::WouldBlock | ErrorKind::TimedOut | ErrorKind::Interrupted
                ) =>
            {
                continue;
            }
            Err(_) => return SubscribeOutcome::Disconnected,
        }
    }
    SubscribeOutcome::Disconnected
}

fn run_allegro_event_loop(
    app: AppHandle,
    stop: Arc<AtomicBool>,
    desired_port: Arc<AtomicU16>,
) {
    let mut backoff_ms: u64 = 1000;
    while !stop.load(Ordering::SeqCst) {
        let port = {
            let pinned = desired_port.load(Ordering::SeqCst);
            if pinned > 0 {
                pinned
            } else {
                bridge::peek_preferred_allegro_port().unwrap_or(0)
            }
        };
        if port == 0 {
            sleep_interruptible(&stop, Duration::from_millis(1500));
            continue;
        }

        let app_for_emit = app.clone();
        let mut received_any = false;
        let outcome = connect_and_stream(
            port,
            &stop,
            Some(&desired_port),
            || {},
            |envelope| {
                received_any = true;
                if envelope.event == "design.changed" {
                    bridge::invalidate_allegro_session_cache();
                    crate::layer_view::refresh_env_profile_async(app_for_emit.clone());
                } else if matches!(
                    envelope.event.as_str(),
                    "pick.result" | "pick.cancelled" | "pick.completed" | "plugin.pick"
                ) {
                    let ext_state = app_for_emit.state::<crate::extension_runtime::ExtensionRuntimeState>();
                    if let Some(pick_evt) = crate::extension_runtime::pick_session::handle_incoming_pick_event(
                        &ext_state,
                        &envelope.instance_id,
                        &envelope.event,
                        &envelope.payload,
                    ) {
                        let _ = app_for_emit.emit(
                            crate::extension_runtime::pick_session::PLUGIN_PICK_EVENT_CHANNEL,
                            &pick_evt,
                        );
                    }
                }
                let _ = app_for_emit.emit(ALLEGRO_BRIDGE_EVENT_CHANNEL, &envelope);
            },
        );

        if stop.load(Ordering::SeqCst) {
            break;
        }

        match outcome {
            SubscribeOutcome::Unsupported => {
                sleep_interruptible(&stop, LEGACY_BACKOFF);
            }
            SubscribeOutcome::Unreachable => {
                backoff_ms = (backoff_ms * 2).min(4000);
                sleep_interruptible(&stop, Duration::from_millis(backoff_ms));
            }
            SubscribeOutcome::Disconnected => {
                if received_any {
                    backoff_ms = 500;
                }
                // Bridge disconnected or port switched: unwind Allegro-scoped cleanups
                // (skipped during app exit since SessionScopeModule handles final teardown).
                let disposed = app.state::<SessionScopeManager>().dispose_prefix("allegro:");
                if disposed > 0 {
                    log::info!(
                        "[bridge-events] Allegro port {} disconnected; disposed {} session cleanup(s)",
                        port,
                        disposed
                    );
                }
                sleep_interruptible(&stop, Duration::from_millis(backoff_ms));
                backoff_ms = (backoff_ms * 2).min(4000);
            }
        }
    }
}

fn run_capture_event_loop(app: AppHandle, stop: Arc<AtomicBool>) {
    let mut backoff_ms: u64 = 1500;
    while !stop.load(Ordering::SeqCst) {
        let app_for_connect = app.clone();
        let app_for_emit = app.clone();
        let mut received_any = false;
        let mut was_connected = false;
        let outcome = connect_and_stream(
            CAPTURE_BRIDGE_PORT,
            &stop,
            None,
            || {
                was_connected = true;
                bridge::invalidate_capture_design_cache();
                let app_for_host = app_for_connect.clone();
                thread::spawn(move || {
                    if !crate::lifecycle::is_exiting() {
                        crate::capture_tooltip::notify_capture_bridge_connected(&app_for_host);
                    }
                });
                let connected_evt = BridgeEventEnvelope {
                    event: "capture.bridge.connected".to_string(),
                    ts: current_unix_ms(),
                    bridge: "boomflow-capture-bridge".to_string(),
                    port: CAPTURE_BRIDGE_PORT,
                    instance_id: String::new(),
                    payload: json!({ "connected": true }),
                };
                let _ = app_for_connect.emit(CAPTURE_BRIDGE_EVENT_CHANNEL, &connected_evt);
            },
            |envelope| {
                received_any = true;
                if envelope.event == "capture.design.changed" {
                    bridge::invalidate_capture_design_cache();
                } else if envelope.event == "capture.hover.part" {
                    crate::capture_tooltip::handle_capture_hover_part_event(
                        &app_for_emit,
                        &envelope.payload,
                    );
                } else if envelope.event == "capture.select.part" {
                    crate::capture_tooltip::handle_capture_select_part_event(
                        &app_for_emit,
                        &envelope.payload,
                    );
                } else if envelope.event == "capture.select.cleared" {
                    crate::capture_tooltip::handle_capture_select_cleared_event(
                        &app_for_emit,
                        &envelope.payload,
                    );
                }
                let _ = app_for_emit.emit(CAPTURE_BRIDGE_EVENT_CHANNEL, &envelope);
            },
        );

        if stop.load(Ordering::SeqCst) {
            break;
        }

        match outcome {
            SubscribeOutcome::Unsupported => {
                sleep_interruptible(&stop, LEGACY_BACKOFF);
            }
            SubscribeOutcome::Unreachable => {
                backoff_ms = (backoff_ms * 2).min(5000);
                sleep_interruptible(&stop, Duration::from_millis(backoff_ms));
            }
            SubscribeOutcome::Disconnected => {
                if was_connected || received_any {
                    backoff_ms = 500;
                }
                if was_connected {
                    bridge::invalidate_capture_design_cache();
                    let disconnected_evt = BridgeEventEnvelope {
                        event: "capture.bridge.disconnected".to_string(),
                        ts: current_unix_ms(),
                        bridge: "boomflow-capture-bridge".to_string(),
                        port: CAPTURE_BRIDGE_PORT,
                        instance_id: String::new(),
                        payload: json!({ "connected": false }),
                    };
                    let _ = app.emit(CAPTURE_BRIDGE_EVENT_CHANNEL, &disconnected_evt);
                }
                crate::capture_tooltip::notify_capture_bridge_disconnected(&app);
                let _ = app.state::<SessionScopeManager>().dispose_prefix("capture:");
                sleep_interruptible(&stop, Duration::from_millis(backoff_ms));
                backoff_ms = (backoff_ms * 2).min(5000);
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::BufRead;
    use std::net::TcpListener;

    #[test]
    fn legacy_v1_bridge_never_receives_subscribe_command() {
        let listener = TcpListener::bind("127.0.0.1:0").expect("bind test listener");
        let port = listener.local_addr().unwrap().port();
        let received_commands = Arc::new(Mutex::new(Vec::<String>::new()));
        let rec_clone = Arc::clone(&received_commands);

        let server = thread::spawn(move || {
            let (mut sock, _) = listener.accept().expect("accept");
            sock.write_all(b"{\"challenge\":\"deadbeef\"}\n").unwrap();
            let mut reader = BufReader::new(sock.try_clone().unwrap());
            let mut line = String::new();
            while reader.read_line(&mut line).unwrap_or(0) > 0 {
                if let Ok(req) = serde_json::from_str::<Value>(line.trim()) {
                    let cmd = req
                        .get("command")
                        .and_then(Value::as_str)
                        .unwrap_or("")
                        .to_string();
                    rec_clone.lock().unwrap().push(cmd.clone());
                    if cmd == "ping" {
                        let id = req.get("id").and_then(Value::as_str).unwrap_or("1");
                        let resp = json!({
                            "id": id,
                            "status": "OK",
                            "result": { "pong": true, "bridge": "boomflow-allegro-bridge" }
                        });
                        let mut bytes = serde_json::to_vec(&resp).unwrap();
                        bytes.push(b'\n');
                        let _ = sock.write_all(&bytes);
                    }
                }
                line.clear();
            }
        });

        let stop = AtomicBool::new(false);
        let outcome = connect_and_stream(port, &stop, None, || {}, |_| {});
        let _ = server.join();

        assert!(matches!(outcome, SubscribeOutcome::Unsupported));
        assert_eq!(*received_commands.lock().unwrap(), vec!["ping"]);
    }

    #[test]
    fn v2_bridge_subscribes_and_streams_events() {
        let listener = TcpListener::bind("127.0.0.1:0").expect("bind test listener");
        let port = listener.local_addr().unwrap().port();

        let server = thread::spawn(move || {
            let (mut sock, _) = listener.accept().expect("accept");
            sock.write_all(b"{\"challenge\":\"cafebabe\"}\n").unwrap();
            let mut reader = BufReader::new(sock.try_clone().unwrap());

            let mut ping_line = String::new();
            reader.read_line(&mut ping_line).unwrap();
            let ping_req: Value = serde_json::from_str(ping_line.trim()).unwrap();
            assert_eq!(ping_req["command"], "ping");
            let ping_resp = json!({
                "id": ping_req["id"],
                "status": "OK",
                "result": { "pong": true, "protocol": 2 }
            });
            let mut b = serde_json::to_vec(&ping_resp).unwrap();
            b.push(b'\n');
            sock.write_all(&b).unwrap();

            let mut sub_line = String::new();
            reader.read_line(&mut sub_line).unwrap();
            let sub_req: Value = serde_json::from_str(sub_line.trim()).unwrap();
            assert_eq!(sub_req["command"], "subscribe");
            let sub_resp = json!({
                "id": sub_req["id"],
                "status": "OK",
                "result": { "subscribed": true, "protocol": 2 }
            });
            let mut b2 = serde_json::to_vec(&sub_resp).unwrap();
            b2.push(b'\n');
            sock.write_all(&b2).unwrap();

            let ev = json!({
                "event": "design.changed",
                "ts": 123456,
                "bridge": "boomflow-allegro-bridge",
                "port": port,
                "instanceId": "inst-1",
                "payload": { "designName": "demo.brd" }
            });
            let mut b3 = serde_json::to_vec(&ev).unwrap();
            b3.push(b'\n');
            sock.write_all(&b3).unwrap();
        });

        let stop = AtomicBool::new(false);
        let mut connected_count = 0;
        let mut received = Vec::new();
        let outcome = connect_and_stream(
            port,
            &stop,
            None,
            || {
                connected_count += 1;
            },
            |evt| {
                received.push(evt);
            },
        );
        let _ = server.join();

        assert!(matches!(outcome, SubscribeOutcome::Disconnected));
        assert_eq!(connected_count, 1);
        assert_eq!(received.len(), 1);
        assert_eq!(received[0].event, "design.changed");
        assert_eq!(received[0].payload["designName"], "demo.brd");
    }

    #[test]
    fn v2_bridge_preserves_fragmented_event_across_poll_timeout_and_ignores_corrupt_lines() {
        let listener = TcpListener::bind("127.0.0.1:0").expect("bind frag event listener");
        let port = listener.local_addr().unwrap().port();

        let server = thread::spawn(move || {
            let (mut sock, _) = listener.accept().expect("accept");
            sock.write_all(b"{\"challenge\":\"frag1\"}\n").unwrap();
            let mut reader = BufReader::new(sock.try_clone().unwrap());

            let mut ping_line = String::new();
            reader.read_line(&mut ping_line).unwrap();
            let ping_req: Value = serde_json::from_str(ping_line.trim()).unwrap();
            let ping_resp = json!({
                "id": ping_req["id"],
                "status": "OK",
                "result": { "pong": true, "protocol": 2 }
            });
            let mut b = serde_json::to_vec(&ping_resp).unwrap();
            b.push(b'\n');
            sock.write_all(&b).unwrap();

            let mut sub_line = String::new();
            reader.read_line(&mut sub_line).unwrap();
            let sub_req: Value = serde_json::from_str(sub_line.trim()).unwrap();
            let sub_resp = json!({
                "id": sub_req["id"],
                "status": "OK",
                "result": { "subscribed": true, "protocol": 2 }
            });
            let mut b2 = serde_json::to_vec(&sub_resp).unwrap();
            b2.push(b'\n');
            sock.write_all(&b2).unwrap();

            // Send blank + malformed line (must be ignored safely)
            sock.write_all(b"\n{not-json}\n").unwrap();

            // Send first event split across READ_POLL_TIMEOUT (600ms) so reader hits TimedOut mid-line
            let ev1 = serde_json::to_string(&json!({
                "event": "design.changed",
                "ts": 1,
                "bridge": "boomflow-allegro-bridge",
                "port": port,
                "instanceId": "inst-frag",
                "payload": { "designName": "split.brd" }
            }))
            .unwrap()
                + "\n";
            let mid = ev1.len() / 2;
            sock.write_all(&ev1.as_bytes()[..mid]).unwrap();
            sock.flush().unwrap();
            thread::sleep(READ_POLL_TIMEOUT + Duration::from_millis(120));
            sock.write_all(&ev1.as_bytes()[mid..]).unwrap();

            // Send second event immediately after
            let ev2 = serde_json::to_string(&json!({
                "event": "pick.state",
                "ts": 2,
                "bridge": "boomflow-allegro-bridge",
                "port": port,
                "instanceId": "inst-frag",
                "payload": { "active": true }
            }))
            .unwrap()
                + "\n";
            sock.write_all(ev2.as_bytes()).unwrap();
            sock.flush().unwrap();
        });

        let stop = AtomicBool::new(false);
        let mut received = Vec::new();
        let outcome = connect_and_stream(
            port,
            &stop,
            None,
            || {},
            |evt| {
                received.push(evt);
            },
        );
        let _ = server.join();

        assert!(matches!(outcome, SubscribeOutcome::Disconnected));
        assert_eq!(received.len(), 2);
        assert_eq!(received[0].event, "design.changed");
        assert_eq!(received[0].payload["designName"], "split.brd");
        assert_eq!(received[1].event, "pick.state");
    }

    #[test]
    fn connect_and_stream_aborts_on_oversized_handshake_frame() {
        let listener = TcpListener::bind("127.0.0.1:0").expect("bind flood handshake");
        let port = listener.local_addr().unwrap().port();
        let server = thread::spawn(move || {
            if let Ok((mut sock, _)) = listener.accept() {
                let flood = vec![b'X'; MAX_HANDSHAKE_LINE_BYTES + 4096];
                let _ = sock.write_all(&flood);
            }
        });

        let started = Instant::now();
        let stop = AtomicBool::new(false);
        let outcome = connect_and_stream(port, &stop, None, || {}, |_| {});
        let _ = server.join();

        assert!(matches!(outcome, SubscribeOutcome::Disconnected));
        assert!(started.elapsed() < Duration::from_secs(1));
    }
}
