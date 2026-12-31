//! Context-aware window-scoped global hotkey runtime for BoomFlow WebUI plugins (`sdk.hotkey.v1`).
//!
//! Security & reliability invariants:
//! - Uses `SetWindowsHookExW(WH_KEYBOARD_LL)` lazily: the hook thread only runs when at least
//!   one mounted WebUI plugin session has active, unpaused bindings, and stops immediately when
//!   all bindings are cleared, paused, or unmounted.
//! - Strictly foreground-scoped: plugins may ONLY intercept shortcuts when the requested Cadence
//!   EDA window (`capture`, `allegro`, `cadence`) and/or `boomflow` itself is the active
//!   foreground window. Unscoped global capture across unrelated Windows apps is never permitted.
//! - Reuses `capture_hotkey::parse_shortcut` (requiring Ctrl/Alt for non-function keys and
//!   rejecting Win/Meta and Alt+F4) and additionally blocks bare `Ctrl+C/V/X/Z/Y/A/S` and
//!   `Alt+Tab`/`Alt+Esc`/`Ctrl+Esc`/`Ctrl+Alt+Del`.
//! - Preserves Allegro 17.2 Qt4 crash protection: never injects synthetic `VK 0xE8` Alt-mask
//!   keystrokes when an Allegro PCB executable is in the foreground.
//! - Bindings are strictly owned by `session_nonce` and automatically purged on WebUI unmount,
//!   session eviction, plugin disable/uninstall/revocation, Safe Mode, and application exit.

use std::{
    collections::{BTreeMap, HashSet},
    path::Path,
    sync::{
        atomic::{AtomicBool, Ordering},
        mpsc, LazyLock, Mutex,
    },
    thread::{self, JoinHandle},
    time::{Duration, Instant},
};

use serde::{Deserialize, Serialize};
use tauri::{AppHandle, Emitter};

use crate::{
    capture_hotkey::{self, ParsedShortcut, MOD_ALT, MOD_CTRL},
    error::{CommandError, CommandResult},
};

pub const PLUGIN_HOTKEY_EVENT: &str = "plugin://hotkey-event";
pub const MAX_HOTKEYS_PER_SESSION: usize = 16;
const MAX_LABEL_CHARS: usize = 64;
const TRIGGER_DEBOUNCE: Duration = Duration::from_millis(220);

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum PluginHotkeyScope {
    Capture,
    Allegro,
    Cadence,
    Boomflow,
}

impl Default for PluginHotkeyScope {
    fn default() -> Self {
        Self::Cadence
    }
}

impl PluginHotkeyScope {
    pub fn parse(raw: Option<&str>) -> CommandResult<Self> {
        let Some(text) = raw.map(str::trim).filter(|s| !s.is_empty()) else {
            return Ok(Self::Cadence);
        };
        match text.to_ascii_lowercase().as_str() {
            "capture" => Ok(Self::Capture),
            "allegro" => Ok(Self::Allegro),
            "cadence" => Ok(Self::Cadence),
            "boomflow" => Ok(Self::Boomflow),
            other => Err(CommandError::new(
                "HOTKEY_INVALID_SCOPE",
                "Invalid plugin hotkey scope. Expected 'capture', 'allegro', 'cadence', or 'boomflow'.",
                other.to_string(),
            )),
        }
    }

    pub fn matches_foreground(self, fg: ForegroundTarget, include_boomflow: bool) -> bool {
        match fg {
            ForegroundTarget::Capture => matches!(self, Self::Capture | Self::Cadence),
            ForegroundTarget::Allegro => matches!(self, Self::Allegro | Self::Cadence),
            ForegroundTarget::Boomflow => self == Self::Boomflow || include_boomflow,
            ForegroundTarget::Other => false,
        }
    }

