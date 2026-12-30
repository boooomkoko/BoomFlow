//! BoomFlow Allegro Quick Layer & Visibility Engine + Persistent Window-Scoped Hotkey Hook.
//!
//! Bridges `Cadence/allegro/tools/layer_view.il` (and `quick_export.il` for one-click
//! artwork film setup), maintains a dedicated `SetWindowsHookExW(WH_KEYBOARD_LL)` keyboard
//! hook scoped to Allegro/BoomFlow foreground windows, and executes matched hotkey actions
//! directly against the live Allegro bridge on a serialized dispatcher thread — so hotkeys
//! remain instantaneous even when BoomFlow is on HomeView or minimized.

use std::{
    collections::{HashMap, HashSet},
    path::Path,
    sync::{
        atomic::{AtomicBool, Ordering},
        mpsc, LazyLock, Mutex,
    },
    thread::{self, JoinHandle},
    time::{Duration, Instant},
};

use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use tauri::{AppHandle, Emitter, Manager};

use crate::{
    bridge,
    error::{CommandError, CommandResult},
    runtime::RuntimeModule,
    util::parse_skill_json_ok,
};

pub const LAYER_VIEW_APPLIED_EVENT: &str = "allegro-layer:applied";
pub const LAYER_VIEW_STATUS_EVENT: &str = "allegro-layer:status";
const SKILL_TOOL_NAME: &str = "layer_view";
const QUICK_EXPORT_SKILL_TOOL: &str = "quick_export";

const MOD_CTRL: u8 = 0x01;
const MOD_ALT: u8 = 0x02;
const MOD_SHIFT: u8 = 0x04;
const TRIGGER_DEBOUNCE: Duration = Duration::from_millis(85);
const CMD_TYPING_TIMEOUT: Duration = Duration::from_secs(3);
const CMD_TYPING_FALLBACK_TIMEOUT: Duration = Duration::from_millis(1800);
const INTERACTIVE_FUNCKEY_GRACE: Duration = Duration::from_millis(450);

// =============================================================================
// Public DTOs (1:1 TypeScript contracts exported via ts-rs)
// =============================================================================

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[cfg_attr(feature = "ts-export", derive(ts_rs::TS))]
#[serde(rename_all = "camelCase")]
pub struct LayerViewConductiveLayer {
    pub index: u32,
    pub name: String,
    pub is_plane: bool,
    pub is_negative: bool,
    pub color_hex: String,
    pub drc_color_hex: String,
    pub etch: bool,
    pub pin: bool,
    pub via: bool,
    pub drc: bool,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[cfg_attr(feature = "ts-export", derive(ts_rs::TS))]
#[serde(rename_all = "camelCase")]
pub struct LayerViewArtworkFilm {
    pub name: String,
    pub is_negative: bool,
    pub layer_count: u32,
    #[serde(default)]
    pub layers: Vec<String>,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[cfg_attr(feature = "ts-export", derive(ts_rs::TS))]
#[serde(rename_all = "camelCase")]
pub struct LayerViewProcessRow {
    pub top: bool,
    pub bottom: bool,
    pub color_hex: String,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[cfg_attr(feature = "ts-export", derive(ts_rs::TS))]
#[serde(rename_all = "camelCase")]
pub struct LayerViewProcessMatrix {
    pub silk: LayerViewProcessRow,
    pub soldermask: LayerViewProcessRow,
    pub pastemask: LayerViewProcessRow,
    pub assembly: LayerViewProcessRow,
    pub place_bound: LayerViewProcessRow,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[cfg_attr(feature = "ts-export", derive(ts_rs::TS))]
#[serde(rename_all = "camelCase")]
pub struct LayerViewOverlays {
    pub silk: bool,
    pub mask: bool,
    pub place: bool,
    pub keepout: bool,
    pub drc: bool,
    pub outline: bool,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[cfg_attr(feature = "ts-export", derive(ts_rs::TS))]
#[serde(rename_all = "camelCase")]
pub struct LayerViewSubclassItem {
    pub path: String,
    pub visible: bool,
    pub color_hex: String,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[cfg_attr(feature = "ts-export", derive(ts_rs::TS))]
#[serde(rename_all = "camelCase")]
pub struct LayerViewContext {
    pub design_name: String,
    pub design_path: String,
    pub design_units: String,
    pub layer_count: u32,
    pub active_layer: String,
    pub active_etch: String,
    pub shadow_mode: bool,
    pub undo_depth: u32,
    pub redo_depth: u32,
    pub current_layer_index: i32,
    pub current_film_name: String,
    pub last_action_label: String,
    #[serde(default)]
    pub layers: Vec<LayerViewConductiveLayer>,
    #[serde(default)]
    pub films: Vec<LayerViewArtworkFilm>,
    pub process_matrix: LayerViewProcessMatrix,
    pub overlays: LayerViewOverlays,
    #[serde(default)]
    pub subclasses: Vec<LayerViewSubclassItem>,
}

#[derive(Debug, Clone, Deserialize)]
#[cfg_attr(feature = "ts-export", derive(ts_rs::TS))]
#[serde(rename_all = "camelCase")]
pub struct LayerViewToggleLayersPayload {
    pub layers: Vec<String>,
    #[serde(default = "default_toggle_mode")]
    pub mode: String,
    #[serde(default)]
    pub label: String,
}

fn default_toggle_mode() -> String {
    "toggle".to_string()
}

#[derive(Debug, Clone, Deserialize)]
#[cfg_attr(feature = "ts-export", derive(ts_rs::TS))]
#[serde(rename_all = "camelCase")]
pub struct LayerViewApplyFilmPayload {
    pub film_name: String,
    #[serde(default)]
    pub overlay: bool,
}

#[derive(Debug, Clone, Deserialize)]
#[cfg_attr(feature = "ts-export", derive(ts_rs::TS))]
#[serde(rename_all = "camelCase")]
pub struct LayerViewActionPayload {
    pub action: String,
    #[serde(default)]
    pub include_ref_plane: bool,
    #[serde(default)]
    pub sync_active_layer: bool,
    #[serde(default)]
    pub signal_only: bool,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[cfg_attr(feature = "ts-export", derive(ts_rs::TS))]
#[serde(rename_all = "camelCase")]
pub struct LayerViewSnapshotData {
    #[serde(default)]
    pub layer_indices: Vec<u32>,
    #[serde(default)]
    pub extra_layers: Vec<String>,
}

#[derive(Debug, Clone, Deserialize)]
#[cfg_attr(feature = "ts-export", derive(ts_rs::TS))]
#[serde(rename_all = "camelCase")]
pub struct LayerViewApplySnapshotPayload {
    #[serde(default)]
    pub layer_indices: Vec<u32>,
    #[serde(default)]
    pub extra_layers: Vec<String>,
    #[serde(default)]
    pub sync_active_layer: bool,
    #[serde(default)]
    pub label: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[cfg_attr(feature = "ts-export", derive(ts_rs::TS))]
#[serde(rename_all = "camelCase")]
pub struct LayerViewQuickArtworkResult {
    pub film_count: u32,
    pub films: Vec<String>,
    pub context: LayerViewContext,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[cfg_attr(feature = "ts-export", derive(ts_rs::TS))]
#[serde(rename_all = "camelCase")]
pub struct LayerViewHotkeyBindingInput {
    pub action: String,
    pub shortcut: String,
}

#[derive(Debug, Clone, Deserialize)]
#[cfg_attr(feature = "ts-export", derive(ts_rs::TS))]
#[serde(rename_all = "camelCase")]
pub struct LayerViewHotkeyConfigPayload {
    #[serde(default)]
    pub enabled: bool,
    #[serde(default = "default_true")]
    pub only_allegro_or_boomflow: bool,
    #[serde(default)]
    pub include_ref_plane: bool,
    #[serde(default)]
    pub sync_active_layer: bool,
    #[serde(default)]
    pub signal_only: bool,
    #[serde(default = "default_true")]
    pub numpad_plus_ten: bool,
    #[serde(default = "default_true")]
    pub respect_allegro_env: bool,
    #[serde(default)]
    pub paused: bool,
    #[serde(default)]
    pub bindings: Vec<LayerViewHotkeyBindingInput>,
}

fn default_true() -> bool {
    true
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "ts-export", derive(ts_rs::TS))]
#[serde(rename_all = "camelCase")]
pub struct LayerViewEnvConflict {
    pub action: String,
    pub shortcut: String,
    pub allegro_key: String,
    pub allegro_kind: String,
    pub allegro_cmd: String,
}

#[derive(Debug, Clone, Serialize)]
#[cfg_attr(feature = "ts-export", derive(ts_rs::TS))]
#[serde(rename_all = "camelCase")]
pub struct LayerViewHotkeyStatus {
    pub active: bool,
    pub supported: bool,
    pub only_allegro_or_boomflow: bool,
    pub bound_count: usize,
    pub warning: Option<String>,
    #[serde(default)]
    pub env_conflicts: Vec<LayerViewEnvConflict>,
}

#[derive(Debug, Clone, Serialize)]
#[cfg_attr(feature = "ts-export", derive(ts_rs::TS))]
#[serde(rename_all = "camelCase")]
pub struct LayerViewHotkeyAppliedEvent {
    pub action: String,
    pub shortcut: String,
    pub source: String,
    pub context: Option<LayerViewContext>,
    pub error: Option<String>,
}

// =============================================================================
// Core Allegro Bridge Calls
// =============================================================================

fn decode_context(result: &crate::models::BridgeCommandResult) -> CommandResult<LayerViewContext> {
    let val = parse_skill_json_ok(
        result,
        "LAYER_VIEW_CONTEXT_INVALID",
        "Failed to parse Layer View context from Allegro.",
        "LAYER_VIEW_CONTEXT_FAILED",
        "Failed to read board layers in Allegro.",
    )?;
    let ctx: LayerViewContext = serde_json::from_value(val).map_err(|err| {
        CommandError::new(
            "LAYER_VIEW_CONTEXT_DECODE_FAILED",
            "Failed to decode Layer View board context.",
            err.to_string(),
        )
    })?;
    if ctx.layer_count > 0 {
        if let Ok(mut cfg) = LAYER_HOOK_CONFIG.lock() {
            cfg.board_layer_count = ctx.layer_count;
        }
    }
    Ok(ctx)
}

pub fn get_context_inner(app: &AppHandle) -> CommandResult<LayerViewContext> {
    let result = bridge::execute_allegro_command(
        app,
        "boomflow_LV_GetContext",
        vec![],
        Some(SKILL_TOOL_NAME),
        false,
        15_000,
    )?;
    decode_context(&result)
}

pub fn execute_action_inner(
    app: &AppHandle,
    action: &str,
    include_ref_plane: bool,
    sync_active_layer: bool,
    signal_only: bool,
) -> CommandResult<LayerViewContext> {
    let result = bridge::execute_allegro_command(
        app,
        "boomflow_LV_ExecuteAction",
        vec![
            Value::String(action.to_string()),
            Value::Bool(include_ref_plane),
            Value::Bool(sync_active_layer),
            Value::Bool(signal_only),
        ],
        Some(SKILL_TOOL_NAME),
        false,
        15_000,
    )?;
    decode_context(&result)
}

#[tauri::command]
pub async fn layer_view_get_context(app: AppHandle) -> CommandResult<LayerViewContext> {
    tauri::async_runtime::spawn_blocking(move || get_context_inner(&app))
        .await
        .map_err(|e| CommandError::new("LAYER_VIEW_JOIN_ERR", "Task join failed.", e.to_string()))?
}

#[tauri::command]
pub async fn layer_view_toggle_layers(
    app: AppHandle,
    payload: LayerViewToggleLayersPayload,
) -> CommandResult<LayerViewContext> {
    tauri::async_runtime::spawn_blocking(move || {
        let joined = payload.layers.join("|");
        let result = bridge::execute_allegro_command(
            &app,
            "boomflow_LV_ToggleLayers",
            vec![
                Value::String(joined),
                Value::String(payload.mode),
                Value::String(payload.label),
            ],
            Some(SKILL_TOOL_NAME),
            false,
            15_000,
        )?;
        decode_context(&result)
    })
    .await
    .map_err(|e| CommandError::new("LAYER_VIEW_JOIN_ERR", "Task join failed.", e.to_string()))?
}

#[tauri::command]
pub async fn layer_view_apply_film(
    app: AppHandle,
    payload: LayerViewApplyFilmPayload,
) -> CommandResult<LayerViewContext> {
    tauri::async_runtime::spawn_blocking(move || {
        let result = bridge::execute_allegro_command(
            &app,
            "boomflow_LV_ApplyFilm",
            vec![
                Value::String(payload.film_name),
                Value::Bool(payload.overlay),
            ],
            Some(SKILL_TOOL_NAME),
            false,
            15_000,
        )?;
        decode_context(&result)
    })
    .await
    .map_err(|e| CommandError::new("LAYER_VIEW_JOIN_ERR", "Task join failed.", e.to_string()))?
}

#[tauri::command]
pub async fn layer_view_execute_action(
    app: AppHandle,
    payload: LayerViewActionPayload,
) -> CommandResult<LayerViewContext> {
    tauri::async_runtime::spawn_blocking(move || {
        execute_action_inner(
            &app,
            &payload.action,
            payload.include_ref_plane,
            payload.sync_active_layer,
            payload.signal_only,
        )
    })
    .await
    .map_err(|e| CommandError::new("LAYER_VIEW_JOIN_ERR", "Task join failed.", e.to_string()))?
}

#[tauri::command]
pub async fn layer_view_capture_snapshot(app: AppHandle) -> CommandResult<LayerViewSnapshotData> {
    tauri::async_runtime::spawn_blocking(move || {
        let result = bridge::execute_allegro_command(
            &app,
            "boomflow_LV_CaptureSnapshot",
            vec![],
            Some(SKILL_TOOL_NAME),
            false,
            15_000,
        )?;
        let val = parse_skill_json_ok(
            &result,
            "LAYER_VIEW_SNAP_INVALID",
            "Failed to parse snapshot from Allegro.",
            "LAYER_VIEW_SNAP_FAILED",
            "Failed to capture current visibility snapshot.",
        )?;
        serde_json::from_value(val).map_err(|err| {
            CommandError::new(
                "LAYER_VIEW_SNAP_DECODE_FAILED",
                "Failed to decode visibility snapshot.",
                err.to_string(),
            )
        })
    })
    .await
    .map_err(|e| CommandError::new("LAYER_VIEW_JOIN_ERR", "Task join failed.", e.to_string()))?
}

#[tauri::command]
pub async fn layer_view_apply_snapshot(
    app: AppHandle,
    payload: LayerViewApplySnapshotPayload,
) -> CommandResult<LayerViewContext> {
    tauri::async_runtime::spawn_blocking(move || {
        let idx_csv = payload
            .layer_indices
            .iter()
            .map(|i| i.to_string())
            .collect::<Vec<_>>()
            .join(",");
        let extra_pipe = payload.extra_layers.join("|");
        let result = bridge::execute_allegro_command(
            &app,
            "boomflow_LV_ApplySnapshot",
            vec![
                Value::String(idx_csv),
                Value::String(extra_pipe),
                Value::Bool(payload.sync_active_layer),
                Value::String(payload.label),
            ],
            Some(SKILL_TOOL_NAME),
            false,
            15_000,
        )?;
        decode_context(&result)
    })
    .await
    .map_err(|e| CommandError::new("LAYER_VIEW_JOIN_ERR", "Task join failed.", e.to_string()))?
}

/// One-click artwork film setup linkage (reuses `quick_export.il`'s `boomflow_QTE_Step_SetGerber`
/// without generating Gerber files on disk, then refreshes Layer View's artwork list).
#[tauri::command]
pub async fn layer_view_quick_setup_artwork(
    app: AppHandle,
) -> CommandResult<LayerViewQuickArtworkResult> {
    tauri::async_runtime::spawn_blocking(move || {
        let current = get_context_inner(&app)?;
        let is_metric = current.design_units.contains("millimeter")
            || current.design_units.contains("micron")
            || current.design_units.contains("centimeter");
        let (gerber_units, int_places, dec_places) = if is_metric {
            ("MILLIMETERS", 4, 4)
        } else {
            ("INCHES", 2, 5)
        };

        let setup_res = bridge::execute_allegro_command(
            &app,
            "boomflow_QTE_Step_SetGerber",
            vec![
                Value::String("DESIGN_OUTLINE".to_string()),
                json!(6.0),
                Value::String("rebuild".to_string()),
                json!(true),
                json!(false),
                Value::String("assembly".to_string()),
                json!(true),
                json!(false),
                json!(false),
                Value::String(gerber_units.to_string()),
                json!(int_places),
                json!(dec_places),
            ],
            Some(QUICK_EXPORT_SKILL_TOOL),
            false,
            30_000,
        )?;
        let setup_val = parse_skill_json_ok(
            &setup_res,
            "LAYER_VIEW_ARTWORK_INVALID",
            "Failed to parse quick artwork setup result from Allegro.",
            "LAYER_VIEW_ARTWORK_FAILED",
            "Failed to auto-configure artwork films in Allegro.",
        )?;
        let films: Vec<String> = setup_val
            .get("films")
            .and_then(Value::as_array)
            .map(|arr| {
                arr.iter()
                    .filter_map(|v| v.as_str().map(String::from))
                    .collect()
            })
            .unwrap_or_default();

        let refreshed = get_context_inner(&app)?;
        Ok(LayerViewQuickArtworkResult {
            film_count: films.len() as u32,
            films,
            context: refreshed,
        })
    })
    .await
    .map_err(|e| CommandError::new("LAYER_VIEW_JOIN_ERR", "Task join failed.", e.to_string()))?
}

// =============================================================================
// Persistent Window-Scoped Hotkey Hook (Allegro / BoomFlow Foreground Only)
// =============================================================================

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ParsedLayerShortcut {
    pub modifiers: u8,
    pub vk: u32,
    pub canonical: String,
    pub is_numpad_digit: Option<u8>,
}

#[derive(Debug, Clone)]
struct ActiveLayerBinding {
    action: String,
    parsed: ParsedLayerShortcut,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum AllegroCommandState {
    Idle,
    Busy,
    Unknown,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum FunckeyCmdKind {
    TerminatesCommand,
    StartsInteractiveCommand,
    InstantNonInteractive,
}

#[derive(Debug, Clone)]
pub struct AllegroEnvShortcutInfo {
    pub allegro_key: String,
    pub allegro_kind: &'static str,
    pub allegro_cmd: String,
}

#[derive(Debug, Clone, Default)]
pub struct AllegroEnvProfile {
    pub loaded: bool,
    pub single_char_funckeys: HashMap<char, FunckeyCmdKind>,
    pub multi_char_funckeys: HashMap<String, FunckeyCmdKind>,
    pub multi_char_funckey_prefixes: HashSet<String>,
    pub ctrl_bound_vks: HashSet<u32>,
    pub env_bindings: HashMap<(u8, u32), AllegroEnvShortcutInfo>,
    pub has_minus_funckey: bool,
    pub has_plus_funckey: bool,
}

#[derive(Debug, Default)]
pub struct AllegroTypingState {
    pub cmd_buf: String,
    pub cmd_last_at: Option<Instant>,
    pub cmd_started_while_busy: bool,
    pub tracked_cmd_active: bool,
    pub recent_interactive_funckey_at: Option<Instant>,
    pub last_options_state: Option<AllegroCommandState>,
}

#[derive(Default)]
struct LayerHookSharedConfig {
    only_allegro_or_boomflow: bool,
    include_ref_plane: bool,
    sync_active_layer: bool,
    signal_only: bool,
    numpad_plus_ten: bool,
    respect_allegro_env: bool,
    board_layer_count: u32,
    has_bare_printable_binding: bool,
    env_profile: AllegroEnvProfile,
    typing_state: AllegroTypingState,
    bindings: Vec<ActiveLayerBinding>,
    last_warning: Option<String>,
    held_vks: HashSet<u32>,
    last_trigger: Option<(String, Instant)>,
}

static LAYER_HOOK_CONFIG: LazyLock<Mutex<LayerHookSharedConfig>> =
    LazyLock::new(|| Mutex::new(LayerHookSharedConfig::default()));
static LAYER_HOOK_PAUSED: AtomicBool = AtomicBool::new(false);
static LAYER_ENV_REFRESHING: AtomicBool = AtomicBool::new(false);
static LAYER_DISPATCH_TX: LazyLock<Mutex<Option<mpsc::SyncSender<LayerDispatchEvent>>>> =
    LazyLock::new(|| Mutex::new(None));

struct LayerDispatchEvent {
    action: String,
    shortcut: String,
    source: &'static str,
    include_ref_plane: bool,
    sync_active_layer: bool,
    signal_only: bool,
}

pub fn is_valid_layer_action(raw: &str) -> bool {
    let a = raw.trim().to_ascii_lowercase();
    if a == "layer:bot"
        || a == "step:prev"
        || a == "step:next"
        || a == "preset:top"
        || a == "preset:bot"
        || a == "preset:both"
        || a == "preset:swap"
        || a == "preset:all_etch"
        || a == "preset:global_on"
        || a == "preset:global_off"
        || a == "preset:place_top"
        || a == "preset:place_bot"
        || a == "preset:silk_top"
        || a == "preset:silk_bot"
        || a == "overlay:silk"
        || a == "overlay:mask"
        || a == "overlay:place"
        || a == "overlay:keepout"
        || a == "overlay:drc"
        || a == "overlay:outline"
        || a == "overlay:rats_on"
        || a == "overlay:rats_off"
        || a == "film:prev"
        || a == "film:next"
        || a == "shadow:toggle"
        || a == "history:undo"
        || a == "history:redo"
    {
        return true;
    }
    if let Some(rest) = a.strip_prefix("layer:") {
        if let Ok(n) = rest.parse::<u32>() {
            return n < 32;
        }
    }
    false
}

fn vk_from_layer_key_token(raw: &str) -> Option<(u32, &'static str, Option<u8>)> {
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
            return Some((b as u32, LETTERS[(b - b'A') as usize], None));
        }
        if b.is_ascii_digit() {
            const DIGITS: [&str; 10] = ["0", "1", "2", "3", "4", "5", "6", "7", "8", "9"];
            let d = b - b'0';
            return Some((b as u32, DIGITS[d as usize], Some(d)));
        }
    }

