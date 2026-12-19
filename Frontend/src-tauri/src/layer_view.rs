//! BoomFlow Allegro Quick Layer & Visibility Engine + Persistent Window-Scoped Hotkey Hook.
//!
//! Bridges `Cadence/allegro/tools/layer_view.il` (and `quick_export.il` for one-click
//! artwork film setup), maintains a dedicated `SetWindowsHookExW(WH_KEYBOARD_LL)` keyboard
//! hook scoped to Allegro/BoomFlow foreground windows, and executes matched hotkey actions
//! directly against the live Allegro bridge on a serialized dispatcher thread — so hotkeys
//! remain instantaneous even when BoomFlow is on HomeView or minimized.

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
use serde_json::{json, Value};
use tauri::{AppHandle, Emitter, Manager};

use crate::{
    bridge,
    error::{CommandError, CommandResult},
    runtime::RuntimeModule,
    util::parse_skill_json_ok,
};

pub const LAYER_VIEW_APPLIED_EVENT: &str = "allegro-layer:applied";
const SKILL_TOOL_NAME: &str = "layer_view";
const QUICK_EXPORT_SKILL_TOOL: &str = "quick_export";

const MOD_CTRL: u8 = 0x01;
const MOD_ALT: u8 = 0x02;
const MOD_SHIFT: u8 = 0x04;
const TRIGGER_DEBOUNCE: Duration = Duration::from_millis(85);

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
    #[serde(default)]
    pub paused: bool,
    #[serde(default)]
    pub bindings: Vec<LayerViewHotkeyBindingInput>,
}

fn default_true() -> bool {
    true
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
    serde_json::from_value(val).map_err(|err| {
        CommandError::new(
            "LAYER_VIEW_CONTEXT_DECODE_FAILED",
            "Failed to decode Layer View board context.",
            err.to_string(),
        )
    })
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

#[derive(Default)]
struct LayerHookSharedConfig {
    only_allegro_or_boomflow: bool,
    include_ref_plane: bool,
    sync_active_layer: bool,
    signal_only: bool,
    numpad_plus_ten: bool,
    bindings: Vec<ActiveLayerBinding>,
    held_vks: HashSet<u32>,
    last_trigger: Option<(String, Instant)>,
}

static LAYER_HOOK_CONFIG: LazyLock<Mutex<LayerHookSharedConfig>> =
    LazyLock::new(|| Mutex::new(LayerHookSharedConfig::default()));
static LAYER_HOOK_PAUSED: AtomicBool = AtomicBool::new(false);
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

fn vk_from_layer_key_token(raw: &str) -> Option<(u32, &'static str, bool, Option<u8>)> {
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
            return Some((b as u32, LETTERS[(b - b'A') as usize], false, None));
        }
        if b.is_ascii_digit() {
            const DIGITS: [&str; 10] = ["0", "1", "2", "3", "4", "5", "6", "7", "8", "9"];
            let d = b - b'0';
            return Some((b as u32, DIGITS[d as usize], true, Some(d)));
        }
    }

    match upper.as_str() {
        "F1" => Some((0x70, "F1", true, None)),
        "F2" => Some((0x71, "F2", true, None)),
        "F3" => Some((0x72, "F3", true, None)),
        "F4" => Some((0x73, "F4", true, None)),
        "F5" => Some((0x74, "F5", true, None)),
        "F6" => Some((0x75, "F6", true, None)),
        "F7" => Some((0x76, "F7", true, None)),
        "F8" => Some((0x77, "F8", true, None)),
        "F9" => Some((0x78, "F9", true, None)),
        "F10" => Some((0x79, "F10", true, None)),
        "F11" => Some((0x7A, "F11", true, None)),
        "F12" => Some((0x7B, "F12", true, None)),
        // Pure Numpad keys are allowed without modifiers for ergonomic layer switching.
        "NUM0" | "NUMPAD0" => Some((0x60, "Num0", true, Some(0))),
        "NUM1" | "NUMPAD1" => Some((0x61, "Num1", true, Some(1))),
        "NUM2" | "NUMPAD2" => Some((0x62, "Num2", true, Some(2))),
        "NUM3" | "NUMPAD3" => Some((0x63, "Num3", true, Some(3))),
        "NUM4" | "NUMPAD4" => Some((0x64, "Num4", true, Some(4))),
        "NUM5" | "NUMPAD5" => Some((0x65, "Num5", true, Some(5))),
        "NUM6" | "NUMPAD6" => Some((0x66, "Num6", true, Some(6))),
        "NUM7" | "NUMPAD7" => Some((0x67, "Num7", true, Some(7))),
        "NUM8" | "NUMPAD8" => Some((0x68, "Num8", true, Some(8))),
        "NUM9" | "NUMPAD9" => Some((0x69, "Num9", true, Some(9))),
        "NUM+" | "NUMADD" | "NUMPADADD" => Some((0x6B, "Num+", true, None)),
        "NUM-" | "NUMSUB" | "NUMSUBTRACT" | "NUMPADSUBTRACT" => Some((0x6D, "Num-", true, None)),
        "NUM*" | "NUMMUL" | "NUMPADMULTIPLY" => Some((0x6A, "Num*", true, None)),
        "NUM/" | "NUMDIV" | "NUMPADDIVIDE" => Some((0x6F, "Num/", true, None)),
        "NUM." | "NUMDECIMAL" | "NUMPADDECIMAL" => Some((0x6E, "Num.", true, None)),
        "PAGEUP" | "PGUP" => Some((0x21, "PageUp", false, None)),
        "PAGEDOWN" | "PGDN" => Some((0x22, "PageDown", false, None)),
        "-" | "MINUS" => Some((0xBD, "-", true, None)),
        "=" | "EQUAL" | "PLUS" => Some((0xBB, "=", true, None)),
        "[" | "BRACKETLEFT" => Some((0xDB, "[", false, None)),
        "]" | "BRACKETRIGHT" => Some((0xDD, "]", false, None)),
        ";" | "SEMICOLON" => Some((0xBA, ";", false, None)),
        "'" | "QUOTE" => Some((0xDE, "'", false, None)),
        "," | "COMMA" => Some((0xBC, ",", false, None)),
        "." | "PERIOD" => Some((0xBE, ".", false, None)),
        "/" | "SLASH" => Some((0xBF, "/", false, None)),
        "`" | "~" | "BACKQUOTE" | "TILDE" => Some((0xC0, "~", true, None)),
        "\\" | "BACKSLASH" => Some((0xDC, "\\", false, None)),
        _ => None,
    }
}

