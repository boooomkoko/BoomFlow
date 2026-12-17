//! BoomFlow PCB Design QA Engine (Faithful Port of FP_QA.cxt — 28 Rules).
//!
//! Orchestrates sequential rule execution over the Allegro SKILL bridge
//! (`Cadence/allegro/tools/design_qa.il`), emits live `design-qa-progress`
//! events to the frontend, supports mid-scan cancellation, manages per-board
//! waivers in portable-aware AppData, integrates with `SessionScopeManager`
//! to guarantee zero leftover overlays/highlights on disconnect or exit, and
//! renders standalone HTML / Markdown review reports.

use std::{
    collections::{BTreeMap, HashMap},
    fs,
    path::PathBuf,
    sync::{
        atomic::{AtomicBool, Ordering},
        Arc, Mutex,
    },
    time::{Instant, SystemTime, UNIX_EPOCH},
};

use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use tauri::{AppHandle, Emitter, Manager};

use crate::{
    bridge,
    error::{CommandError, CommandResult},
    portable,
    session_scope::SessionScopeManager,
    settings,
    util::parse_skill_json_ok,
};

pub const PROGRESS_EVENT_NAME: &str = "design-qa-progress";
pub const OVERLAY_SCOPE_ID: &str = "allegro:design-qa:overlay";
const WAIVERS_FILE_NAME: &str = "design_qa_waivers.json";
const SKILL_TOOL_NAME: &str = "design_qa";

pub const FP_QA_RULE_IDS: &[&str] = &[
    // 1. 常规 / General (2)
    "general_design_unit",
    "general_check_drc",
    // 2. 封装 / Package (6)
    "package_no_refdes",
    "package_symbol_orient",
    "package_comp_origin",
    "package_no_place_bound",
    "package_pad_no_solder",
    "package_pad_no_paste",
    // 3. 设计 / Design (8)
    "design_cline_acute",
    "design_dangling_cline",
    "design_dangling_via",
    "design_dup_shape",
    "design_via_overlap",
    "design_short_cline",
    "design_anti_etch_via",
    "design_invalid_symbol",
    // 4. 电气 / Electrical (2)
    "electrical_single_net",
    "electrical_single_pin_comp",
    // 5. 工艺 / Process (10)
    "process_via_kind",
    "process_etch_on_solder",
    "process_check_silk_width",
    "process_text_direction",
    "process_refdes_no_same_layer",
    "process_line_to_pin_acute",
    "process_text_to_solder_mask",
    "process_text_mirror",
    "process_copper_rate",
    "process_nc_route_path_check",
];

