//! Persistent configuration, live Capture bridge synchronization, Win32 multiline tooltip
//! support, and interactive floating Hover Card window manager for OrCAD Capture.
//!
//! Two display modes are supported:
//! - `"native"`: OrCAD Capture renders its own native tooltip via `_cdnGetCustomToolTipForPageObjects`
//!   (with Win32 `TTM_SETMAXTIPWIDTH` auto-enabled for Capture 16.6/17.2 multiline rendering).
//! - `"popup"`: Capture pushes `EVENT:capture.hover.part:<json>` over the bridge router and
//!   BoomFlow displays a frameless, always-on-top, non-activating shadcn/ui popup card near the
//!   hovered component where users can click any editable property to modify it live in Capture.
//!   When BoomFlow is closed, Capture automatically falls back to the native tooltip.

use std::{
    collections::{HashMap, HashSet},
    fs,
    path::{Path, PathBuf},
    sync::{
        atomic::{AtomicBool, Ordering},
        Arc, Mutex,
    },
    thread::{self, JoinHandle},
    time::{Duration, Instant},
};

use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use tauri::{AppHandle, Emitter, Manager, WebviewUrl, WebviewWindow, WebviewWindowBuilder};

use crate::{
    bridge,
    error::{CommandError, CommandResult},
    portable,
    runtime::RuntimeModule,
    util::{run_blocking_command, string_field},
};

pub const HOVER_TOOLTIP_CONFIG_FILE: &str = "capture_hover_tooltip.json";
pub const HOVER_CARD_WINDOW_LABEL: &str = "capture-hover-card";
pub const HOVER_CARD_DATA_EVENT: &str = "capture-hover-card:data";

const BRIDGE_STATUS_TIMEOUT_MS: u64 = 3_000;
const BRIDGE_SYNC_TIMEOUT_MS: u64 = 8_000;
const BRIDGE_HEARTBEAT_TIMEOUT_MS: u64 = 1_500;
const BRIDGE_SELECT_PROBE_TIMEOUT_MS: u64 = 1_200;
const BRIDGE_SHUTDOWN_TIMEOUT_MS: u64 = 400;
const BRIDGE_SCAN_PROPS_TIMEOUT_MS: u64 = 45_000;
const BRIDGE_EDIT_PROP_TIMEOUT_MS: u64 = 15_000;

const CAPTURE_MULTILINE_TIP_MAX_WIDTH_PX: isize = 720;
const HOVER_CARD_LOGICAL_WIDTH: f64 = 388.0;
const HOVER_CARD_DEFAULT_LOGICAL_HEIGHT: f64 = 240.0;
const HOVER_CARD_MIN_LOGICAL_HEIGHT: f64 = 110.0;
const HOVER_CARD_MAX_LOGICAL_HEIGHT: f64 = 520.0;

const POPUP_WATCH_TICK: Duration = Duration::from_millis(75);
const FIXED_CLICK_WATCH_TICK: Duration = Duration::from_millis(35);
const FIXED_SHOW_DEBOUNCE: Duration = Duration::from_millis(120);
const FIXED_CLICK_EVENT_WAIT: Duration = Duration::from_millis(85);
const IDLE_WATCH_INTERVAL: Duration = Duration::from_secs(2);
const HOST_HEARTBEAT_INTERVAL: Duration = Duration::from_secs(15);
const LEAVE_GRACE_NORMAL: Duration = Duration::from_millis(240);
const LEAVE_GRACE_CORRIDOR: Duration = Duration::from_millis(540);
const ANCHOR_RADIUS_PX: i32 = 58;
const POPUP_CUSHION_PX: i32 = 16;

fn default_enabled() -> bool {
    true
}

fn default_display_mode() -> String {
    "popup".to_string()
}

fn default_header_style() -> String {
    "banner".to_string()
}

fn default_fields() -> Vec<String> {
    vec![
        "PCB Footprint".to_string(),
        "Value".to_string(),
        "Description".to_string(),
        "Tolerance".to_string(),
    ]
}

fn default_empty_placeholder() -> String {
    "-".to_string()
}

fn default_max_value_length() -> u32 {
    96
}