/// Parses and validates a layer-view shortcut such as `"Num1"`, `"Num+"`, `"Ctrl+Num1"`, `"Alt+Q"`, `"F8"`.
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
    let mut main_key: Option<(u32, &'static str, bool, Option<u8>)> = None;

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

    let (vk, key_label, allow_unmodified, is_numpad_digit) =
        main_key.ok_or_else(|| "Shortcut must include a primary key.".to_string())?;

    if !allow_unmodified && (modifiers & (MOD_CTRL | MOD_ALT)) == 0 {
        return Err(
            "Letter/symbol keys require Ctrl or Alt (0-9, -, =, Numpad, and F1-F12 can be bound directly).".into(),
        );
    }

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

/// Maps top-row digit/step keys (`0`-`9`, `-`, `=`) to their Numpad equivalents and vice versa
/// so both laptop top-row keys (below F1-F12) and full-size Numpad keys work out of the box.
fn mirrored_digit_or_step_vk(vk: u32) -> Option<(u32, &'static str)> {
    match vk {
        0x30 => Some((0x60, "0")),
        0x31 => Some((0x61, "1")),
        0x32 => Some((0x62, "2")),
        0x33 => Some((0x63, "3")),
        0x34 => Some((0x64, "4")),
        0x35 => Some((0x65, "5")),
        0x36 => Some((0x66, "6")),
        0x37 => Some((0x67, "7")),
        0x38 => Some((0x68, "8")),
        0x39 => Some((0x69, "9")),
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
        0xBD => Some((0x6D, "-")),
        0x6D => Some((0xBD, "Num-")),
        0xBB => Some((0x6B, "=")),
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

/// Matches a pressed `(vk, modifiers)` against configured bindings, supporting:
/// 1. Exact `(vk, modifiers)` match
/// 2. Dual-keyboard mirror for bare `0`-`9`/`-`/`=` <-> `Num0`-`Num9`/`Num-`/`Num+`
/// 3. Automatic `Ctrl + 1..9` / `Ctrl + Num1..Num9` -> `layer:9..17` (+10 layer offset) expansion
fn resolve_hotkey_match(
    cfg: &LayerHookSharedConfig,
    vk: u32,
    modifiers: u8,
) -> Option<(String, String, u8)> {
    if let Some(b) = cfg
        .bindings
        .iter()
        .find(|b| b.parsed.vk == vk && b.parsed.modifiers == modifiers)
    {
        return Some((
            b.action.clone(),
            b.parsed.canonical.clone(),
            b.parsed.modifiers,
        ));
    }

    // Dual-keyboard fallback: if top-row `1` is bound, pressing `Num1` also works (and vice versa).
    if modifiers == 0 {
        if let Some((mirror_vk, pressed_label)) = mirrored_digit_or_step_vk(vk) {
            if let Some(b) = cfg
                .bindings
                .iter()
                .find(|b| b.parsed.vk == mirror_vk && b.parsed.modifiers == 0)
            {
                return Some((b.action.clone(), pressed_label.to_string(), 0));
            }
        }
    }

    // Automatic +10 expansion: Ctrl + 1..9 or Ctrl + Num1..Num9 maps to L10..L18 (indices 9..17)
    // whenever either `digit` or `Num{digit}` is bound to `layer:(digit - 1)` without modifiers.
    if cfg.numpad_plus_ten && modifiers == MOD_CTRL {
        let digit_info: Option<(u32, u32, u32, String)> = if (0x31..=0x39).contains(&vk) {
            let d = vk - 0x30;
            Some((d, vk, 0x60 + d, format!("Ctrl+{d}")))
        } else if (0x61..=0x69).contains(&vk) {
            let d = vk - 0x60;
            Some((d, vk, 0x30 + d, format!("Ctrl+Num{d}")))
        } else {
            None
        };

        if let Some((digit, primary_vk, mirror_vk, label)) = digit_info {
            let base_action = format!("layer:{}", digit - 1);
            let has_base = cfg.bindings.iter().any(|b| {
                b.action == base_action
                    && b.parsed.modifiers == 0
                    && (b.parsed.vk == primary_vk || b.parsed.vk == mirror_vk)
            });
            if has_base {
                let expanded_idx = digit - 1 + 9; // 9..17 -> L10..L18
                return Some((format!("layer:{expanded_idx}"), label, MOD_CTRL));
            }
        }
    }

    None
}

#[cfg(windows)]
mod win_layer_hook {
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
        is_allegro_process_path, is_text_input_window_class, resolve_hotkey_match,
        LayerDispatchEvent, LAYER_DISPATCH_TX, LAYER_HOOK_CONFIG, LAYER_HOOK_PAUSED, MOD_ALT,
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
        fn GetGUIThreadInfo(id_thread: u32, lpgui: *mut GuiThreadInfo) -> i32;
        fn GetClassNameW(hwnd: Hwnd, lp_class_name: *mut u16, n_max_count: i32) -> i32;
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

    /// Returns true if the foreground Allegro window is currently focused on a Win32 text/edit
    /// input or standard modal dialog (#32770), so unmodified digit/step keys pass through safely.
    fn is_allegro_text_input_focused(hwnd_fg: Hwnd, fg_tid: u32) -> bool {
        if is_text_input_window_class(&hwnd_class_name(hwnd_fg)) {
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
        if !gui.hwnd_focus.is_null() && is_text_input_window_class(&hwnd_class_name(gui.hwnd_focus))
        {
            return true;
        }
        false
    }

    fn classify_foreground_window() -> Option<(&'static str, Hwnd, u32)> {
        let hwnd = unsafe { GetForegroundWindow() };
        if hwnd.is_null() {
            return None;
        }
        let mut fg_pid = 0u32;
        let fg_tid = unsafe { GetWindowThreadProcessId(hwnd, &mut fg_pid) };
        if fg_pid == 0 {
            return None;
        }
        if fg_pid == std::process::id() {
            return Some(("boomflow", hwnd, fg_tid));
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
        if is_allegro_process_path(&exe_path) {
            Some(("allegro", hwnd, fg_tid))
        } else {
            None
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
            if let Ok(mut cfg) = LAYER_HOOK_CONFIG.try_lock() {
                cfg.held_vks.remove(&kb.vk_code);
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

        let Ok(mut cfg) = LAYER_HOOK_CONFIG.try_lock() else {
            return CallNextHookEx(std::ptr::null_mut(), n_code, w_param, l_param);
        };

        let Some((action, shortcut, matched_mods)) = resolve_hotkey_match(&cfg, kb.vk_code, modifiers)
        else {
            return CallNextHookEx(std::ptr::null_mut(), n_code, w_param, l_param);
        };

        let only_scoped = cfg.only_allegro_or_boomflow;
        let include_ref_plane = cfg.include_ref_plane;
        let sync_active_layer = cfg.sync_active_layer;
        let signal_only = cfg.signal_only;
        let already_held = !cfg.held_vks.insert(kb.vk_code);

        let fg_info = classify_foreground_window();
        let fg_source = if only_scoped {
            match fg_info {
                Some((src, hwnd_fg, fg_tid)) => {
                    if src == "allegro"
                        && matched_mods == 0
                        && is_allegro_text_input_focused(hwnd_fg, fg_tid)
                    {
                        cfg.held_vks.remove(&kb.vk_code);
                        return CallNextHookEx(std::ptr::null_mut(), n_code, w_param, l_param);
                    }
                    src
                }
                None => {
                    cfg.held_vks.remove(&kb.vk_code);
                    return CallNextHookEx(std::ptr::null_mut(), n_code, w_param, l_param);
                }
            }
        } else {
            fg_info.map(|(src, _, _)| src).unwrap_or("global")
        };

        if already_held {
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

        if let Ok(tx_guard) = LAYER_DISPATCH_TX.try_lock() {
            if let Some(ref tx) = *tx_guard {
                let _ = tx.try_send(LayerDispatchEvent {
                    action,
                    shortcut,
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

        pub fn stop(mut self) {
            unsafe {
                PostThreadMessageW(self.thread_id, WM_QUIT, 0, 0);
            }
            if let Some(handle) = self.handle.take() {
                let _ = handle.join();
            }
        }
    }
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
        LAYER_HOOK_PAUSED.store(true, Ordering::SeqCst);
        if let Ok(mut cfg) = LAYER_HOOK_CONFIG.lock() {
            cfg.bindings.clear();
            cfg.held_vks.clear();
        }
        if let Ok(mut tx_slot) = LAYER_DISPATCH_TX.lock() {
            *tx_slot = None;
        }
        if let Ok(mut inner) = self.inner.lock() {
            #[cfg(windows)]
            if let Some(runner) = inner.hook.take() {
                runner.stop();
            }
            if let Some(disp) = inner.dispatcher.take() {
                let _ = disp.join();
            }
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
                });
            }

            {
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
                cfg.bindings = active_bindings;
                cfg.held_vks.clear();
            }

            LAYER_HOOK_PAUSED.store(payload.paused, Ordering::SeqCst);

            let mut inner = self.inner.lock().map_err(|_| {
                CommandError::new(
                    "LAYER_HOTKEY_LOCK_ERR",
                    "Failed to lock layer hotkey runtime.",
                    "",
                )
            })?;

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
                        });
                    }
                }
            }

            Ok(LayerViewHotkeyStatus {
                active: inner.hook.is_some() && !payload.paused,
                supported: true,
                only_allegro_or_boomflow: payload.only_allegro_or_boomflow,
                bound_count,
                warning: if warnings.is_empty() {
                    None
                } else {
                    Some(warnings.join("; "))
                },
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
            state.shutdown();
        }
    }
}

#[tauri::command]
pub fn layer_view_sync_hotkeys(
    app: AppHandle,
    state: tauri::State<'_, LayerHotkeyState>,
    payload: LayerViewHotkeyConfigPayload,
) -> CommandResult<LayerViewHotkeyStatus> {
    state.sync_config(&app, payload)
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

        assert!(parse_layer_shortcut("Q").is_err());
        assert!(parse_layer_shortcut("Alt+F4").is_err());
    }

    #[test]
    fn top_row_and_numpad_mirror_and_expand_plus_ten() {
        let mut cfg = LayerHookSharedConfig::default();
        cfg.numpad_plus_ten = true;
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

        // Direct top-row 1 & mirrored Numpad 1 both map to layer:0
        assert_eq!(resolve_hotkey_match(&cfg, 0x31, 0).unwrap().0, "layer:0");
        assert_eq!(resolve_hotkey_match(&cfg, 0x61, 0).unwrap().0, "layer:0");
        // Direct -/= and mirrored Num-/Num+
        assert_eq!(resolve_hotkey_match(&cfg, 0xBD, 0).unwrap().0, "step:prev");
        assert_eq!(resolve_hotkey_match(&cfg, 0x6D, 0).unwrap().0, "step:prev");
        assert_eq!(resolve_hotkey_match(&cfg, 0xBB, 0).unwrap().0, "step:next");
        assert_eq!(resolve_hotkey_match(&cfg, 0x6B, 0).unwrap().0, "step:next");

        // Both Ctrl+1 and Ctrl+Num1 expand to L10 (layer:9)
        let m1_top = resolve_hotkey_match(&cfg, 0x31, MOD_CTRL).expect("Ctrl+1");
        assert_eq!(m1_top.0, "layer:9");
        assert_eq!(m1_top.1, "Ctrl+1");

        let m1_num = resolve_hotkey_match(&cfg, 0x61, MOD_CTRL).expect("Ctrl+Num1");
        assert_eq!(m1_num.0, "layer:9");
        assert_eq!(m1_num.1, "Ctrl+Num1");

        let m3 = resolve_hotkey_match(&cfg, 0x33, MOD_CTRL).expect("Ctrl+3");
        assert_eq!(m3.0, "layer:11");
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
    }
}