// =============================================================================
// Public DTOs (1:1 TypeScript contracts exported via ts-rs)
// =============================================================================

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[cfg_attr(feature = "ts-export", derive(ts_rs::TS))]
#[serde(rename_all = "camelCase")]
pub struct DesignQaLayerInfo {
    pub index: u32,
    pub name: String,
    pub is_negative: bool,
    pub is_plane: bool,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[cfg_attr(feature = "ts-export", derive(ts_rs::TS))]
#[serde(rename_all = "camelCase")]
pub struct DesignQaArtworkFilm {
    pub name: String,
    pub is_negative: bool,
    #[serde(default)]
    pub layers: Vec<String>,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[cfg_attr(feature = "ts-export", derive(ts_rs::TS))]
#[serde(rename_all = "camelCase")]
pub struct DesignQaFilmMapping {
    #[serde(default)]
    pub silk_top: String,
    #[serde(default)]
    pub silk_bottom: String,
    #[serde(default)]
    pub solder_top: String,
    #[serde(default)]
    pub solder_bottom: String,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[cfg_attr(feature = "ts-export", derive(ts_rs::TS))]
#[serde(rename_all = "camelCase")]
pub struct DesignQaBoardStats {
    pub components: u32,
    pub vias: u32,
    pub nets: u32,
    pub drcs: u32,
    pub unrouted: u32,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[cfg_attr(feature = "ts-export", derive(ts_rs::TS))]
#[serde(rename_all = "camelCase")]
pub struct DesignQaContext {
    pub design_name: String,
    pub design_path: String,
    pub units: String,
    pub accuracy: i32,
    pub allegro_version: String,
    pub has_saved_view: bool,
    pub ref_link_side: String,
    #[serde(default)]
    pub copper_layers: Vec<DesignQaLayerInfo>,
    #[serde(default)]
    pub artwork_films: Vec<DesignQaArtworkFilm>,
    #[serde(default)]
    pub recommended_films: DesignQaFilmMapping,
    #[serde(default)]
    pub net_classes: Vec<String>,
    pub diff_pair_count: u32,
    #[serde(default)]
    pub stats: DesignQaBoardStats,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[cfg_attr(feature = "ts-export", derive(ts_rs::TS))]
#[serde(rename_all = "camelCase")]
pub struct DesignQaThresholds {
    /// SOLDERTOP_ARTWORK (empty => auto-detect via FP_QA_GetSilkSolderList)
    #[serde(default)]
    pub solder_top_artwork: String,
    /// SOLDERBOT_ARTWORK
    #[serde(default)]
    pub solder_bot_artwork: String,
    /// SILKTOP_ARTWORK
    #[serde(default)]
    pub silk_top_artwork: String,
    /// SILKBOT_ARTWORK
    #[serde(default)]
    pub silk_bot_artwork: String,
    /// PCB_THICKNESS (0.2MM .. 3.0MM, default 1.6MM)
    #[serde(default = "default_pcb_thickness")]
    pub pcb_thickness: String,
    /// OUTER_THICKNESS (0.33OZ .. 4OZ, default 1OZ)
    #[serde(default = "default_outer_thickness")]
    pub outer_thickness: String,
    /// SILK_MINWIDTH (mils, default 4.0 from Default.dfx)
    #[serde(default = "default_silk_min_width")]
    pub silk_min_width_mil: f64,
    /// ORIGIN_OFFSET (mils, default 5.0 from Default.dfx)
    #[serde(default = "default_origin_offset")]
    pub origin_offset_mil: f64,
    /// Safety cap on returned issue rows per rule over IPC
    #[serde(default = "default_max_items")]
    pub max_items: u32,
}

fn default_pcb_thickness() -> String {
    "1.6MM".to_string()
}
fn default_outer_thickness() -> String {
    "1OZ".to_string()
}
fn default_silk_min_width() -> f64 {
    4.0
}
fn default_origin_offset() -> f64 {
    5.0
}
fn default_true() -> bool {
    true
}
fn default_max_items() -> u32 {
    500
}

impl Default for DesignQaThresholds {
    fn default() -> Self {
        Self {
            solder_top_artwork: String::new(),
            solder_bot_artwork: String::new(),
            silk_top_artwork: String::new(),
            silk_bot_artwork: String::new(),
            pcb_thickness: default_pcb_thickness(),
            outer_thickness: default_outer_thickness(),
            silk_min_width_mil: default_silk_min_width(),
            origin_offset_mil: default_origin_offset(),
            max_items: default_max_items(),
        }
    }
}

impl DesignQaThresholds {
    pub fn to_skill_cfg_string(&self) -> String {
        let clean = |s: &str| s.replace(';', ",").replace('\n', "").replace('\r', "");
        let pairs = [
            format!("solderTopArtwork={}", clean(&self.solder_top_artwork)),
            format!("solderBotArtwork={}", clean(&self.solder_bot_artwork)),
            format!("silkTopArtwork={}", clean(&self.silk_top_artwork)),
            format!("silkBotArtwork={}", clean(&self.silk_bot_artwork)),
            format!("pcbThickness={}", clean(&self.pcb_thickness)),
            format!("outerThickness={}", clean(&self.outer_thickness)),
            format!("silkMinWidthMil={:.4}", self.silk_min_width_mil.max(0.1)),
            format!("originOffsetMil={:.4}", self.origin_offset_mil.max(0.1)),
            format!("maxItems={}", self.max_items.clamp(10, 5000)),
        ];
        pairs.join(";")
    }
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[cfg_attr(feature = "ts-export", derive(ts_rs::TS))]
#[serde(rename_all = "camelCase")]
pub struct DesignQaWaiverEntry {
    pub issue_id: String,
    pub rule_id: String,
    pub reason: String,
    #[cfg_attr(feature = "ts-export", ts(type = "number"))]
    pub created_at_ms: u64,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[cfg_attr(feature = "ts-export", derive(ts_rs::TS))]
#[serde(rename_all = "camelCase")]
pub struct DesignQaIssueItem {
    pub id: String,
    pub rule_id: String,
    pub severity: String, // "fail" | "warn" | "info"
    pub title: String,
    pub detail: String,
    pub layer: Option<String>,
    pub refdes: Option<String>,
    pub net: Option<String>,
    pub x: f64,
    pub y: f64,
    #[serde(default)]
    pub x_mm: f64,
    #[serde(default)]
    pub y_mm: f64,
    pub bbox: Option<[f64; 4]>,
    #[serde(default)]
    pub fixable: bool,
    #[serde(default)]
    pub waived: bool,
    #[serde(default)]
    pub waiver_reason: Option<String>,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[cfg_attr(feature = "ts-export", derive(ts_rs::TS))]
#[serde(rename_all = "camelCase")]
pub struct DesignQaRuleResult {
    pub rule_id: String,
    pub category: String, // "dfa" | "elec" | "dfm" | "si"
    pub status: String,   // "pass" | "warn" | "fail" | "error" | "skipped"
    pub issue_count: usize,
    #[serde(default)]
    pub active_count: usize,
    #[serde(default)]
    pub waived_count: usize,
    #[serde(default)]
    pub returned_count: usize,
    #[serde(default)]
    pub truncated: bool,
    #[cfg_attr(feature = "ts-export", ts(type = "number"))]
    pub duration_ms: u64,
    pub error_message: Option<String>,
    pub metrics: Option<Value>,
    #[serde(default)]
    pub items: Vec<DesignQaIssueItem>,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[cfg_attr(feature = "ts-export", derive(ts_rs::TS))]
#[serde(rename_all = "camelCase")]
pub struct DesignQaRunPayload {
    #[serde(default)]
    pub rule_ids: Vec<String>,
    #[serde(default)]
    pub profile_id: String,
    #[serde(default)]
    pub thresholds: DesignQaThresholds,
    #[serde(default)]
    pub design_name: String,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[cfg_attr(feature = "ts-export", derive(ts_rs::TS))]
#[serde(rename_all = "camelCase")]
pub struct DesignQaProgressEvent {
    pub run_id: String,
    pub current_index: usize,
    pub total_rules: usize,
    pub rule_id: String,
    pub phase: String, // "starting" | "rule_done" | "finished" | "cancelled"
    pub result: Option<DesignQaRuleResult>,
    pub cancelled: bool,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[cfg_attr(feature = "ts-export", derive(ts_rs::TS))]
#[serde(rename_all = "camelCase")]
pub struct DesignQaReport {
    pub run_id: String,
    pub design_name: String,
    pub design_path: String,
    pub units: String,
    pub profile_id: String,
    #[cfg_attr(feature = "ts-export", ts(type = "number"))]
    pub generated_at_ms: u64,
    #[cfg_attr(feature = "ts-export", ts(type = "number"))]
    pub total_duration_ms: u64,
    pub cancelled: bool,
    pub total_active_issues: usize,
    pub total_waived_issues: usize,
    pub fail_rules: usize,
    pub warn_rules: usize,
    pub pass_rules: usize,
    pub error_rules: usize,
    #[serde(default)]
    pub results: Vec<DesignQaRuleResult>,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[cfg_attr(feature = "ts-export", derive(ts_rs::TS))]
#[serde(rename_all = "camelCase")]
pub struct DesignQaFocusPayload {
    #[serde(default)]
    pub issue_id: Option<String>,
    pub x: f64,
    pub y: f64,
    pub bbox: Option<[f64; 4]>,
    pub layer: Option<String>,
    pub refdes: Option<String>,
    pub net: Option<String>,
    #[serde(default = "default_true")]
    pub auto_switch_layer: bool,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[cfg_attr(feature = "ts-export", derive(ts_rs::TS))]
#[serde(rename_all = "camelCase")]
pub struct DesignQaFocusResult {
    pub has_saved_view: bool,
    pub switched_layer: String,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[cfg_attr(feature = "ts-export", derive(ts_rs::TS))]
#[serde(rename_all = "camelCase")]
pub struct DesignQaRestoreViewResult {
    pub restored: bool,
    pub has_saved_view: bool,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[cfg_attr(feature = "ts-export", derive(ts_rs::TS))]
#[serde(rename_all = "camelCase")]
pub struct DesignQaRefDesLinksPayload {
    pub side: String, // "TOP" | "BOTTOM" | "BOTH" | "OFF"
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[cfg_attr(feature = "ts-export", derive(ts_rs::TS))]
#[serde(rename_all = "camelCase")]
pub struct DesignQaRefDesLinksResult {
    pub side: String,
    pub link_count: usize,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[cfg_attr(feature = "ts-export", derive(ts_rs::TS))]
#[serde(rename_all = "camelCase")]
pub struct DesignQaClearOverlayPayload {
    #[serde(default)]
    pub restore_view: bool,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[cfg_attr(feature = "ts-export", derive(ts_rs::TS))]
#[serde(rename_all = "camelCase")]
pub struct DesignQaClearOverlayResult {
    pub removed_overlays: usize,
    pub restored_view: bool,
    pub has_saved_view: bool,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[cfg_attr(feature = "ts-export", derive(ts_rs::TS))]
#[serde(rename_all = "camelCase")]
pub struct DesignQaFixDanglingPayload {
    #[serde(default)]
    pub item_ids: Vec<String>,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[cfg_attr(feature = "ts-export", derive(ts_rs::TS))]
#[serde(rename_all = "camelCase")]
pub struct DesignQaFixDanglingResult {
    pub deleted: usize,
    pub skipped: usize,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[cfg_attr(feature = "ts-export", derive(ts_rs::TS))]
#[serde(rename_all = "camelCase")]
pub struct DesignQaWaiversPayload {
    pub design_name: String,
    #[serde(default)]
    pub waivers: Vec<DesignQaWaiverEntry>,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[cfg_attr(feature = "ts-export", derive(ts_rs::TS))]
#[serde(rename_all = "camelCase")]
pub struct DesignQaWaiversSnapshot {
    pub design_name: String,
    #[serde(default)]
    pub waivers: Vec<DesignQaWaiverEntry>,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[cfg_attr(feature = "ts-export", derive(ts_rs::TS))]
#[serde(rename_all = "camelCase")]
pub struct DesignQaExportReportPayload {
    pub format: String, // "html" | "markdown"
    pub output_path: String,
    pub report: Option<DesignQaReport>,
    #[serde(default)]
    pub locale: Option<String>,
    #[serde(default)]
    pub rule_names: HashMap<String, String>,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[cfg_attr(feature = "ts-export", derive(ts_rs::TS))]
#[serde(rename_all = "camelCase")]
pub struct DesignQaExportReportResult {
    pub output_path: String,
    #[cfg_attr(feature = "ts-export", ts(type = "number"))]
    pub bytes_written: u64,
}

// =============================================================================
// Managed Runtime State
// =============================================================================

pub struct DesignQaState {
    cancel_flag: Arc<AtomicBool>,
    last_report: Mutex<Option<DesignQaReport>>,
    overlay_registered: AtomicBool,
}

impl Default for DesignQaState {
    fn default() -> Self {
        Self::new()
    }
}

impl DesignQaState {
    pub fn new() -> Self {
        Self {
            cancel_flag: Arc::new(AtomicBool::new(false)),
            last_report: Mutex::new(None),
            overlay_registered: AtomicBool::new(false),
        }
    }