    match upper.as_str() {
        "F1" => Some((0x70, "F1", None)),
        "F2" => Some((0x71, "F2", None)),
        "F3" => Some((0x72, "F3", None)),
        "F4" => Some((0x73, "F4", None)),
        "F5" => Some((0x74, "F5", None)),
        "F6" => Some((0x75, "F6", None)),
        "F7" => Some((0x76, "F7", None)),
        "F8" => Some((0x77, "F8", None)),
        "F9" => Some((0x78, "F9", None)),
        "F10" => Some((0x79, "F10", None)),
        "F11" => Some((0x7A, "F11", None)),
        "F12" => Some((0x7B, "F12", None)),
        "NUM0" | "NUMPAD0" => Some((0x60, "Num0", Some(0))),
        "NUM1" | "NUMPAD1" => Some((0x61, "Num1", Some(1))),
        "NUM2" | "NUMPAD2" => Some((0x62, "Num2", Some(2))),
        "NUM3" | "NUMPAD3" => Some((0x63, "Num3", Some(3))),
        "NUM4" | "NUMPAD4" => Some((0x64, "Num4", Some(4))),
        "NUM5" | "NUMPAD5" => Some((0x65, "Num5", Some(5))),
        "NUM6" | "NUMPAD6" => Some((0x66, "Num6", Some(6))),
        "NUM7" | "NUMPAD7" => Some((0x67, "Num7", Some(7))),
        "NUM8" | "NUMPAD8" => Some((0x68, "Num8", Some(8))),
        "NUM9" | "NUMPAD9" => Some((0x69, "Num9", Some(9))),
        "NUM+" | "NUMADD" | "NUMPADADD" => Some((0x6B, "Num+", None)),
        "NUM-" | "NUMSUB" | "NUMSUBTRACT" | "NUMPADSUBTRACT" => Some((0x6D, "Num-", None)),
        "NUM*" | "NUMMUL" | "NUMPADMULTIPLY" => Some((0x6A, "Num*", None)),
        "NUM/" | "NUMDIV" | "NUMPADDIVIDE" => Some((0x6F, "Num/", None)),
        "NUM." | "NUMDECIMAL" | "NUMPADDECIMAL" => Some((0x6E, "Num.", None)),
        "PAGEUP" | "PGUP" => Some((0x21, "PageUp", None)),
        "PAGEDOWN" | "PGDN" => Some((0x22, "PageDown", None)),
        "HOME" => Some((0x24, "Home", None)),
        "END" => Some((0x23, "End", None)),
        "INSERT" | "INS" => Some((0x2D, "Insert", None)),
        "DELETE" | "DEL" => Some((0x2E, "Delete", None)),
        "UP" | "ARROWUP" => Some((0x26, "Up", None)),
        "DOWN" | "ARROWDOWN" => Some((0x28, "Down", None)),
        "LEFT" | "ARROWLEFT" => Some((0x25, "Left", None)),
        "RIGHT" | "ARROWRIGHT" => Some((0x27, "Right", None)),
        "SPACE" => Some((0x20, "Space", None)),
        "TAB" => Some((0x09, "Tab", None)),
        "-" | "MINUS" => Some((0xBD, "-", None)),
        "=" | "EQUAL" | "PLUS" => Some((0xBB, "=", None)),
        "[" | "BRACKETLEFT" => Some((0xDB, "[", None)),
        "]" | "BRACKETRIGHT" => Some((0xDD, "]", None)),
        ";" | "SEMICOLON" => Some((0xBA, ";", None)),
        "'" | "QUOTE" => Some((0xDE, "'", None)),
        "," | "COMMA" => Some((0xBC, ",", None)),
        "." | "PERIOD" => Some((0xBE, ".", None)),
        "/" | "SLASH" => Some((0xBF, "/", None)),
        "`" | "~" | "BACKQUOTE" | "TILDE" => Some((0xC0, "~", None)),
        "\\" | "BACKSLASH" => Some((0xDC, "\\", None)),
        _ => None,
    }
}

/// Returns a rejection reason if `(modifiers, vk)` is a hard-reserved Windows OS, Chinese IME,
/// core editing, or BoomFlow/WebView2 shortcut that easily triggers unwanted behavior.
pub fn reserved_layer_shortcut_reason(modifiers: u8, vk: u32) -> Option<&'static str> {
    let has_ctrl = (modifiers & MOD_CTRL) != 0;
    let has_alt = (modifiers & MOD_ALT) != 0;
    let has_shift = (modifiers & MOD_SHIFT) != 0;

    // 1. Windows OS / system-level reserved shortcuts
    if has_alt && !has_ctrl && !has_shift && vk == 0x73 {
        return Some("Alt+F4 is reserved by Windows.");
    }
    if has_ctrl && !has_alt && !has_shift && vk == 0x73 {
        return Some("Ctrl+F4 is reserved by Windows.");
    }
    if has_alt && vk == 0x09 {
        return Some("Alt+Tab is reserved by Windows.");
    }
    if has_alt && !has_ctrl && !has_shift && vk == 0x20 {
        return Some("Alt+Space is reserved by Windows.");
    }
    if has_ctrl && has_alt && vk == 0x2E {
        return Some("Ctrl+Alt+Delete is reserved by Windows.");
    }
    if has_shift && !has_ctrl && !has_alt && vk == 0x79 {
        return Some("Shift+F10 is reserved by Windows.");
    }
    if (has_ctrl || has_alt) && vk == 0x1B {
        return Some("Ctrl/Alt+Esc is reserved by Windows.");
    }

    // 2. Chinese IME / Input Method global hotkeys
    if has_ctrl && !has_alt && !has_shift && vk == 0x20 {
        return Some("Ctrl+Space is reserved by the input method (IME).");
    }
    if has_shift && !has_ctrl && !has_alt && vk == 0x20 {
        return Some("Shift+Space is reserved by the input method (full/half-width toggle).");
    }
    if has_ctrl && !has_alt && !has_shift && vk == 0xBE {
        return Some("Ctrl+. is reserved by the input method / Windows emoji panel.");
    }

    // 3. Core cross-app editing, BoomFlow & WebView2 shortcuts
    if has_ctrl && !has_alt && !has_shift {
        match vk {
            0x43 | 0x56 | 0x58 | 0x41 => {
                return Some("Ctrl+C/V/X/A is reserved for clipboard and selection.");
            }
            0x5A | 0x59 => {
                return Some("Ctrl+Z/Y is reserved for undo/redo.");
            }
            0x53 | 0x4F | 0x4E | 0x50 | 0x57 | 0x46 => {
                return Some("Ctrl+S/O/N/P/W/F is reserved for standard file/search actions.");
            }
            0x4B => {
                return Some("Ctrl+K is reserved by BoomFlow command search.");
            }
            0x52 => {
                return Some("Ctrl+R is reserved for page reload.");
            }
            0xBB | 0xBD | 0x30 => {
                return Some("Ctrl+=/-/0 is reserved for window zoom.");
            }
            _ => {}
        }
    }
    if has_ctrl && has_shift && !has_alt {
        match vk {
            0x5A => return Some("Ctrl+Shift+Z is reserved for redo."),
            0x52 => return Some("Ctrl+Shift+R is reserved for hard page reload."),
            0x49 => return Some("Ctrl+Shift+I is reserved for developer tools."),
            _ => {}
        }
    }
    if modifiers == 0 && matches!(vk, 0x74 | 0x7B) {
        return Some("F5/F12 is reserved for WebView refresh/developer tools.");
    }

    None
}

/// Parses and validates a layer-view shortcut such as `"Num1"`, `","`, `"Q"`, `"Alt+Q"`, `"F8"`.
pub fn parse_layer_shortcut(raw: &str) -> Result<ParsedLayerShortcut, String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return Err("Empty shortcut.".into());
    }

    // Special-case trailing "+" when key itself is "Num+" or "Ctrl+Num+"
    let normalized = trimmed
        .replace("Num+", "NumAdd")
        .replace("NUM+", "NumAdd")
        .replace("num+", "NumAdd");

