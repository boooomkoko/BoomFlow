//! QQ-style native edge auto-hide ("贴边自动隐藏") engine for BoomFlow's main window.
//!
//! Features tailored for PCB/EDA companion workflows:
//! - Supports Left, Right, and Top outer monitor edges (enabled by default).
//! - Multi-monitor seam aware: skips interior seams between adjacent monitors so dual/triple
//!   monitor users never trigger accidental docking or leak the hidden window onto a neighbor.
//! - Smooth hardware-VSync (`DwmFlush`) pure-translation glide (`SWP_NOSIZE`) with zero WebView2
//!   swapchain reallocation and instant mid-flight cancellation when the cursor re-enters.
//! - EDA-safe interaction guards: never pops out while mouse buttons are held (dragging/panning
//!   in Allegro/Capture), never hides while a native modal dialog or frontend Radix overlay is
//!   open, and optionally suspends automatically in wide workbench mode (`> 480px`).
//! - Preserves user Always-on-Top (`Pin`) intent: temporarily elevates to topmost while docked so
//!   the peeking edge strip remains accessible over Allegro/Capture, then restores the user's
//!   original topmost preference once undocked.

use std::{
    sync::{
        atomic::{AtomicBool, AtomicU64, Ordering},
        Arc, Condvar, Mutex,
    },
    thread::{self, JoinHandle},
    time::{Duration, Instant},
};

use tauri::{AppHandle, Emitter, Manager, WebviewWindow, Window};

use crate::{
    models::{
        normalize_edge_auto_hide_delay_ms, normalize_edge_auto_hide_edges,
        normalize_edge_auto_hide_trigger, EdgeHideStateSnapshot, SettingsState,
    },
    runtime::RuntimeModule,
};

pub const EDGE_HIDE_STATE_EVENT: &str = "window://edge-hide-state";
pub const SETTINGS_UPDATED_EVENT: &str = "settings://updated";

const COMPACT_MAX_LOGICAL_WIDTH: f64 = 480.0;
const HORIZ_SNAP_THRESHOLD_LOGICAL: f64 = 12.0;
const TOP_SNAP_THRESHOLD_LOGICAL: f64 = 3.0;
const PEEK_LOGICAL_HOVER: f64 = 6.0;
const PEEK_LOGICAL_CLICK: f64 = 10.0;
const REVEAL_CUSHION_LOGICAL: f64 = 10.0;
const HOVER_REVEAL_DEBOUNCE: Duration = Duration::from_millis(45);
const FOCUS_REVEAL_GRACE: Duration = Duration::from_millis(1_100);
const DRAG_SETTLE_DELAY: Duration = Duration::from_millis(70);
const POST_ANIMATION_MOVE_IGNORE: Duration = Duration::from_millis(140);
const WATCH_TICK_ACTIVE: Duration = Duration::from_millis(35);
const WATCH_TICK_DRAGGING: Duration = Duration::from_millis(40);
const SLIDE_SHOW_DURATION_MS: u64 = 135;
const SLIDE_HIDE_DURATION_MS: u64 = 180;
const MIN_SLIDE_STEP_INTERVAL: Duration = Duration::from_millis(8);
const MONITOR_SEAM_TOLERANCE_PX: i32 = 24;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum DockEdge {
    Left,
    Right,
    Top,
}

impl DockEdge {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Left => "left",
            Self::Right => "right",
            Self::Top => "top",
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum RevealTrigger {
    Hover,
    Click,
}

impl RevealTrigger {
    pub fn from_str(raw: &str) -> Self {
        match normalize_edge_auto_hide_trigger(raw).as_str() {
            "click" => Self::Click,
            _ => Self::Hover,
        }
    }

