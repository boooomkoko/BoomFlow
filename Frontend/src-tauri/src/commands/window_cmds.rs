//! Desktop window state, zoom, topmost pin, native chrome, and smooth VSync bounds commands.

use std::{
    sync::{
        atomic::{AtomicBool, AtomicU64, Ordering},
        LazyLock, Mutex,
    },
    time::{Duration, Instant},
};

use serde::{Deserialize, Serialize};
use serde_json::Value;
use tauri::{window::Color, AppHandle, Manager, WebviewWindow, Window};

use crate::{
    error::{CommandError, CommandResult},
    models::{EdgeHideStateSnapshot, WindowState},
    util::{bool_field, number_field, run_blocking_command},
};

const COMPACT_WINDOW_WIDTH: f64 = 400.0;
/// Cap intermediate HWND/WebView2 resize steps to ~80 Hz (`>= 12ms`) while still locking every
/// step to hardware `DwmFlush()` VSync. Prevents 240Hz/320Hz monitors from firing 50-60
/// cross-process `ICoreWebView2Controller::SetBounds` swapchain reallocations in 185ms.
const MIN_RESIZE_STEP_INTERVAL: Duration = Duration::from_millis(12);

#[derive(Debug, Clone, Copy)]
struct WindowExpandAnchor {
    narrow_x: i32,
    expanded_x: i32,
}

static WINDOW_RESIZE_SEQ: AtomicU64 = AtomicU64::new(0);
static MAIN_SHADOW_FRAME_APPLIED: AtomicBool = AtomicBool::new(false);
static WINDOW_EXPAND_ANCHOR: LazyLock<Mutex<Option<WindowExpandAnchor>>> =
    LazyLock::new(|| Mutex::new(None));

#[tauri::command]
pub fn get_window_state(window: Window) -> CommandResult<WindowState> {
    let always_on_top = match crate::edge_hide::get_user_always_on_top(&window) {
        Some(val) => val,
        None => window.is_always_on_top().map_err(|error| {
            CommandError::new(
                "WINDOW_STATE_FAILED",
                "Failed to read window state.",
                error.to_string(),
            )
        })?,
    };
    Ok(WindowState { always_on_top })
}

#[tauri::command]
pub fn set_always_on_top(window: Window, value: bool) -> CommandResult<WindowState> {
    let always_on_top = crate::edge_hide::set_user_always_on_top(&window, value).map_err(
        |error| {
            CommandError::new(
                "WINDOW_TOPMOST_FAILED",
                "Failed to update window topmost state.",
                error,
            )
        },
    )?;
    Ok(WindowState { always_on_top })
}

#[tauri::command]
pub fn get_edge_hide_state(app: AppHandle) -> EdgeHideStateSnapshot {
    crate::edge_hide::get_state_snapshot(&app)
}

#[tauri::command]
pub fn set_edge_hide_hold(app: AppHandle, held: bool) -> CommandResult<()> {
    crate::edge_hide::set_frontend_hold(&app, held);
    Ok(())
}

#[tauri::command]
pub fn reveal_edge_hidden_window(app: AppHandle) -> CommandResult<()> {
    crate::edge_hide::reveal_and_focus_if_hidden(&app);
    Ok(())
}

#[tauri::command]
pub fn undock_edge_hidden_window(app: AppHandle) -> CommandResult<()> {
    crate::edge_hide::undock_window(&app);
    Ok(())
}

#[tauri::command]
pub fn minimize_window(window: Window) -> CommandResult<()> {
    crate::edge_hide::restore_from_hidden_sync(window.app_handle());
    window.minimize().map_err(|error| {
        CommandError::new(
            "WINDOW_MINIMIZE_FAILED",
            "Failed to minimize the window.",
            error.to_string(),
        )
    })
}