    let mut modifiers = 0u8;
    let mut main_key: Option<(u32, &'static str, Option<u8>)> = None;

    for token in normalized
        .split('+')
        .map(str::trim)
        .filter(|t| !t.is_empty())
    {
        match token.to_ascii_lowercase().as_str() {
            "ctrl" | "control" => modifiers |= MOD_CTRL,
            "alt" | "menu" => modifiers |= MOD_ALT,
            "shift" => modifiers |= MOD_SHIFT,
            "win" | "meta" | "super" | "cmd" => {
                return Err("Windows/Meta key shortcuts are not supported.".into());
            }
            "esc" | "escape" => {
                return Err("Esc shortcuts are reserved.".into());
            }
            _ => {
                if main_key.is_some() {
                    return Err(format!("Shortcut contains multiple primary keys: {trimmed}"));
                }
                let parsed = vk_from_layer_key_token(token)
                    .ok_or_else(|| format!("Unsupported shortcut key: {token}"))?;
                main_key = Some(parsed);
            }
        }
    }

    let (vk, key_label, is_numpad_digit) =
        main_key.ok_or_else(|| "Shortcut must include a primary key.".to_string())?;

    if let Some(reason) = reserved_layer_shortcut_reason(modifiers, vk) {
        return Err(reason.into());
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

    Ok(ParsedLayerShortcut {
        modifiers,
        vk,
        canonical: parts.join("+"),
        is_numpad_digit,
    })
}

/// Returns true only for Allegro PCB / SiP / APD processes (excludes OrCAD Capture so Capture is untouched).
pub fn is_allegro_process_path(exe_path: &str) -> bool {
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
        "allegro.exe" | "apd.exe" | "sip.exe" | "padstack_editor.exe" | "allegro_free_viewer.exe"
    )
}

/// Maps pressed Numpad keys (`Num0`-`Num9`, `Num-`, `Num+`) one-way to top-row bindings
/// (`0`-`9`, `-`, `=`). Explicitly binding a `Num*` key never secretly intercepts the top row.
fn numpad_to_top_row_vk(vk: u32) -> Option<(u32, &'static str)> {
    match vk {
        0x60 => Some((0x30, "Num0")),
        0x61 => Some((0x31, "Num1")),
        0x62 => Some((0x32, "Num2")),
        0x63 => Some((0x33, "Num3")),
        0x64 => Some((0x34, "Num4")),
        0x65 => Some((0x35, "Num5")),
        0x66 => Some((0x36, "Num6")),
        0x67 => Some((0x37, "Num7")),
        0x68 => Some((0x38, "Num8")),
        0x69 => Some((0x39, "Num9")),
        0x6D => Some((0xBD, "Num-")),
        0x6B => Some((0xBB, "Num+")),
        _ => None,
    }
}

/// Returns true for Win32 text/edit/combobox control classes where unmodified keys must pass through.
pub fn is_text_input_window_class(class_name: &str) -> bool {
    let lower = class_name.trim().to_ascii_lowercase();
    if lower.is_empty() {
        return false;
    }
    lower == "edit"
        || lower == "combobox"
        || lower == "combolbox"
        || lower == "scintilla"
        || lower == "#32770"
        || lower.contains("richedit")
}

/// Returns true if a window title belongs to Allegro's dockable Command window (Qt `CommandBar` / MFC `Command`).
pub fn is_allegro_command_bar_title(title: &str) -> bool {
    let lower = title.trim().to_ascii_lowercase();
    lower == "commandbar" || lower == "command"
}

/// Returns true for unmodified/Shift-only virtual keys that produce printable characters in Allegro
/// commands, funckeys, coordinates, trace-width aliases, or silkscreen text.
pub fn is_printable_bare_vk(vk: u32) -> bool {
    vk == 0x20
        || (0x30..=0x39).contains(&vk)
        || (0x41..=0x5A).contains(&vk)
        || (0x60..=0x6F).contains(&vk)
        || matches!(vk, 0xBA..=0xC0 | 0xDB..=0xDF)
}

/// Classifies the visible `Static` / `Button` control labels inside Allegro's `OptionsBar`
/// (`FormChildWClass`) into `Idle`, `Busy` (interactive command active), or `Unknown`.
///
/// Allegro has 100+ interactive commands (`add connect`, `slide`, `add text`, `move`, `copy`,
/// `delete`, `delay tune`, `shape add`, `add line`, etc.) but only 3 idle Options mini-forms:
///   1. `mini.form` `TILE DFLT` (General Edit / Etch Edit / None): only `"Active Class and Subclass:"`
///      plus optional `"Dim ..."` checkboxes.
///   2. `plcappm_mini.form` (Placement Edit): `"Active Class and Subclass:"` + `"Place by refdes:"`.
///   3. `appm_se_msm.form` (Shape Edit): `"Active Class and Subclass:"` + `"Enable zone boundary editing"`.
///
/// Any other non-empty visible `FormChildWClass` layout indicates an interactive command is active.
pub fn classify_allegro_options_labels(labels: &[String]) -> AllegroCommandState {
    if labels.is_empty() {
        return AllegroCommandState::Unknown;
    }

    let normalized: Vec<String> = labels
        .iter()
        .map(|s| s.trim().to_ascii_lowercase())
        .filter(|s| !s.is_empty())
        .collect();

    if normalized.is_empty() {
        return AllegroCommandState::Unknown;
    }

    let has_active_class = normalized
        .iter()
        .any(|s| s == "active class and subclass:");

    if !has_active_class {
        return AllegroCommandState::Busy;
    }

    if normalized.iter().any(|s| s == "place by refdes:") {
        return AllegroCommandState::Idle;
    }

    if normalized
        .iter()
        .any(|s| s == "enable zone boundary editing")
    {
        return AllegroCommandState::Idle;
    }

    let all_dflt_idle = normalized.iter().all(|s| {
        s == "active class and subclass:"
            || s == "dim active layer"
            || s == "dim color assignments"
            || s == "dim custom objects"
            || s.starts_with("dim ")
    });

    if all_dflt_idle {
        AllegroCommandState::Idle
    } else {
        AllegroCommandState::Busy
    }
}

pub fn classify_allegro_funckey_command(raw_cmd: &str) -> FunckeyCmdKind {
    let cleaned = raw_cmd
        .trim()
        .trim_matches(['\'', '"'])
        .trim()
        .to_ascii_lowercase();
    let first_stmt = cleaned.split(';').next().unwrap_or("").trim();
    let first_stmt = first_stmt.split('#').next().unwrap_or("").trim();

    if first_stmt.is_empty() {
        return FunckeyCmdKind::InstantNonInteractive;
    }

    if matches!(
        first_stmt,
        "done" | "cancel" | "idle" | "generaledit" | "etchedit" | "placementedit" | "shapeedit"
    ) || first_stmt.starts_with("done ")
        || first_stmt.starts_with("cancel ")
    {
        return FunckeyCmdKind::TerminatesCommand;
    }

    const INTERACTIVE_PREFIXES: &[&str] = &[
        "add connect",
        "add line",
        "add arc",
        "add circle",
        "add rect",
        "add text",
        "add fshape",
        "add ",
        "shape add",
        "shape select",
        "shape edit",
        "slide",
        "delay tune",
        "phase tune",
        "ai_router",
        "move",
        "copy",
        "delete",
        "spin",
        "change",
        "vertex",
        "zcopy",
        "create fanout",
        "mirror",
        "show element",
        "show measure",
        "property edit",
        "assign color",
        "hilight",
        "dehilight",
        "padedit",
        "swap",
        "rats net",
        "unrats net",
        "custom smooth",
        "gloss",
    ];

    if INTERACTIVE_PREFIXES
        .iter()
        .any(|p| first_stmt == *p || first_stmt.starts_with(&format!("{p} ")))
    {
        return FunckeyCmdKind::StartsInteractiveCommand;
    }

    FunckeyCmdKind::InstantNonInteractive
}

fn is_named_allegro_special_key(key: &str) -> bool {
    let lower = key.to_ascii_lowercase();
    let stripped = lower.trim_start_matches(|c| matches!(c, 'c' | 's' | 'a'));
    if let Some(rest) = stripped.strip_prefix('f') {
        if !rest.is_empty() && rest.chars().all(|c| c.is_ascii_digit()) {
            return true;
        }
    }
    matches!(
        stripped,
        "up" | "down"
            | "left"
            | "right"
            | "pgup"
            | "pgdown"
            | "home"
            | "end"
            | "insert"
            | "ins"
            | "del"
            | "delete"
            | "esc"
            | "escape"
            | "tab"
            | "backspace"
            | "return"
            | "enter"
            | "space"
            | "\t"
    )
}

fn parse_allegro_ctrl_tilde_vk(key: &str) -> Option<u32> {
    let rest = key.strip_prefix('~')?;
    let mut chars = rest.chars();
    let ch = chars.next()?;
    if chars.next().is_some() {
        return None;
    }
    if ch.is_ascii_digit() {
        Some(ch as u32)
    } else if ch.is_ascii_alphabetic() {
        Some(ch.to_ascii_uppercase() as u32)
    } else {
        None
    }
}

/// Maps an immediate-firing Allegro `env` `funckey` or special-key `alias` notation into a
/// Windows `(modifiers, vk)` pair for live conflict detection. Plain alphanumeric `alias`
/// tokens (e.g. `1`, `5`, `g5`, `x`) require Enter in Allegro and therefore return `None`.
pub fn parse_allegro_env_key_combo(key: &str, is_funckey: bool) -> Option<(u8, u32)> {
    if key.is_empty() {
        return None;
    }

    // 1. Ctrl prefix (`~1`, `~a`, `~A`, `~Sa`, `~SZ`)
    if let Some(rest) = key.strip_prefix('~') {
        let chars: Vec<char> = rest.chars().collect();
        match chars.as_slice() {
            [ch] if ch.is_ascii_digit() => return Some((MOD_CTRL, *ch as u32)),
            [ch] if ch.is_ascii_alphabetic() => {
                return Some((MOD_CTRL, ch.to_ascii_uppercase() as u32));
            }
            [s, ch] if matches!(s, 's' | 'S') && ch.is_ascii_alphabetic() => {
                return Some((MOD_CTRL | MOD_SHIFT, ch.to_ascii_uppercase() as u32));
            }
            _ => return None,
        }
    }

    // 2. Named special / function / nav keys with optional C/A/S modifier prefixes
    //    (e.g. `F1`, `SF2`, `CF5`, `CSF5`, `Pgup`, `SUp`, `Del`, `tab`, `\t`, `S\t`, `C\t`, `CS\t`)
    if let Some((mods, base)) = split_allegro_special_key(key) {
        let vk = match base {
            "f1" => Some(0x70),
            "f2" => Some(0x71),
            "f3" => Some(0x72),
            "f4" => Some(0x73),
            "f5" => Some(0x74),
            "f6" => Some(0x75),
            "f7" => Some(0x76),
            "f8" => Some(0x77),
            "f9" => Some(0x78),
            "f10" => Some(0x79),
            "f11" => Some(0x7A),
            "f12" => Some(0x7B),
            "up" => Some(0x26),
            "down" => Some(0x28),
            "left" => Some(0x25),
            "right" => Some(0x27),
            "pgup" => Some(0x21),
            "pgdown" => Some(0x22),
            "home" => Some(0x24),
            "end" => Some(0x23),
            "insert" | "ins" => Some(0x2D),
            "del" | "delete" => Some(0x2E),
            "tab" | "\t" => Some(0x09),
            "space" => Some(0x20),
            _ => None,
        };
        if let Some(vk) = vk {
            return Some((mods, vk));
        }
    }

    // 3. Single printable character (only immediate for `funckey`, never command-line `alias`)
    if !is_funckey {
        return None;
    }
    let mut chars = key.chars();
    let ch = chars.next()?;
    if chars.next().is_some() {
        return None;
    }
    match ch {
        ' ' => Some((0, 0x20)),
        '\t' => Some((0, 0x09)),
        'a'..='z' => Some((0, ch.to_ascii_uppercase() as u32)),
        'A'..='Z' => Some((MOD_SHIFT, ch as u32)),
        '0'..='9' => Some((0, ch as u32)),
        '-' => Some((0, 0xBD)),
        '_' => Some((MOD_SHIFT, 0xBD)),
        '=' => Some((0, 0xBB)),
        '+' => Some((MOD_SHIFT, 0xBB)),
        '[' => Some((0, 0xDB)),
        '{' => Some((MOD_SHIFT, 0xDB)),
        ']' => Some((0, 0xDD)),
        '}' => Some((MOD_SHIFT, 0xDD)),
        ';' => Some((0, 0xBA)),
        ':' => Some((MOD_SHIFT, 0xBA)),
        '\'' => Some((0, 0xDE)),
        '"' => Some((MOD_SHIFT, 0xDE)),
        ',' => Some((0, 0xBC)),
        '<' => Some((MOD_SHIFT, 0xBC)),
        '.' => Some((0, 0xBE)),
        '>' => Some((MOD_SHIFT, 0xBE)),
        '/' => Some((0, 0xBF)),
        '?' => Some((MOD_SHIFT, 0xBF)),
        '`' => Some((0, 0xC0)),
        '\\' => Some((0, 0xDC)),
        '|' => Some((MOD_SHIFT, 0xDC)),
        _ => None,
    }
}

fn split_allegro_special_key(key: &str) -> Option<(u8, &str)> {
    const BASES: &[&str] = &[
        "f12", "f11", "f10", "f9", "f8", "f7", "f6", "f5", "f4", "f3", "f2", "f1", "pgdown",
        "pgup", "insert", "delete", "right", "space", "down", "left", "home", "ins", "del",
        "end", "tab", "up", "\t",
    ];
    let lower = key.to_ascii_lowercase();
    for &base in BASES {
        if let Some(prefix) = lower.strip_suffix(base) {
            let mut mods = 0u8;
            let mut valid = true;
            for ch in prefix.chars() {
                match ch {
                    'c' => mods |= MOD_CTRL,
                    'a' => mods |= MOD_ALT,
                    's' => mods |= MOD_SHIFT,
                    _ => {
                        valid = false;
                        break;
                    }
                }
            }
            if valid {
                return Some((mods, base));
            }
        }
    }
    None
}

fn format_allegro_env_key_display(key: &str) -> String {
    match key {
        " " => "Space".to_string(),
        "\t" => "Tab".to_string(),
        "S\t" => "Shift+Tab".to_string(),
        "C\t" => "Ctrl+Tab".to_string(),
        "CS\t" => "Ctrl+Shift+Tab".to_string(),
        other => other.to_string(),
    }
}

fn collect_env_conflicts(
    bindings: &[ActiveLayerBinding],
    profile: &AllegroEnvProfile,
) -> Vec<LayerViewEnvConflict> {
    if !profile.loaded {
        return Vec::new();
    }
    let mut conflicts = Vec::new();
    for b in bindings {
        if let Some(info) = profile.env_bindings.get(&(b.parsed.modifiers, b.parsed.vk)) {
            conflicts.push(LayerViewEnvConflict {
                action: b.action.clone(),
                shortcut: b.parsed.canonical.clone(),
                allegro_key: info.allegro_key.clone(),
                allegro_kind: info.allegro_kind.to_string(),
                allegro_cmd: info.allegro_cmd.clone(),
            });
        }
    }
    conflicts
}

pub fn parse_allegro_env_profile_value(val: &Value) -> (u32, AllegroEnvProfile) {
    let layer_count = val
        .get("layerCount")
        .and_then(Value::as_u64)
        .unwrap_or(0) as u32;
    let mut profile = AllegroEnvProfile {
        loaded: true,
        ..Default::default()
    };

    if let Some(fks) = val.get("funckeys").and_then(Value::as_array) {
        for item in fks {
            let Some(key) = item.get("key").and_then(Value::as_str) else {
                continue;
            };
            let cmd = item.get("cmd").and_then(Value::as_str).unwrap_or("");
            if key.is_empty() {
                continue;
            }
            if let Some(combo) = parse_allegro_env_key_combo(key, true) {
                let trimmed_cmd = cmd.trim();
                let is_builtin_tab_cmd = matches!(
                    trimmed_cmd.to_ascii_lowercase().as_str(),
                    "tab" | "stab" | "ctab" | "sctab"
                );
                let should_insert = !is_builtin_tab_cmd || !profile.env_bindings.contains_key(&combo);
                if should_insert {
                    profile.env_bindings.insert(
                        combo,
                        AllegroEnvShortcutInfo {
                            allegro_key: format_allegro_env_key_display(key),
                            allegro_kind: "funckey",
                            allegro_cmd: trimmed_cmd.to_string(),
                        },
                    );
                }
            }
            if key == "-" {
                profile.has_minus_funckey = true;
            } else if key == "+" {
                profile.has_plus_funckey = true;
            }
            if let Some(ctrl_vk) = parse_allegro_ctrl_tilde_vk(key) {
                profile.ctrl_bound_vks.insert(ctrl_vk);
                continue;
            }
            if is_named_allegro_special_key(key) {
                continue;
            }
            let kind = classify_allegro_funckey_command(cmd);
            let char_count = key.chars().count();
            if char_count == 1 {
                if let Some(ch) = key.chars().next() {
                    profile.single_char_funckeys.insert(ch, kind);
                }
            } else if char_count >= 2 && key.chars().all(|c| c.is_ascii_alphanumeric() || c == '_')
            {
                profile.multi_char_funckeys.insert(key.to_string(), kind);
                let bytes = key.as_bytes();
                for end in 1..bytes.len() {
                    if let Ok(prefix) = std::str::from_utf8(&bytes[..end]) {
                        profile.multi_char_funckey_prefixes.insert(prefix.to_string());
                    }
                }
            }
        }
    }

    if let Some(alias_items) = val.get("aliasItems").and_then(Value::as_array) {
        for item in alias_items {
            let Some(key) = item.get("key").and_then(Value::as_str) else {
                continue;
            };
            let cmd = item.get("cmd").and_then(Value::as_str).unwrap_or("");
            if let Some(combo) = parse_allegro_env_key_combo(key, false) {
                profile.env_bindings.entry(combo).or_insert_with(|| {
                    AllegroEnvShortcutInfo {
                        allegro_key: format_allegro_env_key_display(key),
                        allegro_kind: "alias",
                        allegro_cmd: cmd.trim().to_string(),
                    }
                });
            }
        }
    }

    if let Some(aliases) = val.get("aliases").and_then(Value::as_array) {
        for item in aliases {
            let Some(key) = item.as_str() else {
                continue;
            };
            if let Some(ctrl_vk) = parse_allegro_ctrl_tilde_vk(key) {
                profile.ctrl_bound_vks.insert(ctrl_vk);
            }
            if let Some(combo) = parse_allegro_env_key_combo(key, false) {
                profile.env_bindings.entry(combo).or_insert_with(|| {
                    AllegroEnvShortcutInfo {
                        allegro_key: format_allegro_env_key_display(key),
                        allegro_kind: "alias",
                        allegro_cmd: String::new(),
                    }
                });
            }
        }
    }

    (layer_count, profile)
}

pub fn vk_to_command_char(vk: u32, shift: bool, caps_lock: bool) -> Option<char> {
    if (0x41..=0x5A).contains(&vk) {
        let upper = (vk as u8) as char;
        return Some(if shift ^ caps_lock {
            upper
        } else {
            upper.to_ascii_lowercase()
        });
    }
    if (0x30..=0x39).contains(&vk) {
        return if !shift {
            Some((vk as u8) as char)
        } else {
            None
        };
    }
    if (0x60..=0x69).contains(&vk) {
        return Some(((vk - 0x60) as u8 + b'0') as char);
    }
    match vk {
        0x20 => Some(' '),
        0xBD => Some(if shift { '_' } else { '-' }),
        0x6D => Some('-'),
        0xBB => Some(if shift { '+' } else { '=' }),
        0x6B => Some('+'),
        0xBC => Some(if shift { '<' } else { ',' }),
        0xBE => Some(if shift { '>' } else { '.' }),
        0x6E => Some('.'),
        0xBF | 0x6F if !shift => Some('/'),
        0xBA => Some(if shift { ':' } else { ';' }),
        0xC0 => Some(if shift { '~' } else { '`' }),
        0xDB => Some(if shift { '{' } else { '[' }),
        0xDD => Some(if shift { '}' } else { ']' }),
        0xDC => Some(if shift { '|' } else { '\\' }),
        0xDE => Some(if shift { '"' } else { '\'' }),
        _ => None,
    }
}

impl AllegroTypingState {
    pub fn reset_command_buffer(&mut self) {
        self.cmd_buf.clear();
        self.cmd_last_at = None;
        self.cmd_started_while_busy = false;
    }