    pub fn as_str(self) -> &'static str {
        match self {
            Self::Hover => "hover",
            Self::Click => "click",
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum EdgeHidePhase {
    Idle,
    Revealed,
    Hidden,
}

impl EdgeHidePhase {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Idle => "idle",
            Self::Revealed => "revealed",
            Self::Hidden => "hidden",
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct EdgeHideConfig {
    pub enabled: bool,
    pub left: bool,
    pub right: bool,
    pub top: bool,
    pub trigger: RevealTrigger,
    pub hide_delay_ms: u32,
    pub only_compact: bool,
}

impl Default for EdgeHideConfig {
    fn default() -> Self {
        Self {
            enabled: true,
            left: true,
            right: true,
            top: true,
            trigger: RevealTrigger::Hover,
            hide_delay_ms: 320,
            only_compact: true,
        }
    }
}

impl EdgeHideConfig {
    pub fn from_settings(settings: &SettingsState) -> Self {
        let edges = normalize_edge_auto_hide_edges(&settings.edge_auto_hide_edges);
        Self {
            enabled: settings.edge_auto_hide,
            left: edges.iter().any(|e| e == "left"),
            right: edges.iter().any(|e| e == "right"),
            top: edges.iter().any(|e| e == "top"),
            trigger: RevealTrigger::from_str(&settings.edge_auto_hide_trigger),
            hide_delay_ms: normalize_edge_auto_hide_delay_ms(settings.edge_auto_hide_delay_ms),
            only_compact: settings.edge_auto_hide_only_compact,
        }
    }

    pub fn allows(&self, edge: DockEdge) -> bool {
        match edge {
            DockEdge::Left => self.left,
            DockEdge::Right => self.right,
            DockEdge::Top => self.top,
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Rect {
    pub left: i32,
    pub top: i32,
    pub right: i32,
    pub bottom: i32,
}

impl Rect {
    pub fn width(self) -> i32 {
        (self.right - self.left).max(1)
    }

    pub fn height(self) -> i32 {
        (self.bottom - self.top).max(1)
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct MonitorBounds {
    pub full: Rect,
    pub work: Rect,
}

fn overlap_1d(a_start: i32, a_end: i32, b_start: i32, b_end: i32) -> i32 {
    (a_end.min(b_end) - a_start.max(b_start)).max(0)
}

/// Returns `true` when `edge` on `monitors[mon_idx]` faces open space rather than an adjacent
/// monitor along the window's span, preventing accidental docking on multi-monitor seams.
pub fn is_outer_edge(
    monitors: &[MonitorBounds],
    mon_idx: usize,
    win: Rect,
    edge: DockEdge,
) -> bool {
    let Some(cur) = monitors.get(mon_idx) else {
        return false;
    };
    for (idx, other) in monitors.iter().enumerate() {
        if idx == mon_idx {
            continue;
        }
        match edge {
            DockEdge::Left => {
                let touches_seam =
                    (other.full.right - cur.full.left).abs() <= MONITOR_SEAM_TOLERANCE_PX;
                if touches_seam && overlap_1d(win.top, win.bottom, other.full.top, other.full.bottom) > 0
                {
                    return false;
                }
            }
            DockEdge::Right => {
                let touches_seam =
                    (other.full.left - cur.full.right).abs() <= MONITOR_SEAM_TOLERANCE_PX;
                if touches_seam && overlap_1d(win.top, win.bottom, other.full.top, other.full.bottom) > 0
                {
                    return false;
                }
            }
            DockEdge::Top => {
                let touches_seam =
                    (other.full.bottom - cur.full.top).abs() <= MONITOR_SEAM_TOLERANCE_PX;
                if touches_seam && overlap_1d(win.left, win.right, other.full.left, other.full.right) > 0
                {
                    return false;
                }
            }
        }
    }
    true
}

/// Finds the best enabled outer monitor edge for `win`.
///
/// Horizontal edges (`Left` / `Right`) always take precedence over `Top` when both match,
/// because BoomFlow's tall sidebar (`400x1000`) naturally sits close to `work.top` on 1080p
/// displays when docked left or right.
pub fn detect_dock_edge(
    monitors: &[MonitorBounds],
    mon_idx: usize,
    win: Rect,
    scale: f64,
    cfg: &EdgeHideConfig,
) -> Option<DockEdge> {
    if !cfg.enabled {
        return None;
    }
    let cur = monitors.get(mon_idx)?;
    let work = cur.work;
    let horiz_snap = (HORIZ_SNAP_THRESHOLD_LOGICAL * scale).round() as i32;
    let top_snap = (TOP_SNAP_THRESHOLD_LOGICAL * scale).round() as i32;

    let left_cand = if cfg.left
        && win.left <= work.left + horiz_snap
        && is_outer_edge(monitors, mon_idx, win, DockEdge::Left)
    {
        Some((DockEdge::Left, (win.left - work.left).abs()))
    } else {
        None
    };

    let right_cand = if cfg.right
        && win.right >= work.right - horiz_snap
        && is_outer_edge(monitors, mon_idx, win, DockEdge::Right)
    {
        Some((DockEdge::Right, (work.right - win.right).abs()))
    } else {
        None
    };

    match (left_cand, right_cand) {
        (Some((le, ld)), Some((re, rd))) => {
            return Some(if ld <= rd { le } else { re });
        }
        (Some((le, _)), None) => return Some(le),
        (None, Some((re, _))) => return Some(re),
        (None, None) => {}
    }

    if cfg.top
        && win.top <= work.top + top_snap
        && is_outer_edge(monitors, mon_idx, win, DockEdge::Top)
    {
        return Some(DockEdge::Top);
    }

    None
}

/// Computes `(revealed_xy, hidden_xy)` physical top-left coordinates for a window docked to `edge`.
pub fn compute_dock_positions(
    work: Rect,
    win: Rect,
    edge: DockEdge,
    peek_px: i32,
) -> ((i32, i32), (i32, i32)) {
    let w = win.width();
    let h = win.height();
    let peek = peek_px.clamp(2, w.min(h).max(2));
    match edge {
        DockEdge::Left => {
            let max_y = (work.bottom - h).max(work.top);
            let y = win.top.clamp(work.top, max_y);
            ((work.left, y), (work.left - w + peek, y))
        }
        DockEdge::Right => {
            let max_y = (work.bottom - h).max(work.top);
            let y = win.top.clamp(work.top, max_y);
            ((work.right - w, y), (work.right - peek, y))
        }
        DockEdge::Top => {
            let max_x = (work.right - w).max(work.left);
            let x = win.left.clamp(work.left, max_x);
            ((x, work.top), (x, work.top - h + peek))
        }
    }
}

pub fn is_cursor_in_hidden_trigger(
    cursor: (i32, i32),
    work: Rect,
    win: Rect,
    edge: DockEdge,
    peek_px: i32,
    scale: f64,
) -> bool {
    let strip = peek_px.max((PEEK_LOGICAL_HOVER * scale).round() as i32);
    let (cx, cy) = cursor;
    match edge {
        DockEdge::Left => {
            cx >= work.left - 2
                && cx <= work.left + strip
                && cy >= win.top
                && cy <= win.bottom
        }
        DockEdge::Right => {
            cx >= work.right - strip - 1
                && cx <= work.right + 2
                && cy >= win.top
                && cy <= win.bottom
        }
        DockEdge::Top => {
            cy >= work.top - 2
                && cy <= work.top + strip
                && cx >= win.left
                && cx <= win.right
        }
    }
}

pub fn is_cursor_in_revealed_zone(
    cursor: (i32, i32),
    win: Rect,
    edge: DockEdge,
    scale: f64,
) -> bool {
    let pad = (REVEAL_CUSHION_LOGICAL * scale).round() as i32;
    let (cx, cy) = cursor;
    let left = match edge {
        DockEdge::Left => win.left - pad,
        _ => win.left - pad,
    };
    let right = win.right + pad;
    let top = win.top - pad;
    let bottom = win.bottom + pad;
    cx >= left && cx <= right && cy >= top && cy <= bottom
}

fn find_monitor_for_rect(monitors: &[MonitorBounds], win: Rect) -> Option<usize> {
    if monitors.is_empty() {
        return None;
    }
    let cx = (win.left + win.right) / 2;
    let cy = (win.top + win.bottom) / 2;
    if let Some(idx) = monitors.iter().position(|m| {
        cx >= m.full.left && cx < m.full.right && cy >= m.full.top && cy < m.full.bottom
    }) {
        return Some(idx);
    }
    // Fallback to maximum intersection area (important when window is partially off-screen)
    monitors
        .iter()
        .enumerate()
        .max_by_key(|(_, m)| {
            let ox = overlap_1d(win.left, win.right, m.full.left, m.full.right) as i64;
            let oy = overlap_1d(win.top, win.bottom, m.full.top, m.full.bottom) as i64;
            ox * oy
        })
        .map(|(idx, _)| idx)
}

fn peek_px_for(cfg: &EdgeHideConfig, scale: f64) -> i32 {
    let logical = match cfg.trigger {
        RevealTrigger::Hover => PEEK_LOGICAL_HOVER,
        RevealTrigger::Click => PEEK_LOGICAL_CLICK,
    };
    (logical * scale).round().max(4.0) as i32
}

struct InnerState {
    config: EdgeHideConfig,
    phase: EdgeHidePhase,
    edge: Option<DockEdge>,
    /// Last known on-screen `(x, y)` before hiding so we can always restore cleanly.
    revealed_pos: Option<(i32, i32)>,
    /// Target work area remembered for the active dock edge.
    dock_work: Option<Rect>,
    /// Whether the user explicitly enabled Always-on-Top via the Pin button.
    user_always_on_top: bool,
    /// True when we temporarily elevated Always-on-Top exclusively for docking.
    temp_topmost_applied: bool,
    /// True when frontend reports an open dialog/popover/select overlay.
    frontend_hold: bool,
    /// Counter for active programmatic `set_window_size` animations.
    programmatic_resize_depth: u32,
    /// Timestamp of the last user-initiated window move/resize.
    last_user_move_at: Option<Instant>,
    /// Whether a user drag is pending post-release edge check.
    pending_drag_eval: bool,
    /// Ignore `WindowEvent::Moved` notifications emitted by our own slide animations.
    ignore_moved_until: Option<Instant>,
    /// Hover debounce timer when cursor enters the hidden trigger strip.
    hover_enter_since: Option<Instant>,
    /// Leave delay timer when cursor leaves the revealed window.
    leave_since: Option<Instant>,
    /// Extra grace deadline after focus/tray reveal before auto-hiding again.
    reveal_grace_until: Option<Instant>,
    /// Track left-button edge tap in Click trigger mode.
    click_armed_in_strip: bool,
    /// Last emitted snapshot to prevent redundant IPC events.
    last_emitted: Option<EdgeHideStateSnapshot>,
    /// Shutting down flag.
    shutdown: bool,
}

impl Default for InnerState {
    fn default() -> Self {
        Self {
            config: EdgeHideConfig::default(),
            phase: EdgeHidePhase::Idle,
            edge: None,
            revealed_pos: None,
            dock_work: None,
            user_always_on_top: false,
            temp_topmost_applied: false,
            frontend_hold: false,
            programmatic_resize_depth: 0,
            last_user_move_at: None,
            pending_drag_eval: false,
            ignore_moved_until: None,
            hover_enter_since: None,
            leave_since: None,
            reveal_grace_until: None,
            click_armed_in_strip: false,
            last_emitted: None,
            shutdown: false,
        }
    }
}

impl InnerState {
    fn snapshot(&self, suspended: bool) -> EdgeHideStateSnapshot {
        EdgeHideStateSnapshot {
            enabled: self.config.enabled,
            phase: self.phase.as_str().to_string(),
            edge: self.edge.map(|e| e.as_str().to_string()),
            trigger: self.config.trigger.as_str().to_string(),
            suspended,
        }
    }
}

pub struct EdgeHideManager {
    state: Arc<(Mutex<InnerState>, Condvar)>,
    animating: Arc<AtomicBool>,
    slide_seq: Arc<AtomicU64>,
    watcher_handle: Mutex<Option<JoinHandle<()>>>,
}

impl Default for EdgeHideManager {
    fn default() -> Self {
        Self::new()
    }
}

impl EdgeHideManager {
    pub fn new() -> Self {
        Self {
            state: Arc::new((Mutex::new(InnerState::default()), Condvar::new())),
            animating: Arc::new(AtomicBool::new(false)),
            slide_seq: Arc::new(AtomicU64::new(0)),
            watcher_handle: Mutex::new(None),
        }
    }

    fn wake(&self) {
        self.state.1.notify_all();
    }

    fn emit_snapshot_if_changed(&self, app: &AppHandle, suspended: bool) {
        let maybe_snap = {
            let mut guard = self.state.0.lock().unwrap_or_else(|p| p.into_inner());
            let snap = guard.snapshot(suspended);
            if guard.last_emitted.as_ref() == Some(&snap) {
                None
            } else {
                guard.last_emitted = Some(snap.clone());
                Some(snap)
            }
        };
        if let Some(snap) = maybe_snap {
            let _ = app.emit_to("main", EDGE_HIDE_STATE_EVENT, snap);
        }
    }

    pub fn snapshot(&self) -> EdgeHideStateSnapshot {
        let guard = self.state.0.lock().unwrap_or_else(|p| p.into_inner());
        let suspended = guard.frontend_hold || guard.programmatic_resize_depth > 0;
        guard.snapshot(suspended)
    }

    pub fn sync_initial_window_state(&self, window: &WebviewWindow, settings: &SettingsState) {
        let is_topmost = window.is_always_on_top().unwrap_or(false);
        let mut guard = self.state.0.lock().unwrap_or_else(|p| p.into_inner());
        guard.config = EdgeHideConfig::from_settings(settings);
        guard.user_always_on_top = is_topmost;
        guard.temp_topmost_applied = false;
    }

    pub fn get_user_always_on_top(&self, window: &Window) -> Option<bool> {
        let mut guard = self.state.0.lock().unwrap_or_else(|p| p.into_inner());
        if guard.temp_topmost_applied {
            return Some(guard.user_always_on_top);
        }
        if let Ok(actual) = window.is_always_on_top() {
            guard.user_always_on_top = actual;
            return Some(actual);
        }
        Some(guard.user_always_on_top)
    }

    pub fn set_user_always_on_top(&self, window: &Window, value: bool) -> Result<bool, String> {
        let keep_docked_topmost = {
            let mut guard = self.state.0.lock().unwrap_or_else(|p| p.into_inner());
            guard.user_always_on_top = value;
            if value {
                guard.temp_topmost_applied = false;
                false
            } else if guard.phase != EdgeHidePhase::Idle {
                guard.temp_topmost_applied = true;
                true
            } else {
                guard.temp_topmost_applied = false;
                false
            }
        };

        if keep_docked_topmost {
            let _ = window.set_always_on_top(true);
        } else {
            window
                .set_always_on_top(value)
                .map_err(|err| err.to_string())?;
        }
        Ok(value)
    }

    fn apply_dock_topmost(&self, window: &WebviewWindow, docked: bool) {
        let target_os_topmost = {
            let mut guard = self.state.0.lock().unwrap_or_else(|p| p.into_inner());
            if docked {
                if !guard.user_always_on_top && !guard.temp_topmost_applied {
                    guard.temp_topmost_applied = true;
                    Some(true)
                } else {
                    None
                }
            } else if guard.temp_topmost_applied {
                guard.temp_topmost_applied = false;
                Some(guard.user_always_on_top)
            } else {
                None
            }
        };

        if let Some(val) = target_os_topmost {
            let win = window.clone();
            let _ = window.run_on_main_thread(move || {
                let _ = win.set_always_on_top(val);
            });
        }
    }

    pub fn apply_settings(&self, app: &AppHandle, settings: &SettingsState) {
        let next_cfg = EdgeHideConfig::from_settings(settings);
        let need_undock_reveal: Option<(i32, i32)> = {
            let mut guard = self.state.0.lock().unwrap_or_else(|p| p.into_inner());
            guard.config = next_cfg.clone();
            let should_undock = !next_cfg.enabled
                || guard
                    .edge
                    .map(|edge| !next_cfg.allows(edge))
                    .unwrap_or(false);
            if should_undock && guard.phase != EdgeHidePhase::Idle {
                let restore = if guard.phase == EdgeHidePhase::Hidden {
                    guard.revealed_pos
                } else {
                    None
                };
                guard.phase = EdgeHidePhase::Idle;
                guard.edge = None;
                guard.dock_work = None;
                guard.hover_enter_since = None;
                guard.leave_since = None;
                guard.reveal_grace_until = None;
                guard.click_armed_in_strip = false;
                restore
            } else {
                None
            }
        };

        if let Some(window) = app.get_webview_window("main") {
            if let Some((rx, ry)) = need_undock_reveal {
                self.start_slide_async(window.clone(), rx, ry, SLIDE_SHOW_DURATION_MS, true);
            }
            let is_docked = {
                let guard = self.state.0.lock().unwrap_or_else(|p| p.into_inner());
                guard.phase != EdgeHidePhase::Idle
            };
            if !is_docked {
                self.apply_dock_topmost(&window, false);
            } else {
                // If trigger switched between hover/click while hidden, adjust peek thickness cleanly.
                self.adjust_hidden_peek_if_needed(&window);
            }
        }

        let suspended = {
            let guard = self.state.0.lock().unwrap_or_else(|p| p.into_inner());
            guard.frontend_hold || guard.programmatic_resize_depth > 0
        };
        self.emit_snapshot_if_changed(app, suspended);
        self.wake();
    }

    fn adjust_hidden_peek_if_needed(&self, window: &WebviewWindow) {
        let target = {
            let guard = self.state.0.lock().unwrap_or_else(|p| p.into_inner());
            if guard.phase != EdgeHidePhase::Hidden {
                None
            } else if let (Some(edge), Some(work)) = (guard.edge, guard.dock_work) {
                Some((edge, work, guard.config.clone()))
            } else {
                None
            }
        };
        if let Some((edge, work, cfg)) = target {
            if let Some(win_rect) = get_window_rect_physical(window) {
                let scale = window.scale_factor().unwrap_or(1.0).max(0.5);
                let peek = peek_px_for(&cfg, scale);
                let (_, (hx, hy)) = compute_dock_positions(work, win_rect, edge, peek);
                self.start_slide_async(window.clone(), hx, hy, 90, true);
            }
        }
    }

    pub fn set_frontend_hold(&self, app: &AppHandle, held: bool) {
        {
            let mut guard = self.state.0.lock().unwrap_or_else(|p| p.into_inner());
            if guard.frontend_hold == held {
                return;
            }
            guard.frontend_hold = held;
            if held {
                guard.leave_since = None;
            }
        }
        if held {
            self.reveal_if_hidden(app, false, false);
        }
        self.emit_snapshot_if_changed(app, held);
        self.wake();
    }

    pub fn begin_programmatic_resize(&self, app: &AppHandle) {
        let snap_restore = {
            let mut guard = self.state.0.lock().unwrap_or_else(|p| p.into_inner());
            guard.programmatic_resize_depth = guard.programmatic_resize_depth.saturating_add(1);
            guard.pending_drag_eval = false;
            guard.hover_enter_since = None;
            guard.leave_since = None;
            if guard.phase == EdgeHidePhase::Hidden {
                guard.phase = EdgeHidePhase::Revealed;
                guard.revealed_pos
            } else {
                None
            }
        };
        // Cancel any in-flight edge slide immediately so set_window_size owns geometry exclusively.
        self.slide_seq.fetch_add(1, Ordering::SeqCst);
        if let (Some((rx, ry)), Some(window)) = (snap_restore, app.get_webview_window("main")) {
            self.snap_window_pos_sync(&window, rx, ry);
            self.emit_snapshot_if_changed(app, true);
        }
        self.wake();
    }

    pub fn end_programmatic_resize(&self, _app: &AppHandle) {
        let finished = {
            let mut guard = self.state.0.lock().unwrap_or_else(|p| p.into_inner());
            guard.programmatic_resize_depth = guard.programmatic_resize_depth.saturating_sub(1);
            let done = guard.programmatic_resize_depth == 0;
            if done {
                guard.ignore_moved_until = Some(Instant::now() + Duration::from_millis(120));
                guard.pending_drag_eval = true;
                guard.last_user_move_at = Some(Instant::now());
            }
            done
        };
        if finished {
            self.wake();
        }
    }

    pub fn on_window_moved(&self, window: &Window) {
        if window.label() != "main" {
            return;
        }
        if self.animating.load(Ordering::SeqCst) {
            return;
        }
        let mut guard = self.state.0.lock().unwrap_or_else(|p| p.into_inner());
        if guard.shutdown || guard.programmatic_resize_depth > 0 {
            return;
        }
        if let Some(until) = guard.ignore_moved_until {
            if Instant::now() < until {
                return;
            }
            guard.ignore_moved_until = None;
        }
        if !guard.config.enabled && guard.phase == EdgeHidePhase::Idle {
            return;
        }
        guard.last_user_move_at = Some(Instant::now());
        guard.pending_drag_eval = true;
        guard.leave_since = None;
        drop(guard);
        self.wake();
    }

    pub fn on_window_focused(&self, window: &Window, focused: bool) {
        if window.label() != "main" || !focused {
            return;
        }
        let app = window.app_handle();
        let was_hidden = {
            let guard = self.state.0.lock().unwrap_or_else(|p| p.into_inner());
            guard.phase == EdgeHidePhase::Hidden
        };
        if was_hidden {
            self.reveal_if_hidden(app, true, false);
        }
    }

    /// Slides the main window back on-screen if currently tucked into a monitor edge.
    pub fn reveal_if_hidden(&self, app: &AppHandle, add_grace: bool, focus_window: bool) {
        let target = {
            let mut guard = self.state.0.lock().unwrap_or_else(|p| p.into_inner());
            if guard.phase != EdgeHidePhase::Hidden {
                None
            } else {
                guard.phase = EdgeHidePhase::Revealed;
                guard.hover_enter_since = None;
                guard.leave_since = None;
                guard.click_armed_in_strip = false;
                if add_grace {
                    guard.reveal_grace_until = Some(Instant::now() + FOCUS_REVEAL_GRACE);
                }
                guard.revealed_pos
            }
        };

        if let Some(window) = app.get_webview_window("main") {
            if let Some((rx, ry)) = target {
                self.start_slide_async(window.clone(), rx, ry, SLIDE_SHOW_DURATION_MS, true);
                if focus_window {
                    let _ = window.set_focus();
                }
                let suspended = {
                    let guard = self.state.0.lock().unwrap_or_else(|p| p.into_inner());
                    guard.frontend_hold || guard.programmatic_resize_depth > 0
                };
                self.emit_snapshot_if_changed(app, suspended);
            }
        }
        self.wake();
    }

    /// Synchronously restores a hidden window back to its normal on-screen position before
    /// minimize, hide-to-tray, or process exit so the OS never retains an off-screen location.
    pub fn restore_from_hidden_sync(&self, app: &AppHandle) {
        self.slide_seq.fetch_add(1, Ordering::SeqCst);
        let restore_pos = {
            let mut guard = self.state.0.lock().unwrap_or_else(|p| p.into_inner());
            let pos = if guard.phase == EdgeHidePhase::Hidden {
                guard.revealed_pos
            } else {
                None
            };
            if guard.phase == EdgeHidePhase::Hidden {
                guard.phase = EdgeHidePhase::Revealed;
            }
            guard.hover_enter_since = None;
            guard.leave_since = None;
            guard.click_armed_in_strip = false;
            pos
        };
        if let (Some((rx, ry)), Some(window)) = (restore_pos, app.get_webview_window("main")) {
            self.snap_window_pos_sync(&window, rx, ry);
            self.emit_snapshot_if_changed(app, false);
        }
    }

    /// Undocks the main window from any screen edge and nudges it slightly inward so it will
    /// remain pinned on-screen until dragged to an edge again.
    pub fn undock_window(&self, app: &AppHandle) {
        self.slide_seq.fetch_add(1, Ordering::SeqCst);
        let (prev_edge, prev_work, prev_revealed) = {
            let mut guard = self.state.0.lock().unwrap_or_else(|p| p.into_inner());
            let info = (guard.edge, guard.dock_work, guard.revealed_pos);
            guard.phase = EdgeHidePhase::Idle;
            guard.edge = None;
            guard.dock_work = None;
            guard.hover_enter_since = None;
            guard.leave_since = None;
            guard.reveal_grace_until = None;
            guard.click_armed_in_strip = false;
            guard.pending_drag_eval = false;
            info
        };

        if let Some(window) = app.get_webview_window("main") {
            let scale = window.scale_factor().unwrap_or(1.0).max(0.5);
            let nudge = (28.0 * scale).round() as i32;
            if let Some(win_rect) = get_window_rect_physical(&window) {
                let (base_x, base_y) = prev_revealed.unwrap_or((win_rect.left, win_rect.top));
                let (mut nx, mut ny) = match prev_edge {
                    Some(DockEdge::Left) => (base_x + nudge, base_y),
                    Some(DockEdge::Right) => (base_x - nudge, base_y),
                    Some(DockEdge::Top) => (base_x, base_y + nudge),
                    None => (base_x, base_y),
                };
                if let Some(work) = prev_work {
                    let max_x = (work.right - win_rect.width()).max(work.left);
                    let max_y = (work.bottom - win_rect.height()).max(work.top);
                    nx = nx.clamp(work.left, max_x);
                    ny = ny.clamp(work.top, max_y);
                }
                self.start_slide_async(window.clone(), nx, ny, SLIDE_SHOW_DURATION_MS, true);
            }
            self.apply_dock_topmost(&window, false);
            let _ = window.show();
            let _ = window.unminimize();
            let _ = window.set_focus();
        }
        self.emit_snapshot_if_changed(app, false);
        self.wake();
    }

    fn snap_window_pos_sync(&self, window: &WebviewWindow, x: i32, y: i32) {
        self.animating.store(true, Ordering::SeqCst);
        {
            let mut guard = self.state.0.lock().unwrap_or_else(|p| p.into_inner());
            guard.ignore_moved_until = Some(Instant::now() + POST_ANIMATION_MOVE_IGNORE);
        }
        set_window_pos_only_sync(window, x, y);
        {
            let mut guard = self.state.0.lock().unwrap_or_else(|p| p.into_inner());
            guard.ignore_moved_until = Some(Instant::now() + POST_ANIMATION_MOVE_IGNORE);
        }
        self.animating.store(false, Ordering::SeqCst);
    }

    fn start_slide_async(
        &self,
        window: WebviewWindow,
        target_x: i32,
        target_y: i32,
        duration_ms: u64,
        ease_out: bool,
    ) {
        let my_seq = self.slide_seq.fetch_add(1, Ordering::SeqCst) + 1;
        let animating = Arc::clone(&self.animating);
        let slide_seq = Arc::clone(&self.slide_seq);
        let state = Arc::clone(&self.state);
        animating.store(true, Ordering::SeqCst);

        let spawned = thread::Builder::new()
            .name("boomflow-edge-slide".into())
            .spawn(move || {
                let Some(start_rect) = get_window_rect_physical(&window) else {
                    if slide_seq.load(Ordering::SeqCst) == my_seq {
                        animating.store(false, Ordering::SeqCst);
                    }
                    return;
                };
                let start_x = start_rect.left;
                let start_y = start_rect.top;
                if start_x == target_x && start_y == target_y {
                    if slide_seq.load(Ordering::SeqCst) == my_seq {
                        animating.store(false, Ordering::SeqCst);
                    }
                    return;
                }

                let total = Duration::from_millis(duration_ms.max(1));
                let started = Instant::now();
                let mut last_applied = (start_x, start_y);

                loop {
                    if slide_seq.load(Ordering::SeqCst) != my_seq {
                        break;
                    }
                    let step_started = Instant::now();
                    let t = (started.elapsed().as_secs_f64() / total.as_secs_f64()).min(1.0);
                    let eased = if ease_out {
                        1.0 - (1.0 - t).powi(3)
                    } else if t < 0.5 {
                        4.0 * t * t * t
                    } else {
                        1.0 - (-2.0 * t + 2.0).powi(3) / 2.0
                    };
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

                    if (cur_x, cur_y) != last_applied || t >= 1.0 {
                        set_window_pos_only_sync(&window, cur_x, cur_y);
                        last_applied = (cur_x, cur_y);
                    }
                    if t >= 1.0 {
                        flush_dwm();
                        break;
                    }
                    wait_next_vsync(step_started, MIN_SLIDE_STEP_INTERVAL);
                }

                if slide_seq.load(Ordering::SeqCst) == my_seq {
                    if let Ok(mut guard) = state.0.lock() {
                        guard.ignore_moved_until = Some(Instant::now() + POST_ANIMATION_MOVE_IGNORE);
                    }
                    animating.store(false, Ordering::SeqCst);
                }
            });
        if spawned.is_err() && self.slide_seq.load(Ordering::SeqCst) == my_seq {
            self.animating.store(false, Ordering::SeqCst);
        }
    }

    pub fn start_watcher(&self, app: &AppHandle) {
        let mut handle_guard = self
            .watcher_handle
            .lock()
            .unwrap_or_else(|p| p.into_inner());
        if handle_guard.is_some() {
            return;
        }
        let app_handle = app.clone();
        let state = Arc::clone(&self.state);
        let handle = thread::Builder::new()
            .name("boomflow-edge-hide".into())
            .spawn(move || {
                watcher_loop(app_handle, state);
            })
            .ok();
        *handle_guard = handle;
    }

    pub fn shutdown(&self, app: &AppHandle) {
        self.restore_from_hidden_sync(app);
        {
            let mut guard = self.state.0.lock().unwrap_or_else(|p| p.into_inner());
            guard.shutdown = true;
        }
        self.wake();
        let handle = self
            .watcher_handle
            .lock()
            .unwrap_or_else(|p| p.into_inner())
            .take();
        if let Some(h) = handle {
            let _ = h.join();
        }
    }
}

fn watcher_loop(app: AppHandle, state: Arc<(Mutex<InnerState>, Condvar)>) {
    loop {
        let (wait_dur, should_park) = {
            let guard = state.0.lock().unwrap_or_else(|p| p.into_inner());
            if guard.shutdown {
                return;
            }
            if guard.pending_drag_eval {
                (WATCH_TICK_DRAGGING, false)
            } else if guard.phase != EdgeHidePhase::Idle {
                (WATCH_TICK_ACTIVE, false)
            } else {
                (Duration::from_secs(60), true)
            }
        };

        if should_park {
            let guard = state.0.lock().unwrap_or_else(|p| p.into_inner());
            if guard.shutdown {
                return;
            }
            if !guard.pending_drag_eval && guard.phase == EdgeHidePhase::Idle {
                drop(state.1.wait(guard));
            }
            continue;
        }

        {
            let guard = state.0.lock().unwrap_or_else(|p| p.into_inner());
            if guard.shutdown {
                return;
            }
            drop(state.1.wait_timeout(guard, wait_dur));
        }

        if let Some(manager) = app.try_state::<EdgeHideManager>() {
            process_watcher_tick(&app, &manager);
        }
    }
}

fn process_watcher_tick(app: &AppHandle, manager: &EdgeHideManager) {
    if crate::lifecycle::is_exiting() {
        return;
    }
    let Some(window) = app.get_webview_window("main") else {
        return;
    };

    // If window is hidden to tray, minimized, maximized, or fullscreen, do not interfere.
    if !is_window_eligible_for_dock(&window) {
        return;
    }

    let Some(win_rect) = get_window_rect_physical(&window) else {
        return;
    };
    let scale = window.scale_factor().unwrap_or(1.0).max(0.5);
    let logical_w = (win_rect.width() as f64) / scale;
    let monitors = enumerate_monitors_physical();
    let Some(mon_idx) = find_monitor_for_rect(&monitors, win_rect) else {
        return;
    };
    let work = monitors[mon_idx].work;
    let any_btn_down = is_any_mouse_button_down();
    let left_btn_down = is_left_mouse_button_down();

    // 1. Evaluate pending user drag/move completion
    let drag_eval_due = {
        let guard = manager.state.0.lock().unwrap_or_else(|p| p.into_inner());
        if guard.shutdown || guard.programmatic_resize_depth > 0 {
            return;
        }
        guard.pending_drag_eval
            && !left_btn_down
            && guard
                .last_user_move_at
                .map(|t| t.elapsed() >= DRAG_SETTLE_DELAY)
                .unwrap_or(true)
    };

    if drag_eval_due {
        enum DragOutcome {
            Dock {
                snap_xy: Option<(i32, i32)>,
            },
            Undock,
            NoChange,
        }

        let outcome = {
            let mut guard = manager.state.0.lock().unwrap_or_else(|p| p.into_inner());
            guard.pending_drag_eval = false;
            let compact_ok = !guard.config.only_compact || logical_w <= COMPACT_MAX_LOGICAL_WIDTH;
            if !guard.config.enabled || !compact_ok {
                if guard.phase != EdgeHidePhase::Idle {
                    guard.phase = EdgeHidePhase::Idle;
                    guard.edge = None;
                    guard.dock_work = None;
                    guard.hover_enter_since = None;
                    guard.leave_since = None;
                    guard.reveal_grace_until = None;
                    guard.click_armed_in_strip = false;
                    DragOutcome::Undock
                } else {
                    DragOutcome::NoChange
                }
            } else if let Some(edge) =
                detect_dock_edge(&monitors, mon_idx, win_rect, scale, &guard.config)
            {
                let peek = peek_px_for(&guard.config, scale);
                let (revealed_xy, _) = compute_dock_positions(work, win_rect, edge, peek);
                guard.phase = EdgeHidePhase::Revealed;
                guard.edge = Some(edge);
                guard.dock_work = Some(work);
                guard.revealed_pos = Some(revealed_xy);
                guard.hover_enter_since = None;
                guard.leave_since = None;
                guard.click_armed_in_strip = false;
                let snap_xy = if (win_rect.left, win_rect.top) != revealed_xy {
                    Some(revealed_xy)
                } else {
                    None
                };
                DragOutcome::Dock { snap_xy }
            } else if guard.phase != EdgeHidePhase::Idle {
                guard.phase = EdgeHidePhase::Idle;
                guard.edge = None;
                guard.dock_work = None;
                guard.revealed_pos = None;
                guard.hover_enter_since = None;
                guard.leave_since = None;
                guard.reveal_grace_until = None;
                guard.click_armed_in_strip = false;
                DragOutcome::Undock
            } else {
                DragOutcome::NoChange
            }
        };

        match outcome {
            DragOutcome::Dock { snap_xy } => {
                if let Some((rx, ry)) = snap_xy {
                    manager.start_slide_async(window.clone(), rx, ry, 95, true);
                }
                manager.apply_dock_topmost(&window, true);
                manager.emit_snapshot_if_changed(app, false);
            }
            DragOutcome::Undock => {
                manager.apply_dock_topmost(&window, false);
                manager.emit_snapshot_if_changed(app, false);
            }
            DragOutcome::NoChange => {}
        }
        return;
    }

    // 2. If user is currently dragging or a programmatic resize is running, wait.
    let (phase, edge_opt, cfg, frontend_hold, dock_work_opt) = {
        let guard = manager.state.0.lock().unwrap_or_else(|p| p.into_inner());
        if guard.shutdown
            || guard.programmatic_resize_depth > 0
            || guard.pending_drag_eval
        {
            return;
        }
        (
            guard.phase,
            guard.edge,
            guard.config.clone(),
            guard.frontend_hold,
            guard.dock_work,
        )
    };

    let Some(edge) = edge_opt else {
        return;
    };
    if phase == EdgeHidePhase::Idle {
        return;
    }

    // If user manually resized the docked window beyond compact width while `only_compact` is on,
    // suspend auto-hide without throwing away the docked state until they shrink back or drag away.
    let wide_suspended = cfg.only_compact && logical_w > COMPACT_MAX_LOGICAL_WIDTH;
    let native_modal_hold = is_native_modal_active(&window);
    let suspended = frontend_hold || wide_suspended || native_modal_hold;
    manager.emit_snapshot_if_changed(app, suspended);

    let Some(cursor) = get_cursor_pos_physical() else {
        return;
    };
    let active_work = dock_work_opt.unwrap_or(work);
    let peek = peek_px_for(&cfg, scale);

    match phase {
        EdgeHidePhase::Revealed => {
            if suspended || any_btn_down {
                let mut guard = manager.state.0.lock().unwrap_or_else(|p| p.into_inner());
                guard.leave_since = None;
                return;
            }
            let in_window = is_cursor_in_revealed_zone(cursor, win_rect, edge, scale);
            if in_window {
                let mut guard = manager.state.0.lock().unwrap_or_else(|p| p.into_inner());
                guard.leave_since = None;
                guard.reveal_grace_until = None;
                // Keep revealed_pos fresh in case user resized height/width while docked.
                let (revealed_xy, _) = compute_dock_positions(active_work, win_rect, edge, peek);
                guard.revealed_pos = Some(revealed_xy);
                return;
            }

            let should_hide = {
                let mut guard = manager.state.0.lock().unwrap_or_else(|p| p.into_inner());
                if let Some(grace) = guard.reveal_grace_until {
                    if Instant::now() < grace {
                        return;
                    }
                    guard.reveal_grace_until = None;
                }
                let since = *guard.leave_since.get_or_insert_with(Instant::now);
                if since.elapsed() >= Duration::from_millis(cfg.hide_delay_ms as u64) {
                    let (revealed_xy, hidden_xy) =
                        compute_dock_positions(active_work, win_rect, edge, peek);
                    guard.revealed_pos = Some(revealed_xy);
                    guard.dock_work = Some(active_work);
                    guard.phase = EdgeHidePhase::Hidden;
                    guard.leave_since = None;
                    guard.hover_enter_since = None;
                    guard.click_armed_in_strip = false;
                    Some(hidden_xy)
                } else {
                    None
                }
            };

            if let Some((hx, hy)) = should_hide {
                manager.start_slide_async(window.clone(), hx, hy, SLIDE_HIDE_DURATION_MS, false);
                manager.emit_snapshot_if_changed(app, false);
            }
        }
        EdgeHidePhase::Hidden => {
            if suspended {
                manager.reveal_if_hidden(app, false, false);
                return;
            }

            let in_strip =
                is_cursor_in_hidden_trigger(cursor, active_work, win_rect, edge, peek, scale);
            let in_gliding_window = manager.animating.load(Ordering::SeqCst)
                && cursor.0 >= win_rect.left
                && cursor.0 <= win_rect.right
                && cursor.1 >= win_rect.top
                && cursor.1 <= win_rect.bottom;

            match cfg.trigger {
                RevealTrigger::Hover => {
                    // Instant reversal if the user moves back onto the window mid-hide glide.
                    if in_gliding_window && !any_btn_down {
                        manager.reveal_if_hidden(app, false, false);
                        return;
                    }
                    // Never auto-reveal while mouse buttons are held (prevents Allegro drag-select
                    // or pan gestures near the monitor edge from summoning BoomFlow).
                    if !in_strip || any_btn_down {
                        let mut guard = manager.state.0.lock().unwrap_or_else(|p| p.into_inner());
                        guard.hover_enter_since = None;
                        return;
                    }
                    let ready = {
                        let mut guard = manager.state.0.lock().unwrap_or_else(|p| p.into_inner());
                        let since = *guard.hover_enter_since.get_or_insert_with(Instant::now);
                        since.elapsed() >= HOVER_REVEAL_DEBOUNCE
                    };
                    if ready {
                        manager.reveal_if_hidden(app, false, false);
                    }
                }
                RevealTrigger::Click => {
                    let mut trigger_reveal = false;
                    {
                        let mut guard = manager.state.0.lock().unwrap_or_else(|p| p.into_inner());
                        if in_strip && left_btn_down {
                            guard.click_armed_in_strip = true;
                        } else if guard.click_armed_in_strip && !left_btn_down {
                            guard.click_armed_in_strip = false;
                            if in_strip {
                                trigger_reveal = true;
                            }
                        } else if !in_strip {
                            guard.click_armed_in_strip = false;
                        }
                    }
                    if trigger_reveal {
                        manager.reveal_if_hidden(app, true, true);
                    }
                }
            }
        }
        EdgeHidePhase::Idle => {}
    }
}

// ── Public module entrypoints ──────────────────────────────────────────────────────────────────

pub struct EdgeHideModule;

impl RuntimeModule for EdgeHideModule {
    fn name(&self) -> &'static str {
        "edge-hide"
    }

    fn on_setup(&self, app: &AppHandle) -> Result<(), String> {
        let settings = crate::settings::read_settings(app);
        if let Some(manager) = app.try_state::<EdgeHideManager>() {
            if let Some(window) = app.get_webview_window("main") {
                manager.sync_initial_window_state(&window, &settings);
            }
            manager.start_watcher(app);
        }
        Ok(())
    }

    fn on_shutdown(&self, app: &AppHandle) {
        if let Some(manager) = app.try_state::<EdgeHideManager>() {
            manager.shutdown(app);
        }
    }
}

pub struct ProgrammaticResizeGuard {
    app: AppHandle,
}

impl ProgrammaticResizeGuard {
    pub fn enter(app: AppHandle) -> Self {
        if let Some(manager) = app.try_state::<EdgeHideManager>() {
            manager.begin_programmatic_resize(&app);
        }
        Self { app }
    }
}

impl Drop for ProgrammaticResizeGuard {
    fn drop(&mut self) {
        if let Some(manager) = self.app.try_state::<EdgeHideManager>() {
            manager.end_programmatic_resize(&self.app);
        }
    }
}

pub fn apply_settings(app: &AppHandle, settings: &SettingsState) {
    if let Some(manager) = app.try_state::<EdgeHideManager>() {
        manager.apply_settings(app, settings);
    }
}

pub fn handle_window_moved(window: &Window) {
    if let Some(manager) = window.app_handle().try_state::<EdgeHideManager>() {
        manager.on_window_moved(window);
    }
}

pub fn handle_window_focused(window: &Window, focused: bool) {
    if let Some(manager) = window.app_handle().try_state::<EdgeHideManager>() {
        manager.on_window_focused(window, focused);
    }
}

pub fn reveal_and_focus_if_hidden(app: &AppHandle) {
    if let Some(manager) = app.try_state::<EdgeHideManager>() {
        manager.reveal_if_hidden(app, true, true);
    }
}

pub fn restore_from_hidden_sync(app: &AppHandle) {
    if let Some(manager) = app.try_state::<EdgeHideManager>() {
        manager.restore_from_hidden_sync(app);
    }
}

pub fn undock_window(app: &AppHandle) {
    if let Some(manager) = app.try_state::<EdgeHideManager>() {
        manager.undock_window(app);
    }
}

pub fn get_user_always_on_top(window: &Window) -> Option<bool> {
    window
        .app_handle()
        .try_state::<EdgeHideManager>()
        .and_then(|m| m.get_user_always_on_top(window))
}

pub fn set_user_always_on_top(window: &Window, value: bool) -> Result<bool, String> {
    if let Some(manager) = window.app_handle().try_state::<EdgeHideManager>() {
        manager.set_user_always_on_top(window, value)
    } else {
        window
            .set_always_on_top(value)
            .map_err(|err| err.to_string())?;
        Ok(value)
    }
}

pub fn get_state_snapshot(app: &AppHandle) -> EdgeHideStateSnapshot {
    app.try_state::<EdgeHideManager>()
        .map(|m| m.snapshot())
        .unwrap_or_default()
}

pub fn set_frontend_hold(app: &AppHandle, held: bool) {
    if let Some(manager) = app.try_state::<EdgeHideManager>() {
        manager.set_frontend_hold(app, held);
    }
}

// ── Win32 Platform Helpers ─────────────────────────────────────────────────────────────────────

#[cfg(windows)]
mod win32 {
    use std::ffi::c_void;
    use std::time::{Duration, Instant};

    use tauri::WebviewWindow;

    use super::{MonitorBounds, Rect};

    #[repr(C)]
    #[derive(Clone, Copy, Default)]
    struct WinPoint {
        x: i32,
        y: i32,
    }

    #[repr(C)]
    #[derive(Clone, Copy, Default)]
    struct WinRect {
        left: i32,
        top: i32,
        right: i32,
        bottom: i32,
    }

    #[repr(C)]
    struct MonitorInfo {
        cb_size: u32,
        rc_monitor: WinRect,
        rc_work: WinRect,
        dw_flags: u32,
    }

    const VK_LBUTTON: i32 = 0x01;
    const VK_RBUTTON: i32 = 0x02;
    const VK_MBUTTON: i32 = 0x04;
    const SWP_NOSIZE: u32 = 0x0001;
    const SWP_NOZORDER: u32 = 0x0004;
    const SWP_NOACTIVATE: u32 = 0x0010;
    const SWP_NOOWNERZORDER: u32 = 0x0200;

    type MonitorEnumProc = unsafe extern "system" fn(
        hmonitor: *mut c_void,
        hdc: *mut c_void,
        lprc_monitor: *mut WinRect,
        lparam: isize,
    ) -> i32;

    extern "system" {
        fn GetCursorPos(lp_point: *mut WinPoint) -> i32;
        fn GetAsyncKeyState(v_key: i32) -> i16;
        fn GetWindowRect(hwnd: *mut c_void, lp_rect: *mut WinRect) -> i32;
        fn IsWindow(hwnd: *mut c_void) -> i32;
        fn IsWindowVisible(hwnd: *mut c_void) -> i32;
        fn IsWindowEnabled(hwnd: *mut c_void) -> i32;
        fn IsIconic(hwnd: *mut c_void) -> i32;
        fn IsZoomed(hwnd: *mut c_void) -> i32;
        fn GetForegroundWindow() -> *mut c_void;
        fn GetWindowThreadProcessId(hwnd: *mut c_void, lpdw_process_id: *mut u32) -> u32;
        fn EnumDisplayMonitors(
            hdc: *mut c_void,
            lprc_clip: *const WinRect,
            lpfn_enum: MonitorEnumProc,
            dw_data: isize,
        ) -> i32;
        fn GetMonitorInfoW(hmonitor: *mut c_void, lpmi: *mut MonitorInfo) -> i32;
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
        fn DwmFlush() -> i32;
    }

    unsafe extern "system" fn enum_monitor_cb(
        hmonitor: *mut c_void,
        _hdc: *mut c_void,
        _lprc_monitor: *mut WinRect,
        lparam: isize,
    ) -> i32 {
        let out = &mut *(lparam as *mut Vec<MonitorBounds>);
        let mut info = MonitorInfo {
            cb_size: std::mem::size_of::<MonitorInfo>() as u32,
            rc_monitor: WinRect::default(),
            rc_work: WinRect::default(),
            dw_flags: 0,
        };
        if GetMonitorInfoW(hmonitor, &mut info) != 0 {
            out.push(MonitorBounds {
                full: Rect {
                    left: info.rc_monitor.left,
                    top: info.rc_monitor.top,
                    right: info.rc_monitor.right,
                    bottom: info.rc_monitor.bottom,
                },
                work: Rect {
                    left: info.rc_work.left,
                    top: info.rc_work.top,
                    right: info.rc_work.right,
                    bottom: info.rc_work.bottom,
                },
            });
        }
        1
    }

    pub fn enumerate_monitors_physical() -> Vec<MonitorBounds> {
        let mut out = Vec::with_capacity(4);
        unsafe {
            let _ = EnumDisplayMonitors(
                std::ptr::null_mut(),
                std::ptr::null(),
                enum_monitor_cb,
                (&mut out as *mut Vec<MonitorBounds>) as isize,
            );
        }
        out
    }

    pub fn get_cursor_pos_physical() -> Option<(i32, i32)> {
        let mut pt = WinPoint::default();
        if unsafe { GetCursorPos(&mut pt) } != 0 {
            Some((pt.x, pt.y))
        } else {
            None
        }
    }

    pub fn is_left_mouse_button_down() -> bool {
        unsafe { (GetAsyncKeyState(VK_LBUTTON) as u16 & 0x8000) != 0 }
    }

    pub fn is_any_mouse_button_down() -> bool {
        unsafe {
            (GetAsyncKeyState(VK_LBUTTON) as u16 & 0x8000) != 0
                || (GetAsyncKeyState(VK_RBUTTON) as u16 & 0x8000) != 0
                || (GetAsyncKeyState(VK_MBUTTON) as u16 & 0x8000) != 0
        }
    }

    pub fn get_window_rect_physical(window: &WebviewWindow) -> Option<Rect> {
        let hwnd = window.hwnd().ok()?;
        let raw = hwnd.0 as *mut c_void;
        let mut r = WinRect::default();
        unsafe {
            if IsWindow(raw) == 0 || GetWindowRect(raw, &mut r) == 0 {
                return None;
            }
        }
        Some(Rect {
            left: r.left,
            top: r.top,
            right: r.right,
            bottom: r.bottom,
        })
    }

    pub fn is_window_eligible_for_dock(window: &WebviewWindow) -> bool {
        if window.is_fullscreen().unwrap_or(false) {
            return false;
        }
        let Ok(hwnd) = window.hwnd() else {
            return false;
        };
        let raw = hwnd.0 as *mut c_void;
        unsafe {
            IsWindow(raw) != 0
                && IsWindowVisible(raw) != 0
                && IsIconic(raw) == 0
                && IsZoomed(raw) == 0
        }
    }

    /// Detects native Win32 modal dialogs (e.g. `tauri-plugin-dialog` file/folder picker) or
    /// owned popup windows belonging to the BoomFlow process.
    pub fn is_native_modal_active(window: &WebviewWindow) -> bool {
        let Ok(hwnd) = window.hwnd() else {
            return false;
        };
        let raw = hwnd.0 as *mut c_void;
        unsafe {
            if IsWindowEnabled(raw) == 0 {
                return true;
            }
            let fg = GetForegroundWindow();
            if fg.is_null() || fg == raw {
                return false;
            }
            let mut fg_pid: u32 = 0;
            let _ = GetWindowThreadProcessId(fg, &mut fg_pid);
            if fg_pid != std::process::id() {
                return false;
            }
            // Ignore BoomFlow's secondary hover-card window (non-activating) if somehow focused.
            true
        }
    }

    pub fn set_window_pos_only_sync(window: &WebviewWindow, x: i32, y: i32) {
        let (tx, rx) = std::sync::mpsc::sync_channel::<()>(1);
        let win = window.clone();
        if window
            .run_on_main_thread(move || {
                if let Ok(hwnd) = win.hwnd() {
                    let ok = unsafe {
                        SetWindowPos(
                            hwnd.0 as *mut c_void,
                            std::ptr::null_mut(),
                            x,
                            y,
                            0,
                            0,
                            SWP_NOSIZE | SWP_NOZORDER | SWP_NOACTIVATE | SWP_NOOWNERZORDER,
                        )
                    };
                    if ok != 0 {
                        let _ = tx.send(());
                        return;
                    }
                }
                let _ = win.set_position(tauri::Position::Physical(
                    tauri::PhysicalPosition::new(x, y),
                ));
                let _ = tx.send(());
            })
            .is_ok()
        {
            let _ = rx.recv_timeout(Duration::from_millis(250));
        }
    }

    pub fn wait_next_vsync(step_started: Instant, min_interval: Duration) {
        loop {
            let before = Instant::now();
            let hr = unsafe { DwmFlush() };
            if hr != 0 || before.elapsed() < Duration::from_millis(1) {
                let remaining = min_interval.saturating_sub(step_started.elapsed());
                std::thread::sleep(remaining.max(Duration::from_millis(8)));
                return;
            }
            if step_started.elapsed() >= min_interval {
                return;
            }
        }
    }

    pub fn flush_dwm() {
        unsafe {
            let _ = DwmFlush();
        }
    }
}

#[cfg(not(windows))]
mod win32 {
    use std::time::{Duration, Instant};

    use tauri::WebviewWindow;

    use super::{MonitorBounds, Rect};

    pub fn enumerate_monitors_physical() -> Vec<MonitorBounds> {
        Vec::new()
    }

    pub fn get_cursor_pos_physical() -> Option<(i32, i32)> {
        None
    }

    pub fn is_left_mouse_button_down() -> bool {
        false
    }

    pub fn is_any_mouse_button_down() -> bool {
        false
    }

    pub fn get_window_rect_physical(_window: &WebviewWindow) -> Option<Rect> {
        None
    }

    pub fn is_window_eligible_for_dock(_window: &WebviewWindow) -> bool {
        false
    }

    pub fn is_native_modal_active(_window: &WebviewWindow) -> bool {
        false
    }

    pub fn set_window_pos_only_sync(window: &WebviewWindow, x: i32, y: i32) {
        let _ = window.set_position(tauri::Position::Physical(
            tauri::PhysicalPosition::new(x, y),
        ));
    }

    pub fn wait_next_vsync(step_started: Instant, min_interval: Duration) {
        let remaining = min_interval.saturating_sub(step_started.elapsed());
        std::thread::sleep(remaining.max(Duration::from_millis(12)));
    }

    pub fn flush_dwm() {}
}

use win32::{
    enumerate_monitors_physical, flush_dwm, get_cursor_pos_physical, get_window_rect_physical,
    is_any_mouse_button_down, is_left_mouse_button_down, is_native_modal_active,
    is_window_eligible_for_dock, set_window_pos_only_sync, wait_next_vsync,
};

#[cfg(test)]
mod tests {
    use super::*;

    fn mon(left: i32, top: i32, right: i32, bottom: i32, taskbar_bottom: i32) -> MonitorBounds {
        MonitorBounds {
            full: Rect {
                left,
                top,
                right,
                bottom,
            },
            work: Rect {
                left,
                top,
                right,
                bottom: bottom - taskbar_bottom,
            },
        }
    }

    #[test]
    fn single_monitor_detects_all_three_edges_and_prefers_horizontal_over_top() {
        let monitors = vec![mon(0, 0, 1920, 1080, 40)];
        let cfg = EdgeHideConfig::default();

        // Tall 400x1000 sidebar dragged to top-right corner must dock RIGHT, not TOP.
        let top_right_win = Rect {
            left: 1520,
            top: 0,
            right: 1920,
            bottom: 1000,
        };
        assert_eq!(
            detect_dock_edge(&monitors, 0, top_right_win, 1.0, &cfg),
            Some(DockEdge::Right)
        );

        // Tall sidebar dragged to top-left corner must dock LEFT, not TOP.
        let top_left_win = Rect {
            left: 4,
            top: 2,
            right: 404,
            bottom: 1002,
        };
        assert_eq!(
            detect_dock_edge(&monitors, 0, top_left_win, 1.0, &cfg),
            Some(DockEdge::Left)
        );

        // Centered horizontally at top edge (within 3px logical) must dock TOP.
        let top_center_win = Rect {
            left: 760,
            top: 2,
            right: 1160,
            bottom: 1002,
        };
        assert_eq!(
            detect_dock_edge(&monitors, 0, top_center_win, 1.0, &cfg),
            Some(DockEdge::Top)
        );

        // Tall sidebar dropped casually near top (y=12) in middle of screen must NOT dock TOP.
        let middle_near_top_win = Rect {
            left: 760,
            top: 12,
            right: 1160,
            bottom: 1012,
        };
        assert_eq!(
            detect_dock_edge(&monitors, 0, middle_near_top_win, 1.0, &cfg),
            None
        );
    }

    #[test]
    fn dual_horizontal_monitors_block_interior_seam_docking() {
        let monitors = vec![
            mon(0, 0, 1920, 1080, 40),
            mon(1920, 0, 3840, 1080, 40),
        ];
        let cfg = EdgeHideConfig::default();

        // Right edge of left monitor is an interior seam -> must NOT dock right.
        let left_mon_seam_win = Rect {
            left: 1520,
            top: 20,
            right: 1920,
            bottom: 1020,
        };
        assert!(!is_outer_edge(&monitors, 0, left_mon_seam_win, DockEdge::Right));
        assert_eq!(
            detect_dock_edge(&monitors, 0, left_mon_seam_win, 1.0, &cfg),
            None
        );

        // Left edge of right monitor is an interior seam -> must NOT dock left.
        let right_mon_seam_win = Rect {
            left: 1920,
            top: 20,
            right: 2320,
            bottom: 1020,
        };
        assert!(!is_outer_edge(&monitors, 1, right_mon_seam_win, DockEdge::Left));
        assert_eq!(
            detect_dock_edge(&monitors, 1, right_mon_seam_win, 1.0, &cfg),
            None
        );

        // Outer left of left monitor and outer right of right monitor MUST dock.
        let outer_left_win = Rect {
            left: 0,
            top: 20,
            right: 400,
            bottom: 1020,
        };
        assert_eq!(
            detect_dock_edge(&monitors, 0, outer_left_win, 1.0, &cfg),
            Some(DockEdge::Left)
        );
        let outer_right_win = Rect {
            left: 3440,
            top: 20,
            right: 3840,
            bottom: 1020,
        };
        assert_eq!(
            detect_dock_edge(&monitors, 1, outer_right_win, 1.0, &cfg),
            Some(DockEdge::Right)
        );

        // Top edge on both monitors is outer -> MUST dock top.
        let right_mon_top_win = Rect {
            left: 2600,
            top: 0,
            right: 3000,
            bottom: 1000,
        };
        assert_eq!(
            detect_dock_edge(&monitors, 1, right_mon_top_win, 1.0, &cfg),
            Some(DockEdge::Top)
        );
    }

    #[test]
    fn dual_vertical_monitors_block_top_seam_on_lower_monitor() {
        let monitors = vec![
            mon(0, -1080, 1920, 0, 0),
            mon(0, 0, 1920, 1080, 40),
        ];
        let cfg = EdgeHideConfig::default();

        let lower_top_win = Rect {
            left: 760,
            top: 0,
            right: 1160,
            bottom: 1000,
        };
        assert!(!is_outer_edge(&monitors, 1, lower_top_win, DockEdge::Top));
        assert_eq!(
            detect_dock_edge(&monitors, 1, lower_top_win, 1.0, &cfg),
            None
        );

        // Upper monitor top edge is still outer -> docks Top.
        let upper_top_win = Rect {
            left: 760,
            top: -1080,
            right: 1160,
            bottom: -80,
        };
        assert_eq!(
            detect_dock_edge(&monitors, 0, upper_top_win, 1.0, &cfg),
            Some(DockEdge::Top)
        );
    }

    #[test]
    fn dock_positions_and_hidden_trigger_bounds_match_exact_edges() {
        let work = Rect {
            left: 0,
            top: 0,
            right: 1920,
            bottom: 1040,
        };
        let win = Rect {
            left: 1520,
            top: 20,
            right: 1920,
            bottom: 1020,
        };
        let (rev, hid) = compute_dock_positions(work, win, DockEdge::Right, 6);
        assert_eq!(rev, (1520, 20));
        assert_eq!(hid, (1914, 20));

        // Rightmost physical cursor pixel x=1919 triggers reveal.
        let hidden_rect = Rect {
            left: hid.0,
            top: hid.1,
            right: hid.0 + 400,
            bottom: hid.1 + 1000,
        };
        assert!(is_cursor_in_hidden_trigger(
            (1919, 500),
            work,
            hidden_rect,
            DockEdge::Right,
            6,
            1.0
        ));
        assert!(!is_cursor_in_hidden_trigger(
            (1900, 500),
            work,
            hidden_rect,
            DockEdge::Right,
            6,
            1.0
        ));

        // Left edge positions & trigger
        let (lrev, lhid) = compute_dock_positions(work, win, DockEdge::Left, 6);
        assert_eq!(lrev, (0, 20));
        assert_eq!(lhid, (-394, 20));
        let lhid_rect = Rect {
            left: lhid.0,
            top: lhid.1,
            right: lhid.0 + 400,
            bottom: lhid.1 + 1000,
        };
        assert!(is_cursor_in_hidden_trigger(
            (0, 500),
            work,
            lhid_rect,
            DockEdge::Left,
            6,
            1.0
        ));

        // Top edge positions & trigger
        let top_win = Rect {
            left: 700,
            top: 0,
            right: 1100,
            bottom: 900,
        };
        let (trev, thid) = compute_dock_positions(work, top_win, DockEdge::Top, 6);
        assert_eq!(trev, (700, 0));
        assert_eq!(thid, (700, -894));
        let thid_rect = Rect {
            left: thid.0,
            top: thid.1,
            right: thid.0 + 400,
            bottom: thid.1 + 900,
        };
        assert!(is_cursor_in_hidden_trigger(
            (900, 0),
            work,
            thid_rect,
            DockEdge::Top,
            6,
            1.0
        ));
    }

    #[test]
    fn disabled_edges_and_disabled_master_switch_are_respected() {
        let monitors = vec![mon(0, 0, 1920, 1080, 40)];
        let win = Rect {
            left: 0,
            top: 20,
            right: 400,
            bottom: 1020,
        };
        let mut cfg = EdgeHideConfig::default();
        cfg.left = false;
        assert_eq!(detect_dock_edge(&monitors, 0, win, 1.0, &cfg), None);

        cfg.left = true;
        cfg.enabled = false;
        assert_eq!(detect_dock_edge(&monitors, 0, win, 1.0, &cfg), None);
    }
}