#[tauri::command]
pub fn close_window(window: Window) -> CommandResult<()> {
    window.close().map_err(|error| {
        CommandError::new(
            "WINDOW_CLOSE_FAILED",
            "Failed to close the window.",
            error.to_string(),
        )
    })
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WindowAppearancePayload {
    pub style: String,
    pub is_dark: bool,
    #[serde(default)]
    pub color_mode: Option<String>,
    #[serde(default)]
    pub radius: Option<String>,
    #[serde(default)]
    pub border_hex: Option<String>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct WindowAppearanceResult {
    pub native_shadow: bool,
    pub native_corners: bool,
    pub native_border: bool,
    pub corner_radius_px: u8,
}

#[cfg(windows)]
fn parse_hex_colorref(hex_str: &str) -> Option<u32> {
    let raw = hex_str.trim().trim_start_matches('#');
    let (r, g, b) = match raw.len() {
        6 => (
            u8::from_str_radix(&raw[0..2], 16).ok()?,
            u8::from_str_radix(&raw[2..4], 16).ok()?,
            u8::from_str_radix(&raw[4..6], 16).ok()?,
        ),
        3 => (
            u8::from_str_radix(&raw[0..1], 16).ok()? * 17,
            u8::from_str_radix(&raw[1..2], 16).ok()? * 17,
            u8::from_str_radix(&raw[2..3], 16).ok()? * 17,
        ),
        _ => return None,
    };
    Some(((b as u32) << 16) | ((g as u32) << 8) | (r as u32))
}

#[cfg(windows)]
fn default_border_colorref(is_dark: bool) -> u32 {
    if is_dark {
        // Subtle dark neutral frame (~#343436) matching shadcn dark borders
        0x0036_3434
    } else {
        // Subtle light neutral frame (~#DCDFE4) matching shadcn light borders
        0x00E4_DFDC
    }
}

#[cfg(windows)]
fn apply_native_window_chrome(
    window: &WebviewWindow,
    style: &str,
    is_dark: bool,
    _color_mode: Option<&str>,
    radius: Option<&str>,
    border_hex: Option<&str>,
    extend_shadow_frame: bool,
) -> WindowAppearanceResult {
    use std::ffi::c_void;

    #[repr(C)]
    struct Margins {
        cx_left_width: i32,
        cx_right_width: i32,
        cy_top_height: i32,
        cy_bottom_height: i32,
    }

    const DWMWA_USE_IMMERSIVE_DARK_MODE: u32 = 20;
    const DWMWA_WINDOW_CORNER_PREFERENCE: u32 = 33;
    const DWMWA_BORDER_COLOR: u32 = 34;

    const DWMWCP_DONOTROUND: u32 = 1;
    const DWMWCP_ROUND: u32 = 2;
    const DWMWCP_ROUNDSMALL: u32 = 3;

    const SWP_NOSIZE: u32 = 0x0001;
    const SWP_NOMOVE: u32 = 0x0002;
    const SWP_NOZORDER: u32 = 0x0004;
    const SWP_NOACTIVATE: u32 = 0x0010;
    const SWP_FRAMECHANGED: u32 = 0x0020;

    extern "system" {
        fn SetWindowPos(
            hwnd: *mut c_void,
            hwnd_insert_after: *mut c_void,
            x: i32,
            y: i32,
            cx: i32,
            cy: i32,
            flags: u32,
        ) -> i32;
    }
    #[link(name = "dwmapi")]
    extern "system" {
        fn DwmExtendFrameIntoClientArea(hwnd: *mut c_void, p_mar_inset: *const Margins) -> i32;
        fn DwmSetWindowAttribute(
            hwnd: *mut c_void,
            dw_attribute: u32,
            pv_attribute: *const c_void,
            cb_attribute: u32,
        ) -> i32;
    }

    let normalized_style = style.trim().to_ascii_lowercase();
    let normalized_radius = radius
        .map(|value| value.trim().to_ascii_lowercase())
        .unwrap_or_else(|| "default".to_string());

    let (corner_pref, expected_radius_px): (u32, u8) =
        if normalized_style == "lyra" || normalized_radius == "none" {
            (DWMWCP_DONOTROUND, 0)
        } else if normalized_radius == "small"
            || (normalized_radius == "default" && normalized_style == "mira")
        {
            (DWMWCP_ROUNDSMALL, 4)
        } else {
            (DWMWCP_ROUND, 8)
        };

    let Ok(hwnd) = window.hwnd() else {
        return WindowAppearanceResult {
            native_shadow: false,
            native_corners: false,
            native_border: false,
            corner_radius_px: 0,
        };
    };

    let raw = hwnd.0 as *mut c_void;
    let dark_val: i32 = if is_dark { 1 } else { 0 };
    let border_colorref: u32 = border_hex
        .and_then(parse_hex_colorref)
        .unwrap_or_else(|| default_border_colorref(is_dark));

    // Keep WebView2's PreferredColorScheme in Auto (`None`) so CSS/JS
    // `matchMedia("(prefers-color-scheme: dark)")` ALWAYS reflects the real Windows OS theme
    // even while the app is manually set to Light or Dark. Native window frame dark mode is
    // controlled directly via DWMWA_USE_IMMERSIVE_DARK_MODE below.
    let _ = window.set_theme(None);

    unsafe {
        let mut frame_changed = false;
        let native_shadow = if extend_shadow_frame {
            if MAIN_SHADOW_FRAME_APPLIED.load(Ordering::Acquire) {
                true
            } else {
                let margins = Margins {
                    cx_left_width: 1,
                    cx_right_width: 1,
                    cy_top_height: 1,
                    cy_bottom_height: 1,
                };
                let ok = DwmExtendFrameIntoClientArea(raw, &margins) == 0;
                if ok {
                    MAIN_SHADOW_FRAME_APPLIED.store(true, Ordering::Release);
                    frame_changed = true;
                }
                ok
            }
        } else {
            true
        };

        let _ = DwmSetWindowAttribute(
            raw,
            DWMWA_USE_IMMERSIVE_DARK_MODE,
            (&dark_val as *const i32) as *const c_void,
            std::mem::size_of::<i32>() as u32,
        );

        let native_corners = DwmSetWindowAttribute(
            raw,
            DWMWA_WINDOW_CORNER_PREFERENCE,
            (&corner_pref as *const u32) as *const c_void,
            std::mem::size_of::<u32>() as u32,
        ) == 0;

        let native_border = DwmSetWindowAttribute(
            raw,
            DWMWA_BORDER_COLOR,
            (&border_colorref as *const u32) as *const c_void,
            std::mem::size_of::<u32>() as u32,
        ) == 0;

        if frame_changed {
            let _ = SetWindowPos(
                raw,
                std::ptr::null_mut(),
                0,
                0,
                0,
                0,
                SWP_NOMOVE | SWP_NOSIZE | SWP_NOZORDER | SWP_NOACTIVATE | SWP_FRAMECHANGED,
            );
        }

        WindowAppearanceResult {
            native_shadow,
            native_corners,
            native_border,
            corner_radius_px: if native_corners {
                expected_radius_px
            } else {
                0
            },
        }
    }
}

#[cfg(not(windows))]
fn apply_native_window_chrome(
    _window: &WebviewWindow,
    _style: &str,
    _is_dark: bool,
    _color_mode: Option<&str>,
    _radius: Option<&str>,
    _border_hex: Option<&str>,
    _extend_shadow_frame: bool,
) -> WindowAppearanceResult {
    WindowAppearanceResult {
        native_shadow: false,
        native_corners: false,
        native_border: false,
        corner_radius_px: 0,
    }
}

/// Initializes native DWM shadow, rounded corners, and border color for the frameless main window
/// before it becomes visible on startup (or when recreated after recovery).
pub fn init_main_window_chrome(window: &WebviewWindow) {
    MAIN_SHADOW_FRAME_APPLIED.store(false, Ordering::Release);
    let _ = apply_native_window_chrome(
        window,
        "nova",
        false,
        Some("system"),
        Some("default"),
        None,
        true,
    );
}

#[tauri::command]
pub fn set_window_appearance(
    window: WebviewWindow,
    payload: WindowAppearancePayload,
) -> CommandResult<WindowAppearanceResult> {
    let extend_shadow_frame = window.label() == "main";
    Ok(apply_native_window_chrome(
        &window,
        &payload.style,
        payload.is_dark,
        payload.color_mode.as_deref(),
        payload.radius.as_deref(),
        payload.border_hex.as_deref(),
        extend_shadow_frame,
    ))
}

#[tauri::command]
pub fn hide_to_tray(app: AppHandle) -> CommandResult<()> {
    crate::lifecycle::hide_main_window_to_tray(&app);
    Ok(())
}

#[tauri::command]
pub fn quit_app(app: AppHandle) -> CommandResult<()> {
    crate::lifecycle::request_app_quit(&app);
    Ok(())
}

#[tauri::command]
pub fn set_tray_language(app: AppHandle, language: String) -> CommandResult<()> {
    crate::lifecycle::set_tray_language(&app, &language);
    Ok(())
}

#[tauri::command]
pub fn set_window_zoom(window: WebviewWindow, value: f64) -> CommandResult<()> {
    let clamped = if value.is_finite() {
        value.clamp(0.5, 2.0)
    } else {
        1.0
    };
    window.set_zoom(clamped).map_err(|error| {
        CommandError::new(
            "WINDOW_ZOOM_FAILED",
            "Failed to update window zoom level.",
            error.to_string(),
        )
    })
}

fn parse_hex_background_color(hex_str: &str) -> Option<Color> {
    let raw = hex_str.trim().trim_start_matches('#');
    match raw.len() {
        6 => {
            let r = u8::from_str_radix(&raw[0..2], 16).ok()?;
            let g = u8::from_str_radix(&raw[2..4], 16).ok()?;
            let b = u8::from_str_radix(&raw[4..6], 16).ok()?;
            Some(Color(r, g, b, 255))
        }
        3 => {
            let r = u8::from_str_radix(&raw[0..1], 16).ok()? * 17;
            let g = u8::from_str_radix(&raw[1..2], 16).ok()? * 17;
            let b = u8::from_str_radix(&raw[2..3], 16).ok()? * 17;
            Some(Color(r, g, b, 255))
        }
        _ => None,
    }
}

#[cfg(windows)]
#[repr(C)]
struct Win32Point {
    x: i32,
    y: i32,
}

#[cfg(windows)]
#[repr(C)]
struct Win32Rect {
    left: i32,
    top: i32,
    right: i32,
    bottom: i32,
}

#[cfg(windows)]
#[repr(C)]
struct Win32WindowPlacement {
    length: u32,
    flags: u32,
    show_cmd: u32,
    pt_min_position: Win32Point,
    pt_max_position: Win32Point,
    rc_normal_position: Win32Rect,
}

#[cfg(windows)]
fn is_hwnd_maximized(window: &WebviewWindow) -> bool {
    use std::ffi::c_void;

    const SW_MAXIMIZE: u32 = 3;

    extern "system" {
        fn IsZoomed(hwnd: *mut c_void) -> i32;
        fn GetWindowPlacement(hwnd: *mut c_void, lpwndpl: *mut Win32WindowPlacement) -> i32;
    }

    let Ok(hwnd) = window.hwnd() else {
        return false;
    };
    let raw = hwnd.0 as *mut c_void;
    unsafe {
        if IsZoomed(raw) != 0 {
            return true;
        }
        let mut placement = Win32WindowPlacement {
            length: std::mem::size_of::<Win32WindowPlacement>() as u32,
            flags: 0,
            show_cmd: 0,
            pt_min_position: Win32Point { x: 0, y: 0 },
            pt_max_position: Win32Point { x: 0, y: 0 },
            rc_normal_position: Win32Rect {
                left: 0,
                top: 0,
                right: 0,
                bottom: 0,
            },
        };
        if GetWindowPlacement(raw, &mut placement) != 0 {
            return placement.show_cmd == SW_MAXIMIZE;
        }
    }
    false
}

#[cfg(not(windows))]
fn is_hwnd_maximized(_window: &WebviewWindow) -> bool {
    false
}

#[cfg(windows)]
fn restore_hwnd_if_maximized(window: &WebviewWindow) -> bool {
    use std::ffi::c_void;

    const SW_RESTORE: i32 = 9;

    extern "system" {
        fn ShowWindow(hwnd: *mut c_void, n_cmd_show: i32) -> i32;
    }

    if !is_hwnd_maximized(window) {
        return false;
    }
    if let Ok(hwnd) = window.hwnd() {
        unsafe {
            let _ = ShowWindow(hwnd.0 as *mut c_void, SW_RESTORE);
        }
        return true;
    }
    false
}

#[cfg(not(windows))]
fn restore_hwnd_if_maximized(_window: &WebviewWindow) -> bool {
    false
}

fn run_on_main_sync<T: Send + 'static>(
    window: &WebviewWindow,
    f: impl FnOnce(&WebviewWindow) -> T + Send + 'static,
) -> Option<T> {
    let (tx, rx) = std::sync::mpsc::sync_channel::<T>(1);
    let win = window.clone();
    if window
        .run_on_main_thread(move || {
            let out = f(&win);
            let _ = tx.send(out);
        })
        .is_ok()
    {
        rx.recv_timeout(Duration::from_millis(500)).ok()
    } else {
        None
    }
}

/// Exits fullscreen and/or maximized state synchronously on the UI thread before applying manual
/// window bounds. On Windows, calling raw `SetWindowPos` while `WS_MAXIMIZE` / `SW_MAXIMIZE` is
/// still active causes `tao`'s borderless `WM_NCCALCSIZE` handler to keep returning the full
/// monitor work area for the client rect while the outer HWND shrinks, clipping WebView2 content.
fn restore_window_from_maximized_or_fullscreen(window: &WebviewWindow) -> bool {
    let first_pass = run_on_main_sync(window, |win| {
        let was_fullscreen = win.is_fullscreen().unwrap_or(false);
        if was_fullscreen {
            let _ = win.set_fullscreen(false);
        }
        let was_maximized = win.is_maximized().unwrap_or(false) || is_hwnd_maximized(win);
        if was_maximized {
            let _ = win.unmaximize();
            let _ = restore_hwnd_if_maximized(win);
        }
        was_fullscreen || was_maximized
    })
    .unwrap_or(false);

    if !first_pass {
        return false;
    }

    // Drain any queued main-thread messages from set_fullscreen / unmaximize, and handle the case
    // where leaving fullscreen returned the window to a maximized state.
    let second_pass_restored = run_on_main_sync(window, |win| {
        let still_maximized = win.is_maximized().unwrap_or(false) || is_hwnd_maximized(win);
        if still_maximized {
            let _ = win.unmaximize();
            let _ = restore_hwnd_if_maximized(win);
            true
        } else {
            false
        }
    })
    .unwrap_or(false);

    if second_pass_restored {
        let _ = run_on_main_sync(window, |win| {
            let _ = restore_hwnd_if_maximized(win);
        });
    }

    true
}

#[cfg(windows)]
fn apply_window_bounds_atomic(
    window: &WebviewWindow,
    x: i32,
    y: i32,
    w: i32,
    h: i32,
    frame_changed: bool,
) {
    use std::ffi::c_void;

    const SWP_NOZORDER: u32 = 0x0004;
    const SWP_NOACTIVATE: u32 = 0x0010;
    const SWP_FRAMECHANGED: u32 = 0x0020;
    const SWP_NOOWNERZORDER: u32 = 0x0200;

    extern "system" {
        fn SetWindowPos(
            hwnd: *mut c_void,
            hwnd_insert_after: *mut c_void,
            x: i32,
            y: i32,
            cx: i32,
            cy: i32,
            flags: u32,
        ) -> i32;
    }

    let mut flags = SWP_NOZORDER | SWP_NOACTIVATE | SWP_NOOWNERZORDER;
    if frame_changed {
        flags |= SWP_FRAMECHANGED;
    }

    if let Ok(hwnd) = window.hwnd() {
        let ok = unsafe {
            SetWindowPos(
                hwnd.0 as *mut c_void,
                std::ptr::null_mut(),
                x,
                y,
                w.max(1),
                h.max(1),
                flags,
            )
        };
        if ok != 0 {
            return;
        }
    }
    let _ = window.set_position(tauri::Position::Physical(tauri::PhysicalPosition::new(x, y)));
    let _ = window.set_size(tauri::Size::Physical(tauri::PhysicalSize::new(
        w.max(1) as u32,
        h.max(1) as u32,
    )));
}

#[cfg(not(windows))]
fn apply_window_bounds_atomic(
    window: &WebviewWindow,
    x: i32,
    y: i32,
    w: i32,
    h: i32,
    _frame_changed: bool,
) {
    let _ = window.set_position(tauri::Position::Physical(tauri::PhysicalPosition::new(x, y)));
    let _ = window.set_size(tauri::Size::Physical(tauri::PhysicalSize::new(
        w.max(1) as u32,
        h.max(1) as u32,
    )));
}

#[cfg(windows)]
fn wait_next_vsync_paced(step_started: Instant, min_step_interval: Duration) {
    #[link(name = "dwmapi")]
    extern "system" {
        fn DwmFlush() -> i32;
    }
    loop {
        let before = Instant::now();
        let hr = unsafe { DwmFlush() };
        if hr != 0 || before.elapsed() < Duration::from_millis(1) {
            let remaining = min_step_interval.saturating_sub(step_started.elapsed());
            std::thread::sleep(remaining.max(Duration::from_millis(8)));
            return;
        }
        if step_started.elapsed() >= min_step_interval {
            return;
        }
    }
}

#[cfg(not(windows))]
fn wait_next_vsync_paced(step_started: Instant, min_step_interval: Duration) {
    let remaining = min_step_interval.saturating_sub(step_started.elapsed());
    std::thread::sleep(remaining.max(Duration::from_millis(12)));
}

#[cfg(windows)]
fn flush_final_dwm_frame() {
    #[link(name = "dwmapi")]
    extern "system" {
        fn DwmFlush() -> i32;
    }
    unsafe {
        let _ = DwmFlush();
    }
}

#[cfg(not(windows))]
fn flush_final_dwm_frame() {}

fn apply_window_bounds_on_main_sync(
    window: &WebviewWindow,
    x: i32,
    y: i32,
    w: i32,
    h: i32,
    frame_changed: bool,
) {
    let _ = run_on_main_sync(window, move |win| {
        apply_window_bounds_atomic(win, x, y, w, h, frame_changed);
    });
}

fn resolve_target_y(start_y: i32, wy: i32, wh: i32, target_h: i32, clamp_to_work_area: bool) -> i32 {
    if clamp_to_work_area || start_y < wy {
        let max_y = (wy + wh - target_h).max(wy);
        start_y.clamp(wy, max_y)
    } else {
        start_y
    }
}

fn apply_window_resize_easing(t: f64, easing: &str) -> f64 {
    let t = t.clamp(0.0, 1.0);
    match easing {
        "easeOut" | "easeOutCubic" => 1.0 - (1.0 - t).powi(3),
        "linear" => t,
        // Default & "easeInOut" / "easeInOutCubic": smooth acceleration + deceleration
        _ => {
            if t < 0.5 {
                4.0 * t * t * t
            } else {
                1.0 - (-2.0 * t + 2.0).powi(3) / 2.0
            }
        }
    }
}

#[tauri::command]
pub async fn set_window_size(window: WebviewWindow, payload: Value) -> CommandResult<()> {
    let width_logical = number_field(&payload, "width", COMPACT_WINDOW_WIDTH)
        .clamp(COMPACT_WINDOW_WIDTH, 3840.0);
    let animate = bool_field(&payload, "animate", true);
    let duration_ms = (number_field(&payload, "durationMs", 190.0).clamp(0.0, 450.0)) as u64;
    let easing = payload
        .get("easing")
        .and_then(Value::as_str)
        .unwrap_or("easeInOut")
        .to_string();
    let bg_color = payload
        .get("backgroundHex")
        .and_then(Value::as_str)
        .and_then(parse_hex_background_color);
    let explicit_height = payload.get("height").and_then(Value::as_f64);

    let my_seq = WINDOW_RESIZE_SEQ.fetch_add(1, Ordering::SeqCst) + 1;

    run_blocking_command(move || {
        let _edge_hide_guard =
            crate::edge_hide::ProgrammaticResizeGuard::enter(window.app_handle().clone());

        if let Some(color) = bg_color {
            let win = window.clone();
            let _ = window.run_on_main_thread(move || {
                let _ = win.set_background_color(Some(color));
            });
        }

        // Restore maximized / fullscreen state BEFORE sampling geometry or calling SetWindowPos,
        // otherwise Windows keeps WS_MAXIMIZE/SW_MAXIMIZE and tao's WM_NCCALCSIZE locks the client
        // rect (and WebView2) to the monitor work area while the outer window shrinks.
        let was_restored = restore_window_from_maximized_or_fullscreen(&window);
        if WINDOW_RESIZE_SEQ.load(Ordering::SeqCst) != my_seq {
            return Ok(());
        }

        let scale = window.scale_factor().unwrap_or(1.0).max(0.5);
        let inner = window.inner_size().unwrap_or_else(|_| {
            tauri::PhysicalSize::new(
                (COMPACT_WINDOW_WIDTH * scale).round() as u32,
                (1000.0 * scale).round() as u32,
            )
        });
        let outer = window.outer_size().unwrap_or(inner);
        let pos = window
            .outer_position()
            .unwrap_or_else(|_| tauri::PhysicalPosition::new(0, 0));

        let frame_dw = (outer.width as i32) - (inner.width as i32);
        let frame_dh = (outer.height as i32) - (inner.height as i32);
        let current_height_logical = (inner.height as f64) / scale;
        let height_logical = explicit_height
            .unwrap_or(current_height_logical)
            .clamp(640.0, 2400.0);

        let start_x = pos.x;
        let start_y = pos.y;
        let start_w = outer.width as i32;
        let start_h = outer.height as i32;

        let mut target_w = (width_logical * scale).round() as i32 + frame_dw;
        let mut target_h = (height_logical * scale).round() as i32 + frame_dh;

        let work_rect = window
            .current_monitor()
            .ok()
            .flatten()
            .map(|m| {
                let wa = m.work_area();
                (
                    wa.position.x,
                    wa.position.y,
                    wa.size.width as i32,
                    wa.size.height as i32,
                )
            });

        let (target_x, target_y) = if let Some((wx, wy, ww, wh)) = work_rect {
            let work_right = wx + ww;
            target_w = target_w.min(ww.max(1));
            target_h = target_h.min(wh.max(1));
            let max_x = (work_right - target_w).max(wx);
            let center_in_right_half = (start_x + start_w / 2) > (wx + ww / 2);

            let delta_threshold = (40.0 * scale) as i32;
            let anchor_tol = (48.0 * scale) as i32;

            let desired_x = if target_w > start_w + delta_threshold {
                let next_x = if center_in_right_half {
                    (start_x + start_w - target_w).clamp(wx, max_x)
                } else {
                    start_x.clamp(wx, max_x)
                };
                if let Ok(mut anchor) = WINDOW_EXPAND_ANCHOR.lock() {
                    *anchor = Some(WindowExpandAnchor {
                        narrow_x: start_x,
                        expanded_x: next_x,
                    });
                }
                next_x
            } else if target_w + delta_threshold < start_w {
                let restored = WINDOW_EXPAND_ANCHOR.lock().ok().and_then(|mut guard| {
                    let a = guard.take()?;
                    if (start_x - a.expanded_x).abs() <= anchor_tol {
                        Some(a.narrow_x.clamp(wx, max_x))
                    } else {
                        None
                    }
                });
                restored.unwrap_or_else(|| {
                    if center_in_right_half {
                        (start_x + start_w - target_w).clamp(wx, max_x)
                    } else {
                        start_x.clamp(wx, max_x)
                    }
                })
            } else {
                start_x.clamp(wx, max_x)
            };

            let desired_y = resolve_target_y(start_y, wy, wh, target_h, was_restored);
            (desired_x, desired_y)
        } else {
            (start_x, start_y)
        };

        if start_x == target_x
            && start_y == target_y
            && start_w == target_w
            && start_h == target_h
        {
            if was_restored && WINDOW_RESIZE_SEQ.load(Ordering::SeqCst) == my_seq {
                apply_window_bounds_on_main_sync(
                    &window,
                    target_x,
                    target_y,
                    target_w,
                    target_h,
                    true,
                );
            }
            return Ok(());
        }

        if !animate || duration_ms == 0 {
            if WINDOW_RESIZE_SEQ.load(Ordering::SeqCst) == my_seq {
                apply_window_bounds_on_main_sync(
                    &window,
                    target_x,
                    target_y,
                    target_w,
                    target_h,
                    was_restored,
                );
            }
            return Ok(());
        }

        let total = Duration::from_millis(duration_ms);
        let started = Instant::now();
        let mut last_applied = (start_x, start_y, start_w, start_h);

        loop {
            if WINDOW_RESIZE_SEQ.load(Ordering::SeqCst) != my_seq {
                return Ok(());
            }
            let step_started = Instant::now();
            let t = (started.elapsed().as_secs_f64() / total.as_secs_f64()).min(1.0);
            let eased = apply_window_resize_easing(t, &easing);
            let cur_x = if t >= 1.0 {
                target_x
            } else {
                start_x + (((target_x - start_x) as f64) * eased).round() as i32
            };
            let cur_y = if t >= 1.0 {
                target_y
            } else {
                start_y + (((target_y - start_y) as f64) * eased).round() as i32
            };
            let cur_w = if t >= 1.0 {
                target_w
            } else {
                start_w + (((target_w - start_w) as f64) * eased).round() as i32
            };
            let cur_h = if t >= 1.0 {
                target_h
            } else {
                start_h + (((target_h - start_h) as f64) * eased).round() as i32
            };

            if (cur_x, cur_y, cur_w, cur_h) != last_applied || t >= 1.0 {
                apply_window_bounds_on_main_sync(
                    &window,
                    cur_x,
                    cur_y,
                    cur_w,
                    cur_h,
                    was_restored && t >= 1.0,
                );
                last_applied = (cur_x, cur_y, cur_w, cur_h);
            }
            if t >= 1.0 {
                flush_final_dwm_frame();
                break;
            }
            wait_next_vsync_paced(step_started, MIN_RESIZE_STEP_INTERVAL);
        }
        Ok(())
    })
    .await
}

#[cfg(test)]
mod tests {
    use super::{apply_window_resize_easing, resolve_target_y};

    #[test]
    fn ease_in_out_cubic_is_symmetric_and_monotonic() {
        assert!((apply_window_resize_easing(0.0, "easeInOut") - 0.0).abs() < 1e-9);
        assert!((apply_window_resize_easing(0.5, "easeInOut") - 0.5).abs() < 1e-9);
        assert!((apply_window_resize_easing(1.0, "easeInOut") - 1.0).abs() < 1e-9);
        let q1 = apply_window_resize_easing(0.25, "easeInOut");
        let q3 = apply_window_resize_easing(0.75, "easeInOut");
        assert!(q1 < 0.25);
        assert!(q3 > 0.75);
        assert!((q1 + q3 - 1.0).abs() < 1e-9);
        assert!(apply_window_resize_easing(0.25, "easeOut") > 0.25);
    }

    #[test]
    fn resolve_target_y_clamps_restored_and_above_work_area_windows() {
        // Maximized overhang y=-8 clamps into work area top wy=0
        assert_eq!(resolve_target_y(-8, 0, 1040, 1000, true), 0);
        // Restored window whose bottom overflows work area clamps up to max_y=40
        assert_eq!(resolve_target_y(120, 0, 1040, 1000, true), 40);
        // Normal in-bounds horizontal resize preserves manual vertical offset
        assert_eq!(resolve_target_y(120, 0, 1040, 1000, false), 120);
        // Even without restore, titlebar above work area clamps back to wy
        assert_eq!(resolve_target_y(-10, 0, 1040, 1000, false), 0);
    }

    #[cfg(windows)]
    #[test]
    fn win32_window_placement_matches_abi_size() {
        assert_eq!(std::mem::size_of::<super::Win32WindowPlacement>(), 44);
    }
}