    pub fn expire_stale(&mut self, now: Instant, profile: &AllegroEnvProfile) {
        let timeout = if profile.loaded {
            CMD_TYPING_TIMEOUT
        } else {
            CMD_TYPING_FALLBACK_TIMEOUT
        };
        if let Some(last) = self.cmd_last_at {
            if now.duration_since(last) >= timeout {
                self.reset_command_buffer();
            }
        }
        if let Some(at) = self.recent_interactive_funckey_at {
            if now.duration_since(at) >= INTERACTIVE_FUNCKEY_GRACE {
                self.recent_interactive_funckey_at = None;
            }
        }
    }

    pub fn is_command_typing(&mut self, now: Instant, profile: &AllegroEnvProfile) -> bool {
        self.expire_stale(now, profile);
        !self.cmd_buf.is_empty()
    }

    pub fn in_interactive_grace(&mut self, now: Instant, profile: &AllegroEnvProfile) -> bool {
        self.expire_stale(now, profile);
        self.recent_interactive_funckey_at.is_some()
    }

    pub fn observe_options_state(&mut self, state: AllegroCommandState) {
        if state == AllegroCommandState::Busy && !self.cmd_buf.is_empty() {
            self.cmd_started_while_busy = true;
        }
        if state == AllegroCommandState::Idle {
            self.tracked_cmd_active = false;
            if self.last_options_state == Some(AllegroCommandState::Busy)
                && self.cmd_started_while_busy
            {
                self.reset_command_buffer();
            }
        }
        self.last_options_state = Some(state);
    }