    pub fn overlaps_with(
        self,
        include_bf_a: bool,
        other: Self,
        include_bf_b: bool,
    ) -> bool {
        let targets = [
            ForegroundTarget::Capture,
            ForegroundTarget::Allegro,
            ForegroundTarget::Boomflow,
        ];
        targets.iter().any(|&fg| {
            self.matches_foreground(fg, include_bf_a)
                && other.matches_foreground(fg, include_bf_b)
        })
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ForegroundTarget {
    Capture,
    Allegro,
    Boomflow,
    Other,
}

impl ForegroundTarget {
    pub fn as_source_str(self) -> &'static str {
        match self {
            Self::Capture => "capture",
            Self::Allegro => "allegro",
            Self::Boomflow => "boomflow",
            Self::Other => "other",
        }
    }
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PluginHotkeyBindingInput {
    pub action: String,
    pub shortcut: String,
    #[serde(default)]
    pub label: Option<String>,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PluginHotkeySyncPayload {
    #[serde(default)]
    pub enabled: bool,
    #[serde(default)]
    pub scope: Option<String>,
    #[serde(default = "default_true")]
    pub include_boomflow: bool,
    #[serde(default)]
    pub bindings: Vec<PluginHotkeyBindingInput>,
}

fn default_true() -> bool {
    true
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PluginHotkeyBindingDto {
    pub action: String,
    pub shortcut: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub label: Option<String>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PluginHotkeyConflictDto {
    pub action: String,
    pub shortcut: String,
    pub owner: String,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PluginHotkeyStatusDto {
    pub active: bool,
    pub supported: bool,
    pub paused: bool,
    pub scope: PluginHotkeyScope,
    pub include_boomflow: bool,
    pub bound_count: usize,
    pub bindings: Vec<PluginHotkeyBindingDto>,
    pub conflicts: Vec<PluginHotkeyConflictDto>,
    pub warning: Option<String>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PluginHotkeyEventPayload {
    pub session_nonce: String,
    pub plugin_id: String,
    pub action: String,
    pub shortcut: String,
    pub source: String,
    pub ts: u64,
}

#[derive(Debug, Clone)]
struct RegisteredBinding {
    action: String,
    parsed: ParsedShortcut,
    label: Option<String>,
}

#[derive(Debug, Clone)]
struct SessionHotkeyConfig {
    plugin_id: String,
    enabled: bool,
    paused: bool,
    scope: PluginHotkeyScope,
    include_boomflow: bool,
    bindings: Vec<RegisteredBinding>,
}

#[derive(Default)]
struct HookSharedTable {
    sessions: BTreeMap<String, SessionHotkeyConfig>,
    held_vks: HashSet<u32>,
    last_trigger: Option<(String, String, Instant)>,
}

impl HookSharedTable {
    fn total_active_unpaused_bindings(&self) -> usize {
        self.sessions
            .values()
            .filter(|s| s.enabled && !s.paused)
            .map(|s| s.bindings.len())
            .sum()
    }
}

struct DispatchEvent {
    session_nonce: String,
    plugin_id: String,
    action: String,
    shortcut: String,
    source: &'static str,
    mask_alt_menu: bool,
    ts: u64,
}

#[derive(Default)]
struct HookRuntimeInner {
    #[cfg(windows)]
    hook: Option<win_hook::HookRunner>,
    dispatcher: Option<JoinHandle<()>>,
}

static HOOK_TABLE: LazyLock<Mutex<HookSharedTable>> =
    LazyLock::new(|| Mutex::new(HookSharedTable::default()));
static HOOK_PAUSED_ALL: AtomicBool = AtomicBool::new(true);
static HOOK_RUNTIME: LazyLock<Mutex<HookRuntimeInner>> =
    LazyLock::new(|| Mutex::new(HookRuntimeInner::default()));
static DISPATCH_TX: LazyLock<Mutex<Option<mpsc::SyncSender<DispatchEvent>>>> =
    LazyLock::new(|| Mutex::new(None));

/// Classifies an executable path into Capture, Allegro, or Other.
pub fn classify_cadence_executable(exe_path: &str) -> ForegroundTarget {
    let trimmed = exe_path.trim();
    if trimmed.is_empty() {
        return ForegroundTarget::Other;
    }
    if crate::layer_view::is_allegro_process_path(trimmed) {
        return ForegroundTarget::Allegro;
    }
    let file_name = Path::new(trimmed)
        .file_name()
        .and_then(|s| s.to_str())
        .unwrap_or(trimmed)
        .to_ascii_lowercase();
    match file_name.as_str() {
        "capture.exe" | "orcad.exe" | "cis.exe" | "pspice.exe" => ForegroundTarget::Capture,
        _ => ForegroundTarget::Other,
    }
}

pub fn validate_action_id(raw: &str) -> CommandResult<String> {
    let trimmed = raw.trim();
    if trimmed.is_empty()
        || trimmed.len() > 64
        || !trimmed
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'_' | b'-' | b'.' | b':'))
    {
        return Err(CommandError::new(
            "HOTKEY_INVALID_ACTION",
            "Plugin hotkey action ID must be 1-64 ASCII characters matching [A-Za-z0-9_.:-].",
            raw.to_string(),
        ));
    }
    Ok(trimmed.to_string())
}

fn sanitize_label(raw: Option<&str>) -> Option<String> {
    let text = raw?.replace(['\r', '\n', '\t'], " ");
    let trimmed = text.trim();
    if trimmed.is_empty() {
        return None;
    }
    Some(trimmed.chars().take(MAX_LABEL_CHARS).collect())
}

pub fn parse_plugin_shortcut(raw: &str) -> Result<ParsedShortcut, String> {
    let parsed = capture_hotkey::parse_shortcut(raw)?;
    // Block critical OS combos
    if (parsed.modifiers == MOD_ALT && matches!(parsed.vk, 0x09 | 0x1B | 0x73))
        || (parsed.modifiers == MOD_CTRL && parsed.vk == 0x1B)
        || (parsed.modifiers == (MOD_CTRL | MOD_ALT) && parsed.vk == 0x2E)
    {
        return Err(format!("{} is reserved by Windows.", parsed.canonical));
    }
    // Block bare Ctrl+A/C/S/V/X/Y/Z so plugins cannot hijack basic clipboard/undo/save keys
    if parsed.modifiers == MOD_CTRL
        && matches!(parsed.vk, 0x41 | 0x43 | 0x53 | 0x56 | 0x58 | 0x59 | 0x5A)
    {
        let key_part = parsed.canonical.rsplit('+').next().unwrap_or("");
        return Err(format!(
            "{} is reserved for standard editing shortcuts; add Shift or Alt (e.g. Ctrl+Shift+{}).",
            parsed.canonical, key_part
        ));
    }
    Ok(parsed)
}

#[cfg(windows)]
mod win_hook {
    use std::{
        ffi::c_void,
        mem::size_of,
        sync::{
            atomic::{AtomicU32, Ordering},
            mpsc,
        },
        thread::{self, JoinHandle},
        time::Instant,
    };

    use crate::capture_hotkey::{MOD_ALT, MOD_CTRL, MOD_SHIFT};

    use super::{
        classify_cadence_executable, DispatchEvent, ForegroundTarget, DISPATCH_TX, HOOK_PAUSED_ALL,
        HOOK_TABLE, TRIGGER_DEBOUNCE,
    };
    use crate::extension_runtime::journal::now_epoch_ms;

    type Hhook = *mut c_void;
    type Hwnd = *mut c_void;
    type Handle = *mut c_void;
    type Hinstance = *mut c_void;
    type Lresult = isize;
    type Wparam = usize;
    type Lparam = isize;

    const WH_KEYBOARD_LL: i32 = 13;
    const HC_ACTION: i32 = 0;
    const WM_KEYDOWN: usize = 0x0100;
    const WM_KEYUP: usize = 0x0101;
    const WM_SYSKEYDOWN: usize = 0x0104;
    const WM_SYSKEYUP: usize = 0x0105;
    const WM_QUIT: u32 = 0x0012;
    const LLKHF_INJECTED: u32 = 0x0000_0010;

    const VK_SHIFT: i32 = 0x10;
    const VK_CONTROL: i32 = 0x11;
    const VK_MENU: i32 = 0x12;
    const VK_LWIN: i32 = 0x5B;
    const VK_RWIN: i32 = 0x5C;
    const VK_ALT_MASK_KEY: u16 = 0xE8;

    const PROCESS_QUERY_LIMITED_INFORMATION: u32 = 0x1000;
    const INPUT_KEYBOARD: u32 = 1;
    const KEYEVENTF_KEYUP: u32 = 0x0002;

    #[repr(C)]
    struct KbdLlHookStruct {
        vk_code: u32,
        scan_code: u32,
        flags: u32,
        time: u32,
        dw_extra_info: usize,
    }

    #[repr(C)]
    struct Point {
        x: i32,
        y: i32,
    }

    #[repr(C)]
    struct Msg {
        hwnd: Hwnd,
        message: u32,
        w_param: Wparam,
        l_param: Lparam,
        time: u32,
        pt: Point,
        l_private: u32,
    }

    #[repr(C)]
    #[derive(Clone, Copy)]
    struct MouseInput {
        dx: i32,
        dy: i32,
        mouse_data: u32,
        dw_flags: u32,
        time: u32,
        dw_extra_info: usize,
    }

    #[repr(C)]
    #[derive(Clone, Copy)]
    struct KeybdInput {
        w_vk: u16,
        w_scan: u16,
        dw_flags: u32,
        time: u32,
        dw_extra_info: usize,
    }

    #[repr(C)]
    union InputUnion {
        mi: MouseInput,
        ki: KeybdInput,
    }

    #[repr(C)]
    pub(super) struct Input {
        r#type: u32,
        u: InputUnion,
    }

    #[link(name = "user32")]
    extern "system" {
        fn SetWindowsHookExW(
            id_hook: i32,
            lpfn: unsafe extern "system" fn(i32, Wparam, Lparam) -> Lresult,
            hmod: Hinstance,
            dw_thread_id: u32,
        ) -> Hhook;
        fn UnhookWindowsHookEx(hhk: Hhook) -> i32;
        fn CallNextHookEx(hhk: Hhook, n_code: i32, w_param: Wparam, l_param: Lparam) -> Lresult;
        fn PeekMessageW(
            lp_msg: *mut Msg,
            hwnd: Hwnd,
            min: u32,
            max: u32,
            w_remove_msg: u32,
        ) -> i32;
        fn GetMessageW(lp_msg: *mut Msg, hwnd: Hwnd, min: u32, max: u32) -> i32;
        fn PostThreadMessageW(id_thread: u32, msg: u32, w_param: Wparam, l_param: Lparam) -> i32;
        fn GetAsyncKeyState(v_key: i32) -> i16;
        fn GetForegroundWindow() -> Hwnd;
        fn GetWindowThreadProcessId(hwnd: Hwnd, lpdw_process_id: *mut u32) -> u32;
        fn SendInput(c_inputs: u32, p_inputs: *const Input, cb_size: i32) -> u32;
    }

    #[link(name = "kernel32")]
    extern "system" {
        fn GetCurrentThreadId() -> u32;
        fn GetModuleHandleW(lp_module_name: *const u16) -> Hinstance;
        fn OpenProcess(dw_desired_access: u32, b_inherit_handle: i32, dw_process_id: u32) -> Handle;
        fn QueryFullProcessImageNameW(
            h_process: Handle,
            dw_flags: u32,
            lp_exe_name: *mut u16,
            lpdw_size: *mut u32,
        ) -> i32;
        fn CloseHandle(h_object: Handle) -> i32;
    }

    static HOOK_THREAD_ID: AtomicU32 = AtomicU32::new(0);

    fn key_down(vk: i32) -> bool {
        unsafe { (GetAsyncKeyState(vk) as u16 & 0x8000) != 0 }
    }

    fn current_modifier_mask() -> Option<u8> {
        if key_down(VK_LWIN) || key_down(VK_RWIN) {
            return None;
        }
        let mut mask = 0u8;
        if key_down(VK_CONTROL) {
            mask |= MOD_CTRL;
        }
        if key_down(VK_MENU) {
            mask |= MOD_ALT;
        }
        if key_down(VK_SHIFT) {
            mask |= MOD_SHIFT;
        }
        Some(mask)
    }

    fn detect_foreground_target() -> ForegroundTarget {
        let hwnd = unsafe { GetForegroundWindow() };
        if hwnd.is_null() {
            return ForegroundTarget::Other;
        }
        let mut fg_pid = 0u32;
        unsafe {
            GetWindowThreadProcessId(hwnd, &mut fg_pid);
        }
        if fg_pid == 0 {
            return ForegroundTarget::Other;
        }
        if fg_pid == std::process::id() {
            return ForegroundTarget::Boomflow;
        }

        let handle = unsafe { OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, 0, fg_pid) };
        if handle.is_null() {
            return ForegroundTarget::Other;
        }
        let mut buf = [0u16; 512];
        let mut len = buf.len() as u32;
        let ok = unsafe { QueryFullProcessImageNameW(handle, 0, buf.as_mut_ptr(), &mut len) };
        unsafe {
            CloseHandle(handle);
        }
        if ok == 0 || len == 0 {
            return ForegroundTarget::Other;
        }
        let exe_path = String::from_utf16_lossy(&buf[..len as usize]);
        classify_cadence_executable(&exe_path)
    }

    pub fn mask_alt_menu_activation() {
        let inputs = [
            Input {
                r#type: INPUT_KEYBOARD,
                u: InputUnion {
                    ki: KeybdInput {
                        w_vk: VK_ALT_MASK_KEY,
                        w_scan: 0,
                        dw_flags: 0,
                        time: 0,
                        dw_extra_info: 0,
                    },
                },
            },
            Input {
                r#type: INPUT_KEYBOARD,
                u: InputUnion {
                    ki: KeybdInput {
                        w_vk: VK_ALT_MASK_KEY,
                        w_scan: 0,
                        dw_flags: KEYEVENTF_KEYUP,
                        time: 0,
                        dw_extra_info: 0,
                    },
                },
            },
        ];
        unsafe {
            SendInput(
                inputs.len() as u32,
                inputs.as_ptr(),
                size_of::<Input>() as i32,
            );
        }
    }

    unsafe extern "system" fn ll_keyboard_proc(
        n_code: i32,
        w_param: Wparam,
        l_param: Lparam,
    ) -> Lresult {
        if n_code != HC_ACTION || l_param == 0 {
            return CallNextHookEx(std::ptr::null_mut(), n_code, w_param, l_param);
        }

        let kb = &*(l_param as *const KbdLlHookStruct);
        if (kb.flags & LLKHF_INJECTED) != 0 {
            return CallNextHookEx(std::ptr::null_mut(), n_code, w_param, l_param);
        }

        if w_param == WM_KEYUP || w_param == WM_SYSKEYUP {
            if let Ok(mut table) = HOOK_TABLE.try_lock() {
                table.held_vks.remove(&kb.vk_code);
            }
            return CallNextHookEx(std::ptr::null_mut(), n_code, w_param, l_param);
        }

        if w_param != WM_KEYDOWN && w_param != WM_SYSKEYDOWN {
            return CallNextHookEx(std::ptr::null_mut(), n_code, w_param, l_param);
        }

        if HOOK_PAUSED_ALL.load(Ordering::Relaxed) {
            return CallNextHookEx(std::ptr::null_mut(), n_code, w_param, l_param);
        }

        let Some(modifiers) = current_modifier_mask() else {
            return CallNextHookEx(std::ptr::null_mut(), n_code, w_param, l_param);
        };

        let Ok(mut table) = HOOK_TABLE.try_lock() else {
            return CallNextHookEx(std::ptr::null_mut(), n_code, w_param, l_param);
        };

        // Fast-path check before querying Win32 foreground process.
        let has_candidate = table.sessions.values().any(|sess| {
            sess.enabled
                && !sess.paused
                && sess
                    .bindings
                    .iter()
                    .any(|b| b.parsed.vk == kb.vk_code && b.parsed.modifiers == modifiers)
        });
        if !has_candidate {
            return CallNextHookEx(std::ptr::null_mut(), n_code, w_param, l_param);
        }

        let fg = detect_foreground_target();
        if fg == ForegroundTarget::Other {
            return CallNextHookEx(std::ptr::null_mut(), n_code, w_param, l_param);
        }

        let matched = table.sessions.iter().find_map(|(nonce, sess)| {
            if !sess.enabled || sess.paused || !sess.scope.matches_foreground(fg, sess.include_boomflow)
            {
                return None;
            }
            sess.bindings
                .iter()
                .find(|b| b.parsed.vk == kb.vk_code && b.parsed.modifiers == modifiers)
                .map(|b| {
                    (
                        nonce.clone(),
                        sess.plugin_id.clone(),
                        b.action.clone(),
                        b.parsed.canonical.clone(),
                        b.parsed.modifiers,
                    )
                })
        });

        let Some((session_nonce, plugin_id, action, shortcut, matched_mods)) = matched else {
            return CallNextHookEx(std::ptr::null_mut(), n_code, w_param, l_param);
        };

        let already_held = !table.held_vks.insert(kb.vk_code);
        if already_held {
            return 1;
        }

        let now = Instant::now();
        if let Some((ref prev_nonce, ref prev_action, prev_at)) = table.last_trigger {
            if prev_nonce == &session_nonce
                && prev_action == &action
                && now.duration_since(prev_at) < TRIGGER_DEBOUNCE
            {
                return 1;
            }
        }
        table.last_trigger = Some((session_nonce.clone(), action.clone(), now));
        drop(table);

        // Never inject VK 0xE8 into Allegro Qt4 (prevents Allegro 17.2 crash on WM_SYSKEYDOWN).
        let allow_alt_mask = fg != ForegroundTarget::Allegro;

        if let Ok(tx_guard) = DISPATCH_TX.try_lock() {
            if let Some(ref tx) = *tx_guard {
                let _ = tx.try_send(DispatchEvent {
                    session_nonce,
                    plugin_id,
                    action,
                    shortcut,
                    source: fg.as_source_str(),
                    mask_alt_menu: allow_alt_mask && (matched_mods & MOD_ALT) != 0,
                    ts: now_epoch_ms(),
                });
            }
        }

        1
    }

    pub struct HookRunner {
        thread_id: u32,
        handle: Option<JoinHandle<()>>,
    }

    impl HookRunner {
        pub fn start() -> Result<Self, String> {
            let (ready_tx, ready_rx) = mpsc::sync_channel::<Result<u32, String>>(1);
            let handle = thread::Builder::new()
                .name("boomflow-plugin-hotkey".into())
                .spawn(move || unsafe {
                    let tid = GetCurrentThreadId();
                    let mut msg: Msg = std::mem::zeroed();
                    PeekMessageW(&mut msg, std::ptr::null_mut(), 0, 0, 0);
                    let hmod = GetModuleHandleW(std::ptr::null());
                    let hhk = SetWindowsHookExW(WH_KEYBOARD_LL, ll_keyboard_proc, hmod, 0);
                    if hhk.is_null() {
                        let _ = ready_tx
                            .send(Err("SetWindowsHookExW(WH_KEYBOARD_LL) failed.".into()));
                        return;
                    }
                    HOOK_THREAD_ID.store(tid, Ordering::SeqCst);
                    let _ = ready_tx.send(Ok(tid));

                    while GetMessageW(&mut msg, std::ptr::null_mut(), 0, 0) > 0 {}

                    UnhookWindowsHookEx(hhk);
                    HOOK_THREAD_ID.store(0, Ordering::SeqCst);
                })
                .map_err(|e| format!("Failed to spawn plugin hotkey hook thread: {e}"))?;

            match ready_rx.recv() {
                Ok(Ok(thread_id)) => Ok(Self {
                    thread_id,
                    handle: Some(handle),
                }),
                Ok(Err(err)) => {
                    let _ = handle.join();
                    Err(err)
                }
                Err(_) => {
                    let _ = handle.join();
                    Err("Plugin hotkey hook thread exited unexpectedly during startup.".into())
                }
            }
        }

        pub fn stop(mut self) {
            let posted = unsafe { PostThreadMessageW(self.thread_id, WM_QUIT, 0, 0) };
            if let Some(handle) = self.handle.take() {
                if posted == 0 {
                    if handle.is_finished() {
                        let _ = handle.join();
                    }
                    return;
                }
                let deadline = Instant::now() + std::time::Duration::from_millis(300);
                while !handle.is_finished() && Instant::now() < deadline {
                    thread::sleep(std::time::Duration::from_millis(10));
                }
                if handle.is_finished() {
                    let _ = handle.join();
                }
            }
        }
    }

    pub(super) fn signal_stop_async() {
        let tid = HOOK_THREAD_ID.load(Ordering::SeqCst);
        if tid != 0 {
            unsafe {
                let _ = PostThreadMessageW(tid, WM_QUIT, 0, 0);
            }
        }
    }
}

/// Lock-free immediate pause + unhook signal safe to invoke on the main thread during app exit.
pub fn signal_hotkey_shutdown_now() {
    HOOK_PAUSED_ALL.store(true, Ordering::SeqCst);
    #[cfg(windows)]
    win_hook::signal_stop_async();
}

fn stop_hook_and_dispatcher(wait_dispatcher: bool) {
    HOOK_PAUSED_ALL.store(true, Ordering::SeqCst);
    if let Ok(mut tx_slot) = DISPATCH_TX.try_lock() {
        *tx_slot = None;
    }
    let runtime_guard = if wait_dispatcher {
        HOOK_RUNTIME.lock().ok()
    } else {
        HOOK_RUNTIME.try_lock().ok()
    };
    if let Some(mut inner) = runtime_guard {
        #[cfg(windows)]
        if let Some(runner) = inner.hook.take() {
            runner.stop();
        }
        if let Some(disp) = inner.dispatcher.take() {
            if wait_dispatcher {
                let deadline = Instant::now() + Duration::from_millis(500);
                while !disp.is_finished() && Instant::now() < deadline {
                    thread::sleep(Duration::from_millis(10));
                }
                if disp.is_finished() {
                    let _ = disp.join();
                }
            }
        }
    } else {
        #[cfg(windows)]
        win_hook::signal_stop_async();
    }
}

fn reconcile_hook_lifecycle(app: Option<&AppHandle>) -> (bool, Option<String>) {
    let total_active = HOOK_TABLE
        .lock()
        .map(|t| t.total_active_unpaused_bindings())
        .unwrap_or(0);

    if total_active == 0 {
        stop_hook_and_dispatcher(true);
        return (false, None);
    }

    HOOK_PAUSED_ALL.store(false, Ordering::SeqCst);

    #[cfg(not(windows))]
    {
        let _ = app;
        return (
            false,
            Some("Window-scoped plugin hotkeys are only supported on Windows.".to_string()),
        );
    }

    #[cfg(windows)]
    {
        let Some(app_handle) = app else {
            // Headless unit test without a live Tauri AppHandle: table stays active in memory.
            return (true, None);
        };

        let Ok(mut inner) = HOOK_RUNTIME.lock() else {
            return (false, Some("Plugin hotkey runtime lock poisoned.".to_string()));
        };

        if inner.dispatcher.is_none() {
            let (tx, rx) = mpsc::sync_channel::<DispatchEvent>(32);
            if let Ok(mut tx_slot) = DISPATCH_TX.lock() {
                *tx_slot = Some(tx);
            }
            let cloned_app = app_handle.clone();
            match thread::Builder::new()
                .name("boomflow-plugin-hotkey-dispatch".into())
                .spawn(move || {
                    while let Ok(evt) = rx.recv() {
                        if evt.mask_alt_menu {
                            win_hook::mask_alt_menu_activation();
                        }
                        let _ = cloned_app.emit(
                            PLUGIN_HOTKEY_EVENT,
                            PluginHotkeyEventPayload {
                                session_nonce: evt.session_nonce,
                                plugin_id: evt.plugin_id,
                                action: evt.action,
                                shortcut: evt.shortcut,
                                source: evt.source.to_string(),
                                ts: evt.ts,
                            },
                        );
                    }
                }) {
                Ok(disp) => inner.dispatcher = Some(disp),
                Err(err) => {
                    return (
                        false,
                        Some(format!("Failed to start plugin hotkey dispatcher: {err}")),
                    );
                }
            }
        }

        if inner.hook.is_none() {
            match win_hook::HookRunner::start() {
                Ok(runner) => inner.hook = Some(runner),
                Err(err) => return (false, Some(err)),
            }
        }

        (inner.hook.is_some(), None)
    }
}

fn detect_builtin_conflicts(
    scope: PluginHotkeyScope,
    include_boomflow: bool,
    bindings: &[RegisteredBinding],
) -> Vec<PluginHotkeyConflictDto> {
    let mut conflicts = Vec::new();
    let capture_overlaps = matches!(scope, PluginHotkeyScope::Capture | PluginHotkeyScope::Cadence)
        || include_boomflow
        || scope == PluginHotkeyScope::Boomflow;
    if capture_overlaps {
        let builtin_nc = capture_hotkey::active_bindings_snapshot();
        for b in bindings {
            if builtin_nc
                .iter()
                .any(|(_, sc)| sc.eq_ignore_ascii_case(&b.parsed.canonical))
            {
                conflicts.push(PluginHotkeyConflictDto {
                    action: b.action.clone(),
                    shortcut: b.parsed.canonical.clone(),
                    owner: "builtin:capture-nc".to_string(),
                });
            }
        }
    }
    conflicts
}

fn build_status_for_session(
    session_nonce: &str,
    hook_active: bool,
    hook_warning: Option<String>,
) -> PluginHotkeyStatusDto {
    let supported = cfg!(windows);
    let table_guard = HOOK_TABLE.lock().ok();
    let sess = table_guard
        .as_ref()
        .and_then(|t| t.sessions.get(session_nonce))
        .cloned();
    drop(table_guard);

    let Some(sess) = sess else {
        return PluginHotkeyStatusDto {
            active: false,
            supported,
            paused: false,
            scope: PluginHotkeyScope::Cadence,
            include_boomflow: true,
            bound_count: 0,
            bindings: Vec::new(),
            conflicts: Vec::new(),
            warning: hook_warning,
        };
    };

    let conflicts = if sess.enabled {
        detect_builtin_conflicts(sess.scope, sess.include_boomflow, &sess.bindings)
    } else {
        Vec::new()
    };

    let mut warning = hook_warning;
    if warning.is_none() && !conflicts.is_empty() {
        let list: Vec<String> = conflicts
            .iter()
            .map(|c| format!("{} ({})", c.shortcut, c.owner))
            .collect();
        warning = Some(format!(
            "Shortcut overlaps with BoomFlow built-in hotkey(s): {}",
            list.join(", ")
        ));
    }

    let bindings_dto: Vec<PluginHotkeyBindingDto> = sess
        .bindings
        .iter()
        .map(|b| PluginHotkeyBindingDto {
            action: b.action.clone(),
            shortcut: b.parsed.canonical.clone(),
            label: b.label.clone(),
        })
        .collect();

    PluginHotkeyStatusDto {
        active: hook_active && sess.enabled && !sess.paused && !bindings_dto.is_empty(),
        supported,
        paused: sess.paused,
        scope: sess.scope,
        include_boomflow: sess.include_boomflow,
        bound_count: bindings_dto.len(),
        bindings: bindings_dto,
        conflicts,
        warning,
    }
}

pub fn sync_session_hotkeys(
    app: Option<&AppHandle>,
    session_nonce: &str,
    plugin_id: &str,
    payload: PluginHotkeySyncPayload,
) -> CommandResult<PluginHotkeyStatusDto> {
    let scope = PluginHotkeyScope::parse(payload.scope.as_deref())?;
    let include_boomflow = if scope == PluginHotkeyScope::Boomflow {
        true
    } else {
        payload.include_boomflow
    };

    if payload.bindings.len() > MAX_HOTKEYS_PER_SESSION {
        return Err(CommandError::new(
            "HOTKEY_LIMIT_EXCEEDED",
            format!("A plugin may bind at most {MAX_HOTKEYS_PER_SESSION} hotkeys per session."),
            format!("{}", payload.bindings.len()),
        ));
    }

    let mut parsed_bindings = Vec::with_capacity(payload.bindings.len());
    let mut seen_actions = HashSet::new();
    let mut seen_combos = HashSet::new();

    for item in &payload.bindings {
        let shortcut_raw = item.shortcut.trim();
        if shortcut_raw.is_empty() {
            continue;
        }
        let action = validate_action_id(&item.action)?;
        if !seen_actions.insert(action.clone()) {
            return Err(CommandError::new(
                "HOTKEY_DUPLICATE_ACTION",
                "Duplicate hotkey action ID in bindings list.",
                action,
            ));
        }
        let parsed = parse_plugin_shortcut(shortcut_raw).map_err(|detail| {
            CommandError::new(
                "HOTKEY_INVALID_SHORTCUT",
                "Invalid or reserved plugin hotkey combination.",
                detail,
            )
        })?;
        if !seen_combos.insert((parsed.modifiers, parsed.vk)) {
            return Err(CommandError::new(
                "HOTKEY_DUPLICATE_SHORTCUT",
                "Duplicate hotkey combination across actions.",
                parsed.canonical,
            ));
        }
        parsed_bindings.push(RegisteredBinding {
            action,
            parsed,
            label: sanitize_label(item.label.as_deref()),
        });
    }

    {
        let mut table = HOOK_TABLE.lock().map_err(|_| {
            CommandError::new("HOTKEY_LOCK_POISONED", "Plugin hotkey table lock poisoned.", "")
        })?;

        if payload.enabled && !parsed_bindings.is_empty() {
            // Check conflicts with other active mounted plugin sessions on overlapping scopes.
            for (other_nonce, other) in &table.sessions {
                if other_nonce == session_nonce || !other.enabled {
                    continue;
                }
                if !scope.overlaps_with(include_boomflow, other.scope, other.include_boomflow) {
                    continue;
                }
                for b in &parsed_bindings {
                    if other
                        .bindings
                        .iter()
                        .any(|ob| ob.parsed.modifiers == b.parsed.modifiers && ob.parsed.vk == b.parsed.vk)
                    {
                        return Err(CommandError::new(
                            "HOTKEY_CONFLICT",
                            format!(
                                "Shortcut {} is already bound by active plugin '{}'.",
                                b.parsed.canonical, other.plugin_id
                            ),
                            format!("{} -> {}", b.parsed.canonical, other.plugin_id),
                        ));
                    }
                }
            }
        }

        if !payload.enabled && parsed_bindings.is_empty() {
            table.sessions.remove(session_nonce);
        } else {
            table.sessions.insert(
                session_nonce.to_string(),
                SessionHotkeyConfig {
                    plugin_id: plugin_id.to_string(),
                    enabled: payload.enabled,
                    paused: false,
                    scope,
                    include_boomflow,
                    bindings: parsed_bindings,
                },
            );
        }
        table.held_vks.clear();
        table.last_trigger = None;
    }

    let (hook_active, hook_warning) = reconcile_hook_lifecycle(app);
    Ok(build_status_for_session(
        session_nonce,
        hook_active,
        hook_warning,
    ))
}

pub fn set_session_paused(
    app: Option<&AppHandle>,
    session_nonce: &str,
    paused: bool,
) -> CommandResult<PluginHotkeyStatusDto> {
    {
        let mut table = HOOK_TABLE.lock().map_err(|_| {
            CommandError::new("HOTKEY_LOCK_POISONED", "Plugin hotkey table lock poisoned.", "")
        })?;
        if let Some(sess) = table.sessions.get_mut(session_nonce) {
            sess.paused = paused;
        }
        table.held_vks.clear();
    }
    let (hook_active, hook_warning) = reconcile_hook_lifecycle(app);
    Ok(build_status_for_session(
        session_nonce,
        hook_active,
        hook_warning,
    ))
}

pub fn clear_session_hotkeys(
    app: Option<&AppHandle>,
    session_nonce: &str,
) -> CommandResult<PluginHotkeyStatusDto> {
    unregister_session(session_nonce);
    let (hook_active, hook_warning) = reconcile_hook_lifecycle(app);
    Ok(build_status_for_session(
        session_nonce,
        hook_active,
        hook_warning,
    ))
}

pub fn get_session_status(session_nonce: &str) -> CommandResult<PluginHotkeyStatusDto> {
    let hook_active = !HOOK_PAUSED_ALL.load(Ordering::Relaxed);
    Ok(build_status_for_session(session_nonce, hook_active, None))
}

pub fn unregister_session(session_nonce: &str) {
    let trimmed = session_nonce.trim();
    if trimmed.is_empty() {
        return;
    }
    let should_stop = if let Ok(mut table) = HOOK_TABLE.lock() {
        table.sessions.remove(trimmed);
        table.held_vks.clear();
        table.total_active_unpaused_bindings() == 0
    } else {
        false
    };
    if should_stop {
        stop_hook_and_dispatcher(true);
    }
}

pub fn unregister_plugin(plugin_id: &str) {
    let trimmed = plugin_id.trim();
    if trimmed.is_empty() {
        return;
    }
    let should_stop = if let Ok(mut table) = HOOK_TABLE.lock() {
        table.sessions.retain(|_, s| s.plugin_id != trimmed);
        table.held_vks.clear();
        table.total_active_unpaused_bindings() == 0
    } else {
        false
    };
    if should_stop {
        stop_hook_and_dispatcher(true);
    }
}

pub fn clear_all_sessions() {
    if let Ok(mut table) = HOOK_TABLE.lock() {
        table.sessions.clear();
        table.held_vks.clear();
        table.last_trigger = None;
    }
    stop_hook_and_dispatcher(false);
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_valid_plugin_shortcuts_and_blocks_reserved_ones() {
        assert_eq!(parse_plugin_shortcut("alt+n").unwrap().canonical, "Alt+N");
        assert_eq!(
            parse_plugin_shortcut("ctrl+shift+d").unwrap().canonical,
            "Ctrl+Shift+D"
        );
        assert_eq!(
            parse_plugin_shortcut("ctrl+shift+s").unwrap().canonical,
            "Ctrl+Shift+S"
        );
        assert_eq!(parse_plugin_shortcut("f8").unwrap().canonical, "F8");
        assert_eq!(
            parse_plugin_shortcut("alt+q").unwrap().canonical,
            "Alt+Q"
        );

        // Bare text/edit/OS reserved shortcuts must be rejected
        assert!(parse_plugin_shortcut("N").is_err());
        assert!(parse_plugin_shortcut("Shift+N").is_err());
        assert!(parse_plugin_shortcut("Ctrl+C").is_err());
        assert!(parse_plugin_shortcut("Ctrl+V").is_err());
        assert!(parse_plugin_shortcut("Ctrl+S").is_err());
        assert!(parse_plugin_shortcut("Ctrl+Z").is_err());
        assert!(parse_plugin_shortcut("Ctrl+A").is_err());
        assert!(parse_plugin_shortcut("Alt+F4").is_err());
        assert!(parse_plugin_shortcut("Win+N").is_err());
    }

    #[test]
    fn classifies_capture_and_allegro_executables_accurately() {
        assert_eq!(
            classify_cadence_executable(r"C:\Cadence\SPB_17.4\tools\bin\Capture.exe"),
            ForegroundTarget::Capture
        );
        assert_eq!(
            classify_cadence_executable(r"C:\Cadence\SPB_17.4\tools\pcb\bin\allegro.exe"),
            ForegroundTarget::Allegro
        );
        assert_eq!(
            classify_cadence_executable(r"C:\Cadence\SPB_24.1\tools\bin\apd.exe"),
            ForegroundTarget::Allegro
        );
        assert_eq!(
            classify_cadence_executable(r"C:\Program Files\Google\Chrome\chrome.exe"),
            ForegroundTarget::Other
        );
    }

    #[test]
    fn scope_matching_never_allows_unrelated_apps() {
        assert!(PluginHotkeyScope::Capture.matches_foreground(ForegroundTarget::Capture, true));
        assert!(!PluginHotkeyScope::Capture.matches_foreground(ForegroundTarget::Allegro, true));
        assert!(PluginHotkeyScope::Capture.matches_foreground(ForegroundTarget::Boomflow, true));
        assert!(!PluginHotkeyScope::Capture.matches_foreground(ForegroundTarget::Boomflow, false));
        assert!(!PluginHotkeyScope::Capture.matches_foreground(ForegroundTarget::Other, true));
        assert!(!PluginHotkeyScope::Cadence.matches_foreground(ForegroundTarget::Other, true));
        assert!(PluginHotkeyScope::Cadence.matches_foreground(ForegroundTarget::Capture, false));
        assert!(PluginHotkeyScope::Cadence.matches_foreground(ForegroundTarget::Allegro, false));
    }

    #[cfg(all(windows, target_pointer_width = "64"))]
    #[test]
    fn windows_input_struct_matches_win64_abi() {
        assert_eq!(std::mem::size_of::<win_hook::Input>(), 40);
    }

    #[cfg(windows)]
    #[test]
    fn windows_plugin_hotkey_hook_starts_and_stops_cleanly() {
        let runner = win_hook::HookRunner::start().expect("WH_KEYBOARD_LL should install");
        runner.stop();
    }
}