    pub fn request_cancel(&self) {
        self.cancel_flag.store(true, Ordering::SeqCst);
    }

    pub fn reset_cancel(&self) {
        self.cancel_flag.store(false, Ordering::SeqCst);
    }

    pub fn is_cancelled(&self) -> bool {
        self.cancel_flag.load(Ordering::SeqCst)
    }

    pub fn set_last_report(&self, report: DesignQaReport) {
        if let Ok(mut guard) = self.last_report.lock() {
            *guard = Some(report);
        }
    }

    pub fn get_last_report(&self) -> Option<DesignQaReport> {
        self.last_report.lock().ok().and_then(|guard| guard.clone())
    }
}

fn ensure_overlay_scope_registered(app: &AppHandle) {
    let state = app.state::<DesignQaState>();
    if state
        .overlay_registered
        .compare_exchange(false, true, Ordering::SeqCst, Ordering::SeqCst)
        .is_ok()
    {
        let app_clone = app.clone();
        app.state::<SessionScopeManager>()
            .register_cleanup(OVERLAY_SCOPE_ID, Box::new(move || {
                let _ = bridge::execute_allegro_command(
                    &app_clone,
                    "boomflow_QA_ClearOverlay",
                    vec![Value::Bool(true)],
                    Some(SKILL_TOOL_NAME),
                    false,
                    5_000,
                );
                app_clone
                    .state::<DesignQaState>()
                    .overlay_registered
                    .store(false, Ordering::SeqCst);
            }));
    }
}

fn now_epoch_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0)
}

// =============================================================================
// Waiver Persistence (Portable-Aware AppData)
// =============================================================================

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
struct WaiverStoreFile {
    #[serde(default)]
    boards: BTreeMap<String, Vec<DesignQaWaiverEntry>>,
}

fn waivers_file_path(app: &AppHandle) -> CommandResult<PathBuf> {
    Ok(portable::app_data_dir(app)?.join(WAIVERS_FILE_NAME))
}

fn read_waiver_store(app: &AppHandle) -> WaiverStoreFile {
    let Ok(path) = waivers_file_path(app) else {
        return WaiverStoreFile::default();
    };
    if !path.is_file() {
        return WaiverStoreFile::default();
    }
    fs::read_to_string(&path)
        .ok()
        .and_then(|raw| serde_json::from_str::<WaiverStoreFile>(&raw).ok())
        .unwrap_or_default()
}

pub fn load_waivers(app: &AppHandle, design_name: &str) -> DesignQaWaiversSnapshot {
    let key = normalize_board_key(design_name);
    let store = read_waiver_store(app);
    let waivers = store.boards.get(&key).cloned().unwrap_or_default();
    DesignQaWaiversSnapshot {
        design_name: design_name.to_string(),
        waivers,
    }
}

pub fn save_waivers(
    app: &AppHandle,
    payload: DesignQaWaiversPayload,
) -> CommandResult<DesignQaWaiversSnapshot> {
    let key = normalize_board_key(&payload.design_name);
    let path = waivers_file_path(app)?;
    settings::ensure_parent_dir(&path)?;
    let mut store = read_waiver_store(app);
    if payload.waivers.is_empty() {
        store.boards.remove(&key);
    } else {
        store.boards.insert(key, payload.waivers.clone());
    }
    let body = serde_json::to_string_pretty(&store).map_err(|err| {
        CommandError::new(
            "DESIGN_QA_WAIVER_SERIALIZE_FAILED",
            "Failed to serialize Design QA waivers.",
            err.to_string(),
        )
    })?;
    fs::write(&path, body).map_err(|err| {
        CommandError::new(
            "DESIGN_QA_WAIVER_WRITE_FAILED",
            "Failed to persist Design QA waivers.",
            format!("{}: {}", path.display(), err),
        )
    })?;
    Ok(DesignQaWaiversSnapshot {
        design_name: payload.design_name,
        waivers: payload.waivers,
    })
}

fn normalize_board_key(name: &str) -> String {
    let trimmed = name.trim();
    if trimmed.is_empty() {
        "__default__".to_string()
    } else {
        trimmed.to_ascii_lowercase()
    }
}

fn apply_waivers_to_rule(
    rule: &mut DesignQaRuleResult,
    waiver_map: &HashMap<String, String>,
) {
    let mut waived_cnt = 0usize;
    for item in &mut rule.items {
        if let Some(reason) = waiver_map.get(&item.id) {
            item.waived = true;
            item.waiver_reason = Some(reason.clone());
            waived_cnt += 1;
        } else {
            item.waived = false;
            item.waiver_reason = None;
        }
    }
    rule.waived_count = waived_cnt;
    rule.active_count = rule.issue_count.saturating_sub(waived_cnt);
    if rule.status != "error" && rule.status != "skipped" {
        if rule.active_count == 0 {
            rule.status = "pass".to_string();
        } else if rule.items.iter().any(|it| !it.waived && it.severity == "fail") {
            rule.status = "fail".to_string();
        }
    }
}

// =============================================================================
// Core Allegro Bridge Operations
// =============================================================================

pub fn get_context(app: &AppHandle) -> CommandResult<DesignQaContext> {
    let result = bridge::execute_allegro_command(
        app,
        "boomflow_QA_GetContext",
        vec![],
        Some(SKILL_TOOL_NAME),
        false,
        30_000,
    )?;
    let val = parse_skill_json_ok(
        &result,
        "DESIGN_QA_CONTEXT_INVALID",
        "Failed to parse Design QA context from Allegro.",
        "DESIGN_QA_CONTEXT_FAILED",
        "Failed to read board context in Allegro.",
    )?;
    serde_json::from_value(val).map_err(|err| {
        CommandError::new(
            "DESIGN_QA_CONTEXT_DECODE_FAILED",
            "Failed to decode Design QA board context.",
            err.to_string(),
        )
    })
}

pub fn run_rules(app: &AppHandle, payload: DesignQaRunPayload) -> CommandResult<DesignQaReport> {
    let state = app.state::<DesignQaState>();
    state.reset_cancel();

    let ctx = get_context(app)?;
    let board_name = if payload.design_name.trim().is_empty() {
        ctx.design_name.clone()
    } else {
        payload.design_name.clone()
    };

    let selected_rules: Vec<String> = if payload.rule_ids.is_empty() {
        FP_QA_RULE_IDS.iter().map(|s| (*s).to_string()).collect()
    } else {
        payload
            .rule_ids
            .iter()
            .map(|s| s.trim().to_string())
            .filter(|s| !s.is_empty())
            .collect()
    };

    let waiver_snap = load_waivers(app, &board_name);
    let waiver_map: HashMap<String, String> = waiver_snap
        .waivers
        .into_iter()
        .map(|w| (w.issue_id, w.reason))
        .collect();

    let mut thresholds = payload.thresholds.clone();
    if thresholds.solder_top_artwork.trim().is_empty() {
        thresholds.solder_top_artwork = ctx.recommended_films.solder_top.clone();
    }
    if thresholds.solder_bot_artwork.trim().is_empty() {
        thresholds.solder_bot_artwork = ctx.recommended_films.solder_bottom.clone();
    }
    if thresholds.silk_top_artwork.trim().is_empty() {
        thresholds.silk_top_artwork = ctx.recommended_films.silk_top.clone();
    }
    if thresholds.silk_bot_artwork.trim().is_empty() {
        thresholds.silk_bot_artwork = ctx.recommended_films.silk_bottom.clone();
    }
    let cfg_str = thresholds.to_skill_cfg_string();

    let run_id = uuid::Uuid::new_v4().to_string();
    let total_rules = selected_rules.len();
    let total_start = Instant::now();
    let mut results = Vec::with_capacity(total_rules);
    let mut cancelled = false;

    for (idx, rule_id) in selected_rules.iter().enumerate() {
        if state.is_cancelled() {
            cancelled = true;
            let _ = app.emit(
                PROGRESS_EVENT_NAME,
                DesignQaProgressEvent {
                    run_id: run_id.clone(),
                    current_index: idx,
                    total_rules,
                    rule_id: rule_id.clone(),
                    phase: "cancelled".to_string(),
                    result: None,
                    cancelled: true,
                },
            );
            break;
        }

        let _ = app.emit(
            PROGRESS_EVENT_NAME,
            DesignQaProgressEvent {
                run_id: run_id.clone(),
                current_index: idx + 1,
                total_rules,
                rule_id: rule_id.clone(),
                phase: "starting".to_string(),
                result: None,
                cancelled: false,
            },
        );

        let rule_t0 = Instant::now();
        let mut rule_res = match bridge::execute_allegro_command(
            app,
            "boomflow_QA_RunRule",
            vec![Value::String(rule_id.clone()), Value::String(cfg_str.clone())],
            Some(SKILL_TOOL_NAME),
            false,
            120_000,
        ) {
            Ok(cmd_res) => match parse_skill_json_ok(
                &cmd_res,
                "DESIGN_QA_RULE_INVALID",
                "Invalid JSON response from Allegro QA rule.",
                "DESIGN_QA_RULE_FAILED",
                "Allegro QA rule returned an error.",
            ) {
                Ok(val) => serde_json::from_value::<DesignQaRuleResult>(val).unwrap_or_else(|e| {
                    DesignQaRuleResult {
                        rule_id: rule_id.clone(),
                        category: infer_category(rule_id).to_string(),
                        status: "error".to_string(),
                        error_message: Some(format!("Decode error: {e}")),
                        ..Default::default()
                    }
                }),
                Err(err) => DesignQaRuleResult {
                    rule_id: rule_id.clone(),
                    category: infer_category(rule_id).to_string(),
                    status: "error".to_string(),
                    error_message: Some(format!("{}: {}", err.message, err.detail)),
                    ..Default::default()
                },
            },
            Err(err) => DesignQaRuleResult {
                rule_id: rule_id.clone(),
                category: infer_category(rule_id).to_string(),
                status: "error".to_string(),
                error_message: Some(format!("{}: {}", err.message, err.detail)),
                ..Default::default()
            },
        };

        rule_res.duration_ms = rule_t0.elapsed().as_millis() as u64;
        apply_waivers_to_rule(&mut rule_res, &waiver_map);

        // Emit lightweight summary during scan (strip `items` to avoid IPC & React thrashing;
        // full items are delivered once in the final DesignQaReport return payload).
        let progress_summary = DesignQaRuleResult {
            items: Vec::new(),
            ..rule_res.clone()
        };
        let _ = app.emit(
            PROGRESS_EVENT_NAME,
            DesignQaProgressEvent {
                run_id: run_id.clone(),
                current_index: idx + 1,
                total_rules,
                rule_id: rule_id.clone(),
                phase: "rule_done".to_string(),
                result: Some(progress_summary),
                cancelled: false,
            },
        );
        results.push(rule_res);
    }

    let mut total_active_issues = 0usize;
    let mut total_waived_issues = 0usize;
    let mut fail_rules = 0usize;
    let mut warn_rules = 0usize;
    let mut pass_rules = 0usize;
    let mut error_rules = 0usize;

    for r in &results {
        total_active_issues += r.active_count;
        total_waived_issues += r.waived_count;
        match r.status.as_str() {
            "fail" => fail_rules += 1,
            "warn" => warn_rules += 1,
            "pass" => pass_rules += 1,
            "error" => error_rules += 1,
            _ => {}
        }
    }

    let report = DesignQaReport {
        run_id: run_id.clone(),
        design_name: ctx.design_name,
        design_path: ctx.design_path,
        units: ctx.units,
        profile_id: if payload.profile_id.trim().is_empty() {
            "default".to_string()
        } else {
            payload.profile_id
        },
        generated_at_ms: now_epoch_ms(),
        total_duration_ms: total_start.elapsed().as_millis() as u64,
        cancelled,
        total_active_issues,
        total_waived_issues,
        fail_rules,
        warn_rules,
        pass_rules,
        error_rules,
        results,
    };

    state.set_last_report(report.clone());
    let _ = app.emit(
        PROGRESS_EVENT_NAME,
        DesignQaProgressEvent {
            run_id,
            current_index: total_rules,
            total_rules,
            rule_id: String::new(),
            phase: if cancelled {
                "cancelled".to_string()
            } else {
                "finished".to_string()
            },
            result: None,
            cancelled,
        },
    );
    Ok(report)
}

pub fn focus_item(
    app: &AppHandle,
    payload: DesignQaFocusPayload,
) -> CommandResult<DesignQaFocusResult> {
    let bbox_csv = payload
        .bbox
        .map(|b| format!("{:.4},{:.4},{:.4},{:.4}", b[0], b[1], b[2], b[3]))
        .unwrap_or_default();

    let result = bridge::execute_allegro_command(
        app,
        "boomflow_QA_FocusItem",
        vec![
            json!(payload.x),
            json!(payload.y),
            Value::String(bbox_csv),
            Value::String(payload.layer.unwrap_or_default()),
            Value::String(payload.refdes.unwrap_or_default()),
            Value::String(payload.net.unwrap_or_default()),
            Value::Bool(payload.auto_switch_layer),
            Value::String(payload.issue_id.unwrap_or_default()),
        ],
        Some(SKILL_TOOL_NAME),
        false,
        15_000,
    )?;
    let val = parse_skill_json_ok(
        &result,
        "DESIGN_QA_FOCUS_INVALID",
        "Failed to parse focus result from Allegro.",
        "DESIGN_QA_FOCUS_FAILED",
        "Failed to focus QA item in Allegro.",
    )?;
    let parsed: DesignQaFocusResult = serde_json::from_value(val).map_err(|err| {
        CommandError::new(
            "DESIGN_QA_FOCUS_DECODE_FAILED",
            "Failed to decode focus response.",
            err.to_string(),
        )
    })?;
    ensure_overlay_scope_registered(app);
    Ok(parsed)
}

pub fn restore_view(app: &AppHandle) -> CommandResult<DesignQaRestoreViewResult> {
    let result = bridge::execute_allegro_command(
        app,
        "boomflow_QA_RestoreView",
        vec![],
        Some(SKILL_TOOL_NAME),
        false,
        15_000,
    )?;
    let val = parse_skill_json_ok(
        &result,
        "DESIGN_QA_RESTORE_INVALID",
        "Failed to parse restore-view response from Allegro.",
        "DESIGN_QA_RESTORE_FAILED",
        "Failed to restore saved view in Allegro.",
    )?;
    serde_json::from_value(val).map_err(|err| {
        CommandError::new(
            "DESIGN_QA_RESTORE_DECODE_FAILED",
            "Failed to decode restore-view response.",
            err.to_string(),
        )
    })
}

pub fn toggle_refdes_links(
    app: &AppHandle,
    payload: DesignQaRefDesLinksPayload,
) -> CommandResult<DesignQaRefDesLinksResult> {
    let side = payload.side.trim().to_ascii_uppercase();
    let result = bridge::execute_allegro_command(
        app,
        "boomflow_QA_ToggleRefDesLinks",
        vec![Value::String(side.clone())],
        Some(SKILL_TOOL_NAME),
        false,
        30_000,
    )?;
    let val = parse_skill_json_ok(
        &result,
        "DESIGN_QA_REFLINK_INVALID",
        "Failed to parse RefDes link response from Allegro.",
        "DESIGN_QA_REFLINK_FAILED",
        "Failed to toggle RefDes misplacement links in Allegro.",
    )?;
    let parsed: DesignQaRefDesLinksResult = serde_json::from_value(val).map_err(|err| {
        CommandError::new(
            "DESIGN_QA_REFLINK_DECODE_FAILED",
            "Failed to decode RefDes link response.",
            err.to_string(),
        )
    })?;
    if parsed.side != "OFF" {
        ensure_overlay_scope_registered(app);
    }
    Ok(parsed)
}

pub fn clear_overlay(
    app: &AppHandle,
    payload: DesignQaClearOverlayPayload,
) -> CommandResult<DesignQaClearOverlayResult> {
    let result = bridge::execute_allegro_command(
        app,
        "boomflow_QA_ClearOverlay",
        vec![Value::Bool(payload.restore_view)],
        Some(SKILL_TOOL_NAME),
        false,
        15_000,
    )?;
    let val = parse_skill_json_ok(
        &result,
        "DESIGN_QA_CLEAR_INVALID",
        "Failed to parse clear-overlay response from Allegro.",
        "DESIGN_QA_CLEAR_FAILED",
        "Failed to clear QA overlay in Allegro.",
    )?;
    let parsed: DesignQaClearOverlayResult = serde_json::from_value(val).map_err(|err| {
        CommandError::new(
            "DESIGN_QA_CLEAR_DECODE_FAILED",
            "Failed to decode clear-overlay response.",
            err.to_string(),
        )
    })?;
    if !parsed.has_saved_view {
        app.state::<DesignQaState>()
            .overlay_registered
            .store(false, Ordering::SeqCst);
    }
    Ok(parsed)
}

pub fn fix_dangling(
    app: &AppHandle,
    payload: DesignQaFixDanglingPayload,
) -> CommandResult<DesignQaFixDanglingResult> {
    if payload.item_ids.is_empty() {
        return Err(CommandError::new(
            "DESIGN_QA_FIX_EMPTY",
            "No dangling items selected.",
            String::new(),
        ));
    }
    let joined = payload.item_ids.join("|");
    let result = bridge::execute_allegro_command(
        app,
        "boomflow_QA_FixDangling",
        vec![Value::String(joined)],
        Some(SKILL_TOOL_NAME),
        false,
        30_000,
    )?;
    let val = parse_skill_json_ok(
        &result,
        "DESIGN_QA_FIX_INVALID",
        "Failed to parse dangling fix result from Allegro.",
        "DESIGN_QA_FIX_FAILED",
        "Failed to clean dangling items in Allegro.",
    )?;
    serde_json::from_value(val).map_err(|err| {
        CommandError::new(
            "DESIGN_QA_FIX_DECODE_FAILED",
            "Failed to decode dangling fix response.",
            err.to_string(),
        )
    })
}

fn infer_category(rule_id: &str) -> &'static str {
    if rule_id.starts_with("general_") {
        "general"
    } else if rule_id.starts_with("package_") {
        "package"
    } else if rule_id.starts_with("design_") {
        "design"
    } else if rule_id.starts_with("electrical_") {
        "electrical"
    } else if rule_id.starts_with("process_") {
        "process"
    } else {
        "other"
    }
}

// =============================================================================
// Standalone HTML & Markdown Report Exporter
// =============================================================================

pub fn export_report(
    app: &AppHandle,
    payload: DesignQaExportReportPayload,
) -> CommandResult<DesignQaExportReportResult> {
    let report = match payload.report {
        Some(r) => r,
        None => app
            .state::<DesignQaState>()
            .get_last_report()
            .ok_or_else(|| {
                CommandError::new(
                    "DESIGN_QA_NO_REPORT",
                    "No Design QA report available to export. Run a check first.",
                    String::new(),
                )
            })?,
    };

    let output_path = PathBuf::from(payload.output_path.trim());
    if output_path.as_os_str().is_empty() {
        return Err(CommandError::new(
            "DESIGN_QA_EXPORT_PATH_EMPTY",
            "Export file path is empty.",
            String::new(),
        ));
    }
    settings::ensure_parent_dir(&output_path)?;

    let is_zh = payload
        .locale
        .as_deref()
        .map(|l| l.trim().to_ascii_lowercase().starts_with("zh"))
        .unwrap_or(false);

    let content = if payload.format.eq_ignore_ascii_case("markdown")
        || payload.format.eq_ignore_ascii_case("md")
    {
        render_markdown_report(&report, is_zh, &payload.rule_names)
    } else {
        render_html_report(&report, is_zh, &payload.rule_names)
    };

    let bytes = content.as_bytes();
    fs::write(&output_path, bytes).map_err(|err| {
        CommandError::new(
            "DESIGN_QA_EXPORT_WRITE_FAILED",
            "Failed to write Design QA report file.",
            format!("{}: {}", output_path.display(), err),
        )
    })?;

    Ok(DesignQaExportReportResult {
        output_path: output_path.to_string_lossy().to_string(),
        bytes_written: bytes.len() as u64,
    })
}

fn escape_html(raw: &str) -> String {
    raw.replace('&', "&amp;")
        .replace('<', "&lt;")
        .replace('>', "&gt;")
        .replace('"', "&quot;")
        .replace('\'', "&#39;")
}

fn localized_category(cat: &str, is_zh: bool) -> &'static str {
    match (cat, is_zh) {
        ("general", true) => "常规",
        ("package", true) => "封装",
        ("design", true) => "设计",
        ("electrical", true) => "电气",
        ("process", true) => "工艺",
        ("general", false) => "General",
        ("package", false) => "Package",
        ("design", false) => "Design",
        ("electrical", false) => "Electrical",
        ("process", false) => "Process",
        (_, true) => "其他",
        (_, false) => "Other",
    }
}

fn localized_status(status: &str, is_zh: bool) -> &'static str {
    match (status, is_zh) {
        ("pass", true) => "通过",
        ("warn", true) => "警告",
        ("fail", true) => "错误",
        ("error", true) => "异常",
        ("skipped", true) => "跳过",
        ("pass", false) => "PASS",
        ("warn", false) => "WARN",
        ("fail", false) => "FAIL",
        ("error", false) => "ERROR",
        ("skipped", false) => "SKIPPED",
        (_, true) => "未知",
        (_, false) => "UNKNOWN",
    }
}

fn localized_severity(sev: &str, is_zh: bool) -> &'static str {
    match (sev, is_zh) {
        ("fail", true) => "错误",
        ("warn", true) => "警告",
        ("info", true) => "提示",
        ("fail", false) => "FAIL",
        ("warn", false) => "WARN",
        ("info", false) => "INFO",
        (_, true) => "提示",
        (_, false) => "INFO",
    }
}

pub fn render_markdown_report(
    report: &DesignQaReport,
    is_zh: bool,
    rule_names: &HashMap<String, String>,
) -> String {
    let mut out = String::new();
    if is_zh {
        out.push_str(&format!("# BoomFlow Design QA 检查报告 — `{}`\n\n", report.design_name));
        out.push_str(&format!("- **板文件路径**：`{}`\n", report.design_path));
        out.push_str(&format!(
            "- **设计单位**：`{}` | **耗时**：`{} ms`\n",
            report.units, report.total_duration_ms
        ));
        out.push_str(&format!(
            "- **汇总**：活跃问题：**{}** | 已忽略：**{}** | 错误项：**{}** | 提示项：**{}** | 通过项：**{}** | 异常项：**{}**\n\n",
            report.total_active_issues,
            report.total_waived_issues,
            report.fail_rules,
            report.warn_rules,
            report.pass_rules,
            report.error_rules
        ));
        out.push_str("## 检查项汇总\n\n");
        out.push_str("| 检查项 | 分类 | 状态 | 活跃问题 | 已忽略 | 耗时 (ms) |\n");
        out.push_str("| --- | --- | --- | ---: | ---: | ---: |\n");
    } else {
        out.push_str(&format!("# BoomFlow Design QA Report — `{}`\n\n", report.design_name));
        out.push_str(&format!("- **Board Path**: `{}`\n", report.design_path));
        out.push_str(&format!(
            "- **Units**: `{}` | **Duration**: `{} ms`\n",
            report.units, report.total_duration_ms
        ));
        out.push_str(&format!(
            "- **Summary**: Active Issues: **{}** | Waived: **{}** | Fail Rules: **{}** | Warn Rules: **{}** | Pass Rules: **{}** | Error Rules: **{}**\n\n",
            report.total_active_issues,
            report.total_waived_issues,
            report.fail_rules,
            report.warn_rules,
            report.pass_rules,
            report.error_rules
        ));
        out.push_str("## Rule Summary\n\n");
        out.push_str("| Rule | Category | Status | Active | Waived | Time (ms) |\n");
        out.push_str("| --- | --- | --- | ---: | ---: | ---: |\n");
    }

    for r in &report.results {
        let display_rule = rule_names
            .get(&r.rule_id)
            .map(|s| s.as_str())
            .unwrap_or(&r.rule_id);
        out.push_str(&format!(
            "| {} | {} | **{}** | {} | {} | {} |\n",
            display_rule.replace('|', "\\|"),
            localized_category(&r.category, is_zh),
            localized_status(&r.status, is_zh),
            r.active_count,
            r.waived_count,
            r.duration_ms
        ));
    }
    out.push('\n');

    out.push_str(if is_zh { "## 问题明细\n\n" } else { "## Issue Details\n\n" });
    for r in &report.results {
        if r.items.is_empty() && r.error_message.is_none() {
            continue;
        }
        let display_rule = rule_names
            .get(&r.rule_id)
            .map(|s| s.as_str())
            .unwrap_or(&r.rule_id);
        if is_zh {
            out.push_str(&format!(
                "### {}（{} — {} 活跃 / {} 已忽略）\n\n",
                display_rule,
                localized_status(&r.status, true),
                r.active_count,
                r.waived_count
            ));
        } else {
            out.push_str(&format!(
                "### {} ({} — {} active / {} waived)\n\n",
                display_rule,
                localized_status(&r.status, false),
                r.active_count,
                r.waived_count
            ));
        }
        if let Some(err) = &r.error_message {
            if is_zh {
                out.push_str(&format!("> **规则执行异常**：{}\n\n", err));
            } else {
                out.push_str(&format!("> **Rule Execution Error**: {}\n\n", err));
            }
        }
        if !r.items.is_empty() {
            if is_zh {
                out.push_str("| 级别 | 标题 | 详情 | 图层 | 位号 | 网络 | 坐标 (mm) | 状态 |\n");
                out.push_str("| --- | --- | --- | --- | --- | --- | --- | --- |\n");
            } else {
                out.push_str("| Severity | Title | Detail | Layer | RefDes | Net | Coord (mm) | State |\n");
                out.push_str("| --- | --- | --- | --- | --- | --- | --- | --- |\n");
            }
            for it in &r.items {
                let state = if it.waived {
                    let reason = it.waiver_reason.as_deref().unwrap_or("");
                    if is_zh {
                        format!("已忽略（{reason}）")
                    } else {
                        format!("Waived ({reason})")
                    }
                } else if is_zh {
                    "活跃".to_string()
                } else {
                    "Active".to_string()
                };
                out.push_str(&format!(
                    "| {} | {} | {} | {} | {} | {} | ({:.2}, {:.2}) | {} |\n",
                    localized_severity(&it.severity, is_zh),
                    it.title.replace('|', "\\|"),
                    it.detail.replace('|', "\\|"),
                    it.layer.as_deref().unwrap_or("-"),
                    it.refdes.as_deref().unwrap_or("-"),
                    it.net.as_deref().unwrap_or("-"),
                    it.x_mm,
                    it.y_mm,
                    state.replace('|', "\\|")
                ));
            }
            out.push('\n');
        }
    }
    out
}

pub fn render_html_report(
    report: &DesignQaReport,
    is_zh: bool,
    rule_names: &HashMap<String, String>,
) -> String {
    let mut rows = String::new();
    for r in &report.results {
        let badge_cls = match r.status.as_str() {
            "fail" => "badge-fail",
            "warn" => "badge-warn",
            "error" => "badge-err",
            _ => "badge-pass",
        };
        let display_rule = rule_names
            .get(&r.rule_id)
            .map(|s| s.as_str())
            .unwrap_or(&r.rule_id);
        let mut items_html = String::new();
        if let Some(err) = &r.error_message {
            let err_prefix = if is_zh {
                "规则执行异常："
            } else {
                "Rule runtime error: "
            };
            items_html.push_str(&format!(
                "<p class=\"err-box\">{}{}</p>",
                err_prefix,
                escape_html(err)
            ));
        }
        if !r.items.is_empty() {
            if is_zh {
                items_html.push_str("<table><thead><tr><th>级别</th><th>标题</th><th>详细说明</th><th>图层</th><th>位号</th><th>网络</th><th>坐标 (mm)</th><th>状态</th></tr></thead><tbody>");
            } else {
                items_html.push_str("<table><thead><tr><th>Severity</th><th>Title</th><th>Detail</th><th>Layer</th><th>RefDes</th><th>Net</th><th>Coord (mm)</th><th>Status</th></tr></thead><tbody>");
            }
            for it in &r.items {
                let st = if it.waived {
                    let reason = escape_html(it.waiver_reason.as_deref().unwrap_or(""));
                    if is_zh {
                        format!("<span class=\"badge badge-waived\">已忽略：{reason}</span>")
                    } else {
                        format!("<span class=\"badge badge-waived\">WAIVED: {reason}</span>")
                    }
                } else if is_zh {
                    "<span class=\"badge badge-active\">活跃</span>".to_string()
                } else {
                    "<span class=\"badge badge-active\">ACTIVE</span>".to_string()
                };
                items_html.push_str(&format!(
                    "<tr class=\"{}\"><td>{}</td><td>{}</td><td>{}</td><td>{}</td><td>{}</td><td>{}</td><td class=\"mono\">({:.2}, {:.2})</td><td>{}</td></tr>",
                    if it.waived { "row-waived" } else { "" },
                    escape_html(localized_severity(&it.severity, is_zh)),
                    escape_html(&it.title),
                    escape_html(&it.detail),
                    escape_html(it.layer.as_deref().unwrap_or("-")),
                    escape_html(it.refdes.as_deref().unwrap_or("-")),
                    escape_html(it.net.as_deref().unwrap_or("-")),
                    it.x_mm,
                    it.y_mm,
                    st
                ));
            }
            items_html.push_str("</tbody></table>");
        }

        let open_attr = if r.active_count > 0 || r.status == "error" {
            " open"
        } else {
            ""
        };
        let meta_text = if is_zh {
            format!(
                "{} · {} 活跃 · {} 已忽略 · {} ms",
                localized_category(&r.category, true),
                r.active_count,
                r.waived_count,
                r.duration_ms
            )
        } else {
            format!(
                "{} · {} active · {} waived · {} ms",
                localized_category(&r.category, false),
                r.active_count,
                r.waived_count,
                r.duration_ms
            )
        };
        let empty_note = if is_zh {
            "<p class=\"ok-note\">未发现违规项。</p>"
        } else {
            "<p class=\"ok-note\">No violations found.</p>"
        };
        rows.push_str(&format!(
            "<details class=\"rule-card\"{open_attr}><summary><span class=\"badge {badge_cls}\">{}</span> <span class=\"rule-id\">{}</span> <span class=\"meta\">{}</span></summary><div class=\"rule-body\">{}</div></details>",
            escape_html(localized_status(&r.status, is_zh)),
            escape_html(display_rule),
            escape_html(&meta_text),
            if items_html.is_empty() {
                empty_note.to_string()
            } else {
                items_html
            }
        ));
    }

    let (lang, heading, sub_line, lbl_active, lbl_waived, lbl_fail, lbl_warn, lbl_pass) = if is_zh {
        (
            "zh-CN",
            format!("BoomFlow Design QA 检查报告 — {}", escape_html(&report.design_name)),
            format!(
                "文件路径：<code>{}</code> · 单位：<code>{}</code> · 耗时：{} ms",
                escape_html(&report.design_path),
                escape_html(&report.units),
                report.total_duration_ms
            ),
            "活跃问题",
            "已忽略",
            "错误项",
            "提示项",
            "通过项",
        )
    } else {
        (
            "en",
            format!("BoomFlow Design QA Report — {}", escape_html(&report.design_name)),
            format!(
                "Path: <code>{}</code> · Units: <code>{}</code> · Duration: {} ms",
                escape_html(&report.design_path),
                escape_html(&report.units),
                report.total_duration_ms
            ),
            "Active Issues",
            "Waived Issues",
            "Failed Rules",
            "Warning Rules",
            "Passed Rules",
        )
    };

    format!(
        r#"<!doctype html>
<html lang="{lang}">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1" />
<title>{heading}</title>
<style>
  :root {{ color-scheme: light dark; --bg:#0f1117; --card:#171a23; --border:#2a3040; --fg:#e8ecf5; --muted:#97a2b8; }}
  @media (prefers-color-scheme: light) {{ :root {{ --bg:#f6f7fb; --card:#ffffff; --border:#dfe3ee; --fg:#182030; --muted:#5c667a; }} }}
  body {{ margin:0; padding:24px; font-family:-apple-system,BlinkMacSystemFont,"Segoe UI","Microsoft YaHei",Roboto,sans-serif; background:var(--bg); color:var(--fg); font-size:13px; }}
  .wrap {{ max-width:1280px; margin:0 auto; }}
  header {{ background:var(--card); border:1px solid var(--border); border-radius:12px; padding:18px 20px; margin-bottom:16px; }}
  h1 {{ margin:0 0 6px; font-size:18px; }}
  .sub {{ color:var(--muted); font-size:12px; }}
  .kpis {{ display:grid; grid-template-columns:repeat(auto-fit,minmax(150px,1fr)); gap:10px; margin:14px 0 18px; }}
  .kpi {{ background:var(--card); border:1px solid var(--border); border-radius:10px; padding:12px 14px; }}
  .kpi .v {{ font-size:22px; font-weight:700; font-variant-numeric:tabular-nums; }}
  .kpi .l {{ color:var(--muted); font-size:11px; margin-top:2px; }}
  .rule-card {{ background:var(--card); border:1px solid var(--border); border-radius:10px; margin-bottom:10px; overflow:hidden; }}
  .rule-card summary {{ cursor:pointer; padding:11px 14px; display:flex; align-items:center; gap:10px; list-style:none; }}
  .rule-card summary::-webkit-details-marker {{ display:none; }}
  .rule-id {{ font-weight:600; font-size:13px; }}
  .meta {{ margin-left:auto; color:var(--muted); font-size:11px; }}
  .rule-body {{ padding:0 14px 12px; overflow-x:auto; }}
  table {{ width:100%; border-collapse:collapse; font-size:12px; }}
  th, td {{ text-align:left; padding:6px 8px; border-bottom:1px solid var(--border); vertical-align:top; }}
  th {{ color:var(--muted); font-weight:600; }}
  .mono {{ font-family:ui-monospace,Consolas,monospace; white-space:nowrap; }}
  .row-waived {{ opacity:0.55; }}
  .badge {{ display:inline-block; padding:2px 7px; border-radius:999px; font-size:10px; font-weight:700; }}
  .badge-fail {{ background:#ef444424; color:#ef4444; }}
  .badge-warn {{ background:#f59e0b24; color:#d97706; }}
  .badge-pass {{ background:#10b98124; color:#10b981; }}
  .badge-err {{ background:#a855f724; color:#a855f7; }}
  .badge-waived {{ background:#64748b28; color:var(--muted); }}
  .badge-active {{ background:#3b82f624; color:#3b82f6; }}
  .ok-note {{ color:var(--muted); margin:6px 0; }}
  .err-box {{ color:#a855f7; background:#a855f714; padding:8px 10px; border-radius:6px; }}
</style>
</head>
<body>
<div class="wrap">
  <header>
    <h1>{heading}</h1>
    <div class="sub">{sub_line}</div>
  </header>
  <div class="kpis">
    <div class="kpi"><div class="v">{active}</div><div class="l">{lbl_active}</div></div>
    <div class="kpi"><div class="v">{waived}</div><div class="l">{lbl_waived}</div></div>
    <div class="kpi"><div class="v">{fail_r}</div><div class="l">{lbl_fail}</div></div>
    <div class="kpi"><div class="v">{warn_r}</div><div class="l">{lbl_warn}</div></div>
    <div class="kpi"><div class="v">{pass_r}</div><div class="l">{lbl_pass}</div></div>
  </div>
  {rows}
</div>
</body>
</html>"#,
        active = report.total_active_issues,
        waived = report.total_waived_issues,
        fail_r = report.fail_rules,
        warn_r = report.warn_rules,
        pass_r = report.pass_rules,
        rows = rows
    )
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn fp_qa_rule_catalog_has_all_28_rules_with_valid_categories() {
        assert_eq!(FP_QA_RULE_IDS.len(), 28);
        for id in FP_QA_RULE_IDS {
            assert_ne!(infer_category(id), "other", "unexpected category for {id}");
        }
    }

    #[test]
    fn thresholds_serialize_clean_skill_cfg() {
        let mut cfg = DesignQaThresholds::default();
        cfg.silk_min_width_mil = 4.5;
        cfg.origin_offset_mil = 6.0;
        cfg.silk_top_artwork = "SILK;TOP".to_string();
        cfg.solder_top_artwork = "SMT".to_string();
        let encoded = cfg.to_skill_cfg_string();
        assert!(encoded.contains("silkMinWidthMil=4.5000"));
        assert!(encoded.contains("originOffsetMil=6.0000"));
        assert!(encoded.contains("silkTopArtwork=SILK,TOP"));
        assert!(encoded.contains("solderTopArtwork=SMT"));
        assert!(encoded.contains("pcbThickness=1.6MM"));
        assert!(encoded.contains("outerThickness=1OZ"));
    }

    #[test]
    fn waiver_application_downgrades_status_to_pass_when_all_waived() {
        let mut rule = DesignQaRuleResult {
            rule_id: "electrical_single_net".to_string(),
            category: "electrical".to_string(),
            status: "fail".to_string(),
            issue_count: 1,
            items: vec![DesignQaIssueItem {
                id: "electrical_single_net:1:PIN/TOP:0.00,0.00".to_string(),
                rule_id: "electrical_single_net".to_string(),
                severity: "fail".to_string(),
                title: "Net: TP1".to_string(),
                ..Default::default()
            }],
            ..Default::default()
        };
        let mut map = HashMap::new();
        map.insert(
            "electrical_single_net:1:PIN/TOP:0.00,0.00".to_string(),
            "Intentional test point".to_string(),
        );
        apply_waivers_to_rule(&mut rule, &map);
        assert_eq!(rule.waived_count, 1);
        assert_eq!(rule.active_count, 0);
        assert_eq!(rule.status, "pass");
    }

    #[test]
    fn report_exporters_escape_and_render() {
        let report = DesignQaReport {
            design_name: "demo<v1>.brd".to_string(),
            design_path: "D:/demo.brd".to_string(),
            units: "mils".to_string(),
            profile_id: "default".to_string(),
            total_active_issues: 1,
            fail_rules: 1,
            results: vec![DesignQaRuleResult {
                rule_id: "process_via_kind".to_string(),
                category: "process".to_string(),
                status: "fail".to_string(),
                issue_count: 1,
                active_count: 1,
                items: vec![DesignQaIssueItem {
                    id: "v1".to_string(),
                    rule_id: "process_via_kind".to_string(),
                    severity: "fail".to_string(),
                    title: "VIA: <V1>".to_string(),
                    ..Default::default()
                }],
                ..Default::default()
            }],
            ..Default::default()
        };
        let mut names = HashMap::new();
        names.insert("process_via_kind".to_string(), "过孔种类超过2种".to_string());
        let html_zh = render_html_report(&report, true, &names);
        assert!(html_zh.contains("demo&lt;v1&gt;.brd"));
        assert!(html_zh.contains("VIA: &lt;V1&gt;"));
        assert!(html_zh.contains("过孔种类超过2种"));
        assert!(html_zh.contains("检查报告"));
        let md_en = render_markdown_report(&report, false, &HashMap::new());
        assert!(md_en.contains("process_via_kind"));
        let md_zh = render_markdown_report(&report, true, &names);
        assert!(md_zh.contains("过孔种类超过2种"));
    }
}
