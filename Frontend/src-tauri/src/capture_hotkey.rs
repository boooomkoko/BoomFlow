//! Context-aware Windows low-level keyboard hook for the Capture NC/DNP tool.
//!
//! Uses `SetWindowsHookExW(WH_KEYBOARD_LL)` on a dedicated message-loop thread instead of
//! `RegisterHotKey` so that bound shortcuts are ONLY intercepted when a Cadence (OrCAD Capture /
//! Allegro) window or BoomFlow itself is the active foreground window — all other applications
//! receive the exact keystrokes completely untouched.
//!
//! The hook is installed lazily when enabled with at least one valid binding and uninstalled
//! immediately when disabled, cleared, or when BoomFlow exits.

use std::{
    collections::HashSet,
    path::Path,
    sync::{
        atomic::{AtomicBool, Ordering},
        mpsc, LazyLock, Mutex,
    },
    thread::{self, JoinHandle},
    time::{Duration, Instant},
};

use serde::{Deserialize, Serialize};
use tauri::{AppHandle, Emitter, Manager};

use crate::{
    error::{CommandError, CommandResult},
    runtime::RuntimeModule,
};

pub const CAPTURE_NC_HOTKEY_EVENT: &str = "capture-nc:hotkey";

pub const MOD_CTRL: u8 = 0x01;
pub const MOD_ALT: u8 = 0x02;
pub const MOD_SHIFT: u8 = 0x04;
const TRIGGER_DEBOUNCE: Duration = Duration::from_millis(240);

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CaptureNcHotkeyBindingInput {
    pub action: String,
    pub shortcut: String,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CaptureNcHotkeyConfigPayload {
    #[serde(default)]
    pub enabled: bool,
    #[serde(default = "default_only_cadence_or_boomflow")]
    pub only_cadence_or_boomflow: bool,
    #[serde(default)]
    pub bindings: Vec<CaptureNcHotkeyBindingInput>,
}

fn default_only_cadence_or_boomflow() -> bool {
    true
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CaptureNcHotkeyStatus {
    pub active: bool,
    pub supported: bool,
    pub only_cadence_or_boomflow: bool,
    pub bound_count: usize,
    pub warning: Option<String>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CaptureNcHotkeyEventPayload {
    pub action: String,
    pub shortcut: String,
    pub source: String,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ParsedShortcut {
    pub modifiers: u8,
    pub vk: u32,
    pub canonical: String,
}

#[derive(Debug, Clone)]
struct ActiveBinding {
    action: String,
    parsed: ParsedShortcut,
}

#[derive(Default)]
struct HookSharedConfig {
    only_cadence_or_boomflow: bool,
    bindings: Vec<ActiveBinding>,
    held_vks: HashSet<u32>,
    last_trigger: Option<(String, Instant)>,
}

static HOOK_CONFIG: LazyLock<Mutex<HookSharedConfig>> =
    LazyLock::new(|| Mutex::new(HookSharedConfig::default()));
static HOOK_PAUSED: AtomicBool = AtomicBool::new(false);
static DISPATCH_TX: LazyLock<Mutex<Option<mpsc::SyncSender<DispatchEvent>>>> =
    LazyLock::new(|| Mutex::new(None));

struct DispatchEvent {
    action: String,
    shortcut: String,
    source: &'static str,
    mask_alt_menu: bool,
}

pub fn normalize_action(raw: &str) -> Option<&'static str> {
    match raw.trim().to_ascii_lowercase().as_str() {
        "mark" => Some("mark"),
        "clear" => Some("clear"),
        "toggle" => Some("toggle"),
        _ => None,
    }
}

fn vk_from_key_token(raw: &str) -> Option<(u32, &'static str, bool)> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return None;
    }
    let upper = trimmed.to_ascii_uppercase();
    if upper.len() == 1 {
        let b = upper.as_bytes()[0];
        if b.is_ascii_uppercase() {
            const LETTERS: [&str; 26] = [
                "A", "B", "C", "D", "E", "F", "G", "H", "I", "J", "K", "L", "M", "N", "O", "P",
                "Q", "R", "S", "T", "U", "V", "W", "X", "Y", "Z",
            ];
            return Some((b as u32, LETTERS[(b - b'A') as usize], false));
        }
        if b.is_ascii_digit() {
            const DIGITS: [&str; 10] = ["0", "1", "2", "3", "4", "5", "6", "7", "8", "9"];
            return Some((b as u32, DIGITS[(b - b'0') as usize], false));
        }
    }

    match upper.as_str() {
        "F1" => Some((0x70, "F1", true)),
        "F2" => Some((0x71, "F2", true)),
        "F3" => Some((0x72, "F3", true)),
        "F4" => Some((0x73, "F4", true)),
        "F5" => Some((0x74, "F5", true)),
        "F6" => Some((0x75, "F6", true)),
        "F7" => Some((0x76, "F7", true)),
        "F8" => Some((0x77, "F8", true)),
        "F9" => Some((0x78, "F9", true)),
        "F10" => Some((0x79, "F10", true)),
        "F11" => Some((0x7A, "F11", true)),
        "F12" => Some((0x7B, "F12", true)),
        "NUM0" | "NUMPAD0" => Some((0x60, "Num0", false)),
        "NUM1" | "NUMPAD1" => Some((0x61, "Num1", false)),
        "NUM2" | "NUMPAD2" => Some((0x62, "Num2", false)),
        "NUM3" | "NUMPAD3" => Some((0x63, "Num3", false)),
        "NUM4" | "NUMPAD4" => Some((0x64, "Num4", false)),
        "NUM5" | "NUMPAD5" => Some((0x65, "Num5", false)),
        "NUM6" | "NUMPAD6" => Some((0x66, "Num6", false)),
        "NUM7" | "NUMPAD7" => Some((0x67, "Num7", false)),
        "NUM8" | "NUMPAD8" => Some((0x68, "Num8", false)),
        "NUM9" | "NUMPAD9" => Some((0x69, "Num9", false)),
        "SPACE" => Some((0x20, "Space", false)),
        "INSERT" | "INS" => Some((0x2D, "Insert", false)),
        "DELETE" | "DEL" => Some((0x2E, "Delete", false)),
        "HOME" => Some((0x24, "Home", false)),
        "END" => Some((0x23, "End", false)),
        "PAGEUP" | "PGUP" => Some((0x21, "PageUp", false)),
        "PAGEDOWN" | "PGDN" => Some((0x22, "PageDown", false)),
        "-" | "MINUS" => Some((0xBD, "-", false)),
        "=" | "EQUAL" | "PLUS" => Some((0xBB, "=", false)),
        "[" | "BRACKETLEFT" => Some((0xDB, "[", false)),
        "]" | "BRACKETRIGHT" => Some((0xDD, "]", false)),
        ";" | "SEMICOLON" => Some((0xBA, ";", false)),
        "'" | "QUOTE" => Some((0xDE, "'", false)),
        "," | "COMMA" => Some((0xBC, ",", false)),
        "." | "PERIOD" => Some((0xBE, ".", false)),
        "/" | "SLASH" => Some((0xBF, "/", false)),
        "`" | "BACKQUOTE" => Some((0xC0, "`", false)),
        "\\" | "BACKSLASH" => Some((0xDC, "\\", false)),
        _ => None,
    }
}

/// Parses and validates a shortcut string such as `"Ctrl+Shift+D"`, `"Alt+N"`, or `"F8"`.
pub fn parse_shortcut(raw: &str) -> Result<ParsedShortcut, String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return Err("Empty shortcut.".into());
    }

    let mut modifiers = 0u8;
    let mut main_key: Option<(u32, &'static str, bool)> = None;

    for token in trimmed.split('+').map(str::trim).filter(|t| !t.is_empty()) {
        match token.to_ascii_lowercase().as_str() {
            "ctrl" | "control" => modifiers |= MOD_CTRL,
            "alt" | "menu" => modifiers |= MOD_ALT,
            "shift" => modifiers |= MOD_SHIFT,
            "win" | "meta" | "super" | "cmd" => {
                return Err("Windows/Meta key shortcuts are not supported.".into());
            }
            _ => {
                if main_key.is_some() {
                    return Err(format!("Shortcut contains multiple primary keys: {trimmed}"));
                }
                let parsed = vk_from_key_token(token)
                    .ok_or_else(|| format!("Unsupported shortcut key: {token}"))?;
                main_key = Some(parsed);
            }
        }
    }

    let (vk, key_label, is_function_key) =
        main_key.ok_or_else(|| "Shortcut must include a non-modifier key.".to_string())?;

    // Require Ctrl or Alt for non-function keys so normal typing in Capture/BoomFlow is never hijacked.
    if !is_function_key && (modifiers & (MOD_CTRL | MOD_ALT)) == 0 {
        return Err(
            "Non-function keys must include Ctrl or Alt (e.g. Ctrl+Shift+D, Alt+N, or F8).".into(),
        );
    }

    // Block Alt+F4 so users can never lock themselves out of closing windows.
    if modifiers == MOD_ALT && vk == 0x73 {
        return Err("Alt+F4 is reserved by Windows.".into());
    }

    let mut parts: Vec<&str> = Vec::with_capacity(4);
    if (modifiers & MOD_CTRL) != 0 {
        parts.push("Ctrl");
    }
    if (modifiers & MOD_ALT) != 0 {
        parts.push("Alt");
    }
    if (modifiers & MOD_SHIFT) != 0 {
        parts.push("Shift");
    }
    parts.push(key_label);

    Ok(ParsedShortcut {
        modifiers,
        vk,
        canonical: parts.join("+"),
    })
}

/// Returns true when the given executable path belongs to a Cadence SPB / OrCAD desktop process.
pub fn is_cadence_process_path(exe_path: &str) -> bool {
    let trimmed = exe_path.trim();
    if trimmed.is_empty() {
        return false;
    }
    let file_name = Path::new(trimmed)
        .file_name()
        .and_then(|s| s.to_str())
        .unwrap_or(trimmed)
        .to_ascii_lowercase();
    matches!(
        file_name.as_str(),
        "capture.exe"
            | "allegro.exe"
            | "apd.exe"
            | "sip.exe"
            | "padstack_editor.exe"
            | "orcad.exe"
            | "cis.exe"
            | "pspice.exe"
    )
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

    use super::{
        is_cadence_process_path, DispatchEvent, DISPATCH_TX, HOOK_CONFIG, HOOK_PAUSED, MOD_ALT,
        MOD_CTRL, MOD_SHIFT, TRIGGER_DEBOUNCE,
    };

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
    const VK_ALT_MASK_KEY: u16 = 0xE8; // Unassigned VK used to suppress bare-Alt menu bar focus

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
        // Ignore shortcuts while Win key is held to avoid fighting Windows shell hotkeys.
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

    /// Classifies the active foreground window as `(source, allow_alt_menu_mask)`.
    /// Never inject synthetic `VK 0xE8` into Allegro PCB executables (`allegro.exe`, `apd.exe`,
    /// `sip.exe`, `padstack_editor.exe`, `allegro_free_viewer.exe`) because Allegro 17.2's Qt4
    /// keyboard handler crashes on unassigned `WM_SYSKEYDOWN(0xE8)`.
    fn classify_foreground_window() -> Option<(&'static str, bool)> {
        let hwnd = unsafe { GetForegroundWindow() };
        if hwnd.is_null() {
            return None;
        }
        let mut fg_pid = 0u32;
        unsafe {
            GetWindowThreadProcessId(hwnd, &mut fg_pid);
        }
        if fg_pid == 0 {
            return None;
        }
        if fg_pid == std::process::id() {
            return Some(("boomflow", true));
        }

        let handle = unsafe { OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, 0, fg_pid) };
        if handle.is_null() {
            return None;
        }
        let mut buf = [0u16; 512];
        let mut len = buf.len() as u32;
        let ok = unsafe { QueryFullProcessImageNameW(handle, 0, buf.as_mut_ptr(), &mut len) };
        unsafe {
            CloseHandle(handle);
        }
        if ok == 0 || len == 0 {
            return None;
        }
        let exe_path = String::from_utf16_lossy(&buf[..len as usize]);
        if is_cadence_process_path(&exe_path) {
            let is_allegro_pcb = crate::layer_view::is_allegro_process_path(&exe_path);
            Some(("cadence", !is_allegro_pcb))
        } else {
            None
        }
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
            if let Ok(mut cfg) = HOOK_CONFIG.try_lock() {
                cfg.held_vks.remove(&kb.vk_code);
            }
            return CallNextHookEx(std::ptr::null_mut(), n_code, w_param, l_param);
        }

        if w_param != WM_KEYDOWN && w_param != WM_SYSKEYDOWN {
            return CallNextHookEx(std::ptr::null_mut(), n_code, w_param, l_param);
        }

        if HOOK_PAUSED.load(Ordering::Relaxed) {
            return CallNextHookEx(std::ptr::null_mut(), n_code, w_param, l_param);
        }

        let Some(modifiers) = current_modifier_mask() else {
            return CallNextHookEx(std::ptr::null_mut(), n_code, w_param, l_param);
        };

        let Ok(mut cfg) = HOOK_CONFIG.try_lock() else {
            return CallNextHookEx(std::ptr::null_mut(), n_code, w_param, l_param);
        };

        let matched = cfg
            .bindings
            .iter()
            .find(|b| b.parsed.vk == kb.vk_code && b.parsed.modifiers == modifiers)
            .map(|b| (b.action.clone(), b.parsed.canonical.clone(), b.parsed.modifiers));

        let Some((action, shortcut, matched_mods)) = matched else {
            return CallNextHookEx(std::ptr::null_mut(), n_code, w_param, l_param);
        };

        let only_scoped = cfg.only_cadence_or_boomflow;
        let already_held = !cfg.held_vks.insert(kb.vk_code);

        // Determine foreground window ONLY after a bound shortcut actually matched.
        let (fg_source, allow_alt_mask) = if only_scoped {
            match classify_foreground_window() {
                Some(res) => res,
                None => {
                    cfg.held_vks.remove(&kb.vk_code);
                    return CallNextHookEx(std::ptr::null_mut(), n_code, w_param, l_param);
                }
            }
        } else {
            classify_foreground_window().unwrap_or(("global", false))
        };

        if already_held {
            // Swallow auto-repeat keystrokes for the active bound shortcut without re-firing.
            return 1;
        }

        let now = Instant::now();
        if let Some((ref prev_action, prev_at)) = cfg.last_trigger {
            if prev_action == &action && now.duration_since(prev_at) < TRIGGER_DEBOUNCE {
                return 1;
            }
        }
        cfg.last_trigger = Some((action.clone(), now));
        drop(cfg);

        if let Ok(tx_guard) = DISPATCH_TX.try_lock() {
            if let Some(ref tx) = *tx_guard {
                let _ = tx.try_send(DispatchEvent {
                    action,
                    shortcut,
                    source: fg_source,
                    mask_alt_menu: allow_alt_mask && (matched_mods & MOD_ALT) != 0,
                });
            }
        }

        // Consume the keystroke so Capture/BoomFlow does not beep or trigger a conflicting menu item.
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
                .name("boomflow-capture-nc-hotkey".into())
                .spawn(move || unsafe {
                    let tid = GetCurrentThreadId();
                    let mut msg: Msg = std::mem::zeroed();
                    // Force Win32 message queue creation before signaling ready so PostThreadMessageW never races.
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
                .map_err(|e| format!("Failed to spawn hotkey hook thread: {e}"))?;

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
                    Err("Hotkey hook thread exited unexpectedly during startup.".into())
                }
            }
        }

        pub fn stop(self) {
            self.stop_with_timeout(std::time::Duration::from_millis(300));
        }

        pub fn stop_with_timeout(mut self, timeout: std::time::Duration) {
            let posted = unsafe { PostThreadMessageW(self.thread_id, WM_QUIT, 0, 0) };
            if let Some(handle) = self.handle.take() {
                if posted == 0 {
                    // Thread may already have exited; only join if finished to avoid blocking forever.
                    if handle.is_finished() {
                        let _ = handle.join();
                    }
                    return;
                }
                let deadline = Instant::now() + timeout;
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

/// Returns currently active `(action, canonical_shortcut)` pairs when Capture NC hotkeys are enabled.
pub fn active_bindings_snapshot() -> Vec<(String, String)> {
    if HOOK_PAUSED.load(Ordering::Relaxed) {
        return Vec::new();
    }
    HOOK_CONFIG
        .lock()
        .map(|cfg| {
            cfg.bindings
                .iter()
                .map(|b| (b.action.clone(), b.parsed.canonical.clone()))
                .collect()
        })
        .unwrap_or_default()
}

/// Immediately pauses the Capture NC keyboard hook and signals its message loop to unhook
/// without acquiring any blocking mutexes (safe to call on the UI main thread during exit).
pub fn signal_hotkey_shutdown_now() {
    HOOK_PAUSED.store(true, Ordering::SeqCst);
    #[cfg(windows)]
    win_hook::signal_stop_async();
}

struct HotkeyRuntimeInner {
    #[cfg(windows)]
    hook: Option<win_hook::HookRunner>,
    dispatcher: Option<JoinHandle<()>>,
}

pub struct CaptureHotkeyState {
    inner: Mutex<HotkeyRuntimeInner>,
}

impl CaptureHotkeyState {
    pub fn new() -> Self {
        Self {
            inner: Mutex::new(HotkeyRuntimeInner {
                #[cfg(windows)]
                hook: None,
                dispatcher: None,
            }),
        }
    }

    pub fn shutdown_for_exit(&self) {
        self.shutdown_internal(false);
    }

    fn shutdown_internal(&self, wait_dispatcher: bool) {
        HOOK_PAUSED.store(true, Ordering::SeqCst);
        if let Ok(mut cfg) = HOOK_CONFIG.try_lock() {
            cfg.bindings.clear();
            cfg.held_vks.clear();
        }
        if let Ok(mut tx_slot) = DISPATCH_TX.try_lock() {
            *tx_slot = None;
        }
        let inner_lock = if wait_dispatcher {
            self.inner.lock().ok()
        } else {
            self.inner.try_lock().ok()
        };
        if let Some(mut inner) = inner_lock {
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

    pub fn sync_config(
        &self,
        app: &AppHandle,
        payload: CaptureNcHotkeyConfigPayload,
    ) -> CommandResult<CaptureNcHotkeyStatus> {
        let mut parsed_bindings: Vec<ActiveBinding> = Vec::new();
        let mut seen_combos: HashSet<(u8, u32)> = HashSet::new();
        let mut seen_actions: HashSet<&'static str> = HashSet::new();

        for item in &payload.bindings {
            let trimmed_shortcut = item.shortcut.trim();
            if trimmed_shortcut.is_empty() {
                continue;
            }
            let Some(action) = normalize_action(&item.action) else {
                return Err(CommandError::new(
                    "HOTKEY_INVALID_ACTION",
                    "Invalid Capture NC hotkey action.",
                    item.action.clone(),
                ));
            };
            if !seen_actions.insert(action) {
                continue;
            }
            let parsed = parse_shortcut(trimmed_shortcut).map_err(|detail| {
                CommandError::new(
                    "HOTKEY_INVALID_SHORTCUT",
                    "Invalid hotkey combination.",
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
            parsed_bindings.push(ActiveBinding {
                action: action.to_string(),
                parsed,
            });
        }

        let bound_count = parsed_bindings.len();
        let should_run = payload.enabled && bound_count > 0;

        if let Ok(mut cfg) = HOOK_CONFIG.lock() {
            cfg.only_cadence_or_boomflow = payload.only_cadence_or_boomflow;
            cfg.bindings = parsed_bindings;
            cfg.held_vks.clear();
            cfg.last_trigger = None;
        }
        HOOK_PAUSED.store(!should_run, Ordering::SeqCst);

        #[cfg(not(windows))]
        {
            let _ = app;
            return Ok(CaptureNcHotkeyStatus {
                active: false,
                supported: false,
                only_cadence_or_boomflow: payload.only_cadence_or_boomflow,
                bound_count,
                warning: Some("Global hotkey capture is only supported on Windows.".into()),
            });
        }

        #[cfg(windows)]
        {
            let mut inner = self.inner.lock().map_err(|_| {
                CommandError::new("HOTKEY_LOCK_POISONED", "Hotkey state lock failed.", "")
            })?;

            if !should_run {
                if let Some(runner) = inner.hook.take() {
                    runner.stop();
                }
                if let Ok(mut tx_slot) = DISPATCH_TX.lock() {
                    *tx_slot = None;
                }
                if let Some(disp) = inner.dispatcher.take() {
                    let deadline = Instant::now() + Duration::from_millis(500);
                    while !disp.is_finished() && Instant::now() < deadline {
                        thread::sleep(Duration::from_millis(10));
                    }
                    if disp.is_finished() {
                        let _ = disp.join();
                    }
                }
                return Ok(CaptureNcHotkeyStatus {
                    active: false,
                    supported: true,
                    only_cadence_or_boomflow: payload.only_cadence_or_boomflow,
                    bound_count,
                    warning: None,
                });
            }

            if inner.dispatcher.is_none() {
                let (tx, rx) = mpsc::sync_channel::<DispatchEvent>(16);
                if let Ok(mut tx_slot) = DISPATCH_TX.lock() {
                    *tx_slot = Some(tx);
                }
                let app_handle = app.clone();
                let disp = thread::Builder::new()
                    .name("boomflow-capture-nc-hotkey-dispatch".into())
                    .spawn(move || {
                        while let Ok(evt) = rx.recv() {
                            if evt.mask_alt_menu {
                                win_hook::mask_alt_menu_activation();
                            }
                            let _ = app_handle.emit(
                                CAPTURE_NC_HOTKEY_EVENT,
                                CaptureNcHotkeyEventPayload {
                                    action: evt.action,
                                    shortcut: evt.shortcut,
                                    source: evt.source.to_string(),
                                },
                            );
                        }
                    })
                    .map_err(|e| {
                        CommandError::new(
                            "HOTKEY_DISPATCHER_FAILED",
                            "Failed to start hotkey dispatcher thread.",
                            e.to_string(),
                        )
                    })?;
                inner.dispatcher = Some(disp);
            }

            if inner.hook.is_none() {
                match win_hook::HookRunner::start() {
                    Ok(runner) => {
                        inner.hook = Some(runner);
                    }
                    Err(err) => {
                        return Ok(CaptureNcHotkeyStatus {
                            active: false,
                            supported: true,
                            only_cadence_or_boomflow: payload.only_cadence_or_boomflow,
                            bound_count,
                            warning: Some(err),
                        });
                    }
                }
            }

            Ok(CaptureNcHotkeyStatus {
                active: inner.hook.is_some(),
                supported: true,
                only_cadence_or_boomflow: payload.only_cadence_or_boomflow,
                bound_count,
                warning: None,
            })
        }
    }
}

pub struct CaptureHotkeyModule;

impl RuntimeModule for CaptureHotkeyModule {
    fn name(&self) -> &'static str {
        "capture-hotkey"
    }

    fn on_shutdown(&self, app: &AppHandle) {
        app.state::<CaptureHotkeyState>().shutdown_for_exit();
    }
}

#[tauri::command]
pub async fn sync_capture_nc_hotkeys(
    app: AppHandle,
    payload: CaptureNcHotkeyConfigPayload,
) -> CommandResult<CaptureNcHotkeyStatus> {
    tauri::async_runtime::spawn_blocking(move || {
        app.state::<CaptureHotkeyState>().sync_config(&app, payload)
    })
    .await
    .map_err(|e| CommandError::new("HOTKEY_JOIN_ERR", "Hotkey sync task failed.", e.to_string()))?
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_valid_shortcuts_into_canonical_form() {
        let p1 = parse_shortcut("shift + ctrl + d").unwrap();
        assert_eq!(p1.canonical, "Ctrl+Shift+D");
        assert_eq!(p1.modifiers, MOD_CTRL | MOD_SHIFT);
        assert_eq!(p1.vk, b'D' as u32);

        let p2 = parse_shortcut("alt+n").unwrap();
        assert_eq!(p2.canonical, "Alt+N");
        assert_eq!(p2.modifiers, MOD_ALT);
        assert_eq!(p2.vk, b'N' as u32);

        let p3 = parse_shortcut("f8").unwrap();
        assert_eq!(p3.canonical, "F8");
        assert_eq!(p3.modifiers, 0);
        assert_eq!(p3.vk, 0x77);

        let p4 = parse_shortcut("ctrl+alt+1").unwrap();
        assert_eq!(p4.canonical, "Ctrl+Alt+1");
        assert_eq!(p4.modifiers, MOD_CTRL | MOD_ALT);
        assert_eq!(p4.vk, b'1' as u32);
    }

    #[test]
    fn rejects_unsafe_or_malformed_shortcuts() {
        assert!(parse_shortcut("").is_err());
        assert!(parse_shortcut("Ctrl").is_err());
        assert!(parse_shortcut("Ctrl+Shift").is_err());
        assert!(parse_shortcut("D").is_err());
        assert!(parse_shortcut("Shift+D").is_err());
        assert!(parse_shortcut("Alt+F4").is_err());
        assert!(parse_shortcut("Win+D").is_err());
        assert!(parse_shortcut("Ctrl+A+B").is_err());
    }

    #[test]
    fn identifies_cadence_executables_without_false_positives() {
        assert!(is_cadence_process_path(r"C:\Cadence\SPB_17.4\tools\bin\Capture.exe"));
        assert!(is_cadence_process_path(r"D:\Cadence\SPB_16.6\tools\pcb\bin\allegro.exe"));
        assert!(is_cadence_process_path(r"C:\Cadence\SPB_22.1\tools\bin\apd.exe"));
        assert!(is_cadence_process_path(r"C:\Cadence\SPB_23.1\tools\bin\padstack_editor.exe"));
        assert!(!is_cadence_process_path(r"C:\Program Files\Google\Chrome\Application\chrome.exe"));
        assert!(!is_cadence_process_path(r"C:\Cadence\notepad.exe"));
        assert!(!is_cadence_process_path(""));
    }

    #[cfg(all(windows, target_pointer_width = "64"))]
    #[test]
    fn windows_input_struct_matches_win64_abi() {
        assert_eq!(std::mem::size_of::<win_hook::Input>(), 40);
    }

    #[cfg(windows)]
    #[test]
    fn windows_ll_hook_starts_and_stops_cleanly() {
        let runner = win_hook::HookRunner::start().expect("WH_KEYBOARD_LL should install");
        runner.stop();
    }
}