fn default_max_lines() -> u32 {
    16
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct CaptureHoverTooltipConfig {
    #[serde(default = "default_enabled")]
    pub enabled: bool,
    #[serde(default = "default_display_mode")]
    pub display_mode: String,
    #[serde(default)]
    pub fixed_panel_mode: bool,
    #[serde(default = "default_header_style")]
    pub header_style: String,
    #[serde(default = "default_fields")]
    pub fields: Vec<String>,
    #[serde(default)]
    pub skip_empty: bool,
    #[serde(default = "default_empty_placeholder")]
    pub empty_placeholder: String,
    #[serde(default = "default_max_value_length")]
    pub max_value_length: u32,
    #[serde(default = "default_max_lines")]
    pub max_lines: u32,
    #[serde(default)]
    pub show_all_properties: bool,
}

impl Default for CaptureHoverTooltipConfig {
    fn default() -> Self {
        Self {
            enabled: default_enabled(),
            display_mode: default_display_mode(),
            fixed_panel_mode: false,
            header_style: default_header_style(),
            fields: default_fields(),
            skip_empty: false,
            empty_placeholder: default_empty_placeholder(),
            max_value_length: default_max_value_length(),
            max_lines: default_max_lines(),
            show_all_properties: false,
        }
    }
}

impl CaptureHoverTooltipConfig {
    pub fn sanitized(mut self) -> Self {
        let mode = self.display_mode.trim().to_ascii_lowercase();
        self.display_mode = if mode == "native" {
            "native".to_string()
        } else {
            "popup".to_string()
        };

        let style = self.header_style.trim().to_ascii_lowercase();
        self.header_style = match style.as_str() {
            "default" => "default".to_string(),
            "none" => "none".to_string(),
            _ => "banner".to_string(),
        };

        let mut seen = HashSet::<String>::new();
        let mut cleaned_fields = Vec::<String>::new();
        for raw in self.fields {
            let trimmed = raw
                .replace(['\r', '\n', '\t'], " ")
                .trim()
                .to_string();
            if trimmed.is_empty() {
                continue;
            }
            let key = trimmed.to_ascii_lowercase();
            if seen.insert(key) {
                cleaned_fields.push(trimmed);
            }
            if cleaned_fields.len() >= 40 {
                break;
            }
        }
        self.fields = cleaned_fields;

        let placeholder = self
            .empty_placeholder
            .replace(['\r', '\n'], "")
            .chars()
            .take(16)
            .collect::<String>();
        self.empty_placeholder = placeholder;

        self.max_value_length = if self.max_value_length == 0 {
            0
        } else {
            self.max_value_length.clamp(16, 300)
        };
        self.max_lines = self.max_lines.clamp(2, 40);
        self
    }

    pub fn is_popup_mode(&self) -> bool {
        self.enabled && self.display_mode.eq_ignore_ascii_case("popup")
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CaptureHoverTooltipStatus {
    pub config: CaptureHoverTooltipConfig,
    pub config_path: String,
    pub persisted: bool,
    pub bridge_synced: bool,
    pub registered: bool,
    pub register_action_available: bool,
    pub popup_host_active: bool,
    pub warning: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CaptureHoverTooltipSamplePart {
    #[serde(default)]
    pub refdes: String,
    #[serde(default)]
    pub value: String,
    #[serde(default)]
    pub default_header: String,
    #[serde(default)]
    pub properties: HashMap<String, String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CaptureHoverTooltipPropsResult {
    pub scope: String,
    pub design_name: String,
    pub active_page_name: String,
    pub scanned_parts: u32,
    pub property_names: Vec<String>,
    pub sample_part: Option<CaptureHoverTooltipSamplePart>,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CaptureHoverPartSnapshot {
    #[serde(default)]
    pub object_id: String,
    #[serde(default)]
    pub occ_id: String,
    #[serde(default)]
    pub hier_path: String,
    #[serde(default)]
    pub refdes: String,
    #[serde(default)]
    pub value: String,
    #[serde(default)]
    pub page_name: String,
    #[serde(default)]
    pub default_header: String,
    #[serde(default)]
    pub has_occurrence: bool,
    #[serde(default)]
    pub occurrence_count: u32,
    #[serde(default)]
    pub properties: HashMap<String, String>,
    #[serde(default)]
    pub read_only_props: Vec<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CaptureHoverCardStatePayload {
    pub part: Option<CaptureHoverPartSnapshot>,
    pub config: CaptureHoverTooltipConfig,
    pub pinned: bool,
    pub preview: bool,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CaptureHoverCardInteractionPayload {
    pub pinned: Option<bool>,
    pub editing: Option<bool>,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CaptureHoverCardResizePayload {
    pub height: f64,
    pub width: Option<f64>,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CaptureHoverUpdatePropertyPayload {
    #[serde(default)]
    pub object_id: String,
    #[serde(default)]
    pub occ_id: String,
    #[serde(default)]
    pub refdes: String,
    #[serde(default)]
    pub page_name: String,
    pub prop_name: String,
    #[serde(default)]
    pub prop_value: String,
    #[serde(default)]
    pub delete: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CaptureHoverUpdatePropertyResult {
    pub updated: bool,
    pub deleted: bool,
    pub prop_name: String,
    pub prop_value: String,
    pub part: CaptureHoverPartSnapshot,
}

#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
struct ScreenRect {
    left: i32,
    top: i32,
    right: i32,
    bottom: i32,
}

impl ScreenRect {
    fn contains_padded(&self, x: i32, y: i32, pad: i32) -> bool {
        x >= self.left - pad
            && x <= self.right + pad
            && y >= self.top - pad
            && y <= self.bottom + pad
    }
}

struct HoverPopupRuntime {
    visible: bool,
    pinned: bool,
    editing: bool,
    preview: bool,
    anchor_x: i32,
    anchor_y: i32,
    win_rect: ScreenRect,
    native_hwnd: isize,
    desired_logical_width: f64,
    desired_logical_height: f64,
    leave_since: Option<Instant>,
    shown_at: Option<Instant>,
    drag_started_at: Option<Instant>,
    last_capture_click_pos: Option<((i32, i32), Instant)>,
    last_select_event_at: Option<Instant>,
    last_clear_event_at: Option<Instant>,
    last_sch_click_seq: u64,
    last_part: Option<CaptureHoverPartSnapshot>,
}

impl Default for HoverPopupRuntime {
    fn default() -> Self {
        Self {
            visible: false,
            pinned: false,
            editing: false,
            preview: false,
            anchor_x: 0,
            anchor_y: 0,
            win_rect: ScreenRect::default(),
            native_hwnd: 0,
            desired_logical_width: HOVER_CARD_LOGICAL_WIDTH,
            desired_logical_height: HOVER_CARD_DEFAULT_LOGICAL_HEIGHT,
            leave_since: None,
            shown_at: None,
            drag_started_at: None,
            last_capture_click_pos: None,
            last_select_event_at: None,
            last_clear_event_at: None,
            last_sch_click_seq: 0,
            last_part: None,
        }
    }
}

pub struct CaptureTooltipState {
    enabled_flag: Arc<AtomicBool>,
    popup_mode_flag: Arc<AtomicBool>,
    fixed_panel_mode_flag: Arc<AtomicBool>,
    stop_flag: Arc<AtomicBool>,
    config: Arc<Mutex<CaptureHoverTooltipConfig>>,
    popup: Arc<Mutex<HoverPopupRuntime>>,
    worker: Mutex<Option<JoinHandle<()>>>,
}

impl CaptureTooltipState {
    pub fn new() -> Self {
        Self {
            enabled_flag: Arc::new(AtomicBool::new(false)),
            popup_mode_flag: Arc::new(AtomicBool::new(false)),
            fixed_panel_mode_flag: Arc::new(AtomicBool::new(false)),
            stop_flag: Arc::new(AtomicBool::new(false)),
            config: Arc::new(Mutex::new(CaptureHoverTooltipConfig::default())),
            popup: Arc::new(Mutex::new(HoverPopupRuntime::default())),
            worker: Mutex::new(None),
        }
    }

    pub fn apply_runtime_config(&self, app: &AppHandle, cfg: &CaptureHoverTooltipConfig) {
        let prev_fixed = self.fixed_panel_mode_flag.load(Ordering::SeqCst);
        if let Ok(mut guard) = self.config.lock() {
            *guard = cfg.clone();
        }
        self.enabled_flag.store(cfg.enabled, Ordering::SeqCst);
        self.popup_mode_flag
            .store(cfg.is_popup_mode(), Ordering::SeqCst);
        self.fixed_panel_mode_flag
            .store(cfg.fixed_panel_mode, Ordering::SeqCst);

        if crate::lifecycle::is_exiting() {
            hide_popup_internal(app, &self.popup, true);
            return;
        }

        if cfg.enabled {
            let _ = enable_capture_multiline_tooltips(CAPTURE_MULTILINE_TIP_MAX_WIDTH_PX);
        }

        if cfg.is_popup_mode() {
            let app_clone = app.clone();
            let popup_for_hwnd = Arc::clone(&self.popup);
            let _ = app.run_on_main_thread(move || {
                if !crate::lifecycle::is_exiting() {
                    if let Ok(win) = ensure_hover_card_window(&app_clone) {
                        #[cfg(windows)]
                        if let Ok(hwnd) = win.hwnd() {
                            if let Ok(mut guard) = popup_for_hwnd.lock() {
                                if guard.native_hwnd == 0 {
                                    guard.native_hwnd = hwnd.0 as isize;
                                }
                            }
                        }
                        #[cfg(not(windows))]
                        let _ = (&win, &popup_for_hwnd);
                    }
                }
            });
            // Keep open popup synced with updated field order / mode / formatting immediately
            if let Ok(mut guard) = self.popup.lock() {
                if !prev_fixed && cfg.fixed_panel_mode {
                    // Entering click-fixed mode: release hover-pin lock so clicking parts
                    // switches cleanly, keeping the currently open card right where it is
                    // for this component only.
                    guard.pinned = false;
                    guard.leave_since = None;
                    if guard.visible {
                        guard.shown_at = Some(Instant::now());
                        let live_rect =
                            get_hwnd_screen_rect(guard.native_hwnd).unwrap_or(guard.win_rect);
                        if live_rect.right > live_rect.left && live_rect.bottom > live_rect.top {
                            guard.win_rect = live_rect;
                        }
                    }
                } else if prev_fixed && !cfg.fixed_panel_mode {
                    guard.leave_since = None;
                }

                if guard.visible {
                    let payload = CaptureHoverCardStatePayload {
                        part: guard.last_part.clone(),
                        config: cfg.clone(),
                        pinned: guard.pinned,
                        preview: guard.preview,
                    };
                    let _ = app.emit_to(HOVER_CARD_WINDOW_LABEL, HOVER_CARD_DATA_EVENT, &payload);
                }
            }
        } else {
            hide_popup_internal(app, &self.popup, true);
        }
    }

    pub fn current_config(&self) -> CaptureHoverTooltipConfig {
        self.config
            .lock()
            .map(|g| g.clone())
            .unwrap_or_default()
    }

    pub fn start(&self, app: AppHandle, initial_cfg: CaptureHoverTooltipConfig) {
        self.apply_runtime_config(&app, &initial_cfg);

        let Ok(mut guard) = self.worker.lock() else {
            return;
        };
        if guard.is_some() {
            return;
        }

        let enabled_flag = Arc::clone(&self.enabled_flag);
        let popup_mode_flag = Arc::clone(&self.popup_mode_flag);
        let fixed_panel_mode_flag = Arc::clone(&self.fixed_panel_mode_flag);
        let stop_flag = Arc::clone(&self.stop_flag);
        let config_arc = Arc::clone(&self.config);
        let popup = Arc::clone(&self.popup);

        if let Ok(handle) = thread::Builder::new()
            .name("boomflow-capture-tooltip-watcher".into())
            .spawn(move || {
                let mut last_multiline_tick = Instant::now() - IDLE_WATCH_INTERVAL;
                let mut last_heartbeat_tick = Instant::now() - HOST_HEARTBEAT_INTERVAL;
                let mut prev_lmb_down = false;
                let mut prev_rmb_down = false;
                let mut prev_mmb_down = false;
                let mut lmb_down_capture_click: Option<((i32, i32), Instant)> = None;

                while !stop_flag.load(Ordering::SeqCst) {
                    let enabled = enabled_flag.load(Ordering::SeqCst);
                    let popup_mode = popup_mode_flag.load(Ordering::SeqCst);
                    let fixed_panel_mode = fixed_panel_mode_flag.load(Ordering::SeqCst);

                    if enabled && last_multiline_tick.elapsed() >= IDLE_WATCH_INTERVAL {
                        last_multiline_tick = Instant::now();
                        let _ =
                            enable_capture_multiline_tooltips(CAPTURE_MULTILINE_TIP_MAX_WIDTH_PX);
                    }

                    if popup_mode && last_heartbeat_tick.elapsed() >= HOST_HEARTBEAT_INTERVAL {
                        last_heartbeat_tick = Instant::now();
                        let _ = bridge::capture_command(
                            &app,
                            "setHoverPopupHostState",
                            json!({
                                "active": true,
                                "fixedPanelMode": fixed_panel_mode
                            }),
                            BRIDGE_HEARTBEAT_TIMEOUT_MS,
                        );
                    }

                    if popup_mode && fixed_panel_mode {
                        // In click-fixed mode:
                        // - Clicking a component shows/switches the card at its fixed position.
                        // - Clicking anywhere else (blank canvas, wire/non-part, Capture chrome,
                        //   BoomFlow main window, another app, desktop/taskbar) or switching
                        //   focus away closes the card unless explicitly locked with the pin icon.
                        let lmb_now = is_left_mouse_button_down();
                        let rmb_now = is_right_mouse_button_down();
                        let mmb_now = is_middle_mouse_button_down();

                        let (
                            visible,
                            pinned,
                            editing,
                            preview,
                            native_hwnd,
                            mut win_rect,
                            shown_at,
                            drag_started_at,
                        ) = popup
                            .lock()
                            .map(|p| {
                                (
                                    p.visible,
                                    p.pinned,
                                    p.editing,
                                    p.preview,
                                    p.native_hwnd,
                                    p.win_rect,
                                    p.shown_at,
                                    p.drag_started_at,
                                )
                            })
                            .unwrap_or((
                                false,
                                false,
                                false,
                                false,
                                0,
                                ScreenRect::default(),
                                None,
                                None,
                            ));

                        if visible {
                            if let Some(live_rect) = get_hwnd_screen_rect(native_hwnd) {
                                if live_rect != win_rect {
                                    win_rect = live_rect;
                                    if let Ok(mut guard) = popup.lock() {
                                        guard.win_rect = live_rect;
                                    }
                                }
                            }
                        }

                        let is_dragging_card = visible
                            && (is_hwnd_in_move_size(native_hwnd)
                                || (lmb_now
                                    && drag_started_at
                                        .map(|t| t.elapsed() < Duration::from_millis(350))
                                        .unwrap_or(false)));

                        let can_auto_dismiss = visible
                            && !pinned
                            && !preview
                            && !is_dragging_card
                            && shown_at
                                .map(|t| t.elapsed() >= FIXED_SHOW_DEBOUNCE)
                                .unwrap_or(true);

                        // 1. Focus switched away from both Capture and the hover card window
                        //    (e.g. BoomFlow main window, another app, desktop, taskbar, Alt+Tab).
                        if can_auto_dismiss && !is_foreground_capture_or_hover_card(native_hwnd) {
                            hide_fixed_panel_if_unpinned(&app, &popup);
                            lmb_down_capture_click = None;
                            prev_lmb_down = lmb_now;
                            prev_rmb_down = rmb_now;
                            prev_mmb_down = mmb_now;
                            thread::sleep(FIXED_CLICK_WATCH_TICK);
                            continue;
                        }

                        let cursor_pos = get_cursor_screen_pos();
                        let has_valid_rect =
                            win_rect.right > win_rect.left && win_rect.bottom > win_rect.top;
                        let cursor_in_card = visible
                            && has_valid_rect
                            && cursor_pos
                                .map(|(cx, cy)| win_rect.contains_padded(cx, cy, 4))
                                .unwrap_or(false);

                        // 2. Right-click outside the card (blank canvas, context menu, or another
                        //    window) or middle-click outside Capture dismisses immediately.
                        if can_auto_dismiss && !cursor_in_card {
                            let rmb_edge = rmb_now && !prev_rmb_down;
                            let mmb_edge = mmb_now && !prev_mmb_down;
                            let over_capture = cursor_pos
                                .map(|(cx, cy)| is_point_in_capture_exe(cx, cy))
                                .unwrap_or(false);
                            if (rmb_edge || (mmb_edge && !over_capture))
                                && (!editing || over_capture)
                            {
                                hide_fixed_panel_if_unpinned(&app, &popup);
                                lmb_down_capture_click = None;
                                prev_lmb_down = lmb_now;
                                prev_rmb_down = rmb_now;
                                prev_mmb_down = mmb_now;
                                thread::sleep(FIXED_CLICK_WATCH_TICK);
                                continue;
                            }
                        }

                        // 3. Left-click tracking:
                        //    - Inside hover card -> ignore (user is editing, dragging, or toggling).
                        //    - Outside card & outside Capture -> dismiss immediately (unless IME
                        //      candidate click while editing; foreground check handles real focus loss).
                        //    - Outside card & over Capture -> wait for LMB-up so Capture can push
                        //      `capture.select.part` / `capture.select.cleared`, falling back to
                        //      `getSelectedHoverPart` probe.
                        if lmb_now && !prev_lmb_down {
                            if cursor_in_card {
                                lmb_down_capture_click = None;
                            } else if let Some((cx, cy)) = cursor_pos {
                                if is_point_in_capture_exe(cx, cy) {
                                    let now = Instant::now();
                                    lmb_down_capture_click = Some(((cx, cy), now));
                                    if let Ok(mut guard) = popup.lock() {
                                        guard.last_capture_click_pos = Some(((cx, cy), now));
                                    }
                                } else {
                                    lmb_down_capture_click = None;
                                    if can_auto_dismiss && !editing {
                                        hide_fixed_panel_if_unpinned(&app, &popup);
                                    }
                                }
                            } else {
                                lmb_down_capture_click = None;
                            }
                        } else if !lmb_now && prev_lmb_down {
                            if let Some(((dx0, dy0), down_at)) = lmb_down_capture_click.take() {
                                let up_pos = get_cursor_screen_pos();
                                if let Some((cx, cy)) = up_pos {
                                    if let Ok(mut guard) = popup.lock() {
                                        guard.last_capture_click_pos =
                                            Some(((cx, cy), Instant::now()));
                                    }
                                }
                                let is_clean_click = up_pos
                                    .map(|(cx, cy)| {
                                        (cx - dx0).abs() <= 12 && (cy - dy0).abs() <= 12
                                    })
                                    .unwrap_or(true);

                                // Briefly wait for Capture's debounced native push event before
                                // running a fallback bridge probe.
                                let wait_deadline = Instant::now() + FIXED_CLICK_EVENT_WAIT;
                                let mut event_handled = false;
                                while Instant::now() < wait_deadline {
                                    if stop_flag.load(Ordering::SeqCst)
                                        || !fixed_panel_mode_flag.load(Ordering::SeqCst)
                                        || !popup_mode_flag.load(Ordering::SeqCst)
                                    {
                                        event_handled = true;
                                        break;
                                    }
                                    let handled_now = popup
                                        .lock()
                                        .map(|p| {
                                            let sel_after = p
                                                .last_select_event_at
                                                .map(|t| t >= down_at)
                                                .unwrap_or(false);
                                            let clr_after = p
                                                .last_clear_event_at
                                                .map(|t| t >= down_at)
                                                .unwrap_or(false);
                                            let locked_visible =
                                                p.visible && (p.pinned || p.preview);
                                            sel_after || clr_after || locked_visible
                                        })
                                        .unwrap_or(true);
                                    if handled_now {
                                        event_handled = true;
                                        break;
                                    }
                                    thread::sleep(Duration::from_millis(15));
                                }

                                if !event_handled
                                    && !stop_flag.load(Ordering::SeqCst)
                                    && fixed_panel_mode_flag.load(Ordering::SeqCst)
                                    && popup_mode_flag.load(Ordering::SeqCst)
                                {
                                    if !is_foreground_capture_exe() {
                                        if !is_foreground_hover_card(native_hwnd) {
                                            hide_fixed_panel_if_unpinned(&app, &popup);
                                        }
                                    } else {
                                        let cur_visible =
                                            popup.lock().map(|p| p.visible).unwrap_or(false);
                                        if cur_visible || is_clean_click {
                                            probe_selected_part_for_fixed_panel(
                                                &app,
                                                &popup,
                                                &config_arc,
                                                cur_visible,
                                                is_clean_click,
                                            );
                                        }
                                    }
                                }
                            }
                        }

                        prev_lmb_down = lmb_now;
                        prev_rmb_down = rmb_now;
                        prev_mmb_down = mmb_now;
                        thread::sleep(FIXED_CLICK_WATCH_TICK);
                        continue;
                    }

                    prev_lmb_down = false;
                    prev_rmb_down = false;
                    prev_mmb_down = false;
                    lmb_down_capture_click = None;

                    let is_visible = popup.lock().map(|p| p.visible).unwrap_or(false);
                    if is_visible {
                        evaluate_popup_autohide(&app, &popup, false);
                        thread::sleep(POPUP_WATCH_TICK);
                    } else {
                        let step = Duration::from_millis(180);
                        let mut elapsed = Duration::ZERO;
                        while elapsed < IDLE_WATCH_INTERVAL && !stop_flag.load(Ordering::SeqCst) {
                            if popup.lock().map(|p| p.visible).unwrap_or(false)
                                || (popup_mode_flag.load(Ordering::SeqCst)
                                    && fixed_panel_mode_flag.load(Ordering::SeqCst))
                            {
                                break;
                            }
                            thread::sleep(step.min(IDLE_WATCH_INTERVAL - elapsed));
                            elapsed += step;
                        }
                    }
                }
            })
        {
            *guard = Some(handle);
        }
    }

    pub fn signal_shutdown_now(&self, app: &AppHandle) {
        self.stop_flag.store(true, Ordering::SeqCst);
        if let Ok(mut guard) = self.popup.try_lock() {
            guard.visible = false;
            guard.editing = false;
            guard.preview = false;
            guard.pinned = false;
            guard.leave_since = None;
            guard.drag_started_at = None;
        }
        if let Some(win) = app.get_webview_window(HOVER_CARD_WINDOW_LABEL) {
            hide_window_native(&win);
        }
    }

    pub fn shutdown(&self, app: &AppHandle) {
        self.stop_flag.store(true, Ordering::SeqCst);
        hide_popup_internal(app, &self.popup, true);
        // Best-effort notify Capture to immediately fall back to native tooltip on BoomFlow exit.
        if self.popup_mode_flag.load(Ordering::SeqCst) {
            let _ = bridge::capture_command(
                app,
                "setHoverPopupHostState",
                json!({ "active": false }),
                BRIDGE_SHUTDOWN_TIMEOUT_MS,
            );
        }
        if let Ok(mut guard) = self.worker.try_lock() {
            if let Some(handle) = guard.take() {
                let deadline = Instant::now() + Duration::from_millis(250);
                while !handle.is_finished() && Instant::now() < deadline {
                    thread::sleep(Duration::from_millis(15));
                }
                if handle.is_finished() {
                    let _ = handle.join();
                }
            }
        }
    }
}

/// Immediately signals the Capture hover-tooltip watcher to stop and hides any floating hover card
/// without blocking the UI thread during application exit.
pub fn signal_shutdown_now(app: &AppHandle) {
    if let Some(state) = app.try_state::<CaptureTooltipState>() {
        state.signal_shutdown_now(app);
    }
}

impl Default for CaptureTooltipState {
    fn default() -> Self {
        Self::new()
    }
}

pub struct CaptureTooltipModule;

impl RuntimeModule for CaptureTooltipModule {
    fn name(&self) -> &'static str {
        "capture-tooltip"
    }

    fn on_setup(&self, app: &AppHandle) -> Result<(), String> {
        let initial_cfg = config_file_path(app)
            .ok()
            .map(|path| load_config_from_disk(&path).0)
            .unwrap_or_default();
        app.state::<CaptureTooltipState>()
            .start(app.clone(), initial_cfg);
        Ok(())
    }

    fn on_shutdown(&self, app: &AppHandle) {
        app.state::<CaptureTooltipState>().shutdown(app);
    }
}

/// Called from `bridge_events.rs` when Capture's event stream connects so Capture immediately
/// knows BoomFlow is ready to host interactive hover cards.
pub fn notify_capture_bridge_connected(app: &AppHandle) {
    let state = app.state::<CaptureTooltipState>();
    if let Ok(mut guard) = state.popup.lock() {
        guard.last_sch_click_seq = 0;
        guard.last_select_event_at = None;
        guard.last_clear_event_at = None;
    }
    let cfg = state.current_config();
    if cfg.is_popup_mode() {
        if let Ok(resp) = bridge::capture_command(
            app,
            "setHoverPopupHostState",
            json!({
                "active": true,
                "fixedPanelMode": cfg.fixed_panel_mode
            }),
            BRIDGE_HEARTBEAT_TIMEOUT_MS,
        ) {
            if let Some(seq) = resp
                .result
                .as_ref()
                .and_then(|v| v.get("schClickSeq"))
                .and_then(Value::as_u64)
            {
                if seq > 0 {
                    if let Ok(mut guard) = state.popup.lock() {
                        guard.last_sch_click_seq = seq;
                    }
                }
            }
        }
    }
}

/// Called from `bridge_events.rs` when Capture disconnects so any open popup closes cleanly.
pub fn notify_capture_bridge_disconnected(app: &AppHandle) {
    let state = app.state::<CaptureTooltipState>();
    if let Ok(mut guard) = state.popup.lock() {
        guard.last_sch_click_seq = 0;
        guard.last_capture_click_pos = None;
        guard.last_select_event_at = None;
        guard.last_clear_event_at = None;
    }
    hide_popup_internal(app, &state.popup, true);
}

/// Keeps cached hover card screen bounds synchronized whenever the user drags
/// or moves the floating hover card window.
pub fn handle_window_moved(window: &tauri::Window, position: tauri::PhysicalPosition<i32>) {
    if window.label() != HOVER_CARD_WINDOW_LABEL {
        return;
    }
    if position.x <= -10_000 || position.y <= -10_000 {
        return;
    }
    let Some(state) = window.app_handle().try_state::<CaptureTooltipState>() else {
        return;
    };

    #[cfg(windows)]
    let native_hwnd = window.hwnd().map(|h| h.0 as isize).unwrap_or(0);
    #[cfg(not(windows))]
    let native_hwnd = 0isize;

    let live_rect = get_hwnd_screen_rect(native_hwnd);
    let fallback_size = if live_rect.is_none() {
        window.outer_size().ok()
    } else {
        None
    };

    if let Ok(mut guard) = state.popup.lock() {
        if native_hwnd != 0 {
            guard.native_hwnd = native_hwnd;
        }
        if !guard.visible {
            return;
        }
        if let Some(rect) = live_rect {
            guard.win_rect = rect;
        } else {
            let width = fallback_size
                .map(|s| s.width as i32)
                .filter(|w| *w > 0)
                .unwrap_or_else(|| (guard.win_rect.right - guard.win_rect.left).max(120));
            let height = fallback_size
                .map(|s| s.height as i32)
                .filter(|h| *h > 0)
                .unwrap_or_else(|| (guard.win_rect.bottom - guard.win_rect.top).max(80));
            guard.win_rect = ScreenRect {
                left: position.x,
                top: position.y,
                right: position.x + width,
                bottom: position.y + height,
            };
        }
        guard.leave_since = None;
    };
}

/// Called directly from `bridge_events.rs` when Capture emits `capture.hover.part`.
pub fn handle_capture_hover_part_event(app: &AppHandle, payload: &Value) {
    if crate::lifecycle::is_exiting() {
        return;
    }
    let state = app.state::<CaptureTooltipState>();
    let cfg = state.current_config();
    if !cfg.is_popup_mode() || cfg.fixed_panel_mode {
        return;
    }

    // Only show hover cards while OrCAD Capture (or BoomFlow itself) is the active app.
    if !is_foreground_capture_or_boomflow() {
        return;
    }

    if let Some(seq) = payload.get("schClickSeq").and_then(Value::as_u64) {
        if seq > 0 {
            if let Ok(mut guard) = state.popup.lock() {
                guard.last_sch_click_seq = seq;
            }
        }
    }

    let Ok(part) = serde_json::from_value::<CaptureHoverPartSnapshot>(payload.clone()) else {
        return;
    };
    if part.refdes.is_empty() && part.object_id.is_empty() && part.properties.is_empty() {
        return;
    }

    show_hover_card_near_cursor(app, &state.popup, cfg, part, false);
}

/// Called directly from `bridge_events.rs` when Capture emits `capture.select.part`
/// in AD-style fixed panel mode.
pub fn handle_capture_select_part_event(app: &AppHandle, payload: &Value) {
    if crate::lifecycle::is_exiting() {
        return;
    }
    let state = app.state::<CaptureTooltipState>();
    let cfg = state.current_config();
    if !cfg.is_popup_mode() || !cfg.fixed_panel_mode {
        return;
    }

    let sch_click_seq = payload.get("schClickSeq").and_then(Value::as_u64);
    let Ok(part) = serde_json::from_value::<CaptureHoverPartSnapshot>(payload.clone()) else {
        return;
    };
    if part.refdes.is_empty() && part.object_id.is_empty() && part.properties.is_empty() {
        return;
    }

    show_fixed_panel_for_part(app, &state.popup, cfg, part, sch_click_seq);
}

/// Called directly from `bridge_events.rs` when Capture emits `capture.select.cleared`
/// in click-fixed panel mode (e.g. clicking blank canvas, a wire/non-part, or changing pages).
pub fn handle_capture_select_cleared_event(app: &AppHandle, payload: &Value) {
    if crate::lifecycle::is_exiting() {
        return;
    }
    let state = app.state::<CaptureTooltipState>();
    let cfg = state.current_config();
    if !cfg.is_popup_mode() || !cfg.fixed_panel_mode {
        return;
    }

    let sch_click_seq = payload.get("schClickSeq").and_then(Value::as_u64);
    let should_hide = {
        let Ok(mut guard) = state.popup.lock() else {
            return;
        };
        guard.last_clear_event_at = Some(Instant::now());
        if let Some(seq) = sch_click_seq {
            if seq > 0 {
                guard.last_sch_click_seq = seq;
            }
        }
        guard.visible && !guard.pinned && !guard.preview
    };

    if should_hide {
        hide_popup_internal(app, &state.popup, false);
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum FixedPanelProbeAction {
    ShowPart,
    ClosePopup,
    NoOp,
}

fn decide_fixed_panel_probe_action(
    has_part: bool,
    prev_sch_click_seq: u64,
    cur_sch_click_seq: u64,
    currently_visible: bool,
    pinned_or_preview: bool,
    allow_close_if_none_or_stale: bool,
    allow_open: bool,
) -> FixedPanelProbeAction {
    let stale_non_canvas_click =
        cur_sch_click_seq > 0 && prev_sch_click_seq > 0 && cur_sch_click_seq == prev_sch_click_seq;

    if !has_part || stale_non_canvas_click {
        if allow_close_if_none_or_stale && currently_visible && !pinned_or_preview {
            FixedPanelProbeAction::ClosePopup
        } else {
            FixedPanelProbeAction::NoOp
        }
    } else if allow_open || currently_visible {
        FixedPanelProbeAction::ShowPart
    } else {
        FixedPanelProbeAction::NoOp
    }
}

fn hide_fixed_panel_if_unpinned(app: &AppHandle, popup_mutex: &Arc<Mutex<HoverPopupRuntime>>) {
    let should_hide = popup_mutex
        .lock()
        .map(|g| g.visible && !g.pinned && !g.preview)
        .unwrap_or(false);
    if should_hide {
        hide_popup_internal(app, popup_mutex, false);
    }
}

fn probe_selected_part_for_fixed_panel(
    app: &AppHandle,
    popup_mutex: &Arc<Mutex<HoverPopupRuntime>>,
    config_arc: &Arc<Mutex<CaptureHoverTooltipConfig>>,
    allow_close_if_none_or_stale: bool,
    allow_open: bool,
) {
    let Ok(resp) = bridge::capture_command(
        app,
        "getSelectedHoverPart",
        json!({}),
        BRIDGE_SELECT_PROBE_TIMEOUT_MS,
    ) else {
        return;
    };
    let sch_click_seq = resp
        .result
        .as_ref()
        .and_then(|v| v.get("schClickSeq"))
        .and_then(Value::as_u64)
        .unwrap_or(0);

    let part_opt = resp
        .result
        .as_ref()
        .and_then(|v| v.get("part"))
        .filter(|v| !v.is_null())
        .and_then(|v| serde_json::from_value::<CaptureHoverPartSnapshot>(v.clone()).ok())
        .filter(|p| !(p.refdes.is_empty() && p.object_id.is_empty() && p.properties.is_empty()));

    let (prev_seq, currently_visible, pinned_or_preview) = {
        let Ok(mut guard) = popup_mutex.lock() else {
            return;
        };
        let prev = guard.last_sch_click_seq;
        if sch_click_seq > 0 {
            guard.last_sch_click_seq = sch_click_seq;
        }
        (prev, guard.visible, guard.pinned || guard.preview)
    };

    let cfg = config_arc
        .lock()
        .map(|g| g.clone())
        .unwrap_or_default();
    if !cfg.is_popup_mode() || !cfg.fixed_panel_mode {
        return;
    }

    match decide_fixed_panel_probe_action(
        part_opt.is_some(),
        prev_seq,
        sch_click_seq,
        currently_visible,
        pinned_or_preview,
        allow_close_if_none_or_stale,
        allow_open,
    ) {
        FixedPanelProbeAction::ShowPart => {
            if let Some(part) = part_opt {
                show_fixed_panel_for_part(app, popup_mutex, cfg, part, Some(sch_click_seq));
            }
        }
        FixedPanelProbeAction::ClosePopup => {
            hide_fixed_panel_if_unpinned(app, popup_mutex);
        }
        FixedPanelProbeAction::NoOp => {}
    }
}

fn is_same_hover_part(a: &CaptureHoverPartSnapshot, b: &CaptureHoverPartSnapshot) -> bool {
    if !a.occ_id.is_empty() && !b.occ_id.is_empty() {
        return a.occ_id == b.occ_id;
    }
    if !a.object_id.is_empty() && !b.object_id.is_empty() {
        return a.object_id == b.object_id;
    }
    !a.refdes.is_empty() && a.refdes == b.refdes && a.page_name == b.page_name
}

fn show_fixed_panel_for_part(
    app: &AppHandle,
    popup_mutex: &Arc<Mutex<HoverPopupRuntime>>,
    cfg: CaptureHoverTooltipConfig,
    part: CaptureHoverPartSnapshot,
    sch_click_seq: Option<u64>,
) {
    let (should_reposition, anchor_hint, desired_w, desired_h, pinned) = {
        let Ok(mut guard) = popup_mutex.lock() else {
            return;
        };

        guard.last_select_event_at = Some(Instant::now());
        if let Some(seq) = sch_click_seq {
            if seq > 0 {
                guard.last_sch_click_seq = seq;
            }
        }

        // If user explicitly locked the current component with the header pin button while in
        // click-fixed mode, ignore clicks on other components until unlocked.
        if guard.visible && guard.pinned && !guard.preview {
            let same_part = guard
                .last_part
                .as_ref()
                .map(|p| is_same_hover_part(p, &part))
                .unwrap_or(false);
            if !same_part {
                return;
            }
            guard.last_part = Some(part.clone());
            let payload = CaptureHoverCardStatePayload {
                part: Some(part),
                config: cfg,
                pinned: guard.pinned,
                preview: false,
            };
            let _ = app.emit_to(HOVER_CARD_WINDOW_LABEL, HOVER_CARD_DATA_EVENT, &payload);
            return;
        }

        if guard.preview {
            guard.pinned = false;
        }

        // Dragged window position only applies to the currently open component session.
        // Opening from hidden or clicking another component repositions to the default
        // cursor-adjacent location, identical to non-fixed hover mode.
        let same_visible_part = guard.visible
            && guard
                .last_part
                .as_ref()
                .map(|p| is_same_hover_part(p, &part))
                .unwrap_or(false);

        if !same_visible_part && guard.editing {
            guard.editing = false;
        }

        guard.last_part = Some(part.clone());
        guard.preview = false;
        guard.leave_since = None;
        guard.drag_started_at = None;
        if !same_visible_part {
            guard.shown_at = Some(Instant::now());
        }
        guard.visible = true;

        let recent_click_pos = guard
            .last_capture_click_pos
            .and_then(|(pos, at)| (at.elapsed() <= Duration::from_millis(500)).then_some(pos));

        (
            !same_visible_part,
            recent_click_pos,
            guard.desired_logical_width,
            guard.desired_logical_height,
            guard.pinned,
        )
    };

    let payload = CaptureHoverCardStatePayload {
        part: Some(part),
        config: cfg,
        pinned,
        preview: false,
    };

    let (cursor_x, cursor_y) = anchor_hint
        .or_else(get_cursor_screen_pos)
        .unwrap_or((960, 540));
    let app_for_main = app.clone();
    let popup_for_main = Arc::clone(popup_mutex);
    let _ = app.run_on_main_thread(move || {
        let Ok(win) = ensure_hover_card_window(&app_for_main) else {
            return;
        };
        #[cfg(windows)]
        let native_hwnd = win.hwnd().map(|h| h.0 as isize).unwrap_or(0);
        #[cfg(not(windows))]
        let native_hwnd = 0isize;

        if should_reposition {
            let scale = win.scale_factor().unwrap_or(1.0).clamp(0.75, 3.0);
            let (frame_dw, frame_dh) = window_frame_delta(&win);
            let phys_w = (desired_w.clamp(320.0, 560.0) * scale).ceil() as i32 + frame_dw;
            let phys_h =
                (desired_h.clamp(HOVER_CARD_MIN_LOGICAL_HEIGHT, HOVER_CARD_MAX_LOGICAL_HEIGHT)
                    * scale)
                    .ceil() as i32
                    + frame_dh;

            let (x, y) = compute_popup_position(cursor_x, cursor_y, phys_w, phys_h);
            show_window_no_activate(&win, x, y, phys_w, phys_h);
            if let Ok(mut guard) = popup_for_main.lock() {
                if native_hwnd != 0 {
                    guard.native_hwnd = native_hwnd;
                }
                guard.win_rect = ScreenRect {
                    left: x,
                    top: y,
                    right: x + phys_w,
                    bottom: y + phys_h,
                };
            }
        } else if native_hwnd != 0 {
            if let Ok(mut guard) = popup_for_main.lock() {
                guard.native_hwnd = native_hwnd;
            }
        }
        let _ = app_for_main.emit_to(HOVER_CARD_WINDOW_LABEL, HOVER_CARD_DATA_EVENT, &payload);
    });
}

fn show_hover_card_near_cursor(
    app: &AppHandle,
    popup_mutex: &Arc<Mutex<HoverPopupRuntime>>,
    cfg: CaptureHoverTooltipConfig,
    part: CaptureHoverPartSnapshot,
    is_preview: bool,
) {
    let Some((cursor_x, cursor_y)) = get_cursor_screen_pos() else {
        return;
    };

    let (should_reposition, desired_w, desired_h, pinned) = {
        let Ok(mut guard) = popup_mutex.lock() else {
            return;
        };

        // Never interrupt a pinned card for a different component.
        if !is_preview && guard.visible && guard.pinned {
            let same_part = !part.object_id.is_empty()
                && guard
                    .last_part
                    .as_ref()
                    .map(|p| p.object_id == part.object_id)
                    .unwrap_or(false);
            if !same_part {
                return;
            }
            guard.last_part = Some(part.clone());
            let payload = CaptureHoverCardStatePayload {
                part: Some(part),
                config: cfg,
                pinned: guard.pinned,
                preview: guard.preview,
            };
            let _ = app.emit_to(HOVER_CARD_WINDOW_LABEL, HOVER_CARD_DATA_EVENT, &payload);
            return;
        }

        let same_visible_part = !is_preview
            && guard.visible
            && !part.object_id.is_empty()
            && guard
                .last_part
                .as_ref()
                .map(|p| p.object_id == part.object_id)
                .unwrap_or(false);

        // If user moved cursor to another component without confirming an edit,
        // abandon the unconfirmed edit cleanly and switch to the newly hovered part.
        if !same_visible_part && guard.editing {
            guard.editing = false;
        }

        guard.last_part = Some(part.clone());
        guard.preview = is_preview;
        guard.leave_since = None;
        guard.drag_started_at = None;
        if is_preview {
            guard.pinned = true;
            guard.editing = false;
        }
        if !same_visible_part {
            guard.anchor_x = cursor_x;
            guard.anchor_y = cursor_y;
            guard.shown_at = Some(Instant::now());
        }
        guard.visible = true;
        (
            !same_visible_part,
            guard.desired_logical_width,
            guard.desired_logical_height,
            guard.pinned,
        )
    };

    let payload = CaptureHoverCardStatePayload {
        part: Some(part),
        config: cfg,
        pinned,
        preview: is_preview,
    };

    let app_for_main = app.clone();
    let popup_for_main = Arc::clone(popup_mutex);
    let _ = app.run_on_main_thread(move || {
        let Ok(win) = ensure_hover_card_window(&app_for_main) else {
            return;
        };
        #[cfg(windows)]
        let native_hwnd = win.hwnd().map(|h| h.0 as isize).unwrap_or(0);
        #[cfg(not(windows))]
        let native_hwnd = 0isize;

        let scale = win.scale_factor().unwrap_or(1.0).clamp(0.75, 3.0);
        let (frame_dw, frame_dh) = window_frame_delta(&win);
        let phys_w = (desired_w.clamp(320.0, 560.0) * scale).ceil() as i32 + frame_dw;
        let phys_h = (desired_h.clamp(HOVER_CARD_MIN_LOGICAL_HEIGHT, HOVER_CARD_MAX_LOGICAL_HEIGHT)
            * scale)
            .ceil() as i32
            + frame_dh;

        if should_reposition {
            let (x, y) = compute_popup_position(cursor_x, cursor_y, phys_w, phys_h);
            show_window_no_activate(&win, x, y, phys_w, phys_h);
            if let Ok(mut guard) = popup_for_main.lock() {
                if native_hwnd != 0 {
                    guard.native_hwnd = native_hwnd;
                }
                guard.win_rect = ScreenRect {
                    left: x,
                    top: y,
                    right: x + phys_w,
                    bottom: y + phys_h,
                };
            }
        } else if native_hwnd != 0 {
            if let Ok(mut guard) = popup_for_main.lock() {
                guard.native_hwnd = native_hwnd;
            }
        }
        let _ = app_for_main.emit_to(HOVER_CARD_WINDOW_LABEL, HOVER_CARD_DATA_EVENT, &payload);
    });
}

fn hide_popup_internal(
    app: &AppHandle,
    popup_mutex: &Arc<Mutex<HoverPopupRuntime>>,
    reset_pin: bool,
) {
    let was_visible = {
        let Ok(mut guard) = popup_mutex.lock() else {
            return;
        };
        let prev = guard.visible;
        guard.visible = false;
        guard.editing = false;
        guard.preview = false;
        guard.leave_since = None;
        guard.drag_started_at = None;
        if reset_pin {
            guard.pinned = false;
        }
        prev
    };

    if !was_visible && !reset_pin {
        return;
    }

    let app_clone = app.clone();
    let _ = app.run_on_main_thread(move || {
        if let Some(win) = app_clone.get_webview_window(HOVER_CARD_WINDOW_LABEL) {
            hide_window_native(&win);
        }
    });
}

fn evaluate_popup_autohide(
    app: &AppHandle,
    popup_mutex: &Arc<Mutex<HoverPopupRuntime>>,
    fixed_panel_mode: bool,
) {
    let (
        visible,
        pinned,
        editing,
        preview,
        anchor_x,
        anchor_y,
        mut win_rect,
        shown_at,
        native_hwnd,
        drag_started_at,
    ) = {
        let Ok(guard) = popup_mutex.lock() else {
            return;
        };
        (
            guard.visible,
            guard.pinned,
            guard.editing,
            guard.preview,
            guard.anchor_x,
            guard.anchor_y,
            guard.win_rect,
            guard.shown_at,
            guard.native_hwnd,
            guard.drag_started_at,
        )
    };

    if !visible || pinned || preview || fixed_panel_mode {
        return;
    }

    if let Some(live_rect) = get_hwnd_screen_rect(native_hwnd) {
        if live_rect != win_rect {
            win_rect = live_rect;
            if let Ok(mut guard) = popup_mutex.lock() {
                guard.win_rect = live_rect;
            }
        }
    }

    // Never auto-hide while the user is actively dragging the floating card window.
    let is_dragging_now = is_hwnd_in_move_size(native_hwnd)
        || (is_left_mouse_button_down()
            && drag_started_at
                .map(|t| t.elapsed() < Duration::from_millis(350))
                .unwrap_or(false));
    if is_dragging_now {
        if let Ok(mut guard) = popup_mutex.lock() {
            guard.leave_since = None;
        }
        return;
    }

    let Some((cx, cy)) = get_cursor_screen_pos() else {
        return;
    };

    if editing {
        // Keep open while typing; if user clicks outside into Capture or another app, cancel and hide.
        let clicked_outside =
            is_any_mouse_button_down() && !win_rect.contains_padded(cx, cy, 4);
        if clicked_outside || (!is_foreground_boomflow() && !win_rect.contains_padded(cx, cy, 4)) {
            hide_popup_internal(app, popup_mutex, false);
        }
        return;
    }

    // 1. Hide immediately if user switched away from Capture/BoomFlow (e.g. Alt+Tab)
    if !is_foreground_capture_or_boomflow() {
        hide_popup_internal(app, popup_mutex, false);
        return;
    }

    // 2. Hide immediately if user clicks/drags/right-clicks in Capture outside the popup card
    let past_show_debounce = shown_at
        .map(|t| t.elapsed() >= Duration::from_millis(120))
        .unwrap_or(true);
    if past_show_debounce && is_any_mouse_button_down() && !win_rect.contains_padded(cx, cy, 4) {
        hide_popup_internal(app, popup_mutex, false);
        return;
    }

    // 3. Inside popup rect (with comfortable cushion) -> stay open
    if win_rect.contains_padded(cx, cy, POPUP_CUSHION_PX) {
        if let Ok(mut guard) = popup_mutex.lock() {
            guard.leave_since = None;
        }
        return;
    }

    // 4. Still hovering right over the component anchor -> stay open
    let dx = (cx - anchor_x) as i64;
    let dy = (cy - anchor_y) as i64;
    if dx * dx + dy * dy <= (ANCHOR_RADIUS_PX as i64) * (ANCHOR_RADIUS_PX as i64) {
        if let Ok(mut guard) = popup_mutex.lock() {
            guard.leave_since = None;
        }
        return;
    }

    // 5. Inside the glide corridor between anchor and popup -> generous grace period
    let in_corridor = is_in_hover_corridor(cx, cy, anchor_x, anchor_y, win_rect);
    let grace = if in_corridor {
        LEAVE_GRACE_CORRIDOR
    } else {
        LEAVE_GRACE_NORMAL
    };

    let should_hide = {
        let Ok(mut guard) = popup_mutex.lock() else {
            return;
        };
        let started = *guard.leave_since.get_or_insert_with(Instant::now);
        started.elapsed() >= grace
    };

    if should_hide {
        hide_popup_internal(app, popup_mutex, false);
    }
}

fn is_in_hover_corridor(cx: i32, cy: i32, ax: i32, ay: i32, rect: ScreenRect) -> bool {
    let min_x = ax.min(rect.left) - 18;
    let max_x = ax.max(rect.right) + 18;
    let min_y = ay.min(rect.top) - 18;
    let max_y = ay.max(rect.bottom) + 18;
    cx >= min_x && cx <= max_x && cy >= min_y && cy <= max_y
}

fn compute_popup_position(cursor_x: i32, cursor_y: i32, win_w: i32, win_h: i32) -> (i32, i32) {
    let work = get_monitor_work_area_for_point(cursor_x, cursor_y);
    let pad = 8;
    let offset_x = 14;
    let offset_y = 16;

    let mut x = cursor_x + offset_x;
    if x + win_w > work.right - pad {
        x = cursor_x - win_w - offset_x;
    }

    let mut y = cursor_y + offset_y;
    if y + win_h > work.bottom - pad {
        y = cursor_y - win_h - offset_y;
    }

    let min_x = work.left + pad;
    let max_x = (work.right - win_w - pad).max(min_x);
    let min_y = work.top + pad;
    let max_y = (work.bottom - win_h - pad).max(min_y);

    (x.clamp(min_x, max_x), y.clamp(min_y, max_y))
}

fn ensure_hover_card_window(app: &AppHandle) -> CommandResult<WebviewWindow> {
    if crate::lifecycle::is_exiting() {
        return Err(CommandError::new(
            "APP_EXITING",
            "Application is exiting.",
            String::new(),
        ));
    }
    if let Some(existing) = app.get_webview_window(HOVER_CARD_WINDOW_LABEL) {
        return Ok(existing);
    }

    let mut builder = WebviewWindowBuilder::new(
        app,
        HOVER_CARD_WINDOW_LABEL,
        WebviewUrl::App("index.html?window=capture-hover-card".into()),
    )
    .title("BoomFlow Hover Card")
    .decorations(false)
    .shadow(true)
    .resizable(false)
    .maximizable(false)
    .minimizable(false)
    .skip_taskbar(true)
    .always_on_top(true)
    .visible(false)
    .focused(false)
    .inner_size(HOVER_CARD_LOGICAL_WIDTH, HOVER_CARD_DEFAULT_LOGICAL_HEIGHT);

    if let Some(webview_data_dir) = portable::webview_data_dir() {
        builder = builder.data_directory(webview_data_dir);
    }

    let win = builder.build().map_err(|error| {
        CommandError::new(
            "HOVER_CARD_WINDOW_CREATE_FAILED",
            "Failed to create BoomFlow hover card window.",
            error.to_string(),
        )
    })?;

    configure_hover_card_native_styles(&win);
    Ok(win)
}

#[cfg(windows)]
fn configure_hover_card_native_styles(win: &WebviewWindow) {
    use std::ffi::c_void;

    const GWL_EXSTYLE: i32 = -20;
    const WS_EX_TOOLWINDOW: isize = 0x0000_0080;
    const WS_EX_APPWINDOW: isize = 0x0004_0000;
    const DWMWA_WINDOW_CORNER_PREFERENCE: u32 = 33;
    const DWMWCP_ROUND: u32 = 2;

    extern "system" {
        fn GetWindowLongPtrW(hwnd: *mut c_void, index: i32) -> isize;
        fn SetWindowLongPtrW(hwnd: *mut c_void, index: i32, new_long: isize) -> isize;
    }
    #[link(name = "dwmapi")]
    extern "system" {
        fn DwmSetWindowAttribute(
            hwnd: *mut c_void,
            dw_attribute: u32,
            pv_attribute: *const c_void,
            cb_attribute: u32,
        ) -> i32;
    }

    if let Ok(hwnd) = win.hwnd() {
        let raw = hwnd.0 as *mut c_void;
        unsafe {
            let ex = GetWindowLongPtrW(raw, GWL_EXSTYLE);
            let next = (ex | WS_EX_TOOLWINDOW) & !WS_EX_APPWINDOW;
            SetWindowLongPtrW(raw, GWL_EXSTYLE, next);
            let pref: u32 = DWMWCP_ROUND;
            let _ = DwmSetWindowAttribute(
                raw,
                DWMWA_WINDOW_CORNER_PREFERENCE,
                (&pref as *const u32) as *const c_void,
                std::mem::size_of::<u32>() as u32,
            );
        }
    }
}

#[cfg(not(windows))]
fn configure_hover_card_native_styles(_win: &WebviewWindow) {}

#[cfg(windows)]
fn show_window_no_activate(win: &WebviewWindow, x: i32, y: i32, w: i32, h: i32) {
    use std::ffi::c_void;

    const HWND_TOPMOST: isize = -1;
    const SWP_NOACTIVATE: u32 = 0x0010;
    const SWP_SHOWWINDOW: u32 = 0x0040;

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

    if let Ok(hwnd) = win.hwnd() {
        unsafe {
            SetWindowPos(
                hwnd.0 as *mut c_void,
                HWND_TOPMOST as *mut c_void,
                x,
                y,
                w.max(120),
                h.max(80),
                SWP_NOACTIVATE | SWP_SHOWWINDOW,
            );
        }
    }
}

#[cfg(not(windows))]
fn show_window_no_activate(win: &WebviewWindow, x: i32, y: i32, w: i32, h: i32) {
    let _ = win.set_position(tauri::Position::Physical(tauri::PhysicalPosition::new(x, y)));
    let _ = win.set_size(tauri::Size::Physical(tauri::PhysicalSize::new(
        w.max(120) as u32,
        h.max(80) as u32,
    )));
    let _ = win.show();
}

#[cfg(windows)]
fn resize_window_no_activate(win: &WebviewWindow, x: i32, y: i32, w: i32, h: i32) {
    use std::ffi::c_void;

    const SWP_NOZORDER: u32 = 0x0004;
    const SWP_NOACTIVATE: u32 = 0x0010;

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

    if let Ok(hwnd) = win.hwnd() {
        unsafe {
            SetWindowPos(
                hwnd.0 as *mut c_void,
                std::ptr::null_mut(),
                x,
                y,
                w.max(120),
                h.max(80),
                SWP_NOZORDER | SWP_NOACTIVATE,
            );
        }
    }
}

#[cfg(not(windows))]
fn resize_window_no_activate(win: &WebviewWindow, x: i32, y: i32, w: i32, h: i32) {
    let _ = win.set_position(tauri::Position::Physical(tauri::PhysicalPosition::new(x, y)));
    let _ = win.set_size(tauri::Size::Physical(tauri::PhysicalSize::new(
        w.max(120) as u32,
        h.max(80) as u32,
    )));
}

#[cfg(windows)]
fn hide_window_native(win: &WebviewWindow) {
    use std::ffi::c_void;
    const SW_HIDE: i32 = 0;
    extern "system" {
        fn ShowWindow(hwnd: *mut c_void, n_cmd_show: i32) -> i32;
    }
    if let Ok(hwnd) = win.hwnd() {
        unsafe {
            ShowWindow(hwnd.0 as *mut c_void, SW_HIDE);
        }
    }
}

#[cfg(not(windows))]
fn hide_window_native(win: &WebviewWindow) {
    let _ = win.hide();
}

#[cfg(windows)]
fn get_cursor_screen_pos() -> Option<(i32, i32)> {
    #[repr(C)]
    struct Point {
        x: i32,
        y: i32,
    }
    extern "system" {
        fn GetCursorPos(lp_point: *mut Point) -> i32;
    }
    let mut pt = Point { x: 0, y: 0 };
    if unsafe { GetCursorPos(&mut pt) } != 0 {
        Some((pt.x, pt.y))
    } else {
        None
    }
}

#[cfg(not(windows))]
fn get_cursor_screen_pos() -> Option<(i32, i32)> {
    None
}

#[cfg(windows)]
fn get_monitor_work_area_for_point(x: i32, y: i32) -> ScreenRect {
    use std::ffi::c_void;

    const MONITOR_DEFAULTTONEAREST: u32 = 2;

    #[repr(C)]
    #[derive(Clone, Copy)]
    struct Point {
        x: i32,
        y: i32,
    }
    #[repr(C)]
    #[derive(Clone, Copy, Default)]
    struct Rect {
        left: i32,
        top: i32,
        right: i32,
        bottom: i32,
    }
    #[repr(C)]
    struct MonitorInfo {
        cb_size: u32,
        rc_monitor: Rect,
        rc_work: Rect,
        dw_flags: u32,
    }

    extern "system" {
        fn MonitorFromPoint(pt: Point, dw_flags: u32) -> *mut c_void;
        fn GetMonitorInfoW(h_monitor: *mut c_void, lpmi: *mut MonitorInfo) -> i32;
    }

    unsafe {
        let hmon = MonitorFromPoint(Point { x, y }, MONITOR_DEFAULTTONEAREST);
        if !hmon.is_null() {
            let mut info = MonitorInfo {
                cb_size: std::mem::size_of::<MonitorInfo>() as u32,
                rc_monitor: Rect::default(),
                rc_work: Rect::default(),
                dw_flags: 0,
            };
            if GetMonitorInfoW(hmon, &mut info) != 0 {
                return ScreenRect {
                    left: info.rc_work.left,
                    top: info.rc_work.top,
                    right: info.rc_work.right,
                    bottom: info.rc_work.bottom,
                };
            }
        }
    }

    ScreenRect {
        left: 0,
        top: 0,
        right: 1920,
        bottom: 1040,
    }
}

#[cfg(not(windows))]
fn get_monitor_work_area_for_point(_x: i32, _y: i32) -> ScreenRect {
    ScreenRect {
        left: 0,
        top: 0,
        right: 1920,
        bottom: 1040,
    }
}

#[cfg(windows)]
fn is_left_mouse_button_down() -> bool {
    const VK_LBUTTON: i32 = 0x01;
    extern "system" {
        fn GetAsyncKeyState(v_key: i32) -> i16;
    }
    unsafe { (GetAsyncKeyState(VK_LBUTTON) as u16 & 0x8000) != 0 }
}

#[cfg(not(windows))]
fn is_left_mouse_button_down() -> bool {
    true
}

#[cfg(windows)]
fn is_right_mouse_button_down() -> bool {
    const VK_RBUTTON: i32 = 0x02;
    extern "system" {
        fn GetAsyncKeyState(v_key: i32) -> i16;
    }
    unsafe { (GetAsyncKeyState(VK_RBUTTON) as u16 & 0x8000) != 0 }
}

#[cfg(not(windows))]
fn is_right_mouse_button_down() -> bool {
    false
}

#[cfg(windows)]
fn is_middle_mouse_button_down() -> bool {
    const VK_MBUTTON: i32 = 0x04;
    extern "system" {
        fn GetAsyncKeyState(v_key: i32) -> i16;
    }
    unsafe { (GetAsyncKeyState(VK_MBUTTON) as u16 & 0x8000) != 0 }
}

#[cfg(not(windows))]
fn is_middle_mouse_button_down() -> bool {
    false
}

#[cfg(windows)]
fn get_hwnd_screen_rect(hwnd_raw: isize) -> Option<ScreenRect> {
    use std::ffi::c_void;

    if hwnd_raw == 0 {
        return None;
    }

    #[repr(C)]
    #[derive(Default)]
    struct Rect {
        left: i32,
        top: i32,
        right: i32,
        bottom: i32,
    }

    extern "system" {
        fn IsWindow(hwnd: *mut c_void) -> i32;
        fn GetWindowRect(hwnd: *mut c_void, lp_rect: *mut Rect) -> i32;
    }

    let hwnd = hwnd_raw as *mut c_void;
    let mut rect = Rect::default();
    unsafe {
        if IsWindow(hwnd) == 0 || GetWindowRect(hwnd, &mut rect) == 0 {
            return None;
        }
    }
    if rect.right <= rect.left || rect.bottom <= rect.top || rect.left <= -10_000 || rect.top <= -10_000 {
        return None;
    }
    Some(ScreenRect {
        left: rect.left,
        top: rect.top,
        right: rect.right,
        bottom: rect.bottom,
    })
}

#[cfg(not(windows))]
fn get_hwnd_screen_rect(_hwnd_raw: isize) -> Option<ScreenRect> {
    None
}

#[cfg(windows)]
fn is_hwnd_in_move_size(hwnd_raw: isize) -> bool {
    use std::ffi::c_void;

    if hwnd_raw == 0 {
        return false;
    }

    const GUI_INMOVESIZE: u32 = 0x0000_0002;

    #[repr(C)]
    #[derive(Default)]
    struct Rect {
        left: i32,
        top: i32,
        right: i32,
        bottom: i32,
    }

    #[repr(C)]
    struct GuiThreadInfo {
        cb_size: u32,
        flags: u32,
        hwnd_active: *mut c_void,
        hwnd_focus: *mut c_void,
        hwnd_capture: *mut c_void,
        hwnd_menu_owner: *mut c_void,
        hwnd_move_size: *mut c_void,
        hwnd_caret: *mut c_void,
        rc_caret: Rect,
    }

    extern "system" {
        fn IsWindow(hwnd: *mut c_void) -> i32;
        fn GetWindowThreadProcessId(hwnd: *mut c_void, lpdw_process_id: *mut u32) -> u32;
        fn GetGUIThreadInfo(id_thread: u32, pgui: *mut GuiThreadInfo) -> i32;
    }

    let hwnd = hwnd_raw as *mut c_void;
    unsafe {
        if IsWindow(hwnd) == 0 {
            return false;
        }
        let tid = GetWindowThreadProcessId(hwnd, std::ptr::null_mut());
        if tid == 0 {
            return false;
        }
        let mut info = GuiThreadInfo {
            cb_size: std::mem::size_of::<GuiThreadInfo>() as u32,
            flags: 0,
            hwnd_active: std::ptr::null_mut(),
            hwnd_focus: std::ptr::null_mut(),
            hwnd_capture: std::ptr::null_mut(),
            hwnd_menu_owner: std::ptr::null_mut(),
            hwnd_move_size: std::ptr::null_mut(),
            hwnd_caret: std::ptr::null_mut(),
            rc_caret: Rect::default(),
        };
        if GetGUIThreadInfo(tid, &mut info) != 0 {
            (info.flags & GUI_INMOVESIZE) != 0 && info.hwnd_move_size == hwnd
        } else {
            false
        }
    }
}

#[cfg(not(windows))]
fn is_hwnd_in_move_size(_hwnd_raw: isize) -> bool {
    false
}

#[cfg(windows)]
fn is_any_mouse_button_down() -> bool {
    const VK_LBUTTON: i32 = 0x01;
    const VK_RBUTTON: i32 = 0x02;
    const VK_MBUTTON: i32 = 0x04;
    extern "system" {
        fn GetAsyncKeyState(v_key: i32) -> i16;
    }
    unsafe {
        (GetAsyncKeyState(VK_LBUTTON) as u16 & 0x8000) != 0
            || (GetAsyncKeyState(VK_RBUTTON) as u16 & 0x8000) != 0
            || (GetAsyncKeyState(VK_MBUTTON) as u16 & 0x8000) != 0
    }
}

#[cfg(not(windows))]
fn is_any_mouse_button_down() -> bool {
    false
}

#[cfg(windows)]
fn get_foreground_pid() -> u32 {
    use std::ffi::c_void;
    extern "system" {
        fn GetForegroundWindow() -> *mut c_void;
        fn GetWindowThreadProcessId(hwnd: *mut c_void, lpdw_process_id: *mut u32) -> u32;
    }
    unsafe {
        let fg = GetForegroundWindow();
        if fg.is_null() {
            return 0;
        }
        let mut pid: u32 = 0;
        GetWindowThreadProcessId(fg, &mut pid);
        pid
    }
}

#[cfg(windows)]
fn is_foreground_boomflow() -> bool {
    let pid = get_foreground_pid();
    pid != 0 && pid == std::process::id()
}

#[cfg(not(windows))]
fn is_foreground_boomflow() -> bool {
    true
}

#[cfg(windows)]
fn is_foreground_hover_card(card_hwnd: isize) -> bool {
    use std::ffi::c_void;

    const GA_ROOTOWNER: u32 = 3;

    if card_hwnd == 0 {
        return false;
    }

    extern "system" {
        fn GetForegroundWindow() -> *mut c_void;
        fn GetAncestor(hwnd: *mut c_void, ga_flags: u32) -> *mut c_void;
    }

    unsafe {
        let fg = GetForegroundWindow();
        if fg.is_null() {
            return false;
        }
        let target = card_hwnd as *mut c_void;
        fg == target || GetAncestor(fg, GA_ROOTOWNER) == target
    }
}

#[cfg(not(windows))]
fn is_foreground_hover_card(_card_hwnd: isize) -> bool {
    true
}

#[cfg(windows)]
fn is_capture_exe_pid(pid: u32) -> bool {
    use std::ffi::c_void;

    const PROCESS_QUERY_LIMITED_INFORMATION: u32 = 0x1000;
    extern "system" {
        fn OpenProcess(
            dw_desired_access: u32,
            b_inherit_handle: i32,
            dw_process_id: u32,
        ) -> *mut c_void;
        fn QueryFullProcessImageNameW(
            h_process: *mut c_void,
            dw_flags: u32,
            lp_exe_name: *mut u16,
            lpdw_size: *mut u32,
        ) -> i32;
        fn CloseHandle(h_object: *mut c_void) -> i32;
    }

    if pid == 0 || pid == std::process::id() {
        return false;
    }

    unsafe {
        let handle = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, 0, pid);
        if handle.is_null() {
            return false;
        }
        let mut buf = [0u16; 512];
        let mut size = buf.len() as u32;
        let ok = QueryFullProcessImageNameW(handle, 0, buf.as_mut_ptr(), &mut size) != 0 && size > 0;
        CloseHandle(handle);
        if !ok {
            return false;
        }
        let exe = String::from_utf16_lossy(&buf[..size as usize]);
        Path::new(&exe)
            .file_name()
            .and_then(|s| s.to_str())
            .map(|name| name.eq_ignore_ascii_case("capture.exe"))
            .unwrap_or(false)
    }
}

#[cfg(windows)]
fn is_foreground_capture_exe() -> bool {
    is_capture_exe_pid(get_foreground_pid())
}

#[cfg(not(windows))]
fn is_foreground_capture_exe() -> bool {
    false
}

#[cfg(windows)]
fn is_point_in_capture_exe(x: i32, y: i32) -> bool {
    use std::ffi::c_void;

    #[repr(C)]
    struct Point {
        x: i32,
        y: i32,
    }

    extern "system" {
        fn WindowFromPoint(pt: Point) -> *mut c_void;
        fn GetWindowThreadProcessId(hwnd: *mut c_void, lpdw_process_id: *mut u32) -> u32;
    }

    unsafe {
        let hwnd = WindowFromPoint(Point { x, y });
        if hwnd.is_null() {
            return false;
        }
        let mut pid: u32 = 0;
        GetWindowThreadProcessId(hwnd, &mut pid);
        is_capture_exe_pid(pid)
    }
}

#[cfg(not(windows))]
fn is_point_in_capture_exe(_x: i32, _y: i32) -> bool {
    false
}

fn is_foreground_capture_or_hover_card(card_hwnd: isize) -> bool {
    if is_foreground_capture_exe() {
        return true;
    }
    if card_hwnd != 0 {
        is_foreground_hover_card(card_hwnd)
    } else {
        is_foreground_boomflow()
    }
}

#[cfg(windows)]
fn is_foreground_capture_or_boomflow() -> bool {
    is_foreground_boomflow() || is_foreground_capture_exe()
}

#[cfg(not(windows))]
fn is_foreground_capture_or_boomflow() -> bool {
    true
}

/// OrCAD Capture 16.6 / 17.2 uses MFC `CToolTipCtrl` (`tooltips_class32`) with default
/// `iMaxTipWidth == -1` (single-line mode), which truncates everything after the first newline.
/// Sending `TTM_SETMAXTIPWIDTH` (`0x0418`) with a positive pixel width enables native Windows
/// multiline rendering on those tooltip windows without altering controls that already set a width.
#[cfg(windows)]
pub fn enable_capture_multiline_tooltips(max_width_px: isize) -> usize {
    use std::ffi::c_void;

    const TTM_SETMAXTIPWIDTH: u32 = 0x0418;
    const TTM_GETMAXTIPWIDTH: u32 = 0x0419;
    const SMTO_ABORTIFHUNG: u32 = 0x0002;
    const PROCESS_QUERY_LIMITED_INFORMATION: u32 = 0x1000;

    extern "system" {
        fn EnumWindows(
            lp_enum_func: unsafe extern "system" fn(*mut c_void, isize) -> i32,
            l_param: isize,
        ) -> i32;
        fn GetWindowThreadProcessId(hwnd: *mut c_void, lpdw_process_id: *mut u32) -> u32;
        fn GetClassNameW(hwnd: *mut c_void, lp_class_name: *mut u16, n_max_count: i32) -> i32;
        fn SendMessageTimeoutW(
            hwnd: *mut c_void,
            msg: u32,
            w_param: usize,
            l_param: isize,
            fu_flags: u32,
            u_timeout: u32,
            lpdw_result: *mut usize,
        ) -> isize;
        fn OpenProcess(
            dw_desired_access: u32,
            b_inherit_handle: i32,
            dw_process_id: u32,
        ) -> *mut c_void;
        fn QueryFullProcessImageNameW(
            h_process: *mut c_void,
            dw_flags: u32,
            lp_exe_name: *mut u16,
            lpdw_size: *mut u32,
        ) -> i32;
        fn CloseHandle(h_object: *mut c_void) -> i32;
    }

    struct EnumCtx {
        max_width_px: isize,
        pid_cache: HashMap<u32, bool>,
        updated: usize,
    }

    fn is_capture_pid(pid: u32, cache: &mut HashMap<u32, bool>) -> bool {
        if let Some(&cached) = cache.get(&pid) {
            return cached;
        }
        let mut matched = false;
        unsafe {
            let handle = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, 0, pid);
            if !handle.is_null() {
                let mut buf = [0u16; 512];
                let mut size = buf.len() as u32;
                if QueryFullProcessImageNameW(handle, 0, buf.as_mut_ptr(), &mut size) != 0
                    && size > 0
                {
                    let exe = String::from_utf16_lossy(&buf[..size as usize]);
                    if let Some(file_name) = Path::new(&exe).file_name().and_then(|s| s.to_str()) {
                        matched = file_name.eq_ignore_ascii_case("capture.exe");
                    }
                }
                CloseHandle(handle);
            }
        }
        cache.insert(pid, matched);
        matched
    }

    unsafe extern "system" fn enum_proc(hwnd: *mut c_void, l_param: isize) -> i32 {
        let ctx = &mut *(l_param as *mut EnumCtx);
        let mut class_buf = [0u16; 64];
        let class_len = GetClassNameW(hwnd, class_buf.as_mut_ptr(), class_buf.len() as i32);
        if class_len <= 0 {
            return 1;
        }
        let class_name = String::from_utf16_lossy(&class_buf[..class_len as usize]);
        if !class_name.eq_ignore_ascii_case("tooltips_class32") {
            return 1;
        }

        let mut pid: u32 = 0;
        GetWindowThreadProcessId(hwnd, &mut pid);
        if pid == 0 || !is_capture_pid(pid, &mut ctx.pid_cache) {
            return 1;
        }

        let mut cur_width: usize = 0;
        let ok = SendMessageTimeoutW(
            hwnd,
            TTM_GETMAXTIPWIDTH,
            0,
            0,
            SMTO_ABORTIFHUNG,
            150,
            &mut cur_width,
        );
        if ok != 0 && (cur_width as isize) == -1 {
            let mut prev_width: usize = 0;
            if SendMessageTimeoutW(
                hwnd,
                TTM_SETMAXTIPWIDTH,
                0,
                ctx.max_width_px,
                SMTO_ABORTIFHUNG,
                150,
                &mut prev_width,
            ) != 0
            {
                ctx.updated += 1;
            }
        }
        1
    }

    let mut ctx = EnumCtx {
        max_width_px: max_width_px.max(240),
        pid_cache: HashMap::new(),
        updated: 0,
    };
    unsafe {
        EnumWindows(enum_proc, (&mut ctx as *mut EnumCtx) as isize);
    }
    ctx.updated
}

#[cfg(not(windows))]
pub fn enable_capture_multiline_tooltips(_max_width_px: isize) -> usize {
    0
}

fn config_file_path(app: &AppHandle) -> CommandResult<PathBuf> {
    Ok(portable::app_data_dir(app)?.join(HOVER_TOOLTIP_CONFIG_FILE))
}

fn normalize_path_for_tcl(path: &Path) -> String {
    let raw = path.to_string_lossy();
    let stripped = raw.strip_prefix("\\\\?\\").unwrap_or(&raw);
    stripped.replace('\\', "/")
}

fn load_config_from_disk(path: &Path) -> (CaptureHoverTooltipConfig, bool) {
    if !path.is_file() {
        return (CaptureHoverTooltipConfig::default(), false);
    }
    match fs::read_to_string(path) {
        Ok(raw) => match serde_json::from_str::<CaptureHoverTooltipConfig>(&raw) {
            Ok(parsed) => (parsed.sanitized(), true),
            Err(err) => {
                log::warn!(
                    "[capture_tooltip] failed to parse {}: {}",
                    path.display(),
                    err
                );
                (CaptureHoverTooltipConfig::default(), false)
            }
        },
        Err(err) => {
            log::warn!(
                "[capture_tooltip] failed to read {}: {}",
                path.display(),
                err
            );
            (CaptureHoverTooltipConfig::default(), false)
        }
    }
}

fn write_config_to_disk(path: &Path, config: &CaptureHoverTooltipConfig) -> CommandResult<()> {
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent).map_err(|error| {
            CommandError::new(
                "HOVER_TOOLTIP_WRITE_FAILED",
                "Failed to create directory for hover tooltip configuration.",
                error.to_string(),
            )
        })?;
    }
    let payload = serde_json::to_string_pretty(config).map_err(|error| {
        CommandError::new(
            "HOVER_TOOLTIP_SERIALIZE_FAILED",
            "Failed to serialize hover tooltip configuration.",
            error.to_string(),
        )
    })?;
    let tmp_path = path.with_extension("json.tmp");
    fs::write(&tmp_path, format!("{payload}\n")).map_err(|error| {
        CommandError::new(
            "HOVER_TOOLTIP_WRITE_FAILED",
            "Failed to write temporary hover tooltip configuration.",
            error.to_string(),
        )
    })?;
    if let Err(rename_err) = fs::rename(&tmp_path, path) {
        let write_res = fs::write(path, format!("{payload}\n"));
        let _ = fs::remove_file(&tmp_path);
        write_res.map_err(|error| {
            CommandError::new(
                "HOVER_TOOLTIP_WRITE_FAILED",
                "Failed to save hover tooltip configuration.",
                format!("{rename_err}; fallback write error: {error}"),
            )
        })?;
    }
    Ok(())
}

fn build_bridge_config_params(config: &CaptureHoverTooltipConfig, cfg_path: &Path) -> Value {
    json!({
        "enabled": config.enabled,
        "displayMode": config.display_mode,
        "fixedPanelMode": config.fixed_panel_mode,
        "popupHostActive": config.is_popup_mode(),
        "headerStyle": config.header_style,
        "fields": config.fields,
        "skipEmpty": config.skip_empty,
        "emptyPlaceholder": config.empty_placeholder,
        "maxValueLength": config.max_value_length,
        "maxLines": config.max_lines,
        "showAllProperties": config.show_all_properties,
        "configPath": normalize_path_for_tcl(cfg_path),
    })
}

fn parse_bridge_registration_flags(result: Option<&Value>) -> (bool, bool, bool) {
    let registered = result
        .and_then(|v| v.get("registered"))
        .and_then(Value::as_bool)
        .unwrap_or(false);
    let register_action_available = result
        .and_then(|v| v.get("registerActionAvailable"))
        .and_then(Value::as_bool)
        .unwrap_or(false);
    let popup_host_active = result
        .and_then(|v| v.get("popupHostActive"))
        .and_then(Value::as_bool)
        .unwrap_or(false);
    (registered, register_action_available, popup_host_active)
}

#[tauri::command]
pub async fn get_capture_hover_tooltip_status(
    app: AppHandle,
) -> CommandResult<CaptureHoverTooltipStatus> {
    run_blocking_command(move || {
        let cfg_path = config_file_path(&app)?;
        let (config, persisted) = load_config_from_disk(&cfg_path);
        app.state::<CaptureTooltipState>()
            .apply_runtime_config(&app, &config);
        let display_path = normalize_path_for_tcl(&cfg_path);

        let mut bridge_synced = false;
        let mut registered = false;
        let mut register_action_available = false;
        let mut popup_host_active = false;
        let mut warning = None;

        let bridge_resp = bridge::capture_command(
            &app,
            "setHoverTooltipConfig",
            build_bridge_config_params(&config, &cfg_path),
            BRIDGE_STATUS_TIMEOUT_MS,
        );

        match bridge_resp {
            Ok(resp) => {
                bridge_synced = true;
                let (reg, avail, host_active) =
                    parse_bridge_registration_flags(resp.result.as_ref());
                registered = reg;
                register_action_available = avail;
                popup_host_active = host_active;
                if config.enabled && !avail {
                    warning = Some(
                        "Capture Tcl environment did not expose RegisterAction.".to_string(),
                    );
                }
            }
            Err(err) => {
                if err.code != "CAPTURE_BRIDGE_OFFLINE" {
                    warning = Some(err.message);
                }
            }
        }

        Ok(CaptureHoverTooltipStatus {
            config,
            config_path: display_path,
            persisted,
            bridge_synced,
            registered,
            register_action_available,
            popup_host_active,
            warning,
        })
    })
    .await
}

#[tauri::command]
pub async fn save_capture_hover_tooltip_config(
    app: AppHandle,
    payload: CaptureHoverTooltipConfig,
) -> CommandResult<CaptureHoverTooltipStatus> {
    run_blocking_command(move || {
        let sanitized = payload.sanitized();
        let cfg_path = config_file_path(&app)?;
        write_config_to_disk(&cfg_path, &sanitized)?;
        app.state::<CaptureTooltipState>()
            .apply_runtime_config(&app, &sanitized);
        let display_path = normalize_path_for_tcl(&cfg_path);

        let mut bridge_synced = false;
        let mut registered = false;
        let mut register_action_available = false;
        let mut popup_host_active = false;
        let mut warning = None;

        match bridge::capture_command(
            &app,
            "setHoverTooltipConfig",
            build_bridge_config_params(&sanitized, &cfg_path),
            BRIDGE_SYNC_TIMEOUT_MS,
        ) {
            Ok(resp) => {
                bridge_synced = true;
                if let Some(seq) = resp
                    .result
                    .as_ref()
                    .and_then(|v| v.get("schClickSeq"))
                    .and_then(Value::as_u64)
                {
                    if seq > 0 {
                        if let Ok(mut guard) = app.state::<CaptureTooltipState>().popup.lock() {
                            if guard.last_sch_click_seq == 0 {
                                guard.last_sch_click_seq = seq;
                            }
                        }
                    }
                }
                let (reg, avail, host_active) =
                    parse_bridge_registration_flags(resp.result.as_ref());
                registered = reg;
                register_action_available = avail;
                popup_host_active = host_active;
                if sanitized.enabled && !avail {
                    warning = Some(
                        "Capture Tcl environment did not expose RegisterAction.".to_string(),
                    );
                } else if sanitized.enabled && !registered {
                    warning = Some(
                        "Capture failed to register the custom tooltip hook.".to_string(),
                    );
                }
            }
            Err(err) => {
                if err.code != "CAPTURE_BRIDGE_OFFLINE" {
                    warning = Some(err.message);
                }
            }
        }

        Ok(CaptureHoverTooltipStatus {
            config: sanitized,
            config_path: display_path,
            persisted: true,
            bridge_synced,
            registered,
            register_action_available,
            popup_host_active,
            warning,
        })
    })
    .await
}

#[tauri::command]
pub async fn scan_capture_hover_tooltip_props(
    app: AppHandle,
    payload: Option<Value>,
) -> CommandResult<CaptureHoverTooltipPropsResult> {
    run_blocking_command(move || {
        let raw = payload.unwrap_or_else(|| json!({}));
        let scope = match string_field(&raw, "scope", "page")
            .to_ascii_lowercase()
            .as_str()
        {
            "design" => "design",
            _ => "page",
        };
        let result = bridge::capture_command(
            &app,
            "getHoverTooltipAvailableProps",
            json!({ "scope": scope }),
            BRIDGE_SCAN_PROPS_TIMEOUT_MS,
        )?;
        let val = result.result.unwrap_or_else(|| {
            json!({
                "scope": scope,
                "designName": "",
                "activePageName": "",
                "scannedParts": 0,
                "propertyNames": [],
                "samplePart": null
            })
        });
        serde_json::from_value::<CaptureHoverTooltipPropsResult>(val).map_err(|error| {
            CommandError::new(
                "HOVER_TOOLTIP_PROPS_PARSE_FAILED",
                "Failed to parse Capture property scan result.",
                error.to_string(),
            )
        })
    })
    .await
}

#[tauri::command]
pub fn get_capture_hover_card_state(app: AppHandle) -> CommandResult<CaptureHoverCardStatePayload> {
    let state = app.state::<CaptureTooltipState>();
    let config = state.current_config();
    let guard = state.popup.lock().map_err(|_| {
        CommandError::new(
            "HOVER_CARD_LOCK_FAILED",
            "Failed to read hover card state.",
            String::new(),
        )
    })?;
    Ok(CaptureHoverCardStatePayload {
        part: guard.last_part.clone(),
        config,
        pinned: guard.pinned,
        preview: guard.preview,
    })
}

#[tauri::command]
pub fn set_capture_hover_card_interaction(
    app: AppHandle,
    payload: CaptureHoverCardInteractionPayload,
) -> CommandResult<()> {
    let state = app.state::<CaptureTooltipState>();
    if let Ok(mut guard) = state.popup.lock() {
        if let Some(pinned) = payload.pinned {
            guard.pinned = pinned;
            if !pinned {
                guard.preview = false;
                guard.leave_since = None;
            }
        }
        if let Some(editing) = payload.editing {
            guard.editing = editing;
            if !editing {
                guard.leave_since = None;
            }
        }
    }
    Ok(())
}

fn window_frame_delta(win: &WebviewWindow) -> (i32, i32) {
    match (win.outer_size(), win.inner_size()) {
        (Ok(outer), Ok(inner)) => (
            (outer.width as i32 - inner.width as i32).max(0),
            (outer.height as i32 - inner.height as i32).max(0),
        ),
        _ => (0, 0),
    }
}

#[tauri::command]
pub fn resize_capture_hover_card(
    app: AppHandle,
    payload: CaptureHoverCardResizePayload,
) -> CommandResult<()> {
    let clamped_h = if payload.height.is_finite() {
        payload
            .height
            .clamp(HOVER_CARD_MIN_LOGICAL_HEIGHT, HOVER_CARD_MAX_LOGICAL_HEIGHT)
    } else {
        HOVER_CARD_DEFAULT_LOGICAL_HEIGHT
    };
    let clamped_w = payload
        .width
        .filter(|w| w.is_finite())
        .map(|w| w.clamp(320.0, 560.0))
        .unwrap_or(HOVER_CARD_LOGICAL_WIDTH);

    let state = app.state::<CaptureTooltipState>();
    let (visible, current_rect) = {
        let Ok(mut guard) = state.popup.lock() else {
            return Ok(());
        };
        if is_hwnd_in_move_size(guard.native_hwnd) {
            return Ok(());
        }
        if (guard.desired_logical_height - clamped_h).abs() < 1.0
            && (guard.desired_logical_width - clamped_w).abs() < 1.0
        {
            return Ok(());
        }
        guard.desired_logical_width = clamped_w;
        guard.desired_logical_height = clamped_h;
        (guard.visible, guard.win_rect)
    };

    if !visible {
        return Ok(());
    }

    let app_clone = app.clone();
    let popup_arc = Arc::clone(&state.popup);
    let _ = app.run_on_main_thread(move || {
        let Some(win) = app_clone.get_webview_window(HOVER_CARD_WINDOW_LABEL) else {
            return;
        };
        #[cfg(windows)]
        let native_hwnd = win.hwnd().map(|h| h.0 as isize).unwrap_or(0);
        #[cfg(not(windows))]
        let native_hwnd = 0isize;

        if is_hwnd_in_move_size(native_hwnd) {
            return;
        }

        let live_rect = get_hwnd_screen_rect(native_hwnd).unwrap_or(current_rect);
        let scale = win.scale_factor().unwrap_or(1.0).clamp(0.75, 3.0);
        let (frame_dw, frame_dh) = window_frame_delta(&win);
        let phys_w = (clamped_w * scale).ceil() as i32 + frame_dw;
        let phys_h = (clamped_h * scale).ceil() as i32 + frame_dh;
        let anchor_cx = if live_rect.right > live_rect.left {
            live_rect.left + (live_rect.right - live_rect.left) / 2
        } else {
            live_rect.left
        };
        let anchor_cy = if live_rect.bottom > live_rect.top {
            live_rect.top + (live_rect.bottom - live_rect.top) / 2
        } else {
            live_rect.top
        };
        let work = get_monitor_work_area_for_point(anchor_cx, anchor_cy);
        let pad = 8;
        let min_x = work.left + pad;
        let max_x = (work.right - phys_w - pad).max(min_x);
        let min_y = work.top + pad;
        let max_y = (work.bottom - phys_h - pad).max(min_y);
        let nx = live_rect.left.clamp(min_x, max_x);
        let ny = live_rect.top.clamp(min_y, max_y);
        resize_window_no_activate(&win, nx, ny, phys_w, phys_h);
        if let Ok(mut guard) = popup_arc.lock() {
            if native_hwnd != 0 {
                guard.native_hwnd = native_hwnd;
            }
            guard.win_rect = ScreenRect {
                left: nx,
                top: ny,
                right: nx + phys_w,
                bottom: ny + phys_h,
            };
        }
    });

    Ok(())
}

#[tauri::command]
pub async fn start_capture_hover_card_drag(
    app: AppHandle,
    window: WebviewWindow,
) -> CommandResult<()> {
    if window.label() != HOVER_CARD_WINDOW_LABEL {
        return Ok(());
    }
    if !is_left_mouse_button_down() {
        return Ok(());
    }

    let state = app.state::<CaptureTooltipState>();
    let cached_hwnd = {
        let Ok(mut guard) = state.popup.lock() else {
            return Ok(());
        };
        if !guard.visible {
            return Ok(());
        }
        guard.leave_since = None;
        guard.drag_started_at = Some(Instant::now());
        if let Some(live_rect) = get_hwnd_screen_rect(guard.native_hwnd) {
            guard.win_rect = live_rect;
        }
        guard.native_hwnd
    };

    #[cfg(windows)]
    if cached_hwnd == 0 {
        if let Ok(hwnd) = window.hwnd() {
            let raw = hwnd.0 as isize;
            if let Ok(mut guard) = state.popup.lock() {
                guard.native_hwnd = raw;
                if let Some(live_rect) = get_hwnd_screen_rect(raw) {
                    guard.win_rect = live_rect;
                }
            }
        }
    }
    #[cfg(not(windows))]
    let _ = cached_hwnd;

    window.start_dragging().map_err(|error| {
        CommandError::new(
            "HOVER_CARD_DRAG_FAILED",
            "Failed to start dragging hover card window.",
            error.to_string(),
        )
    })
}

#[tauri::command]
pub fn hide_capture_hover_card(app: AppHandle) -> CommandResult<()> {
    let state = app.state::<CaptureTooltipState>();
    hide_popup_internal(&app, &state.popup, true);
    Ok(())
}

#[tauri::command]
pub fn preview_capture_hover_card(
    app: AppHandle,
    payload: Option<CaptureHoverPartSnapshot>,
) -> CommandResult<()> {
    let state = app.state::<CaptureTooltipState>();
    let cfg = state.current_config();
    let part = payload.unwrap_or_else(|| {
        let mut props = HashMap::new();
        props.insert("PCB Footprint".into(), "DL4-34_5-T061100XX".into());
        props.insert("Value".into(), "220uH@10kHz".into());
        props.insert(
            "Description".into(),
            "Inductor|-|-|CM|7Ts|DIP4|34.5x34.5x22mm|220uH@10kHz|-|30A".into(),
        );
        props.insert("Tolerance".into(), String::new());
        props.insert("MPN".into(), "CM-220UH-30A".into());
        props.insert("Manufacturer".into(), "TDK".into());
        props.insert("Source Library".into(), "PASSIVES.OLB".into());
        CaptureHoverPartSnapshot {
            object_id: String::new(),
            occ_id: String::new(),
            hier_path: String::new(),
            refdes: "L3".into(),
            value: "220uH@10kHz".into(),
            page_name: "Preview".into(),
            default_header: "[/L3 Value: 220uH@10kHz Ref: L3 ]".into(),
            has_occurrence: false,
            occurrence_count: 1,
            properties: props,
            read_only_props: vec!["Source Library".into()],
        }
    });
    show_hover_card_near_cursor(&app, &state.popup, cfg, part, true);
    Ok(())
}

#[tauri::command]
pub async fn update_capture_hover_part_property(
    app: AppHandle,
    payload: CaptureHoverUpdatePropertyPayload,
) -> CommandResult<CaptureHoverUpdatePropertyResult> {
    run_blocking_command(move || {
        let prop_name = payload.prop_name.trim().to_string();
        if prop_name.is_empty() {
            return Err(CommandError::new(
                "INVALID_PARAM",
                "Property name is required.",
                String::new(),
            ));
        }

        let result = bridge::capture_command(
            &app,
            "updateHoverPartProperty",
            json!({
                "objectId": payload.object_id,
                "occId": payload.occ_id,
                "refdes": payload.refdes,
                "pageName": payload.page_name,
                "propName": prop_name,
                "propValue": payload.prop_value,
                "delete": payload.delete,
            }),
            BRIDGE_EDIT_PROP_TIMEOUT_MS,
        )?;

        let val = result.result.ok_or_else(|| {
            CommandError::new(
                "HOVER_EDIT_EMPTY_RESPONSE",
                "Capture bridge returned an empty edit response.",
                String::new(),
            )
        })?;

        let parsed = serde_json::from_value::<CaptureHoverUpdatePropertyResult>(val).map_err(
            |error| {
                CommandError::new(
                    "HOVER_EDIT_PARSE_FAILED",
                    "Failed to parse Capture property update result.",
                    error.to_string(),
                )
            },
        )?;

        // Refresh cached part state so subsequent reads stay consistent.
        let state = app.state::<CaptureTooltipState>();
        if let Ok(mut guard) = state.popup.lock() {
            guard.last_part = Some(parsed.part.clone());
        }

        Ok(parsed)
    })
    .await
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::time::{SystemTime, UNIX_EPOCH};

    #[test]
    fn sanitizes_tooltip_config_fields_and_bounds() {
        let raw = CaptureHoverTooltipConfig {
            enabled: true,
            display_mode: "POPUP".into(),
            fixed_panel_mode: true,
            header_style: "INVALID".into(),
            fields: vec![
                "  PCB Footprint ".into(),
                "pcb footprint".into(),
                "".into(),
                "Value\n".into(),
                "Description".into(),
            ],
            skip_empty: false,
            empty_placeholder: "-\r\n".into(),
            max_value_length: 5,
            max_lines: 999,
            show_all_properties: true,
        };
        let clean = raw.sanitized();
        assert_eq!(clean.display_mode, "popup");
        assert!(clean.is_popup_mode());
        assert!(clean.fixed_panel_mode);
        assert_eq!(clean.header_style, "banner");
        assert_eq!(clean.fields, vec!["PCB Footprint", "Value", "Description"]);
        assert_eq!(clean.empty_placeholder, "-");
        assert_eq!(clean.max_value_length, 16);
        assert_eq!(clean.max_lines, 40);

        let unlimited = CaptureHoverTooltipConfig {
            display_mode: "bogus".into(),
            max_value_length: 0,
            header_style: "NONE".into(),
            ..Default::default()
        }
        .sanitized();
        assert_eq!(unlimited.display_mode, "popup");
        assert!(unlimited.enabled);
        assert_eq!(unlimited.max_value_length, 0);
        assert_eq!(unlimited.header_style, "none");

        let explicit_native = CaptureHoverTooltipConfig {
            display_mode: "NATIVE".into(),
            ..Default::default()
        }
        .sanitized();
        assert_eq!(explicit_native.display_mode, "native");
    }

    #[test]
    fn persists_and_reloads_utf8_config_roundtrip() {
        let stamp = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap_or_default()
            .as_nanos();
        let dir = std::env::temp_dir().join(format!("boomflow-hover-tooltip-test-{stamp}"));
        let path = dir.join(HOVER_TOOLTIP_CONFIG_FILE);

        let cfg = CaptureHoverTooltipConfig {
            enabled: true,
            display_mode: "popup".into(),
            fixed_panel_mode: true,
            header_style: "banner".into(),
            fields: vec![
                "PCB Footprint".into(),
                "Value".into(),
                "物料编码".into(),
                "规格描述".into(),
            ],
            skip_empty: true,
            empty_placeholder: "--".into(),
            max_value_length: 80,
            max_lines: 12,
            show_all_properties: false,
        };

        write_config_to_disk(&path, &cfg).expect("write config");
        let (loaded, persisted) = load_config_from_disk(&path);
        assert!(persisted);
        assert_eq!(loaded, cfg);

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn corridor_and_padding_checks_behave_predictably() {
        let rect = ScreenRect {
            left: 500,
            top: 300,
            right: 850,
            bottom: 580,
        };
        assert!(rect.contains_padded(490, 310, 16));
        assert!(!rect.contains_padded(470, 310, 16));
        assert!(is_in_hover_corridor(492, 292, 480, 280, rect));
        assert!(!is_in_hover_corridor(200, 100, 480, 280, rect));
    }

    #[test]
    fn fixed_panel_probe_closes_on_blank_or_non_canvas_click_unless_pinned() {
        // Blank space / non-part click while visible & unpinned -> ClosePopup
        assert_eq!(
            decide_fixed_panel_probe_action(false, 10, 11, true, false, true, true),
            FixedPanelProbeAction::ClosePopup
        );
        // Blank space while pinned/preview -> never auto-close
        assert_eq!(
            decide_fixed_panel_probe_action(false, 10, 11, true, true, true, true),
            FixedPanelProbeAction::NoOp
        );
        // Click on Capture toolbar/titlebar (part still selected, schClickSeq unchanged) -> ClosePopup when visible
        assert_eq!(
            decide_fixed_panel_probe_action(true, 10, 10, true, false, true, true),
            FixedPanelProbeAction::ClosePopup
        );
        // Same non-canvas click when hidden -> do NOT spuriously re-open
        assert_eq!(
            decide_fixed_panel_probe_action(true, 10, 10, false, false, false, true),
            FixedPanelProbeAction::NoOp
        );
        // Fresh schematic canvas click on a part (schClickSeq advanced) -> ShowPart
        assert_eq!(
            decide_fixed_panel_probe_action(true, 10, 11, true, false, true, true),
            FixedPanelProbeAction::ShowPart
        );
        assert_eq!(
            decide_fixed_panel_probe_action(true, 10, 11, false, false, false, true),
            FixedPanelProbeAction::ShowPart
        );
        // Legacy Tcl without schClickSeq (0) still opens/updates when a part is selected and closes when null
        assert_eq!(
            decide_fixed_panel_probe_action(true, 0, 0, false, false, false, true),
            FixedPanelProbeAction::ShowPart
        );
        assert_eq!(
            decide_fixed_panel_probe_action(false, 0, 0, true, false, true, true),
            FixedPanelProbeAction::ClosePopup
        );
    }

    #[test]
    fn same_hover_part_distinguishes_occurrences_objects_and_refdes() {
        let u1_ch1 = CaptureHoverPartSnapshot {
            object_id: "100".into(),
            occ_id: "occ-1".into(),
            refdes: "U1".into(),
            page_name: "P1".into(),
            ..Default::default()
        };
        let u1_ch2 = CaptureHoverPartSnapshot {
            object_id: "100".into(),
            occ_id: "occ-2".into(),
            refdes: "U2".into(),
            page_name: "P1".into(),
            ..Default::default()
        };
        let u3 = CaptureHoverPartSnapshot {
            object_id: "200".into(),
            refdes: "U3".into(),
            page_name: "P1".into(),
            ..Default::default()
        };
        let u3_same = CaptureHoverPartSnapshot {
            object_id: "200".into(),
            refdes: "U3".into(),
            page_name: "P1".into(),
            ..Default::default()
        };
        assert!(is_same_hover_part(&u1_ch1, &u1_ch1));
        assert!(!is_same_hover_part(&u1_ch1, &u1_ch2));
        assert!(is_same_hover_part(&u3, &u3_same));
        assert!(!is_same_hover_part(&u1_ch1, &u3));
    }
}