    /// Updates Allegro command-line / interactive-command state for a keystroke that is being
    /// delivered to Allegro (not swallowed by BoomFlow).
    pub fn observe_passthrough_key(
        &mut self,
        vk: u32,
        modifiers: u8,
        caps_lock: bool,
        now: Instant,
        profile: &AllegroEnvProfile,
        options_state: AllegroCommandState,
    ) {
        self.expire_stale(now, profile);

        if (modifiers & (MOD_CTRL | MOD_ALT)) != 0 {
            return;
        }

        match vk {
            // Enter submits the command line in Allegro
            0x0D => {
                let submitted = self.cmd_buf.trim().to_ascii_lowercase();
                if matches!(submitted.as_str(), "done" | "cancel") {
                    self.tracked_cmd_active = false;
                    self.recent_interactive_funckey_at = None;
                } else if !submitted.is_empty()
                    && classify_allegro_funckey_command(&submitted)
                        == FunckeyCmdKind::StartsInteractiveCommand
                {
                    self.tracked_cmd_active = true;
                    self.recent_interactive_funckey_at = Some(now);
                }
                self.reset_command_buffer();
                return;
            }
            // Esc cancels both command input and active interactive commands
            0x1B => {
                self.reset_command_buffer();
                self.tracked_cmd_active = false;
                self.recent_interactive_funckey_at = None;
                return;
            }
            // Backspace deletes a character from the command line
            0x08 => {
                self.cmd_buf.pop();
                if self.cmd_buf.is_empty() {
                    self.reset_command_buffer();
                } else {
                    self.cmd_last_at = Some(now);
                }
                return;
            }
            _ => {}
        }

        let shift = (modifiers & MOD_SHIFT) != 0;
        let Some(ch) = vk_to_command_char(vk, shift, caps_lock) else {
            return;
        };

        if !self.cmd_buf.is_empty() {
            self.cmd_buf.push(ch);
            self.cmd_last_at = Some(now);

            // If we just completed a terminal multi-char funckey (e.g. "gg", "zc", "in", "w5")
            // that is not a prefix of any longer funckey, Allegro fires it immediately and clears
            // the Command prompt.
            if let Some(&kind) = profile.multi_char_funckeys.get(&self.cmd_buf) {
                if !profile.multi_char_funckey_prefixes.contains(&self.cmd_buf) {
                    match kind {
                        FunckeyCmdKind::TerminatesCommand => {
                            self.tracked_cmd_active = false;
                            self.recent_interactive_funckey_at = None;
                        }
                        FunckeyCmdKind::StartsInteractiveCommand => {
                            self.tracked_cmd_active = true;
                            self.recent_interactive_funckey_at = Some(now);
                        }
                        FunckeyCmdKind::InstantNonInteractive => {}
                    }
                    self.reset_command_buffer();
                }
            }
            return;
        }

        // Command buffer is currently empty.
        if ch.is_ascii_alphabetic() {
            if profile.loaded {
                if let Some(&kind) = profile.single_char_funckeys.get(&ch) {
                    match kind {
                        FunckeyCmdKind::TerminatesCommand => {
                            self.tracked_cmd_active = false;
                            self.recent_interactive_funckey_at = None;
                        }
                        FunckeyCmdKind::StartsInteractiveCommand => {
                            self.tracked_cmd_active = true;
                            self.recent_interactive_funckey_at = Some(now);
                        }
                        FunckeyCmdKind::InstantNonInteractive => {}
                    }
                } else {
                    // Not a single-char funckey: Allegro appends it to the Command line (e.g. `g` in `g5`).
                    self.cmd_buf.push(ch);
                    self.cmd_last_at = Some(now);
                    self.cmd_started_while_busy = options_state == AllegroCommandState::Busy;
                }
            } else {
                // Conservative fallback before live Allegro profile finishes loading:
                // allow common `d`/`q`/`e` single-key done/oops/next without locking layer digits.
                let lower = ch.to_ascii_lowercase();
                if lower == 'd' {
                    self.tracked_cmd_active = false;
                    self.recent_interactive_funckey_at = None;
                } else if !matches!(lower, 'q' | 'e') {
                    self.cmd_buf.push(ch);
                    self.cmd_last_at = Some(now);
                    self.cmd_started_while_busy = options_state == AllegroCommandState::Busy;
                }
            }
        } else if matches!(ch, ';' | ':' | '/') {
            self.cmd_buf.push(ch);
            self.cmd_last_at = Some(now);
            self.cmd_started_while_busy = options_state == AllegroCommandState::Busy;
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
struct ResolvedHotkeyMatch {
    action: String,
    shortcut: String,
    modifiers: u8,
    is_implicit_plus_ten: bool,
}

fn format_modified_shortcut_label(modifiers: u8, key_label: &str) -> String {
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
    parts.join("+")
}

/// Matches a pressed `(vk, modifiers)` against configured bindings, supporting:
/// 1. Exact `(vk, modifiers)` match
/// 2. One-way Numpad fallback (`Num0`-`Num9`/`Num-`/`Num+` mirror top-row `0`-`9`/`-`/`=` with the
///    same modifiers, e.g. `Num1` -> `1` and `Alt+Num1` -> `Alt+1`; explicit `Num*` never hijacks top row)
/// 3. Automatic `+10` expansion (`L10`-`L18`):
///    - Bare base (`1`-`9` / `Num1`-`Num9`): `Alt+1..9` (conflict-free) and `Ctrl+1..9` (when unbound in `env`)
///    - Alt base (`Alt+1`-`Alt+9`): `Alt+Shift+1..9` (zero conflict with bare digits or `env ~1..~9`)
fn resolve_hotkey_match(
    cfg: &LayerHookSharedConfig,
    vk: u32,
    modifiers: u8,
) -> Option<ResolvedHotkeyMatch> {
    if let Some(b) = cfg
        .bindings
        .iter()
        .find(|b| b.parsed.vk == vk && b.parsed.modifiers == modifiers)
    {
        return Some(ResolvedHotkeyMatch {
            action: b.action.clone(),
            shortcut: b.parsed.canonical.clone(),
            modifiers: b.parsed.modifiers,
            is_implicit_plus_ten: false,
        });
    }

    // One-way Numpad fallback: if top-row `1` or `Alt+1` is bound, pressing `Num1` or `Alt+Num1`
    // also works. Explicitly binding `Num1` NEVER secretly hijacks top-row `1` or `Alt+1`.
    if let Some((top_row_vk, pressed_label)) = numpad_to_top_row_vk(vk) {
        if let Some(b) = cfg
            .bindings
            .iter()
            .find(|b| b.parsed.vk == top_row_vk && b.parsed.modifiers == modifiers)
        {
            return Some(ResolvedHotkeyMatch {
                action: b.action.clone(),
                shortcut: format_modified_shortcut_label(modifiers, pressed_label),
                modifiers,
                is_implicit_plus_ten: false,
            });
        }
    }

    // Automatic +10 expansion (L10..L18)
    if cfg.numpad_plus_ten {
        let digit_info: Option<(u32, bool, u32, u32, String)> = if (0x31..=0x39).contains(&vk) {
            let d = vk - 0x30;
            Some((d, false, vk, 0x60 + d, d.to_string()))
        } else if (0x61..=0x69).contains(&vk) {
            let d = vk - 0x60;
            Some((d, true, 0x30 + d, vk, format!("Num{d}")))
        } else {
            None
        };

        if let Some((digit, is_numpad, top_vk, num_vk, key_label)) = digit_info {
            let expanded_idx = digit - 1 + 9; // 9..17 -> L10..L18
            if cfg.respect_allegro_env
                && cfg.board_layer_count > 0
                && expanded_idx >= cfg.board_layer_count
            {
                return None;
            }

            let base_action = format!("layer:{}", digit - 1);
            let matches_base_vk = |bound_vk: u32| -> bool {
                if is_numpad {
                    // Numpad mirrors top-row one-way, or matches explicit Numpad binding.
                    bound_vk == num_vk || bound_vk == top_vk
                } else {
                    // Top-row keys NEVER trigger off an explicit Numpad-only binding.
                    bound_vk == top_vk
                }
            };

            // Case A: Bare digit base (`1..9` or `Num1..9`) -> Alt+digit / Ctrl+digit
            if modifiers == MOD_CTRL || modifiers == MOD_ALT {
                if cfg.respect_allegro_env
                    && modifiers == MOD_CTRL
                    && cfg.env_profile.ctrl_bound_vks.contains(&top_vk)
                {
                    return None;
                }
                let has_bare_base = cfg.bindings.iter().any(|b| {
                    b.action == base_action
                        && b.parsed.modifiers == 0
                        && matches_base_vk(b.parsed.vk)
                });
                if has_bare_base {
                    return Some(ResolvedHotkeyMatch {
                        action: format!("layer:{expanded_idx}"),
                        shortcut: format_modified_shortcut_label(modifiers, &key_label),
                        modifiers,
                        is_implicit_plus_ten: true,
                    });
                }
            }

            // Case B: Alt Zero-Conflict base (`Alt+1..9`) -> Alt+Shift+1..9 (never touches Ctrl+1..9)
            if modifiers == (MOD_ALT | MOD_SHIFT) {
                let has_alt_base = cfg.bindings.iter().any(|b| {
                    b.action == base_action
                        && b.parsed.modifiers == MOD_ALT
                        && matches_base_vk(b.parsed.vk)
                });
                if has_alt_base {
                    return Some(ResolvedHotkeyMatch {
                        action: format!("layer:{expanded_idx}"),
                        shortcut: format_modified_shortcut_label(modifiers, &key_label),
                        modifiers,
                        is_implicit_plus_ten: true,
                    });
                }
            }
        }
    }

    None
}

/// Fetches live Allegro funckeys, aliases, and conductive layer count on a background thread
/// (zero polling timers, safe on SPB 16.6-25.1) so the keyboard hook accurately respects user env.
pub fn refresh_env_profile_async(app: AppHandle) {
    if LAYER_HOOK_CONFIG
        .lock()
        .map(|cfg| cfg.bindings.is_empty())
        .unwrap_or(true)
    {
        return;
    }
    if LAYER_ENV_REFRESHING.swap(true, Ordering::SeqCst) {
        return;
    }
    let _ = thread::Builder::new()
        .name("boomflow-allegro-layer-env-sync".into())
        .spawn(move || {
            let res = bridge::execute_allegro_command(
                &app,
                "boomflow_LV_GetEnvKeyProfile",
                vec![],
                Some(SKILL_TOOL_NAME),
                false,
                8_000,
            );
            if let Ok(cmd_res) = res {
                if let Ok(val) = parse_skill_json_ok(
                    &cmd_res,
                    "LAYER_VIEW_ENV_INVALID",
                    "Failed to parse Allegro env key profile.",
                    "LAYER_VIEW_ENV_FAILED",
                    "Failed to read Allegro env key profile.",
                ) {
                    let (layer_count, profile) = parse_allegro_env_profile_value(&val);
                    let fk_cnt =
                        profile.single_char_funckeys.len() + profile.multi_char_funckeys.len();
                    let ctrl_cnt = profile.ctrl_bound_vks.len();
                    let status_snapshot = if let Ok(mut cfg) = LAYER_HOOK_CONFIG.lock() {
                        if layer_count > 0 {
                            cfg.board_layer_count = layer_count;
                        }
                        cfg.env_profile = profile;
                        let bound_count = cfg.bindings.len();
                        if bound_count > 0 {
                            let env_conflicts =
                                collect_env_conflicts(&cfg.bindings, &cfg.env_profile);
                            Some((
                                cfg.only_allegro_or_boomflow,
                                bound_count,
                                cfg.last_warning.clone(),
                                env_conflicts,
                            ))
                        } else {
                            None
                        }
                    } else {
                        None
                    };
                    if let Some((only_scoped, bound_count, warning, env_conflicts)) =
                        status_snapshot
                    {
                        let active = !LAYER_HOOK_PAUSED.load(Ordering::Relaxed);
                        let _ = app.emit(
                            LAYER_VIEW_STATUS_EVENT,
                            LayerViewHotkeyStatus {
                                active,
                                supported: true,
                                only_allegro_or_boomflow: only_scoped,
                                bound_count,
                                warning,
                                env_conflicts,
                            },
                        );
                    }
                    bridge::emit_log(
                        &app,
                        format!(
                            "[layer-hotkey] synced Allegro env profile (layers={}, funckeys={}, ctrl_bindings={})",
                            layer_count, fk_cnt, ctrl_cnt
                        ),
                    );
                }
            }
            LAYER_ENV_REFRESHING.store(false, Ordering::SeqCst);
        });
}

#[cfg(windows)]
mod win_layer_hook {
    use std::{
        cell::RefCell,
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
        classify_allegro_options_labels, is_allegro_command_bar_title, is_allegro_process_path,
        is_printable_bare_vk, is_text_input_window_class, resolve_hotkey_match,
        AllegroCommandState, LayerDispatchEvent, LAYER_DISPATCH_TX, LAYER_HOOK_CONFIG,
        LAYER_HOOK_PAUSED, MOD_ALT, MOD_CTRL, MOD_SHIFT, TRIGGER_DEBOUNCE,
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
    const VK_CAPITAL: i32 = 0x14;
    const VK_LWIN: i32 = 0x5B;
    const VK_RWIN: i32 = 0x5C;

    const GW_OWNER: u32 = 4;
    const GWL_STYLE: i32 = -16;
    const WS_VISIBLE: u32 = 0x1000_0000;

    const PROCESS_QUERY_LIMITED_INFORMATION: u32 = 0x1000;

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
        hwnd_active: Hwnd,
        hwnd_focus: Hwnd,
        hwnd_capture: Hwnd,
        hwnd_menu_owner: Hwnd,
        hwnd_move_size: Hwnd,
        hwnd_caret: Hwnd,
        rc_caret: Rect,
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

    #[derive(Clone, Copy)]
    struct CachedForeground {
        hwnd: usize,
        pid: u32,
        source: Option<&'static str>,
    }

    #[derive(Clone, Copy, Default)]
    struct CachedOptionsBar {
        main_hwnd: usize,
        options_hwnd: usize,
    }

    thread_local! {
        static FG_CACHE: RefCell<Option<CachedForeground>> = const { RefCell::new(None) };
        static OPTIONS_CACHE: RefCell<CachedOptionsBar> = RefCell::new(CachedOptionsBar::default());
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
        fn GetKeyState(n_virt_key: i32) -> i16;
        fn GetForegroundWindow() -> Hwnd;
        fn GetWindowThreadProcessId(hwnd: Hwnd, lpdw_process_id: *mut u32) -> u32;
        fn GetGUIThreadInfo(id_thread: u32, lpgui: *mut GuiThreadInfo) -> i32;
        fn GetClassNameW(hwnd: Hwnd, lp_class_name: *mut u16, n_max_count: i32) -> i32;
        fn GetWindowTextW(hwnd: Hwnd, lp_string: *mut u16, n_max_count: i32) -> i32;
        fn GetWindow(hwnd: Hwnd, u_cmd: u32) -> Hwnd;
        fn GetParent(hwnd: Hwnd) -> Hwnd;
        fn GetWindowLongW(hwnd: Hwnd, n_index: i32) -> i32;
        fn IsWindow(hwnd: Hwnd) -> i32;
        fn EnumChildWindows(
            hwnd_parent: Hwnd,
            lp_enum_func: unsafe extern "system" fn(Hwnd, Lparam) -> i32,
            l_param: Lparam,
        ) -> i32;
        fn EnumThreadWindows(
            dw_thread_id: u32,
            lpfn: unsafe extern "system" fn(Hwnd, Lparam) -> i32,
            l_param: Lparam,
        ) -> i32;
    }

    #[link(name = "kernel32")]
    extern "system" {
        fn GetCurrentThreadId() -> u32;
        fn GetModuleHandleW(lp_module_name: *const u16) -> Hinstance;
        fn OpenProcess(dw_desired_access: u32, b_inherit_handle: i32, dw_process_id: u32)
            -> Handle;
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

    fn caps_lock_on() -> bool {
        unsafe { (GetKeyState(VK_CAPITAL) & 1) != 0 }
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

    fn hwnd_class_name(hwnd: Hwnd) -> String {
        if hwnd.is_null() {
            return String::new();
        }
        let mut buf = [0u16; 128];
        let len = unsafe { GetClassNameW(hwnd, buf.as_mut_ptr(), buf.len() as i32) };
        if len <= 0 {
            return String::new();
        }
        String::from_utf16_lossy(&buf[..len as usize])
    }

    fn hwnd_window_text(hwnd: Hwnd) -> String {
        if hwnd.is_null() {
            return String::new();
        }
        let mut buf = [0u16; 160];
        let len = unsafe { GetWindowTextW(hwnd, buf.as_mut_ptr(), buf.len() as i32) };
        if len <= 0 {
            return String::new();
        }
        String::from_utf16_lossy(&buf[..len as usize])
    }

    fn has_ws_visible_style(hwnd: Hwnd) -> bool {
        if hwnd.is_null() {
            return false;
        }
        let style = unsafe { GetWindowLongW(hwnd, GWL_STYLE) as u32 };
        (style & WS_VISIBLE) != 0
    }

    fn is_owned_modal_or_dialog(hwnd_fg: Hwnd) -> bool {
        if hwnd_fg.is_null() {
            return false;
        }
        if is_text_input_window_class(&hwnd_class_name(hwnd_fg)) {
            return true;
        }
        let owner = unsafe { GetWindow(hwnd_fg, GW_OWNER) };
        !owner.is_null()
    }

    fn is_command_bar_focused(mut hwnd: Hwnd, root_fg: Hwnd) -> bool {
        for _ in 0..8 {
            if hwnd.is_null() || hwnd == root_fg {
                break;
            }
            if is_allegro_command_bar_title(&hwnd_window_text(hwnd)) {
                return true;
            }
            hwnd = unsafe { GetParent(hwnd) };
        }
        false
    }

    /// Returns true if the foreground Allegro window is focused on a text/edit control,
    /// Qt CommandBar, active text caret, or owned/modal dialog (#32770 / popup).
    fn is_allegro_text_input_focused(hwnd_fg: Hwnd, fg_tid: u32) -> bool {
        if is_owned_modal_or_dialog(hwnd_fg) {
            return true;
        }
        if fg_tid == 0 {
            return false;
        }
        let mut gui: GuiThreadInfo = unsafe { std::mem::zeroed() };
        gui.cb_size = size_of::<GuiThreadInfo>() as u32;
        let ok = unsafe { GetGUIThreadInfo(fg_tid, &mut gui) };
        if ok == 0 {
            return false;
        }
        if !gui.hwnd_caret.is_null() {
            return true;
        }
        if !gui.hwnd_focus.is_null() {
            if is_text_input_window_class(&hwnd_class_name(gui.hwnd_focus)) {
                return true;
            }
            if is_command_bar_focused(gui.hwnd_focus, hwnd_fg) {
                return true;
            }
        }
        false
    }

    struct FormCheckCtx {
        found: bool,
    }

    unsafe extern "system" fn enum_find_form_child(hwnd: Hwnd, l_param: Lparam) -> i32 {
        let ctx = &mut *(l_param as *mut FormCheckCtx);
        if hwnd_class_name(hwnd) == "FormChildWClass" {
            ctx.found = true;
            return 0;
        }
        1
    }

    fn contains_form_child(hwnd: Hwnd) -> bool {
        let mut ctx = FormCheckCtx { found: false };
        unsafe {
            EnumChildWindows(
                hwnd,
                enum_find_form_child,
                (&mut ctx as *mut FormCheckCtx) as Lparam,
            );
        }
        ctx.found
    }

    struct OptionsFindCtx {
        main_hwnd: Hwnd,
        found: Hwnd,
    }

    unsafe extern "system" fn enum_find_options_child(hwnd: Hwnd, l_param: Lparam) -> i32 {
        let ctx = &mut *(l_param as *mut OptionsFindCtx);
        let title = hwnd_window_text(hwnd);
        let lower = title.trim().to_ascii_lowercase();
        if lower == "optionsbar" || (lower == "options" && contains_form_child(hwnd)) {
            ctx.found = hwnd;
            return 0;
        }
        1
    }

    unsafe extern "system" fn enum_find_floating_options(hwnd: Hwnd, l_param: Lparam) -> i32 {
        let ctx = &mut *(l_param as *mut OptionsFindCtx);
        if hwnd == ctx.main_hwnd {
            return 1;
        }
        let title = hwnd_window_text(hwnd);
        let lower = title.trim().to_ascii_lowercase();
        if (lower == "optionsbar" || lower == "options" || lower.ends_with(" options"))
            && contains_form_child(hwnd)
        {
            ctx.found = hwnd;
            return 0;
        }
        1
    }

    fn find_options_bar_hwnd(hwnd_fg: Hwnd, fg_tid: u32) -> Option<Hwnd> {
        let mut ctx = OptionsFindCtx {
            main_hwnd: hwnd_fg,
            found: std::ptr::null_mut(),
        };
        unsafe {
            EnumChildWindows(
                hwnd_fg,
                enum_find_options_child,
                (&mut ctx as *mut OptionsFindCtx) as Lparam,
            );
        }
        if !ctx.found.is_null() {
            return Some(ctx.found);
        }
        if fg_tid != 0 {
            unsafe {
                EnumThreadWindows(
                    fg_tid,
                    enum_find_floating_options,
                    (&mut ctx as *mut OptionsFindCtx) as Lparam,
                );
            }
            if !ctx.found.is_null() {
                return Some(ctx.found);
            }
        }
        None
    }

    struct OptionsLabelsCtx {
        has_form_child: bool,
        labels: Vec<String>,
    }

    unsafe extern "system" fn enum_collect_options_labels(hwnd: Hwnd, l_param: Lparam) -> i32 {
        let ctx = &mut *(l_param as *mut OptionsLabelsCtx);
        let cls = hwnd_class_name(hwnd);
        if cls == "FormChildWClass" {
            ctx.has_form_child = true;
            return 1;
        }
        if cls != "Static" && cls != "Button" {
            return 1;
        }
        // Check WS_VISIBLE on the control and its direct parent form (not IsWindowVisible),
        // so auto-hidden/collapsed OptionsBar still reports accurate active command labels.
        if !has_ws_visible_style(hwnd) {
            return 1;
        }
        let parent = GetParent(hwnd);
        if !parent.is_null() && !has_ws_visible_style(parent) {
            return 1;
        }
        let text = hwnd_window_text(hwnd);
        let trimmed = text.trim();
        if !trimmed.is_empty() {
            ctx.labels.push(trimmed.to_string());
        }
        1
    }

    fn inspect_options_bar_state(options_hwnd: Hwnd) -> AllegroCommandState {
        let mut ctx = OptionsLabelsCtx {
            has_form_child: false,
            labels: Vec::with_capacity(24),
        };
        unsafe {
            EnumChildWindows(
                options_hwnd,
                enum_collect_options_labels,
                (&mut ctx as *mut OptionsLabelsCtx) as Lparam,
            );
        }
        if !ctx.has_form_child {
            return AllegroCommandState::Unknown;
        }
        classify_allegro_options_labels(&ctx.labels)
    }

    fn detect_allegro_options_state(hwnd_fg: Hwnd, fg_tid: u32) -> AllegroCommandState {
        let fg_raw = hwnd_fg as usize;
        let cached_opt = OPTIONS_CACHE.with(|cell| {
            let c = cell.borrow();
            if c.main_hwnd == fg_raw && c.options_hwnd != 0 {
                Some(c.options_hwnd as Hwnd)
            } else {
                None
            }
        });

        if let Some(opt_hwnd) = cached_opt {
            if unsafe { IsWindow(opt_hwnd) } != 0 {
                let state = inspect_options_bar_state(opt_hwnd);
                if state != AllegroCommandState::Unknown {
                    return state;
                }
            }
            OPTIONS_CACHE.with(|cell| {
                *cell.borrow_mut() = CachedOptionsBar::default();
            });
        }

        if let Some(opt_hwnd) = find_options_bar_hwnd(hwnd_fg, fg_tid) {
            let state = inspect_options_bar_state(opt_hwnd);
            if state != AllegroCommandState::Unknown {
                OPTIONS_CACHE.with(|cell| {
                    *cell.borrow_mut() = CachedOptionsBar {
                        main_hwnd: fg_raw,
                        options_hwnd: opt_hwnd as usize,
                    };
                });
                return state;
            }
        }

        AllegroCommandState::Unknown
    }

    /// Classifies foreground window with fast thread-local `(hwnd, pid)` caching so non-matched
    /// Allegro keystrokes incur zero `OpenProcess` overhead (~1us total).
    /// Returns `(Option<(source, hwnd, tid)>, window_changed)`.
    fn classify_foreground_window_cached() -> (Option<(&'static str, Hwnd, u32)>, bool) {
        let hwnd = unsafe { GetForegroundWindow() };
        if hwnd.is_null() {
            return (None, false);
        }
        let mut fg_pid = 0u32;
        let fg_tid = unsafe { GetWindowThreadProcessId(hwnd, &mut fg_pid) };
        if fg_pid == 0 {
            return (None, false);
        }
        let hwnd_raw = hwnd as usize;

        let hit = FG_CACHE.with(|cell| {
            if let Some(c) = *cell.borrow() {
                if c.hwnd == hwnd_raw && c.pid == fg_pid {
                    return Some(c.source.map(|src| (src, hwnd, fg_tid)));
                }
            }
            None
        });
        if let Some(cached) = hit {
            return (cached, false);
        }

        let source = if fg_pid == std::process::id() {
            Some("boomflow")
        } else {
            let handle = unsafe { OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, 0, fg_pid) };
            if handle.is_null() {
                None
            } else {
                let mut buf = [0u16; 512];
                let mut len = buf.len() as u32;
                let ok =
                    unsafe { QueryFullProcessImageNameW(handle, 0, buf.as_mut_ptr(), &mut len) };
                unsafe {
                    CloseHandle(handle);
                }
                if ok == 0 || len == 0 {
                    None
                } else {
                    let exe_path = String::from_utf16_lossy(&buf[..len as usize]);
                    if is_allegro_process_path(&exe_path) {
                        Some("allegro")
                    } else {
                        None
                    }
                }
            }
        };

        FG_CACHE.with(|cell| {
            *cell.borrow_mut() = Some(CachedForeground {
                hwnd: hwnd_raw,
                pid: fg_pid,
                source,
            });
        });

        (source.map(|src| (src, hwnd, fg_tid)), true)
    }

    // NOTE: NEVER inject synthetic unassigned VK events (e.g. SendInput with 0xE8) into
    // Cadence Allegro (`allegro.exe` / `cdsQtGui64.dll`): Allegro 17.2's Qt4/Win32 keyboard
    // handler crashes immediately on synthetic `WM_SYSKEYDOWN(0xE8)` with `scan=0`.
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
            let was_swallowed = if let Ok(mut cfg) = LAYER_HOOK_CONFIG.try_lock() {
                cfg.held_vks.remove(&kb.vk_code)
            } else {
                false
            };
            // Swallow matching primary KEYUP/SYSKEYUP for keys whose KEYDOWN we consumed so
            // Allegro never sees an orphaned key-up; modifier keys are never in `held_vks`.
            if was_swallowed {
                return 1;
            }
            return CallNextHookEx(std::ptr::null_mut(), n_code, w_param, l_param);
        }

        if w_param != WM_KEYDOWN && w_param != WM_SYSKEYDOWN {
            return CallNextHookEx(std::ptr::null_mut(), n_code, w_param, l_param);
        }

        if LAYER_HOOK_PAUSED.load(Ordering::Relaxed) {
            return CallNextHookEx(std::ptr::null_mut(), n_code, w_param, l_param);
        }

        let Some(modifiers) = current_modifier_mask() else {
            return CallNextHookEx(std::ptr::null_mut(), n_code, w_param, l_param);
        };

        let (fg_info, fg_changed) = classify_foreground_window_cached();

        let Ok(mut cfg) = LAYER_HOOK_CONFIG.try_lock() else {
            return CallNextHookEx(std::ptr::null_mut(), n_code, w_param, l_param);
        };

        if fg_changed {
            cfg.typing_state.reset_command_buffer();
            cfg.typing_state.recent_interactive_funckey_at = None;
            cfg.typing_state.last_options_state = None;
        }

        let now = Instant::now();
        let is_allegro_fg = matches!(fg_info, Some(("allegro", _, _)));
        let respect_env = cfg.respect_allegro_env;

        let matched = resolve_hotkey_match(&cfg, kb.vk_code, modifiers);

        let Some(resolved) = matched else {
            // Observe non-layer keystrokes in Allegro only when bare printable keys are bound,
            // so Alt Zero-Conflict mode leaves every bare Allegro keystroke 100% untouched.
            if is_allegro_fg && respect_env && cfg.has_bare_printable_binding {
                let caps = caps_lock_on();
                let cfg_ref = &mut *cfg;
                let last_opt = cfg_ref
                    .typing_state
                    .last_options_state
                    .unwrap_or(AllegroCommandState::Unknown);
                cfg_ref.typing_state.observe_passthrough_key(
                    kb.vk_code,
                    modifiers,
                    caps,
                    now,
                    &cfg_ref.env_profile,
                    last_opt,
                );
            }
            return CallNextHookEx(std::ptr::null_mut(), n_code, w_param, l_param);
        };

        let only_scoped = cfg.only_allegro_or_boomflow;
        let include_ref_plane = cfg.include_ref_plane;
        let sync_active_layer = cfg.sync_active_layer;
        let signal_only = cfg.signal_only;

        let fg_source = if only_scoped {
            match fg_info {
                Some((src, hwnd_fg, fg_tid)) => {
                    if src == "allegro" {
                        let no_ctrl_alt = (resolved.modifiers & (MOD_CTRL | MOD_ALT)) == 0;
                        let pass_through = if is_owned_modal_or_dialog(hwnd_fg) {
                            true
                        } else if no_ctrl_alt && is_allegro_text_input_focused(hwnd_fg, fg_tid) {
                            true
                        } else if respect_env
                            && ((no_ctrl_alt && is_printable_bare_vk(kb.vk_code))
                                || (resolved.is_implicit_plus_ten
                                    && resolved.modifiers == MOD_CTRL))
                        {
                            let cfg_ref = &mut *cfg;
                            let opt_state = detect_allegro_options_state(hwnd_fg, fg_tid);
                            cfg_ref.typing_state.observe_options_state(opt_state);

                            let busy_now = match opt_state {
                                AllegroCommandState::Busy => true,
                                AllegroCommandState::Idle => false,
                                AllegroCommandState::Unknown => {
                                    cfg_ref.typing_state.tracked_cmd_active
                                }
                            };

                            if cfg_ref
                                .typing_state
                                .is_command_typing(now, &cfg_ref.env_profile)
                                || cfg_ref
                                    .typing_state
                                    .in_interactive_grace(now, &cfg_ref.env_profile)
                                || busy_now
                            {
                                let caps = caps_lock_on();
                                cfg_ref.typing_state.observe_passthrough_key(
                                    kb.vk_code,
                                    modifiers,
                                    caps,
                                    now,
                                    &cfg_ref.env_profile,
                                    opt_state,
                                );
                                true
                            } else {
                                false
                            }
                        } else {
                            false
                        };

                        if pass_through {
                            return CallNextHookEx(std::ptr::null_mut(), n_code, w_param, l_param);
                        }
                    }
                    src
                }
                None => {
                    return CallNextHookEx(std::ptr::null_mut(), n_code, w_param, l_param);
                }
            }
        } else {
            fg_info.map(|(src, _, _)| src).unwrap_or("global")
        };

        let already_held = !cfg.held_vks.insert(kb.vk_code);
        if already_held {
            return 1;
        }

        if let Some((ref prev_action, prev_at)) = cfg.last_trigger {
            if prev_action == &resolved.action && now.duration_since(prev_at) < TRIGGER_DEBOUNCE {
                return 1;
            }
        }
        cfg.last_trigger = Some((resolved.action.clone(), now));
        drop(cfg);

        if let Ok(tx_guard) = LAYER_DISPATCH_TX.try_lock() {
            if let Some(ref tx) = *tx_guard {
                let _ = tx.try_send(LayerDispatchEvent {
                    action: resolved.action,
                    shortcut: resolved.shortcut,
                    source: fg_source,
                    include_ref_plane,
                    sync_active_layer,
                    signal_only,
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
                .name("boomflow-allegro-layer-hotkey".into())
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
                .map_err(|e| format!("Failed to spawn layer hotkey hook thread: {e}"))?;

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
                    Err("Layer hotkey hook thread exited unexpectedly during startup.".into())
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

/// Immediately pauses the Allegro Layer keyboard hook and signals its message loop to unhook
/// without acquiring any blocking mutexes (safe to call on the UI main thread during exit).
pub fn signal_hotkey_shutdown_now() {
    LAYER_HOOK_PAUSED.store(true, Ordering::SeqCst);
    #[cfg(windows)]
    win_layer_hook::signal_stop_async();
}

struct LayerHotkeyRuntimeInner {
    #[cfg(windows)]
    hook: Option<win_layer_hook::HookRunner>,
    dispatcher: Option<JoinHandle<()>>,
}

pub struct LayerHotkeyState {
    inner: Mutex<LayerHotkeyRuntimeInner>,
}

impl LayerHotkeyState {
    pub fn new() -> Self {
        Self {
            inner: Mutex::new(LayerHotkeyRuntimeInner {
                #[cfg(windows)]
                hook: None,
                dispatcher: None,
            }),
        }
    }

    pub fn shutdown(&self) {
        self.shutdown_internal(true);
    }

    pub fn shutdown_for_exit(&self) {
        self.shutdown_internal(false);
    }

    fn shutdown_internal(&self, wait_dispatcher: bool) {
        LAYER_HOOK_PAUSED.store(true, Ordering::SeqCst);
        if let Ok(mut cfg) = LAYER_HOOK_CONFIG.try_lock() {
            cfg.bindings.clear();
            cfg.has_bare_printable_binding = false;
            cfg.held_vks.clear();
            cfg.typing_state = AllegroTypingState::default();
            cfg.env_profile = AllegroEnvProfile::default();
            cfg.board_layer_count = 0;
        }
        if let Ok(mut tx_slot) = LAYER_DISPATCH_TX.try_lock() {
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
            win_layer_hook::signal_stop_async();
        }
    }

    pub fn sync_config(
        &self,
        app: &AppHandle,
        payload: LayerViewHotkeyConfigPayload,
    ) -> CommandResult<LayerViewHotkeyStatus> {
        #[cfg(not(windows))]
        {
            let _ = (app, payload);
            return Ok(LayerViewHotkeyStatus {
                active: false,
                supported: false,
                only_allegro_or_boomflow: true,
                bound_count: 0,
                warning: Some("Layer hotkeys are only supported on Windows.".into()),
                env_conflicts: Vec::new(),
            });
        }

        #[cfg(windows)]
        {
            let mut active_bindings = Vec::new();
            let mut seen_combos: HashSet<(u8, u32)> = HashSet::new();
            let mut warnings: Vec<String> = Vec::new();

            for item in payload.bindings {
                let action = item.action.trim().to_ascii_lowercase();
                if !is_valid_layer_action(&action) {
                    continue;
                }
                if item.shortcut.trim().is_empty() {
                    continue;
                }
                match parse_layer_shortcut(&item.shortcut) {
                    Ok(parsed) => {
                        if !seen_combos.insert((parsed.modifiers, parsed.vk)) {
                            warnings.push(format!("Duplicate shortcut ignored: {}", parsed.canonical));
                            continue;
                        }
                        active_bindings.push(ActiveLayerBinding { action, parsed });
                    }
                    Err(err) => warnings.push(err),
                }
            }

            let bound_count = active_bindings.len();
            let should_run = payload.enabled && bound_count > 0;

            if !should_run {
                self.shutdown();
                bridge::emit_log(
                    app,
                    format!(
                        "[layer-hotkey] inactive (enabled={}, bound={})",
                        payload.enabled, bound_count
                    ),
                );
                return Ok(LayerViewHotkeyStatus {
                    active: false,
                    supported: true,
                    only_allegro_or_boomflow: payload.only_allegro_or_boomflow,
                    bound_count,
                    warning: if warnings.is_empty() {
                        None
                    } else {
                        Some(warnings.join("; "))
                    },
                    env_conflicts: Vec::new(),
                });
            }

            let warning_str = if warnings.is_empty() {
                None
            } else {
                Some(warnings.join("; "))
            };

            let (need_env_refresh, env_conflicts) = {
                let mut cfg = LAYER_HOOK_CONFIG.lock().map_err(|_| {
                    CommandError::new(
                        "LAYER_HOTKEY_LOCK_ERR",
                        "Failed to lock layer hotkey configuration.",
                        "",
                    )
                })?;
                cfg.only_allegro_or_boomflow = payload.only_allegro_or_boomflow;
                cfg.include_ref_plane = payload.include_ref_plane;
                cfg.sync_active_layer = payload.sync_active_layer;
                cfg.signal_only = payload.signal_only;
                cfg.numpad_plus_ten = payload.numpad_plus_ten;
                cfg.respect_allegro_env = payload.respect_allegro_env;
                cfg.has_bare_printable_binding = active_bindings.iter().any(|b| {
                    (b.parsed.modifiers & (MOD_CTRL | MOD_ALT)) == 0
                        && is_printable_bare_vk(b.parsed.vk)
                });
                let conflicts = collect_env_conflicts(&active_bindings, &cfg.env_profile);
                cfg.bindings = active_bindings;
                cfg.last_warning = warning_str.clone();
                cfg.held_vks.clear();
                cfg.typing_state.reset_command_buffer();
                (!cfg.env_profile.loaded, conflicts)
            };

            LAYER_HOOK_PAUSED.store(payload.paused, Ordering::SeqCst);

            let mut inner = self.inner.lock().map_err(|_| {
                CommandError::new(
                    "LAYER_HOTKEY_LOCK_ERR",
                    "Failed to lock layer hotkey runtime.",
                    "",
                )
            })?;
            let was_hook_inactive = inner.hook.is_none();

            if inner.dispatcher.is_none() {
                let (tx, rx) = mpsc::sync_channel::<LayerDispatchEvent>(16);
                if let Ok(mut tx_slot) = LAYER_DISPATCH_TX.lock() {
                    *tx_slot = Some(tx);
                }
                let app_handle = app.clone();
                let dispatcher = thread::Builder::new()
                    .name("boomflow-allegro-layer-dispatch".into())
                    .spawn(move || {
                        while let Ok(evt) = rx.recv() {
                            bridge::emit_log(
                                &app_handle,
                                format!(
                                    "[layer-hotkey] trigger {} -> {} (source={})",
                                    evt.shortcut, evt.action, evt.source
                                ),
                            );
                            let res = execute_action_inner(
                                &app_handle,
                                &evt.action,
                                evt.include_ref_plane,
                                evt.sync_active_layer,
                                evt.signal_only,
                            );
                            let emitted = match res {
                                Ok(ctx) => LayerViewHotkeyAppliedEvent {
                                    action: evt.action,
                                    shortcut: evt.shortcut,
                                    source: evt.source.to_string(),
                                    context: Some(ctx),
                                    error: None,
                                },
                                Err(err) => {
                                    bridge::emit_log(
                                        &app_handle,
                                        format!(
                                            "[layer-hotkey] error {} -> {}: {}",
                                            evt.shortcut, evt.action, err.message
                                        ),
                                    );
                                    LayerViewHotkeyAppliedEvent {
                                        action: evt.action,
                                        shortcut: evt.shortcut,
                                        source: evt.source.to_string(),
                                        context: None,
                                        error: Some(err.message),
                                    }
                                }
                            };
                            let _ = app_handle.emit(LAYER_VIEW_APPLIED_EVENT, emitted);
                        }
                    })
                    .map_err(|e| {
                        CommandError::new(
                            "LAYER_HOTKEY_DISPATCH_ERR",
                            "Failed to start layer hotkey dispatcher thread.",
                            e.to_string(),
                        )
                    })?;
                inner.dispatcher = Some(dispatcher);
            }

            if inner.hook.is_none() {
                match win_layer_hook::HookRunner::start() {
                    Ok(runner) => {
                        inner.hook = Some(runner);
                        bridge::emit_log(
                            app,
                            format!(
                                "[layer-hotkey] WH_KEYBOARD_LL started (bound={}, paused={})",
                                bound_count, payload.paused
                            ),
                        );
                    }
                    Err(err) => {
                        bridge::emit_log(
                            app,
                            format!("[layer-hotkey] WH_KEYBOARD_LL start failed: {err}"),
                        );
                        return Ok(LayerViewHotkeyStatus {
                            active: false,
                            supported: true,
                            only_allegro_or_boomflow: payload.only_allegro_or_boomflow,
                            bound_count,
                            warning: Some(err),
                            env_conflicts,
                        });
                    }
                }
            }

            if need_env_refresh || was_hook_inactive {
                refresh_env_profile_async(app.clone());
            }

            Ok(LayerViewHotkeyStatus {
                active: inner.hook.is_some() && !payload.paused,
                supported: true,
                only_allegro_or_boomflow: payload.only_allegro_or_boomflow,
                bound_count,
                warning: warning_str,
                env_conflicts,
            })
        }
    }
}

pub struct LayerHotkeyModule;

impl RuntimeModule for LayerHotkeyModule {
    fn name(&self) -> &'static str {
        "allegro-layer-hotkey"
    }

    fn on_shutdown(&self, app: &AppHandle) {
        if let Some(state) = app.try_state::<LayerHotkeyState>() {
            state.shutdown_for_exit();
        }
    }
}

#[tauri::command]
pub async fn layer_view_sync_hotkeys(
    app: AppHandle,
    payload: LayerViewHotkeyConfigPayload,
) -> CommandResult<LayerViewHotkeyStatus> {
    tauri::async_runtime::spawn_blocking(move || {
        app.state::<LayerHotkeyState>().sync_config(&app, payload)
    })
    .await
    .map_err(|e| CommandError::new("LAYER_HOTKEY_JOIN_ERR", "Layer hotkey sync failed.", e.to_string()))?
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parse_layer_shortcut_accepts_top_row_digits_numpad_and_modifiers() {
        let d1 = parse_layer_shortcut("1").expect("1");
        assert_eq!(d1.vk, b'1' as u32);
        assert_eq!(d1.modifiers, 0);
        assert_eq!(d1.canonical, "1");
        assert_eq!(d1.is_numpad_digit, Some(1));

        let minus = parse_layer_shortcut("-").expect("-");
        assert_eq!(minus.vk, 0xBD);
        assert_eq!(minus.modifiers, 0);

        let eq = parse_layer_shortcut("=").expect("=");
        assert_eq!(eq.vk, 0xBB);
        assert_eq!(eq.modifiers, 0);

        let tilde = parse_layer_shortcut("~").expect("~");
        assert_eq!(tilde.vk, 0xC0);
        assert_eq!(tilde.modifiers, 0);
        assert_eq!(tilde.canonical, "~");

        let bq = parse_layer_shortcut("`").expect("backquote");
        assert_eq!(bq.vk, 0xC0);
        assert_eq!(bq.canonical, "~");

        let n1 = parse_layer_shortcut("Num1").expect("Num1");
        assert_eq!(n1.vk, 0x61);
        assert_eq!(n1.modifiers, 0);
        assert_eq!(n1.canonical, "Num1");
        assert_eq!(n1.is_numpad_digit, Some(1));

        let nplus = parse_layer_shortcut("Num+").expect("Num+");
        assert_eq!(nplus.vk, 0x6B);
        assert_eq!(nplus.canonical, "Num+");

        let nminus = parse_layer_shortcut("Num-").expect("Num-");
        assert_eq!(nminus.vk, 0x6D);
        assert_eq!(nminus.canonical, "Num-");

        let altq = parse_layer_shortcut("alt+q").expect("Alt+Q");
        assert_eq!(altq.vk, b'Q' as u32);
        assert_eq!(altq.modifiers, MOD_ALT);
        assert_eq!(altq.canonical, "Alt+Q");

        let comma = parse_layer_shortcut(",").expect(",");
        assert_eq!(comma.vk, 0xBC);
        assert_eq!(comma.modifiers, 0);
        assert_eq!(comma.canonical, ",");

        let period = parse_layer_shortcut(".").expect(".");
        assert_eq!(period.vk, 0xBE);
        assert_eq!(period.modifiers, 0);
        assert_eq!(period.canonical, ".");

        let shift_comma = parse_layer_shortcut("Shift+,").expect("Shift+,");
        assert_eq!(shift_comma.vk, 0xBC);
        assert_eq!(shift_comma.modifiers, MOD_SHIFT);
        assert_eq!(shift_comma.canonical, "Shift+,");

        let shift_period = parse_layer_shortcut("Shift+.").expect("Shift+.");
        assert_eq!(shift_period.vk, 0xBE);
        assert_eq!(shift_period.modifiers, MOD_SHIFT);
        assert_eq!(shift_period.canonical, "Shift+.");

        let lbracket = parse_layer_shortcut("[").expect("[");
        assert_eq!(lbracket.vk, 0xDB);
        assert_eq!(lbracket.modifiers, 0);

        let rbracket = parse_layer_shortcut("]").expect("]");
        assert_eq!(rbracket.vk, 0xDD);
        assert_eq!(rbracket.modifiers, 0);

        let pgup = parse_layer_shortcut("PageUp").expect("PageUp");
        assert_eq!(pgup.vk, 0x21);
        assert_eq!(pgup.modifiers, 0);

        let pgdn = parse_layer_shortcut("PageDown").expect("PageDown");
        assert_eq!(pgdn.vk, 0x22);
        assert_eq!(pgdn.modifiers, 0);

        let bare_q = parse_layer_shortcut("Q").expect("bare Q");
        assert_eq!(bare_q.vk, b'Q' as u32);
        assert_eq!(bare_q.modifiers, 0);
        assert_eq!(bare_q.canonical, "Q");
        assert!(is_printable_bare_vk(bare_q.vk));

        let semi = parse_layer_shortcut(";").expect(";");
        assert_eq!(semi.vk, 0xBA);
        assert_eq!(semi.modifiers, 0);

        let slash = parse_layer_shortcut("/").expect("/");
        assert_eq!(slash.vk, 0xBF);
        assert_eq!(slash.modifiers, 0);

        let space = parse_layer_shortcut("Space").expect("Space");
        assert_eq!(space.vk, 0x20);
        assert_eq!(space.modifiers, 0);
        assert!(is_printable_bare_vk(space.vk));

        let up = parse_layer_shortcut("Up").expect("Up");
        assert_eq!(up.vk, 0x26);
        assert_eq!(up.modifiers, 0);
        assert!(!is_printable_bare_vk(up.vk));

        assert!(parse_layer_shortcut("Win+1").is_err());
        assert!(parse_layer_shortcut("Alt+F4").is_err());
        assert!(parse_layer_shortcut("Ctrl+F4").is_err());
        assert!(parse_layer_shortcut("Alt+Tab").is_err());
        assert!(parse_layer_shortcut("Alt+Shift+Tab").is_err());
        assert!(parse_layer_shortcut("Alt+Space").is_err());
        assert!(parse_layer_shortcut("Ctrl+Alt+Delete").is_err());
        assert!(parse_layer_shortcut("Shift+F10").is_err());
        assert!(parse_layer_shortcut("Ctrl+Space").is_err());
        assert!(parse_layer_shortcut("Shift+Space").is_err());
        assert!(parse_layer_shortcut("Ctrl+.").is_err());
        assert!(parse_layer_shortcut("Ctrl+C").is_err());
        assert!(parse_layer_shortcut("Ctrl+V").is_err());
        assert!(parse_layer_shortcut("Ctrl+S").is_err());
        assert!(parse_layer_shortcut("Ctrl+Z").is_err());
        assert!(parse_layer_shortcut("Ctrl+Shift+Z").is_err());
        assert!(parse_layer_shortcut("Ctrl+K").is_err());
        assert!(parse_layer_shortcut("Ctrl+R").is_err());
        assert!(parse_layer_shortcut("Ctrl+Shift+I").is_err());
        assert!(parse_layer_shortcut("Ctrl+=").is_err());
        assert!(parse_layer_shortcut("Ctrl+-").is_err());
        assert!(parse_layer_shortcut("Ctrl+0").is_err());
        assert!(parse_layer_shortcut("F5").is_err());
        assert!(parse_layer_shortcut("F12").is_err());
    }

    #[test]
    fn allegro_env_conflict_detection_flags_immediate_keys_only() {
        let env_json = json!({
            "ok": true,
            "layerCount": 6,
            "funckeys": [
                { "key": "w", "cmd": "add connect" },
                { "key": " ", "cmd": "iangle 90" },
                { "key": "F1", "cmd": "help" },
                { "key": "~1", "cmd": "pop bbdrill;pop swap;subclass top" },
                { "key": "-", "cmd": "subclass --" }
            ],
            "aliases": ["1", "5", "x", "Pgup", "F9"],
            "aliasItems": [
                { "key": "1", "cmd": "replay w1.scr" },
                { "key": "Pgup", "cmd": "zoom in" },
                { "key": "F9", "cmd": "zoom fit" }
            ]
        });
        let (_, profile) = parse_allegro_env_profile_value(&env_json);
        let bindings = vec![
            ActiveLayerBinding {
                action: "layer:0".into(),
                parsed: parse_layer_shortcut("1").unwrap(),
            },
            ActiveLayerBinding {
                action: "step:prev".into(),
                parsed: parse_layer_shortcut(",").unwrap(),
            },
            ActiveLayerBinding {
                action: "preset:swap".into(),
                parsed: parse_layer_shortcut("W").unwrap(),
            },
            ActiveLayerBinding {
                action: "overlay:silk".into(),
                parsed: parse_layer_shortcut("Space").unwrap(),
            },
            ActiveLayerBinding {
                action: "film:prev".into(),
                parsed: parse_layer_shortcut("PageUp").unwrap(),
            },
            ActiveLayerBinding {
                action: "film:next".into(),
                parsed: parse_layer_shortcut("F1").unwrap(),
            },
        ];
        let conflicts = collect_env_conflicts(&bindings, &profile);
        let conflict_actions: Vec<&str> = conflicts.iter().map(|c| c.action.as_str()).collect();
        // Plain numeric `alias 1` requires Enter in Allegro so `1` must NOT trigger false warning; `,` has no conflict.
        assert_eq!(
            conflict_actions,
            vec!["preset:swap", "overlay:silk", "film:prev", "film:next"]
        );
        assert_eq!(conflicts[0].allegro_cmd, "add connect");
        assert_eq!(conflicts[1].allegro_key, "Space");
        assert_eq!(conflicts[2].allegro_cmd, "zoom in");
        assert_eq!(conflicts[3].allegro_cmd, "help");
    }

    #[test]
    fn top_row_and_numpad_mirror_and_expand_plus_ten() {
        let mut cfg = LayerHookSharedConfig::default();
        cfg.numpad_plus_ten = true;
        cfg.respect_allegro_env = true;
        cfg.board_layer_count = 12;
        cfg.bindings.push(ActiveLayerBinding {
            action: "layer:0".into(),
            parsed: parse_layer_shortcut("1").unwrap(),
        });
        cfg.bindings.push(ActiveLayerBinding {
            action: "layer:2".into(),
            parsed: parse_layer_shortcut("3").unwrap(),
        });
        cfg.bindings.push(ActiveLayerBinding {
            action: "step:prev".into(),
            parsed: parse_layer_shortcut("-").unwrap(),
        });
        cfg.bindings.push(ActiveLayerBinding {
            action: "step:next".into(),
            parsed: parse_layer_shortcut("=").unwrap(),
        });

        // Direct top-row 1 & one-way mirrored Numpad 1 both map to layer:0
        assert_eq!(resolve_hotkey_match(&cfg, 0x31, 0).unwrap().action, "layer:0");
        assert_eq!(resolve_hotkey_match(&cfg, 0x61, 0).unwrap().action, "layer:0");
        // Direct -/= and one-way mirrored Num-/Num+
        assert_eq!(resolve_hotkey_match(&cfg, 0xBD, 0).unwrap().action, "step:prev");
        assert_eq!(resolve_hotkey_match(&cfg, 0x6D, 0).unwrap().action, "step:prev");
        assert_eq!(resolve_hotkey_match(&cfg, 0xBB, 0).unwrap().action, "step:next");
        assert_eq!(resolve_hotkey_match(&cfg, 0x6B, 0).unwrap().action, "step:next");

        // Both Ctrl+1 / Ctrl+Num1 and Alt+1 / Alt+Num1 expand to L10 (layer:9) when no env conflict
        let m1_top = resolve_hotkey_match(&cfg, 0x31, MOD_CTRL).expect("Ctrl+1");
        assert_eq!(m1_top.action, "layer:9");
        assert_eq!(m1_top.shortcut, "Ctrl+1");
        assert!(m1_top.is_implicit_plus_ten);

        let m1_num = resolve_hotkey_match(&cfg, 0x61, MOD_CTRL).expect("Ctrl+Num1");
        assert_eq!(m1_num.action, "layer:9");
        assert_eq!(m1_num.shortcut, "Ctrl+Num1");

        let m1_alt = resolve_hotkey_match(&cfg, 0x31, MOD_ALT).expect("Alt+1");
        assert_eq!(m1_alt.action, "layer:9");
        assert_eq!(m1_alt.shortcut, "Alt+1");

        let m3 = resolve_hotkey_match(&cfg, 0x33, MOD_CTRL).expect("Ctrl+3");
        assert_eq!(m3.action, "layer:11");
    }

    #[test]
    fn explicit_numpad_binding_does_not_hijack_top_row_digits() {
        let mut cfg = LayerHookSharedConfig::default();
        cfg.numpad_plus_ten = true;
        cfg.respect_allegro_env = true;
        cfg.board_layer_count = 12;
        cfg.bindings.push(ActiveLayerBinding {
            action: "layer:0".into(),
            parsed: parse_layer_shortcut("Num1").unwrap(),
        });
        // Numpad 1 & Alt+Num1 / Ctrl+Num1 work
        assert_eq!(resolve_hotkey_match(&cfg, 0x61, 0).unwrap().action, "layer:0");
        assert_eq!(
            resolve_hotkey_match(&cfg, 0x61, MOD_ALT).unwrap().action,
            "layer:9"
        );
        assert_eq!(
            resolve_hotkey_match(&cfg, 0x61, MOD_CTRL).unwrap().action,
            "layer:9"
        );
        // Top-row 1, Alt+1, Ctrl+1 must NEVER be hijacked by explicit Num1 binding
        assert!(resolve_hotkey_match(&cfg, 0x31, 0).is_none());
        assert!(resolve_hotkey_match(&cfg, 0x31, MOD_ALT).is_none());
        assert!(resolve_hotkey_match(&cfg, 0x31, MOD_CTRL).is_none());
    }

    #[test]
    fn alt_safe_mode_mirrors_numpad_expands_alt_shift_and_ignores_bare_or_ctrl() {
        let mut cfg = LayerHookSharedConfig::default();
        cfg.numpad_plus_ten = true;
        cfg.respect_allegro_env = true;
        cfg.board_layer_count = 12;
        cfg.bindings.push(ActiveLayerBinding {
            action: "layer:0".into(),
            parsed: parse_layer_shortcut("Alt+1").unwrap(),
        });
        cfg.bindings.push(ActiveLayerBinding {
            action: "layer:2".into(),
            parsed: parse_layer_shortcut("Alt+3").unwrap(),
        });
        cfg.bindings.push(ActiveLayerBinding {
            action: "layer:3".into(),
            parsed: parse_layer_shortcut("Alt+4").unwrap(),
        });
        cfg.bindings.push(ActiveLayerBinding {
            action: "layer:bot".into(),
            parsed: parse_layer_shortcut("Alt+0").unwrap(),
        });
        cfg.bindings.push(ActiveLayerBinding {
            action: "step:prev".into(),
            parsed: parse_layer_shortcut("Alt+-").unwrap(),
        });
        cfg.bindings.push(ActiveLayerBinding {
            action: "step:next".into(),
            parsed: parse_layer_shortcut("Alt+=").unwrap(),
        });
        cfg.bindings.push(ActiveLayerBinding {
            action: "preset:all_etch".into(),
            parsed: parse_layer_shortcut("Alt+~").unwrap(),
        });

        // Bare digits, -, =, ~ and Ctrl+1..9 are 100% untouched
        assert!(resolve_hotkey_match(&cfg, 0x31, 0).is_none());
        assert!(resolve_hotkey_match(&cfg, 0x61, 0).is_none());
        assert!(resolve_hotkey_match(&cfg, 0xBD, 0).is_none());
        assert!(resolve_hotkey_match(&cfg, 0xBB, 0).is_none());
        assert!(resolve_hotkey_match(&cfg, 0xC0, 0).is_none());
        assert!(resolve_hotkey_match(&cfg, 0x31, MOD_CTRL).is_none());
        assert!(resolve_hotkey_match(&cfg, 0x61, MOD_CTRL).is_none());

        // Alt+1 / Alt+Num1 / Alt+- / Alt+Num- / Alt+= / Alt+Num+ / Alt+~ all match
        assert_eq!(resolve_hotkey_match(&cfg, 0x31, MOD_ALT).unwrap().action, "layer:0");
        let alt_num1 = resolve_hotkey_match(&cfg, 0x61, MOD_ALT).expect("Alt+Num1");
        assert_eq!(alt_num1.action, "layer:0");
        assert_eq!(alt_num1.shortcut, "Alt+Num1");
        assert_eq!(resolve_hotkey_match(&cfg, 0x6D, MOD_ALT).unwrap().action, "step:prev");
        assert_eq!(resolve_hotkey_match(&cfg, 0x6B, MOD_ALT).unwrap().action, "step:next");
        assert_eq!(
            resolve_hotkey_match(&cfg, 0xC0, MOD_ALT).unwrap().action,
            "preset:all_etch"
        );

        // Alt+Shift+1..3 (and Alt+Shift+Num1) expand to L10..L12; Alt+Shift+4 passes through on 12L board
        let l10 = resolve_hotkey_match(&cfg, 0x31, MOD_ALT | MOD_SHIFT).expect("Alt+Shift+1");
        assert_eq!(l10.action, "layer:9");
        assert_eq!(l10.shortcut, "Alt+Shift+1");
        assert!(l10.is_implicit_plus_ten);

        let l10_num =
            resolve_hotkey_match(&cfg, 0x61, MOD_ALT | MOD_SHIFT).expect("Alt+Shift+Num1");
        assert_eq!(l10_num.action, "layer:9");
        assert_eq!(l10_num.shortcut, "Alt+Shift+Num1");

        assert_eq!(
            resolve_hotkey_match(&cfg, 0x33, MOD_ALT | MOD_SHIFT)
                .unwrap()
                .action,
            "layer:11"
        );
        assert!(resolve_hotkey_match(&cfg, 0x34, MOD_ALT | MOD_SHIFT).is_none());
    }

    #[test]
    fn plus_ten_expansion_respects_allegro_env_ctrl_and_layer_count() {
        let env_json = json!({
            "ok": true,
            "layerCount": 12,
            "funckeys": [
                { "key": "~1", "cmd": "pop bbdrill;pop swap;subclass top" },
                { "key": "~2", "cmd": "pop bbdrill;pop swap;subclass bottom" },
                { "key": "w", "cmd": "add connect" },
                { "key": "d", "cmd": "done" }
            ],
            "aliases": ["g5", "5", "12", "~Z"]
        });
        let (layer_count, profile) = parse_allegro_env_profile_value(&env_json);
        let mut cfg = LayerHookSharedConfig::default();
        cfg.numpad_plus_ten = true;
        cfg.respect_allegro_env = true;
        cfg.board_layer_count = layer_count;
        cfg.env_profile = profile;
        cfg.bindings.push(ActiveLayerBinding {
            action: "layer:0".into(),
            parsed: parse_layer_shortcut("1").unwrap(),
        });
        cfg.bindings.push(ActiveLayerBinding {
            action: "layer:2".into(),
            parsed: parse_layer_shortcut("3").unwrap(),
        });
        cfg.bindings.push(ActiveLayerBinding {
            action: "layer:3".into(),
            parsed: parse_layer_shortcut("4").unwrap(),
        });

        // Ctrl+1 conflicts with Allegro `funckey ~1`, so it must pass through to Allegro
        assert!(resolve_hotkey_match(&cfg, 0x31, MOD_CTRL).is_none());
        assert!(resolve_hotkey_match(&cfg, 0x61, MOD_CTRL).is_none());
        // Alt+1 remains available for L10 (index 9 < 12)
        assert_eq!(resolve_hotkey_match(&cfg, 0x31, MOD_ALT).unwrap().action, "layer:9");
        // Ctrl+3 is not bound in env and index 11 < 12 -> allowed when idle
        assert_eq!(resolve_hotkey_match(&cfg, 0x33, MOD_CTRL).unwrap().action, "layer:11");
        // Layer 13 (index 12) does not exist on a 12-layer board -> never swallow Ctrl+4/Alt+4
        assert!(resolve_hotkey_match(&cfg, 0x34, MOD_CTRL).is_none());
        assert!(resolve_hotkey_match(&cfg, 0x34, MOD_ALT).is_none());
    }

    #[test]
    fn options_bar_classifier_separates_idle_modes_from_interactive_commands() {
        // General Edit / Etch Edit idle (`mini.form` TILE DFLT)
        assert_eq!(
            classify_allegro_options_labels(&["Active Class and Subclass:".into()]),
            AllegroCommandState::Idle
        );
        assert_eq!(
            classify_allegro_options_labels(&[
                "Active Class and Subclass:".into(),
                "Dim active layer".into(),
                "Dim color assignments".into(),
            ]),
            AllegroCommandState::Idle
        );
        // Placement Edit idle (`plcappm_mini.form`)
        assert_eq!(
            classify_allegro_options_labels(&[
                "Active Class and Subclass:".into(),
                "Dim active layer".into(),
                "Mirror".into(),
                "Place by refdes:".into(),
            ]),
            AllegroCommandState::Idle
        );
        // Shape Edit idle (`appm_se_msm.form`)
        assert_eq!(
            classify_allegro_options_labels(&[
                "Active Class and Subclass:".into(),
                "Enable zone boundary editing".into(),
                "Segment commands".into(),
            ]),
            AllegroCommandState::Idle
        );

        // `add connect` routing (`acon_mini.form`) -> Busy
        assert_eq!(
            classify_allegro_options_labels(&[
                "Act".into(),
                "Via".into(),
                "Net:".into(),
                "Line width:".into(),
                "Bubble:".into(),
            ]),
            AllegroCommandState::Busy
        );
        // `slide` -> Busy
        assert_eq!(
            classify_allegro_options_labels(&[
                "Active etch subclass:".into(),
                "Net:".into(),
                "Min Corner Size:".into(),
                "Clip dangling clines".into(),
            ]),
            AllegroCommandState::Busy
        );
        // `add text` -> Busy even though it shows "Active Class and Subclass:"
        assert_eq!(
            classify_allegro_options_labels(&[
                "Active Class and Subclass:".into(),
                "Mirror".into(),
                "Text block:".into(),
                "Text just:".into(),
            ]),
            AllegroCommandState::Busy
        );
        // `add line` -> Busy
        assert_eq!(
            classify_allegro_options_labels(&[
                "Active Class and Subclass:".into(),
                "Line lock:".into(),
                "Line width:".into(),
            ]),
            AllegroCommandState::Busy
        );
        // `delete` -> Busy
        assert_eq!(
            classify_allegro_options_labels(&["Ripup etch".into(), "Clines".into()]),
            AllegroCommandState::Busy
        );
        // Empty -> Unknown
        assert_eq!(classify_allegro_options_labels(&[]), AllegroCommandState::Unknown);
    }

    #[test]
    fn typing_state_preserves_g5_g10_gg_ix_and_fast_done_to_layer_switch() {
        let env_json = json!({
            "ok": true,
            "layerCount": 12,
            "funckeys": [
                { "key": "w", "cmd": "add connect #" },
                { "key": "d", "cmd": "done" },
                { "key": "q", "cmd": "oops" },
                { "key": "gg", "cmd": "define grid" },
                { "key": "zc", "cmd": "zcopy shape" },
                { "key": "w5", "cmd": "replay w5.scr" }
            ],
            "aliases": ["g5", "g10", "5", "12", "ix"]
        });
        let (_, profile) = parse_allegro_env_profile_value(&env_json);
        let mut st = AllegroTypingState::default();
        let t0 = Instant::now();

        // 1. Typing `g` -> `5` -> `Enter`: `5` sees command_typing == true, Enter clears it
        st.observe_passthrough_key(b'G' as u32, 0, false, t0, &profile, AllegroCommandState::Idle);
        assert!(st.is_command_typing(t0 + Duration::from_millis(80), &profile));
        st.observe_passthrough_key(
            b'5' as u32,
            0,
            false,
            t0 + Duration::from_millis(80),
            &profile,
            AllegroCommandState::Idle,
        );
        assert_eq!(st.cmd_buf, "g5");
        assert!(st.is_command_typing(t0 + Duration::from_millis(120), &profile));
        st.observe_passthrough_key(
            0x0D,
            0,
            false,
            t0 + Duration::from_millis(150),
            &profile,
            AllegroCommandState::Idle,
        );
        assert!(!st.is_command_typing(t0 + Duration::from_millis(160), &profile));

        // 2. Typing `gg` (terminal multi-char funckey) auto-clears command buffer immediately
        st.observe_passthrough_key(
            b'G' as u32,
            0,
            false,
            t0 + Duration::from_millis(300),
            &profile,
            AllegroCommandState::Idle,
        );
        assert_eq!(st.cmd_buf, "g");
        st.observe_passthrough_key(
            b'G' as u32,
            0,
            false,
            t0 + Duration::from_millis(360),
            &profile,
            AllegroCommandState::Idle,
        );
        assert!(st.cmd_buf.is_empty());

        // 3. Pressing `w` (`add connect`) enters interactive grace + tracked_cmd_active,
        //    then pressing `d` (`done`) clears both immediately so `1` works with zero delay!
        st.observe_passthrough_key(
            b'W' as u32,
            0,
            false,
            t0 + Duration::from_millis(500),
            &profile,
            AllegroCommandState::Idle,
        );
        assert!(st.cmd_buf.is_empty());
        assert!(st.tracked_cmd_active);
        assert!(st.in_interactive_grace(t0 + Duration::from_millis(540), &profile));

        st.observe_passthrough_key(
            b'D' as u32,
            0,
            false,
            t0 + Duration::from_millis(600),
            &profile,
            AllegroCommandState::Busy,
        );
        assert!(!st.tracked_cmd_active);
        assert!(!st.in_interactive_grace(t0 + Duration::from_millis(610), &profile));
        assert!(!st.is_command_typing(t0 + Duration::from_millis(610), &profile));

        // 4. Typing `ix -5` keeps command_typing active across Space and `-`, expires after 3s
        st.observe_passthrough_key(
            b'I' as u32,
            0,
            false,
            t0 + Duration::from_millis(700),
            &profile,
            AllegroCommandState::Idle,
        );
        st.observe_passthrough_key(
            b'X' as u32,
            0,
            false,
            t0 + Duration::from_millis(750),
            &profile,
            AllegroCommandState::Idle,
        );
        st.observe_passthrough_key(
            0x20,
            0,
            false,
            t0 + Duration::from_millis(800),
            &profile,
            AllegroCommandState::Idle,
        );
        st.observe_passthrough_key(
            0xBD,
            0,
            false,
            t0 + Duration::from_millis(850),
            &profile,
            AllegroCommandState::Idle,
        );
        assert_eq!(st.cmd_buf, "ix -");
        assert!(st.is_command_typing(t0 + Duration::from_millis(900), &profile));
        assert!(!st.is_command_typing(t0 + Duration::from_secs(5), &profile));

        // 5. Typing `x 10,2.5` preserves command_typing across `,` (0xBC) and `.` (0xBE)
        st.observe_passthrough_key(b'X' as u32, 0, false, t0 + Duration::from_secs(6), &profile, AllegroCommandState::Idle);
        st.observe_passthrough_key(0x20, 0, false, t0 + Duration::from_millis(6050), &profile, AllegroCommandState::Idle);
        st.observe_passthrough_key(b'1' as u32, 0, false, t0 + Duration::from_millis(6100), &profile, AllegroCommandState::Idle);
        st.observe_passthrough_key(0xBC, 0, false, t0 + Duration::from_millis(6150), &profile, AllegroCommandState::Idle);
        st.observe_passthrough_key(b'2' as u32, 0, false, t0 + Duration::from_millis(6200), &profile, AllegroCommandState::Idle);
        st.observe_passthrough_key(0xBE, 0, false, t0 + Duration::from_millis(6250), &profile, AllegroCommandState::Idle);
        st.observe_passthrough_key(b'5' as u32, 0, false, t0 + Duration::from_millis(6300), &profile, AllegroCommandState::Idle);
        assert_eq!(st.cmd_buf, "x 1,2.5");
        assert!(st.is_command_typing(t0 + Duration::from_millis(6350), &profile));
        st.observe_passthrough_key(0x0D, 0, false, t0 + Duration::from_millis(6400), &profile, AllegroCommandState::Idle);
        assert!(!st.is_command_typing(t0 + Duration::from_millis(6450), &profile));

        // Bare `,` / `.` when idle must NOT accidentally start command-typing mode
        st.observe_passthrough_key(0xBC, 0, false, t0 + Duration::from_millis(6500), &profile, AllegroCommandState::Idle);
        st.observe_passthrough_key(0xBE, 0, false, t0 + Duration::from_millis(6550), &profile, AllegroCommandState::Idle);
        assert!(st.cmd_buf.is_empty());
    }

    #[test]
    fn text_input_class_filter_protects_edit_and_dialogs_only() {
        assert!(is_text_input_window_class("Edit"));
        assert!(is_text_input_window_class("ComboBox"));
        assert!(is_text_input_window_class("RichEdit20W"));
        assert!(is_text_input_window_class("#32770"));
        assert!(!is_text_input_window_class("QWidget"));
        assert!(!is_text_input_window_class("Allegro Venture PCB Designer Suite"));
    }

    #[test]
    fn allegro_process_filter_excludes_capture_and_browsers() {
        assert!(is_allegro_process_path(
            r"C:\Cadence\SPB_17.2\tools\bin\allegro.exe"
        ));
        assert!(is_allegro_process_path(r"D:\SPB_25.1\tools\bin\apd.exe"));
        assert!(!is_allegro_process_path(
            r"C:\Cadence\SPB_17.2\tools\capture\capture.exe"
        ));
        assert!(!is_allegro_process_path(r"C:\Windows\System32\notepad.exe"));
    }

    #[cfg(windows)]
    #[test]
    fn windows_layer_ll_hook_starts_and_stops_cleanly() {
        let runner = win_layer_hook::HookRunner::start().expect("start WH_KEYBOARD_LL");
        runner.stop();
    }

    #[test]
    fn layer_view_skill_is_pure_ascii_for_spb166() {
        let manifest = std::path::Path::new(env!("CARGO_MANIFEST_DIR"));
        let skill_path = manifest.join("../../Cadence/allegro/tools/layer_view.il");
        let content = std::fs::read_to_string(&skill_path).expect("read layer_view.il");
        assert!(
            content.is_ascii(),
            "layer_view.il must stay strictly pure ASCII for Allegro SPB 16.6 compatibility"
        );
        assert!(
            content.contains("boomflow_lv_active_side_scope")
                && content.contains("boomflow_lv_toggle_process_overlay(\"soldermask\""),
            "layer_view.il sticky process overlays must be side-aware (e.g. bottom-only soldermask when viewing BOTTOM)"
        );
    }

    #[test]
    fn layer_view_hook_never_injects_synthetic_keys_into_allegro() {
        let src = include_str!("layer_view.rs");
        assert!(
            !src.contains(concat!("fn ", "SendInput(")),
            "layer_view.rs must NEVER inject synthetic keys (e.g. VK 0xE8) into Allegro 17.2"
        );
    }
}
