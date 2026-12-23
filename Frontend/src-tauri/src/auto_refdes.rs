//! BoomFlow Fast Auto RefDes Silkscreen Placement Engine.
//!
//! Architecture:
//!   1. `Cadence/allegro/tools/auto_refdes.il` exports compact board geometry
//!      (symbols, text blocks, board outlines/cutouts, soldermask pads,
//!      tented/untented vias, package/board silkscreen, drill holes) to an
//!      ASCII temp JSON file in < 1 second.
//!   2. This Rust module caches the snapshot and solves RefDes placement in
//!      tens of milliseconds using a 2D uniform spatial hash index, array/row
//!      coherence scoring, anti-crossing segment checks, nearest-parent
//!      ambiguity checks, and iterative rip-up & relocate refinement.
//!   3. Users can tweak parameters with instant live preview, then commit all
//!      updates in a single atomic Allegro DB transaction with 1-click Undo.

use std::{
    collections::{HashMap, HashSet},
    fs,
    path::PathBuf,
    sync::{
        atomic::{AtomicBool, Ordering},
        Mutex,
    },
    time::{Instant, SystemTime, UNIX_EPOCH},
};

use serde::{Deserialize, Serialize};
use serde_json::Value;
use tauri::{AppHandle, Manager};

use crate::{
    bridge,
    error::{CommandError, CommandResult},
    session_scope::SessionScopeManager,
    util::{ascii_temp_dir, encode_allegro_text, parse_allegro_json_bytes, parse_skill_json_ok},
};

const SKILL_TOOL_NAME: &str = "auto_refdes";
pub const OVERLAY_SCOPE_ID: &str = "allegro:auto-refdes:overlay";

// =============================================================================
// Public DTOs (1:1 TypeScript contracts exported via ts-rs)
// =============================================================================

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[cfg_attr(feature = "ts-export", derive(ts_rs::TS))]
#[serde(rename_all = "camelCase")]
pub struct AutoRefDesTextBlockInfo {
    pub id: u32,
    pub width_uu: f64,
    pub height_uu: f64,
    pub char_space_uu: f64,
    pub photo_width_uu: f64,
    pub line_space_uu: f64,
    pub width_mil: f64,
    pub height_mil: f64,
    pub photo_width_mil: f64,
    pub char_space_mil: f64,
    pub line_space_mil: f64,
    pub refdes_count: usize,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[cfg_attr(feature = "ts-export", derive(ts_rs::TS))]
#[serde(rename_all = "camelCase")]
pub struct AutoRefDesContext {
    pub design_name: String,
    pub design_path: String,
    pub units: String,
    pub accuracy: i32,
    pub uu_per_mil: f64,
    pub uu_per_mm: f64,
    pub symbol_count: usize,
    pub top_symbol_count: usize,
    pub bottom_symbol_count: usize,
    pub obstacle_count: usize,
    pub has_undo: bool,
    #[serde(default)]
    pub has_saved_view: bool,
    pub link_side: String,
    #[serde(default)]
    pub text_blocks: Vec<AutoRefDesTextBlockInfo>,
    pub recommended_text_block_id: Option<u32>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[cfg_attr(feature = "ts-export", derive(ts_rs::TS))]
#[serde(rename_all = "camelCase")]
pub struct AutoRefDesOptions {
    /// "silk_top" | "silk_bottom" | "silk_both" | "assy_top" | "assy_bottom" | "assy_both"
    #[serde(default = "default_target_layer")]
    pub target_layer: String,
    /// "all" | "selected"
    #[serde(default = "default_scope_mode")]
    pub scope_mode: String,
    #[serde(default)]
    pub selected_refdes: Vec<String>,
    /// "auto" | "keep" | "block" | "custom"
    #[serde(default = "default_font_mode")]
    pub font_mode: String,
    /// Minimum tier for smart auto font mode:
    /// Assembly: "assy_nano" | "assy_01005" | "assy_0201" | "assy_0402" | "assy_0603" | "ultra" | "micro" | "compact" | "small" | "normal" | "large"
    /// Silkscreen: "ultra" | "micro" | "compact" | "small" | "normal" | "large"
    #[serde(default = "default_auto_font_min_tier")]
    pub auto_font_min_tier: String,
    /// Maximum tier for smart auto font mode
    #[serde(default = "default_auto_font_max_tier")]
    pub auto_font_max_tier: String,
    /// Used when font_mode == "block": unify to existing board TextBlock #id
    #[serde(default)]
    pub text_block_id: Option<u32>,
    /// Legacy optional overwrite preset: "micro" | "small" | "normal" | "large"
    #[serde(default)]
    pub text_block_preset: Option<String>,
    /// Custom font dimensions (mils), used in "custom" mode or when modify_selected_block is true
    #[serde(default = "default_custom_width_mil")]
    pub custom_width_mil: f64,
    #[serde(default = "default_custom_height_mil")]
    pub custom_height_mil: f64,
    #[serde(default = "default_custom_photo_width_mil")]
    pub custom_photo_width_mil: f64,
    #[serde(default = "default_custom_char_space_mil")]
    pub custom_char_space_mil: f64,
    #[serde(default = "default_custom_line_space_mil")]
    pub custom_line_space_mil: f64,
    /// In "block" mode, also overwrite the selected board TextBlock's dimensions with custom_*_mil
    #[serde(default)]
    pub modify_selected_block: bool,
    /// "auto" | "top" | "bottom" | "left" | "right" | "center"
    #[serde(default = "default_preferred_position")]
    pub preferred_position: String,
    /// Minimum clearance from silkscreen ink to pads, bodies, vias, board edge (mils)
    #[serde(default = "default_min_clearance_mil")]
    pub min_clearance_mil: f64,
    /// Minimum clearance between two RefDes labels (mils)
    #[serde(default = "default_text_clearance_mil")]
    pub text_to_text_clearance_mil: f64,
    /// Maximum outward search radius from symbol edge (mils)
    #[serde(default = "default_max_search_dist_mil")]
    pub max_search_dist_mil: f64,
    /// Allow silkscreen over tented vias (vias without soldermask opening)
    #[serde(default = "default_true")]
    pub allow_text_on_tented_via: bool,
    /// Allow silkscreen over ALL vias (even untented vias)
    #[serde(default)]
    pub allow_text_on_all_vias: bool,
    /// Avoid placing RefDes on top of component bodies (PLACE_BOUND)
    #[serde(default = "default_true")]
    pub avoid_component_body: bool,
    /// Allow placing RefDes centered inside giant IC/BGA bodies (default false for silkscreen so components never cover text)
    #[serde(default)]
    pub allow_inside_large_body: bool,
    /// Avoid overlapping package/board silkscreen graphics
    #[serde(default = "default_true")]
    pub avoid_package_silk: bool,
    /// Rotate text orientation according to symbol aspect ratio (EDA365 rule)
    #[serde(default = "default_true")]
    pub rotate_by_aspect: bool,
    /// Vertical readable angle on BOTTOM layer: 270 (Flip-Y standard) or 90 (Flip-X)
    #[serde(default = "default_bottom_vertical_angle")]
    pub bottom_vertical_angle: u16,
    /// Only normalize readability angles in-place without relocating positions
    #[serde(default)]
    pub angle_only_mode: bool,
    /// Fallback to component body center when no clean external slot is found (default false for silkscreen)
    #[serde(default)]
    pub fallback_to_center: bool,
    /// Remove silkscreen RefDes (keeping Assembly layer intact, 1-click Undo ready) when no tight nearby space exists
    #[serde(default)]
    pub omit_unplaced_silk: bool,
    /// Skip FIXED (locked) symbols or RefDes texts
    #[serde(default = "default_true")]
    pub skip_fixed: bool,
    /// Create missing RefDes texts on the target layer
    #[serde(default)]
    pub restore_missing: bool,
    /// Penalize/avoid leader-line crossings between neighboring RefDes labels
    #[serde(default = "default_true")]
    pub prevent_crossing: bool,
    /// Enforce nearest-parent rule (text must be closer to own body than neighbors)
    #[serde(default = "default_true")]
    pub enforce_nearest_parent: bool,
    /// Align neighboring rows/columns of same-orientation small passives
    #[serde(default = "default_true")]
    pub align_neighbor_rows: bool,
    /// Detect Assembly RefDes overflowing component outlines (`PACKAGE GEOMETRY/ASSEMBLY_*`)
    /// and automatically shrink font size so labels stay inside small 0201/01005 bodies
    #[serde(default = "default_true")]
    pub assy_fit_inside_body: bool,
    /// Optional pipe/comma separated RefDes prefixes to ignore (e.g. "TP|MARK|FID")
    #[serde(default)]
    pub ignore_refdes_pattern: String,
}

impl Default for AutoRefDesOptions {
    fn default() -> Self {
        Self {
            target_layer: default_target_layer(),
            scope_mode: default_scope_mode(),
            selected_refdes: Vec::new(),
            font_mode: default_font_mode(),
            auto_font_min_tier: default_auto_font_min_tier(),
            auto_font_max_tier: default_auto_font_max_tier(),
            text_block_id: None,
            text_block_preset: None,
            custom_width_mil: default_custom_width_mil(),
            custom_height_mil: default_custom_height_mil(),
            custom_photo_width_mil: default_custom_photo_width_mil(),
            custom_char_space_mil: default_custom_char_space_mil(),
            custom_line_space_mil: default_custom_line_space_mil(),
            modify_selected_block: false,
            preferred_position: default_preferred_position(),
            min_clearance_mil: default_min_clearance_mil(),
            text_to_text_clearance_mil: default_text_clearance_mil(),
            max_search_dist_mil: default_max_search_dist_mil(),
            allow_text_on_tented_via: true,
            allow_text_on_all_vias: false,
            avoid_component_body: true,
            allow_inside_large_body: false,
            avoid_package_silk: true,
            rotate_by_aspect: true,
            bottom_vertical_angle: default_bottom_vertical_angle(),
            angle_only_mode: false,
            fallback_to_center: false,
            omit_unplaced_silk: false,
            skip_fixed: true,
            restore_missing: false,
            prevent_crossing: true,
            enforce_nearest_parent: true,
            align_neighbor_rows: true,
            assy_fit_inside_body: true,
            ignore_refdes_pattern: String::new(),
        }
    }
}

fn default_target_layer() -> String {
    "silk_top".to_string()
}
fn default_scope_mode() -> String {
    "all".to_string()
}
fn default_font_mode() -> String {
    "keep".to_string()
}
fn default_auto_font_min_tier() -> String {
    "compact".to_string()
}
fn default_auto_font_max_tier() -> String {
    "large".to_string()
}
fn default_custom_width_mil() -> f64 {
    16.0
}
fn default_custom_height_mil() -> f64 {
    25.0
}
fn default_custom_photo_width_mil() -> f64 {
    4.5
}
fn default_custom_char_space_mil() -> f64 {
    4.0
}
fn default_custom_line_space_mil() -> f64 {
    31.0
}
fn default_preferred_position() -> String {
    "auto".to_string()
}
fn default_min_clearance_mil() -> f64 {
    5.0
}
fn default_text_clearance_mil() -> f64 {
    5.0
}
fn default_max_search_dist_mil() -> f64 {
    45.0
}
fn default_bottom_vertical_angle() -> u16 {
    270
}
fn default_true() -> bool {
    true
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[cfg_attr(feature = "ts-export", derive(ts_rs::TS))]
#[serde(rename_all = "camelCase")]
pub struct AutoRefDesItemResult {
    pub refdes: String,
    pub sym_name: String,
    pub side: String,
    pub target_layer: String,
    /// "placed_clean" | "placed_inside" | "fallback_center" | "angle_fixed" | "omitted_silk" | "unplaced" | "skipped_fixed" | "skipped_missing" | "skipped_ignored"
    pub status: String,
    pub reason: String,
    pub will_apply: bool,
    pub created_missing: bool,
    pub old_x: f64,
    pub old_y: f64,
    pub old_rotation: f64,
    pub old_text_block: u32,
    pub old_ink_box: [f64; 4],
    pub new_x: f64,
    pub new_y: f64,
    pub new_rotation: f64,
    pub new_mirrored: bool,
    pub new_justify: String,
    pub new_text_block: u32,
    #[serde(default)]
    pub new_font_tier: String,
    #[serde(default)]
    pub new_font_size_label: String,
    pub new_ink_box: [f64; 4],
    pub body_box: [f64; 4],
    pub body_center_x: f64,
    pub body_center_y: f64,
    pub distance_mil: f64,
    pub moved_mil: f64,
    pub has_crossing: bool,
    pub has_ambiguity: bool,
    /// True when an inside-body / Assembly RefDes overflows its component outline (`assyBox` / `bodyBox`)
    #[serde(default)]
    pub exceeds_body: bool,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[cfg_attr(feature = "ts-export", derive(ts_rs::TS))]
#[serde(rename_all = "camelCase")]
pub struct AutoRefDesStats {
    pub total_target: usize,
    pub placed_clean: usize,
    pub placed_inside: usize,
    pub fallback_center: usize,
    pub angle_fixed: usize,
    #[serde(default)]
    pub omitted_silk: usize,
    pub unplaced: usize,
    pub skipped_fixed: usize,
    pub skipped_missing: usize,
    pub skipped_ignored: usize,
    pub restored_missing: usize,
    pub crossing_count: usize,
    pub ambiguity_count: usize,
    /// Number of inside-body / Assembly RefDes labels that overflow their component outline
    #[serde(default)]
    pub body_overflow_count: usize,
    pub ripup_swaps: usize,
    pub clean_rate_pct: f64,
    #[cfg_attr(feature = "ts-export", ts(type = "number"))]
    pub export_ms: u64,
    #[cfg_attr(feature = "ts-export", ts(type = "number"))]
    pub solve_ms: u64,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[cfg_attr(feature = "ts-export", derive(ts_rs::TS))]
#[serde(rename_all = "camelCase")]
pub struct AutoRefDesPreviewScene {
    pub board_bbox: [f64; 4],
    #[serde(default)]
    pub outlines: Vec<Vec<[f64; 2]>>,
    #[serde(default)]
    pub cutouts: Vec<Vec<[f64; 2]>>,
    #[serde(default)]
    pub top_bodies: Vec<[f64; 4]>,
    #[serde(default)]
    pub bottom_bodies: Vec<[f64; 4]>,
    #[serde(default)]
    pub top_pads: Vec<[f64; 4]>,
    #[serde(default)]
    pub bottom_pads: Vec<[f64; 4]>,
    #[serde(default)]
    pub top_vias: Vec<[f64; 4]>,
    #[serde(default)]
    pub bottom_vias: Vec<[f64; 4]>,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[cfg_attr(feature = "ts-export", derive(ts_rs::TS))]
#[serde(rename_all = "camelCase")]
pub struct AutoRefDesSolveResult {
    pub context: AutoRefDesContext,
    pub stats: AutoRefDesStats,
    #[serde(default)]
    pub items: Vec<AutoRefDesItemResult>,
    pub preview: AutoRefDesPreviewScene,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[cfg_attr(feature = "ts-export", derive(ts_rs::TS))]
#[serde(rename_all = "camelCase")]
pub struct AutoRefDesPickResult {
    pub count: usize,
    #[serde(default)]
    pub refdes_list: Vec<String>,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[cfg_attr(feature = "ts-export", derive(ts_rs::TS))]
#[serde(rename_all = "camelCase")]
pub struct AutoRefDesApplyResult {
    pub applied_count: usize,
    pub created_count: usize,
    #[serde(default)]
    pub removed_count: usize,
    pub skipped_fixed: usize,
    pub failed_count: usize,
    pub resolved_text_block: Option<u32>,
    pub created_text_block: bool,
    #[cfg_attr(feature = "ts-export", ts(type = "number"))]
    pub duration_ms: u64,
    pub can_undo: bool,
    pub has_saved_view: bool,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[cfg_attr(feature = "ts-export", derive(ts_rs::TS))]
#[serde(rename_all = "camelCase")]
pub struct AutoRefDesRunPayload {
    pub options: AutoRefDesOptions,
    /// When true and a matching dry-run preview is already cached, apply it directly with 0 re-scan & 0 re-solve.
    #[serde(default)]
    pub use_cached_preview: bool,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[cfg_attr(feature = "ts-export", derive(ts_rs::TS))]
#[serde(rename_all = "camelCase")]
pub struct AutoRefDesRunResult {
    pub solve: AutoRefDesSolveResult,
    pub apply: AutoRefDesApplyResult,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[cfg_attr(feature = "ts-export", derive(ts_rs::TS))]
#[serde(rename_all = "camelCase")]
pub struct AutoRefDesUndoResult {
    pub restored_count: usize,
    pub deleted_created_count: usize,
    pub can_undo: bool,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[cfg_attr(feature = "ts-export", derive(ts_rs::TS))]
#[serde(rename_all = "camelCase")]
pub struct AutoRefDesFocusPayload {
    pub refdes: String,
    pub side: String,
    pub x: f64,
    pub y: f64,
    #[serde(default = "default_true")]
    pub auto_switch_layer: bool,
    /// Exact RefDes target layer (e.g. "REF DES/SILKSCREEN_TOP" or "REF DES/ASSEMBLY_TOP")
    #[serde(default)]
    pub target_layer: String,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[cfg_attr(feature = "ts-export", derive(ts_rs::TS))]
#[serde(rename_all = "camelCase")]
pub struct AutoRefDesFocusResult {
    pub found: bool,
    pub has_saved_view: bool,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[cfg_attr(feature = "ts-export", derive(ts_rs::TS))]
#[serde(rename_all = "camelCase")]
pub struct AutoRefDesLinksPayload {
    /// "TOP" | "BOTTOM" | "BOTH" | "OFF"
    pub side: String,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[cfg_attr(feature = "ts-export", derive(ts_rs::TS))]
#[serde(rename_all = "camelCase")]
pub struct AutoRefDesLinksResult {
    pub side: String,
    pub link_count: usize,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[cfg_attr(feature = "ts-export", derive(ts_rs::TS))]
#[serde(rename_all = "camelCase")]
pub struct AutoRefDesSyncViewPayload {
    /// "silk_top" | "silk_bottom" | "silk_both" | "assy_top" | "assy_bottom" | "assy_both"
    pub target_layer: String,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[cfg_attr(feature = "ts-export", derive(ts_rs::TS))]
#[serde(rename_all = "camelCase")]
pub struct AutoRefDesSyncViewResult {
    pub target_layer: String,
    pub has_saved_view: bool,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[cfg_attr(feature = "ts-export", derive(ts_rs::TS))]
#[serde(rename_all = "camelCase")]
pub struct AutoRefDesClearOverlayPayload {
    #[serde(default)]
    pub restore_view: bool,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[cfg_attr(feature = "ts-export", derive(ts_rs::TS))]
#[serde(rename_all = "camelCase")]
pub struct AutoRefDesClearOverlayResult {
    pub removed_links: usize,
    pub restored_view: bool,
    pub has_saved_view: bool,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[cfg_attr(feature = "ts-export", derive(ts_rs::TS))]
#[serde(rename_all = "camelCase")]
pub struct AutoRefDesUpsertTextBlockPayload {
    /// None or Some(0) = create a new TextBlock; Some(id) = update existing TextBlock #id
    #[serde(default)]
    pub id: Option<u32>,
    pub width_mil: f64,
    pub height_mil: f64,
    pub photo_width_mil: f64,
    pub char_space_mil: f64,
    pub line_space_mil: f64,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[cfg_attr(feature = "ts-export", derive(ts_rs::TS))]
#[serde(rename_all = "camelCase")]
pub struct AutoRefDesUpsertTextBlockResult {
    pub id: u32,
    pub created: bool,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[cfg_attr(feature = "ts-export", derive(ts_rs::TS))]
#[serde(rename_all = "camelCase")]
pub struct AutoRefDesCompactTextBlocksResult {
    pub removed_count: usize,
}

// =============================================================================
// DianLuJL-Style Native Allegro RefDes Placement DTOs
// =============================================================================

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[cfg_attr(feature = "ts-export", derive(ts_rs::TS))]
#[serde(rename_all = "camelCase")]
pub struct AutoRefDesDljlChangeLayerPayload {
    /// "Ref_Silk_Top" | "Ref_Silk_Bot" | "Ref_Ass_Top" | "Ref_Ass_Bot" | "Value_Top" | "Value_Bot"
    pub layer_sel: String,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[cfg_attr(feature = "ts-export", derive(ts_rs::TS))]
#[serde(rename_all = "camelCase")]
pub struct AutoRefDesDljlLayerInfo {
    pub design_name: String,
    pub layer_sel: String,
    pub silk_layer: String,
    pub unit: String,
    pub default_gap: f64,
    pub max_text_block: u32,
    pub recommended_block: Option<u32>,
    pub total_count: usize,
    pub has_undo: bool,
    pub has_saved_view: bool,
    #[serde(default)]
    pub text_blocks: Vec<AutoRefDesTextBlockInfo>,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[cfg_attr(feature = "ts-export", derive(ts_rs::TS))]
#[serde(rename_all = "camelCase")]
pub struct AutoRefDesDljlAutoPlacePayload {
    pub layer_sel: String,
    #[serde(default)]
    pub text_block_id: Option<u32>,
    #[serde(default)]
    pub ud_sel: bool,
    /// "center" | "around"
    pub mode: String,
    /// Clearance distance in current board design units (used when mode == "around")
    #[serde(default)]
    pub gap: f64,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[cfg_attr(feature = "ts-export", derive(ts_rs::TS))]
#[serde(rename_all = "camelCase")]
pub struct AutoRefDesDljlAutoPlaceResult {
    pub layer_sel: String,
    pub silk_layer: String,
    pub mode: String,
    pub total_count: usize,
    pub placed_count: usize,
    pub unplaced_count: usize,
    pub skipped_fixed: usize,
    pub rate: String,
    #[serde(default)]
    pub unplaced: Vec<String>,
    #[cfg_attr(feature = "ts-export", ts(type = "number"))]
    pub duration_ms: u64,
    pub can_undo: bool,
    pub has_saved_view: bool,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[cfg_attr(feature = "ts-export", derive(ts_rs::TS))]
#[serde(rename_all = "camelCase")]
pub struct AutoRefDesDljlLocatePayload {
    pub refdes: String,
    #[serde(default)]
    pub layer_sel: String,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[cfg_attr(feature = "ts-export", derive(ts_rs::TS))]
#[serde(rename_all = "camelCase")]
pub struct AutoRefDesDljlLocateResult {
    pub found: bool,
    pub refdes: String,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[cfg_attr(feature = "ts-export", derive(ts_rs::TS))]
#[serde(rename_all = "camelCase")]
pub struct AutoRefDesDljlUpdateUnplacedPayload {
    #[serde(default)]
    pub unplaced: Vec<String>,
    pub layer_sel: String,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[cfg_attr(feature = "ts-export", derive(ts_rs::TS))]
#[serde(rename_all = "camelCase")]
pub struct AutoRefDesDljlUpdateUnplacedResult {
    #[serde(default)]
    pub unplaced: Vec<String>,
    pub remaining_count: usize,
    pub removed_count: usize,
}

// =============================================================================
// Raw Snapshot Deserialization (from SKILL ExportBoard JSON)
// =============================================================================

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
struct RawBoardSnapshot {
    design: RawDesignInfo,
    #[serde(default)]
    outlines: Vec<Vec<[f64; 2]>>,
    #[serde(default)]
    cutouts: Vec<Vec<[f64; 2]>>,
    #[serde(default)]
    text_blocks: Vec<RawTextBlock>,
    #[serde(default)]
    symbols: Vec<RawSymbol>,
    obstacles: RawObstacles,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
struct RawDesignInfo {
    design_name: String,
    design_path: String,
    units: String,
    accuracy: i32,
    uu_per_mil: f64,
    uu_per_mm: f64,
    #[serde(default)]
    extents: Option<[f64; 4]>,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
struct RawTextBlock {
    id: u32,
    width: f64,
    height: f64,
    char_space: f64,
    photo_width: f64,
    line_space: f64,
}

#[allow(dead_code)]
#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
struct RawRefText {
    layer: String,
    text: String,
    x: f64,
    y: f64,
    rotation: f64,
    mirrored: bool,
    justify: String,
    text_block: u32,
    is_fixed: bool,
    #[serde(rename = "box")]
    bbox: [f64; 4],
}

#[allow(dead_code)]
#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
struct RawSymbol {
    idx: usize,
    refdes: String,
    sym_name: String,
    side: String,
    x: f64,
    y: f64,
    rotation: f64,
    is_fixed: bool,
    pin_count: usize,
    comp_class: String,
    selected: bool,
    body_box: [f64; 4],
    silk_box: [f64; 4],
    pin_box: [f64; 4],
    #[serde(default)]
    assy_box: Option<[f64; 4]>,
    #[serde(default)]
    ref_texts: Vec<RawRefText>,
}

#[derive(Debug, Clone, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
struct RawSideObstacles {
    /// [lx, ly, rx, ry, hasMask, isThrough, ownerSymIdx]
    #[serde(default)]
    pin_masks: Vec<[f64; 7]>,
    /// [lx, ly, rx, ry, hasMask]
    #[serde(default)]
    via_masks: Vec<[f64; 5]>,
    #[serde(default)]
    sm_shapes: Vec<[f64; 4]>,
    /// [lx, ly, rx, ry, ownerSymIdx]
    #[serde(default)]
    silk_lines: Vec<[f64; 5]>,
    #[serde(default)]
    fixed_texts: Vec<[f64; 4]>,
}

#[derive(Debug, Clone, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
struct RawObstacles {
    #[serde(default)]
    top: RawSideObstacles,
    #[serde(default)]
    bottom: RawSideObstacles,
    #[serde(default)]
    drills: Vec<[f64; 4]>,
}

// =============================================================================
// Cached State
// =============================================================================

struct CachedSnapshot {
    raw: RawBoardSnapshot,
    export_ms: u64,
    has_undo: bool,
    has_saved_view: bool,
    link_side: String,
}

#[derive(Debug, Clone)]
struct LastSolvedPlan {
    options_json: String,
    result: AutoRefDesSolveResult,
}

pub struct AutoRefDesState {
    snapshot: Mutex<Option<CachedSnapshot>>,
    last_plan: Mutex<Option<LastSolvedPlan>>,
    overlay_registered: AtomicBool,
}

impl AutoRefDesState {
    pub fn new() -> Self {
        Self {
            snapshot: Mutex::new(None),
            last_plan: Mutex::new(None),
            overlay_registered: AtomicBool::new(false),
        }
    }
}

fn ensure_overlay_scope_registered(app: &AppHandle) {
    let state = app.state::<AutoRefDesState>();
    if state
        .overlay_registered
        .compare_exchange(false, true, Ordering::SeqCst, Ordering::SeqCst)
        .is_ok()
    {
        let app_clone = app.clone();
        app.state::<SessionScopeManager>().register_cleanup(
            OVERLAY_SCOPE_ID,
            Box::new(move || {
                let exiting = crate::lifecycle::is_exiting();
                if !exiting || bridge::peek_preferred_allegro_port().is_some() {
                    let timeout_ms = if exiting { 900 } else { 5_000 };
                    let _ = bridge::execute_allegro_command(
                        &app_clone,
                        "boomflow_AutoRefDes_ClearOverlay",
                        vec![Value::Bool(true)],
                        Some(SKILL_TOOL_NAME),
                        false,
                        timeout_ms,
                    );
                }
                app_clone
                    .state::<AutoRefDesState>()
                    .overlay_registered
                    .store(false, Ordering::SeqCst);
            }),
        );
    }
}

// =============================================================================
// Geometry & Spatial Hash Grid
// =============================================================================

#[derive(Debug, Clone, Copy)]
struct Rect {
    lx: f64,
    ly: f64,
    rx: f64,
    ry: f64,
}

impl Rect {
    #[inline]
    fn from_arr(a: [f64; 4]) -> Self {
        Self {
            lx: a[0].min(a[2]),
            ly: a[1].min(a[3]),
            rx: a[0].max(a[2]),
            ry: a[1].max(a[3]),
        }
    }

    #[inline]
    fn to_arr(self) -> [f64; 4] {
        [self.lx, self.ly, self.rx, self.ry]
    }

    #[inline]
    fn width(self) -> f64 {
        (self.rx - self.lx).max(0.0)
    }

    #[inline]
    fn height(self) -> f64 {
        (self.ry - self.ly).max(0.0)
    }

    #[inline]
    fn cx(self) -> f64 {
        (self.lx + self.rx) * 0.5
    }

    #[inline]
    fn cy(self) -> f64 {
        (self.ly + self.ry) * 0.5
    }

    #[inline]
    fn union(self, other: Self) -> Self {
        Self {
            lx: self.lx.min(other.lx),
            ly: self.ly.min(other.ly),
            rx: self.rx.max(other.rx),
            ry: self.ry.max(other.ry),
        }
    }

    #[inline]
    fn expanded(self, pad: f64) -> Self {
        Self {
            lx: self.lx - pad,
            ly: self.ly - pad,
            rx: self.rx + pad,
            ry: self.ry + pad,
        }
    }

    #[inline]
    fn overlaps(self, other: Self) -> bool {
        self.lx < other.rx && self.rx > other.lx && self.ly < other.ry && self.ry > other.ly
    }

    #[inline]
    fn edge_dist(self, other: Self) -> f64 {
        let dx = if self.rx < other.lx {
            other.lx - self.rx
        } else if other.rx < self.lx {
            self.lx - other.rx
        } else {
            0.0
        };
        let dy = if self.ry < other.ly {
            other.ly - self.ry
        } else if other.ry < self.ly {
            self.ly - other.ry
        } else {
            0.0
        };
        (dx * dx + dy * dy).sqrt()
    }
}

#[derive(Debug, Clone, Copy)]
struct TaggedRect {
    rect: Rect,
    owner_idx: i32,
    flag: u8,
    alive: bool,
}

#[derive(Debug, Clone)]
struct SpatialGrid {
    inv_cell: f64,
    items: Vec<TaggedRect>,
    cells: HashMap<(i32, i32), Vec<usize>>,
}

impl SpatialGrid {
    fn new(cell_size: f64) -> Self {
        let cs = cell_size.max(1e-3);
        Self {
            inv_cell: 1.0 / cs,
            items: Vec::new(),
            cells: HashMap::new(),
        }
    }

    #[inline]
    fn cell_range(&self, r: Rect) -> (i32, i32, i32, i32) {
        let x0 = (r.lx * self.inv_cell).floor() as i32;
        let x1 = (r.rx * self.inv_cell).floor() as i32;
        let y0 = (r.ly * self.inv_cell).floor() as i32;
        let y1 = (r.ry * self.inv_cell).floor() as i32;
        (x0, x1, y0, y1)
    }

    fn insert(&mut self, rect: Rect, owner_idx: i32, flag: u8) -> usize {
        let id = self.items.len();
        self.items.push(TaggedRect {
            rect,
            owner_idx,
            flag,
            alive: true,
        });
        let (x0, x1, y0, y1) = self.cell_range(rect);
        // Guard against pathological giant rects filling millions of cells
        let span_x = (x1 - x0).clamp(0, 64);
        let span_y = (y1 - y0).clamp(0, 64);
        for gx in x0..=(x0 + span_x) {
            for gy in y0..=(y0 + span_y) {
                self.cells.entry((gx, gy)).or_default().push(id);
            }
        }
        id
    }

    fn set_alive(&mut self, id: usize, alive: bool) {
        if let Some(it) = self.items.get_mut(id) {
            it.alive = alive;
        }
    }

    fn has_overlap<F>(&self, query: Rect, mut pred: F) -> bool
    where
        F: FnMut(&TaggedRect) -> bool,
    {
        let (x0, x1, y0, y1) = self.cell_range(query);
        for gx in x0..=x1 {
            for gy in y0..=y1 {
                if let Some(bucket) = self.cells.get(&(gx, gy)) {
                    for &id in bucket {
                        let item = &self.items[id];
                        if item.alive && query.overlaps(item.rect) && pred(item) {
                            return true;
                        }
                    }
                }
            }
        }
        false
    }

    /// Collect unique overlapping item indices (small capacity, used for rip-up & nearest-parent).
    fn collect_overlaps<F>(&self, query: Rect, max_hits: usize, mut pred: F) -> Vec<usize>
    where
        F: FnMut(&TaggedRect) -> bool,
    {
        let mut hits = Vec::new();
        let (x0, x1, y0, y1) = self.cell_range(query);
        for gx in x0..=x1 {
            for gy in y0..=y1 {
                if let Some(bucket) = self.cells.get(&(gx, gy)) {
                    for &id in bucket {
                        let item = &self.items[id];
                        if item.alive
                            && query.overlaps(item.rect)
                            && pred(item)
                            && !hits.contains(&id)
                        {
                            hits.push(id);
                            if hits.len() >= max_hits {
                                return hits;
                            }
                        }
                    }
                }
            }
        }
        hits
    }
}

#[derive(Debug, Clone, Copy)]
struct LinkSeg {
    sym_idx: usize,
    ax: f64,
    ay: f64,
    bx: f64,
    by: f64,
    alive: bool,
}

#[inline]
fn ccw(ax: f64, ay: f64, bx: f64, by: f64, cx: f64, cy: f64) -> f64 {
    (bx - ax) * (cy - ay) - (by - ay) * (cx - ax)
}

#[inline]
fn closest_point_on_rect(r: Rect, px: f64, py: f64) -> (f64, f64) {
    (px.clamp(r.lx, r.rx), py.clamp(r.ly, r.ry))
}

/// Liang-Barsky segment-vs-AABB parametric intersection range `[t0, t1]` in `[0, 1]`.
fn segment_rect_t_range(ax: f64, ay: f64, bx: f64, by: f64, r: Rect) -> Option<(f64, f64)> {
    if r.lx >= r.rx || r.ly >= r.ry {
        return None;
    }
    let dx = bx - ax;
    let dy = by - ay;
    let mut t0 = 0.0_f64;
    let mut t1 = 1.0_f64;
    let checks = [
        (-dx, ax - r.lx),
        (dx, r.rx - ax),
        (-dy, ay - r.ly),
        (dy, r.ry - ay),
    ];
    for (p, q) in checks {
        if p.abs() < 1e-12 {
            if q < 0.0 {
                return None;
            }
        } else {
            let t = q / p;
            if p < 0.0 {
                if t > t1 {
                    return None;
                }
                if t > t0 {
                    t0 = t;
                }
            } else {
                if t < t0 {
                    return None;
                }
                if t < t1 {
                    t1 = t;
                }
            }
        }
    }
    if t0 <= t1 {
        Some((t0, t1))
    } else {
        None
    }
}

/// Proper segment intersection test (excludes shared endpoints).
fn segments_cross(
    ax: f64,
    ay: f64,
    bx: f64,
    by: f64,
    cx: f64,
    cy: f64,
    dx: f64,
    dy: f64,
) -> bool {
    let min_x1 = ax.min(bx);
    let max_x1 = ax.max(bx);
    let min_x2 = cx.min(dx);
    let max_x2 = cx.max(dx);
    if max_x1 < min_x2 || max_x2 < min_x1 {
        return false;
    }
    let min_y1 = ay.min(by);
    let max_y1 = ay.max(by);
    let min_y2 = cy.min(dy);
    let max_y2 = cy.max(dy);
    if max_y1 < min_y2 || max_y2 < min_y1 {
        return false;
    }
    let d1 = ccw(ax, ay, bx, by, cx, cy);
    let d2 = ccw(ax, ay, bx, by, dx, dy);
    let d3 = ccw(cx, cy, dx, dy, ax, ay);
    let d4 = ccw(cx, cy, dx, dy, bx, by);
    let eps = 1e-6;
    ((d1 > eps && d2 < -eps) || (d1 < -eps && d2 > eps))
        && ((d3 > eps && d4 < -eps) || (d3 < -eps && d4 > eps))
}

fn point_in_polygon(px: f64, py: f64, poly: &[[f64; 2]]) -> bool {
    let n = poly.len();
    if n < 3 {
        return false;
    }
    let mut inside = false;
    let mut j = n - 1;
    for i in 0..n {
        let xi = poly[i][0];
        let yi = poly[i][1];
        let xj = poly[j][0];
        let yj = poly[j][1];
        let intersect = ((yi > py) != (yj > py))
            && (px < (xj - xi) * (py - yi) / (yj - yi + 1e-18) + xi);
        if intersect {
            inside = !inside;
        }
        j = i;
    }
    inside
}

fn rect_inside_board(
    rect: Rect,
    margin: f64,
    outlines: &[Vec<[f64; 2]>],
    cutouts: &[Vec<[f64; 2]>],
) -> bool {
    if outlines.is_empty() {
        return true;
    }
    let r = rect.expanded(margin);
    let pts = [
        (r.lx, r.ly),
        (r.rx, r.ly),
        (r.rx, r.ry),
        (r.lx, r.ry),
        (r.cx(), r.cy()),
    ];
    for &(px, py) in &pts {
        let in_any_outline = outlines.iter().any(|poly| point_in_polygon(px, py, poly));
        if !in_any_outline {
            return false;
        }
        if cutouts.iter().any(|hole| point_in_polygon(px, py, hole)) {
            return false;
        }
    }
    true
}

// =============================================================================
// Exact Allegro Text Geometry (Calibrated on Allegro 17.2)
// =============================================================================

#[derive(Debug, Clone, Copy)]
struct TextMetrics {
    ink_w: f64,
    ink_h: f64,
    cap_h: f64,
}

fn preset_text_block_mils(preset: &str) -> Option<(f64, f64, f64, f64, f64)> {
    // (width, height, charSpace, photoWidth, lineSpace) in mils
    match preset.trim().to_ascii_lowercase().as_str() {
        "micro" => Some((10.0, 15.0, 3.0, 3.5, 19.0)),
        "small" => Some((16.0, 25.0, 4.0, 4.5, 31.0)),
        "normal" => Some((20.0, 30.0, 5.0, 5.0, 36.0)),
        "large" => Some((30.0, 35.0, 6.0, 6.0, 42.0)),
        _ => None,
    }
}

fn compute_text_metrics(
    text: &str,
    tb_id: u32,
    tb_map: &HashMap<u32, AutoRefDesTextBlockInfo>,
    preset_override: Option<(f64, f64, f64, f64, f64)>,
    uu_per_mil: f64,
) -> TextMetrics {
    let n = text.chars().count().max(1) as f64;
    if let Some((w_m, h_m, cs_m, pw_m, _)) = preset_override {
        let w = w_m * uu_per_mil;
        let h = h_m * uu_per_mil;
        let cs = cs_m * uu_per_mil;
        let pw = pw_m * uu_per_mil;
        let raw_len = n * (w + cs) - cs;
        return TextMetrics {
            ink_w: (raw_len + pw).max(w),
            ink_h: (h + pw).max(h),
            cap_h: h,
        };
    }
    if let Some(tb) = tb_map.get(&tb_id) {
        let raw_len = n * (tb.width_uu + tb.char_space_uu) - tb.char_space_uu;
        return TextMetrics {
            ink_w: (raw_len + tb.photo_width_uu).max(tb.width_uu),
            ink_h: (tb.height_uu + tb.photo_width_uu).max(tb.height_uu),
            cap_h: tb.height_uu,
        };
    }
    // Safe fallback (~20x30 mil)
    let w = 20.0 * uu_per_mil;
    let h = 30.0 * uu_per_mil;
    let cs = 5.0 * uu_per_mil;
    let pw = 5.0 * uu_per_mil;
    let raw_len = n * (w + cs) - cs;
    TextMetrics {
        ink_w: raw_len + pw,
        ink_h: h + pw,
        cap_h: h,
    }
}

/// Given desired visual ink center (cx, cy) and rotation (0, 90, 180, 270),
/// returns (ink_rect, allegro_anchor_xy) for justify="CENTER".
/// Verified live on Allegro 17.2: works identically for mirrored=false (TOP) and mirrored=true (BOTTOM).
#[inline]
fn ink_center_to_rect_and_anchor(cx: f64, cy: f64, rot_deg: f64, m: TextMetrics) -> (Rect, (f64, f64)) {
    let r = normalize_ortho_angle(rot_deg);
    let half_h = m.cap_h * 0.5;
    match r {
        90 => {
            let rect = Rect {
                lx: cx - m.ink_h * 0.5,
                ly: cy - m.ink_w * 0.5,
                rx: cx + m.ink_h * 0.5,
                ry: cy + m.ink_w * 0.5,
            };
            (rect, (cx + half_h, cy))
        }
        180 => {
            let rect = Rect {
                lx: cx - m.ink_w * 0.5,
                ly: cy - m.ink_h * 0.5,
                rx: cx + m.ink_w * 0.5,
                ry: cy + m.ink_h * 0.5,
            };
            (rect, (cx, cy + half_h))
        }
        270 => {
            let rect = Rect {
                lx: cx - m.ink_h * 0.5,
                ly: cy - m.ink_w * 0.5,
                rx: cx + m.ink_h * 0.5,
                ry: cy + m.ink_w * 0.5,
            };
            (rect, (cx - half_h, cy))
        }
        _ => {
            let rect = Rect {
                lx: cx - m.ink_w * 0.5,
                ly: cy - m.ink_h * 0.5,
                rx: cx + m.ink_w * 0.5,
                ry: cy + m.ink_h * 0.5,
            };
            (rect, (cx, cy - half_h))
        }
    }
}

/// Tight visual ink bbox of an existing Allegro text object (trims unused bottom 1/4 descender margin
/// for uppercase alphanumeric RefDes, matching Allegro's exact 4/3 height bbox verified on 17.2).
fn existing_text_ink_rect(rt: &RawRefText) -> Rect {
    let mut r = Rect::from_arr(rt.bbox);
    let has_descender = rt
        .text
        .chars()
        .any(|c| matches!(c, 'g' | 'j' | 'p' | 'q' | 'y' | '_' | '(' | ')' | '@' | '#'));
    if has_descender {
        return r;
    }
    let rot = normalize_ortho_angle(rt.rotation);
    match rot {
        0 => {
            let seg = r.height() * 0.21;
            r.ly += seg;
        }
        90 => {
            let seg = r.width() * 0.21;
            r.rx -= seg;
        }
        180 => {
            let seg = r.height() * 0.21;
            r.ry -= seg;
        }
        270 => {
            let seg = r.width() * 0.21;
            r.lx += seg;
        }
        _ => {}
    }
    r
}

#[inline]
fn normalize_ortho_angle(deg: f64) -> i32 {
    let mut d = deg.rem_euclid(360.0);
    if d >= 315.0 || d < 45.0 {
        0
    } else if d < 135.0 {
        90
    } else if d < 225.0 {
        180
    } else {
        d = 270.0;
        d as i32
    }
}

fn readable_angle_for_current(rot: f64, side: &str, bottom_vert: u16) -> f64 {
    let vert = if side == "BOTTOM" {
        if bottom_vert == 90 { 90.0 } else { 270.0 }
    } else {
        90.0
    };
    match normalize_ortho_angle(rot) {
        0 | 180 => 0.0,
        _ => vert,
    }
}

fn matches_ignore_pattern(refdes: &str, pattern: &str) -> bool {
    let trimmed = pattern.trim();
    if trimmed.is_empty() {
        return false;
    }
    let upper_ref = refdes.trim().to_ascii_uppercase();
    for raw_tok in trimmed.split(|c: char| matches!(c, '|' | ',' | ';' | ' ' | '\t')) {
        let tok = raw_tok.trim().to_ascii_uppercase();
        if tok.is_empty() {
            continue;
        }
        if tok.ends_with('*') {
            let pref = tok.trim_end_matches('*');
            if !pref.is_empty() && upper_ref.starts_with(pref) {
                return true;
            }
        } else if upper_ref == tok {
            return true;
        } else if upper_ref.starts_with(&tok) {
            // Prefix match if next char is digit (e.g. "TP" matches "TP1100", not "TX1")
            if let Some(next_ch) = upper_ref[tok.len()..].chars().next() {
                if next_ch.is_ascii_digit() || next_ch == '_' || next_ch == '-' {
                    return true;
                }
            }
        }
    }
    false
}

// =============================================================================
// Core High-Speed Spatial Solver
// =============================================================================

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum TargetSide {
    Top,
    Bottom,
}

impl TargetSide {
    fn as_str(self) -> &'static str {
        match self {
            TargetSide::Top => "TOP",
            TargetSide::Bottom => "BOTTOM",
        }
    }

    fn layer_name(self, is_assy: bool) -> &'static str {
        match (self, is_assy) {
            (TargetSide::Top, false) => "REF DES/SILKSCREEN_TOP",
            (TargetSide::Bottom, false) => "REF DES/SILKSCREEN_BOTTOM",
            (TargetSide::Top, true) => "REF DES/ASSEMBLY_TOP",
            (TargetSide::Bottom, true) => "REF DES/ASSEMBLY_BOTTOM",
        }
    }
}

#[derive(Debug, Clone, Copy)]
struct Candidate {
    cx: f64,
    cy: f64,
    rot: f64,
    rect: Rect,
    anchor: (f64, f64),
    inside_body: bool,
    /// 0=top, 1=bottom, 2=left, 3=right, 4=diag, 5=inside
    dir: u8,
    base_cost: f64,
    /// True ONLY for verified monotonic collective 1D array comb slots (exempts intra-group sibling nearest-parent tie)
    comb_exempt: bool,
}

#[derive(Debug, Clone, Copy)]
struct ArrayGroupHint {
    group_id: usize,
    is_vertical_col: bool,
    preferred_dir: u8,
    /// Max recommended font tier index for clean 1-to-1 pitch fit along this array
    pitch_tier_cap: usize,
}

#[derive(Debug, Clone)]
struct SideSolveContext {
    pin_grid: SpatialGrid,
    via_grid: SpatialGrid,
    sm_grid: SpatialGrid,
    silk_grid: SpatialGrid,
    fixed_text_grid: SpatialGrid,
    body_grid: SpatialGrid,
    territory_grid: SpatialGrid,
    placed_text_grid: SpatialGrid,
    links: Vec<LinkSeg>,
}

/// True physical obstruction box (`phys_body`) vs silkscreen hugging box (`hug_box`).
/// Synthesizes DianLuJL (`SILKSCREEN + PINS`) + EDA365 (`AutoPlaceRefDes.bmp`):
/// - For 2-pin SMD passives/discretes (0201/0402/0603/etc.), the ceramic/epoxy body lies
///   strictly inside `pin_box` (between the 2 pads), while `PLACE_BOUND` adds 5-8 mil of empty
///   courtyard. Using `pin_box` as `phys_body` recovers real PCB space between tight passives
///   without ever printing ink over pads or package silk lines!
/// - For multi-pin ICs, inductors, connectors, crystals, etc., `phys_body = body_box U pin_box`.
fn symbol_phys_and_hug_boxes(sym: &RawSymbol, avoid_package_silk: bool) -> (Rect, Rect) {
    let body = Rect::from_arr(sym.body_box);
    let pins = Rect::from_arr(sym.pin_box);
    let silk = Rect::from_arr(sym.silk_box);
    let pref = refdes_alpha_prefix(&sym.refdes);
    let fp = sym.sym_name.to_ascii_uppercase();
    let is_2pin_smd_passive = sym.pin_count == 2
        && (matches!(
            pref.as_str(),
            "R" | "C" | "FB" | "F" | "D" | "LED" | "TVS" | "ESD" | "Z"
        ) || fp.contains("01005")
            || fp.contains("0201")
            || fp.contains("0402")
            || fp.contains("0603")
            || fp.contains("0805")
            || fp.contains("1206"))
        && pins.width() > 1e-3
        && pins.height() > 1e-3;

    let phys_body = if is_2pin_smd_passive {
        pins
    } else if pins.width() > 1e-3 && pins.height() > 1e-3 {
        body.union(pins)
    } else {
        body
    };

    let hug_box = if avoid_package_silk && silk.width() > 1e-3 && silk.height() > 1e-3 {
        // Avoid letting a fallback silk_box (= bloated PLACE_BOUND on silk-less 0201s) inflate hug_box
        let silk_is_fallback_body = (silk.lx - body.lx).abs() < 1e-2
            && (silk.ly - body.ly).abs() < 1e-2
            && (silk.rx - body.rx).abs() < 1e-2
            && (silk.ry - body.ry).abs() < 1e-2;
        if is_2pin_smd_passive && silk_is_fallback_body {
            phys_body
        } else {
            phys_body.union(silk)
        }
    } else {
        phys_body
    };

    (phys_body, hug_box)
}

impl SideSolveContext {
    fn from_raw(
        raw: &RawBoardSnapshot,
        side: TargetSide,
        uu_per_mil: f64,
    ) -> Self {
        let cell_size = (60.0 * uu_per_mil).max(1.0);
        let side_obs = match side {
            TargetSide::Top => &raw.obstacles.top,
            TargetSide::Bottom => &raw.obstacles.bottom,
        };
        let mut pin_grid = SpatialGrid::new(cell_size);
        for p in &side_obs.pin_masks {
            let r = Rect::from_arr([p[0], p[1], p[2], p[3]]);
            let has_mask = if p[4] > 0.5 { 1 } else { 0 };
            let owner = p[6].round() as i32;
            pin_grid.insert(r, owner, has_mask);
        }
        let mut via_grid = SpatialGrid::new(cell_size);
        for v in &side_obs.via_masks {
            let r = Rect::from_arr([v[0], v[1], v[2], v[3]]);
            let has_mask = if v[4] > 0.5 { 1 } else { 0 };
            via_grid.insert(r, -1, has_mask);
        }
        let mut sm_grid = SpatialGrid::new(cell_size);
        for s in &side_obs.sm_shapes {
            sm_grid.insert(Rect::from_arr(*s), -1, 1);
        }
        for d in &raw.obstacles.drills {
            sm_grid.insert(Rect::from_arr(*d), -1, 2);
        }
        let mut silk_grid = SpatialGrid::new(cell_size);
        for sl in &side_obs.silk_lines {
            let owner = sl[4].round() as i32;
            silk_grid.insert(Rect::from_arr([sl[0], sl[1], sl[2], sl[3]]), owner, 0);
        }
        let mut fixed_text_grid = SpatialGrid::new(cell_size);
        for ft in &side_obs.fixed_texts {
            fixed_text_grid.insert(Rect::from_arr(*ft), -1, 0);
        }
        let mut body_grid = SpatialGrid::new(cell_size);
        let side_str = side.as_str();
        for sym in &raw.symbols {
            if sym.side == side_str {
                let (phys_body, _) = symbol_phys_and_hug_boxes(sym, false);
                body_grid.insert(phys_body, sym.idx as i32, 0);
            }
        }
        Self {
            pin_grid,
            via_grid,
            sm_grid,
            silk_grid,
            fixed_text_grid,
            body_grid,
            territory_grid: SpatialGrid::new(cell_size),
            placed_text_grid: SpatialGrid::new(cell_size),
            links: Vec::new(),
        }
    }

    fn hits_static_hard(
        &self,
        rect: Rect,
        sym_idx: usize,
        inside_body: bool,
        clr_uu: f64,
        options: &AutoRefDesOptions,
        outlines: &[Vec<[f64; 2]>],
        cutouts: &[Vec<[f64; 2]>],
    ) -> bool {
        // 1. Board outline containment
        if !rect_inside_board(rect, clr_uu * 0.4, outlines, cutouts) {
            return true;
        }
        // 2. Pin soldermask openings (always hard obstacle!)
        let q_pin = rect.expanded(clr_uu);
        if self.pin_grid.has_overlap(q_pin, |_| true) {
            return true;
        }
        // 3. Soldermask shapes & mounting/drill holes
        if self.sm_grid.has_overlap(q_pin, |_| true) {
            return true;
        }
        // 4. Vias (untented always avoided unless allow_text_on_all_vias; tented avoided if !allow_text_on_tented_via)
        if !options.allow_text_on_all_vias {
            let avoid_tented = !options.allow_text_on_tented_via;
            if self
                .via_grid
                .has_overlap(q_pin, |it| it.flag == 1 || avoid_tented)
            {
                return true;
            }
        }
        // 5. Fixed silkscreen text (always hard obstacle!)
        let q_txt = rect.expanded(clr_uu * 0.8);
        if self.fixed_text_grid.has_overlap(q_txt, |_| true) {
            return true;
        }
        // 6. Component physical bodies (tight margin since pads & silk lines already have full clearance)
        if options.avoid_component_body {
            let body_pad = (clr_uu * 0.22).min(clr_uu);
            let q_body = rect.expanded(body_pad);
            let my_id = sym_idx as i32;
            if self.body_grid.has_overlap(q_body, |it| {
                if inside_body {
                    it.owner_idx != my_id
                } else {
                    true
                }
            }) {
                return true;
            }
        }
        false
    }

    /// Tier 2 strict off-pad / off-via / off-drill / off-body check (slightly tightened clearance,
    /// still 100% clear of pads, bodies, and actual silkscreen ink overlap).
    fn hits_pad_or_outline_only(
        &self,
        rect: Rect,
        sym_idx: usize,
        inside_body: bool,
        clr_uu: f64,
        options: &AutoRefDesOptions,
        outlines: &[Vec<[f64; 2]>],
        cutouts: &[Vec<[f64; 2]>],
    ) -> bool {
        if !rect_inside_board(rect, clr_uu * 0.30, outlines, cutouts) {
            return true;
        }
        let q_pin = rect.expanded(clr_uu * 0.80);
        if self.pin_grid.has_overlap(q_pin, |_| true) {
            return true;
        }
        if self.sm_grid.has_overlap(q_pin, |_| true) {
            return true;
        }
        if !options.allow_text_on_all_vias {
            let avoid_tented = !options.allow_text_on_tented_via;
            if self
                .via_grid
                .has_overlap(q_pin, |it| it.flag == 1 || avoid_tented)
            {
                return true;
            }
        }
        let q_txt = rect.expanded(clr_uu * 0.65);
        if self.fixed_text_grid.has_overlap(q_txt, |_| true) {
            return true;
        }
        // Silkscreen must NEVER land under its own component body or other physical bodies
        let my_id = sym_idx as i32;
        if options.avoid_component_body {
            let q_body = rect.expanded(clr_uu * 0.10);
            if self.body_grid.has_overlap(q_body, |it| {
                if inside_body {
                    it.owner_idx != my_id
                } else {
                    true
                }
            }) {
                return true;
            }
        } else if !inside_body {
            if self.body_grid.has_overlap(rect, |it| it.owner_idx == my_id) {
                return true;
            }
        }
        false
    }

    fn hits_package_silk(&self, rect: Rect, clr_uu: f64, sym_idx: usize, ignore_own: bool) -> bool {
        let q = rect.expanded(clr_uu * 0.50);
        let my_id = sym_idx as i32;
        self.silk_grid
            .has_overlap(q, |it| !ignore_own || it.owner_idx != my_id)
    }

    /// Hard ink-on-silkscreen overlap check (DianLuJL / KBEDA hygiene: text ink must never paint over silk lines).
    fn hits_silk_hard_overlap(&self, rect: Rect, clr_uu: f64, sym_idx: usize, ignore_own: bool) -> bool {
        let q = rect.expanded(clr_uu * 0.15);
        let my_id = sym_idx as i32;
        self.silk_grid
            .has_overlap(q, |it| !ignore_own || it.owner_idx != my_id)
    }

    /// Proactive neighbor territory contention cost:
    /// Penalizes invading another component's open cardinal space, especially a 1-exit bottleneck!
    fn territory_contention_cost(
        &self,
        rect: Rect,
        sym_idx: usize,
        same_group_owners: Option<&HashSet<i32>>,
    ) -> f64 {
        let my_id = sym_idx as i32;
        let hits = self.territory_grid.collect_overlaps(rect, 8, |it| {
            it.owner_idx != my_id
                && !same_group_owners.map_or(false, |g| g.contains(&it.owner_idx))
        });
        if hits.is_empty() {
            return 0.0;
        }
        let mut seen_owners: Vec<i32> = Vec::with_capacity(hits.len());
        let mut penalty = 0.0;
        for id in hits {
            let it = &self.territory_grid.items[id];
            if seen_owners.contains(&it.owner_idx) {
                continue;
            }
            seen_owners.push(it.owner_idx);
            penalty += match it.flag {
                1 => 140.0,
                2 => 36.0,
                _ => 10.0,
            };
        }
        penalty
    }

    /// Returns true if the leader segment `(bx, by) -> (tx, ty)` cuts through any already-placed RefDes box.
    fn leader_hits_placed_text(
        &self,
        sym_idx: usize,
        bx: f64,
        by: f64,
        tx: f64,
        ty: f64,
    ) -> bool {
        let seg_box = Rect {
            lx: bx.min(tx),
            ly: by.min(ty),
            rx: bx.max(tx),
            ry: by.max(ty),
        };
        let my_id = sym_idx as i32;
        self.placed_text_grid.has_overlap(seg_box, |it| {
            if it.owner_idx == my_id {
                return false;
            }
            segment_rect_t_range(bx, by, tx, ty, it.rect).is_some()
        })
    }

    /// Returns true if `rect` sits directly on top of any other component's active leader segment.
    fn rect_hits_existing_link(&self, sym_idx: usize, rect: Rect) -> bool {
        for ln in &self.links {
            if !ln.alive || ln.sym_idx == sym_idx {
                continue;
            }
            if segment_rect_t_range(ln.ax, ln.ay, ln.bx, ln.by, rect).is_some() {
                return true;
            }
        }
        false
    }

    fn check_crossing(&self, sym_idx: usize, bx: f64, by: f64, tx: f64, ty: f64) -> bool {
        for ln in &self.links {
            if !ln.alive || ln.sym_idx == sym_idx {
                continue;
            }
            if segments_cross(bx, by, tx, ty, ln.ax, ln.ay, ln.bx, ln.by) {
                return true;
            }
        }
        false
    }

    /// Returns true if the direct line-of-sight from `own_body`'s nearest edge to `(tx, ty)`
    /// cuts straight through another component's physical core (ignoring mere touching edges at t≈0).
    fn line_blocked_by_other_body(
        &self,
        sym_idx: usize,
        own_body: Rect,
        tx: f64,
        ty: f64,
        uu_per_mil: f64,
    ) -> bool {
        let (sx, sy) = closest_point_on_rect(own_body, tx, ty);
        let seg_len = ((tx - sx).powi(2) + (ty - sy).powi(2)).sqrt();
        // Immediately hugging own body (< 10 mil) cannot jump over another component
        if seg_len <= 10.0 * uu_per_mil {
            return false;
        }
        let seg_box = Rect {
            lx: sx.min(tx),
            ly: sy.min(ty),
            rx: sx.max(tx),
            ry: sy.max(ty),
        };
        let my_id = sym_idx as i32;
        self.body_grid.has_overlap(seg_box, |it| {
            if it.owner_idx == my_id {
                return false;
            }
            let sx_pad = (it.rect.width() * 0.14).clamp(1.0 * uu_per_mil, 8.0 * uu_per_mil);
            let sy_pad = (it.rect.height() * 0.14).clamp(1.0 * uu_per_mil, 8.0 * uu_per_mil);
            let core = Rect {
                lx: it.rect.lx + sx_pad,
                ly: it.rect.ly + sy_pad,
                rx: it.rect.rx - sx_pad,
                ry: it.rect.ry - sy_pad,
            };
            if let Some((t0, t1)) = segment_rect_t_range(sx, sy, tx, ty, core) {
                t1 > 0.12 && t0 < 0.90
            } else {
                false
            }
        })
    }

    /// Returns `(min_edge_dist, min_center_dist_of_closest_neighbor)` to any OTHER physical body,
    /// optionally excluding intra-array siblings (for verified monotonic collective comb slots).
    fn nearest_other_body_metrics_filtered(
        &self,
        rect: Rect,
        sym_idx: usize,
        search_radius_uu: f64,
        exclude_owners: Option<&HashSet<i32>>,
    ) -> (f64, f64) {
        let search = rect.expanded(search_radius_uu);
        let my_id = sym_idx as i32;
        let mut best_edge = f64::INFINITY;
        let mut best_center = f64::INFINITY;
        let rcx = rect.cx();
        let rcy = rect.cy();
        let (x0, x1, y0, y1) = self.body_grid.cell_range(search);
        for gx in x0..=x1 {
            for gy in y0..=y1 {
                if let Some(bucket) = self.body_grid.cells.get(&(gx, gy)) {
                    for &id in bucket {
                        let it = &self.body_grid.items[id];
                        if it.alive
                            && it.owner_idx != my_id
                            && !exclude_owners.map_or(false, |ex| ex.contains(&it.owner_idx))
                        {
                            let d = rect.edge_dist(it.rect);
                            if d < best_edge - 1e-6 {
                                best_edge = d;
                                best_center =
                                    ((rcx - it.rect.cx()).powi(2) + (rcy - it.rect.cy()).powi(2)).sqrt();
                            } else if (d - best_edge).abs() <= 1e-6 {
                                let cd =
                                    ((rcx - it.rect.cx()).powi(2) + (rcy - it.rect.cy()).powi(2)).sqrt();
                                if cd < best_center {
                                    best_center = cd;
                                }
                            }
                        }
                    }
                }
            }
        }
        (best_edge, best_center)
    }

    /// Returns `(min_edge_dist, min_center_dist_of_closest_neighbor)` to any OTHER physical body.
    fn nearest_other_body_metrics(
        &self,
        rect: Rect,
        sym_idx: usize,
        search_radius_uu: f64,
    ) -> (f64, f64) {
        self.nearest_other_body_metrics_filtered(rect, sym_idx, search_radius_uu, None)
    }

    fn nearest_other_body_dist(
        &self,
        rect: Rect,
        sym_idx: usize,
        search_radius_uu: f64,
    ) -> f64 {
        self.nearest_other_body_metrics(rect, sym_idx, search_radius_uu)
            .0
    }

    fn check_ambiguity(
        &self,
        rect: Rect,
        sym_idx: usize,
        own_body: Rect,
        tol_uu: f64,
    ) -> bool {
        let own_dist = rect.edge_dist(own_body);
        if own_dist <= tol_uu {
            return false;
        }
        let other = self.nearest_other_body_dist(rect, sym_idx, own_dist + tol_uu);
        other + tol_uu < own_dist
    }
}

/// Detect aligned 1D vertical columns & horizontal rows of homogeneous small/medium passives,
/// using true physical boxes so tight 0201/0402/0603 banks align into razor-straight 1-to-1 lists.
fn detect_array_groups(
    syms: &[&RawSymbol],
    ctx: &SideSolveContext,
    uu_per_mil: f64,
) -> HashMap<usize, ArrayGroupHint> {
    let mut hints: HashMap<usize, ArrayGroupHint> = HashMap::new();
    let small_thresh = 135.0 * uu_per_mil;

    let small: Vec<(&RawSymbol, Rect)> = syms
        .iter()
        .filter_map(|&s| {
            let pref = refdes_alpha_prefix(&s.refdes);
            let is_passive = matches!(
                pref.as_str(),
                "R" | "C" | "FB" | "F" | "D" | "LED" | "RN" | "RP" | "TVS" | "ESD"
            );
            if !is_passive {
                return None;
            }
            let (b, _) = symbol_phys_and_hug_boxes(s, false);
            if b.width() <= small_thresh && b.height() <= small_thresh {
                Some((s, b))
            } else {
                None
            }
        })
        .collect();

    let n = small.len();
    if n < 2 {
        return hints;
    }

    let mut vert_adj: Vec<Vec<usize>> = vec![Vec::new(); n];
    let mut horiz_adj: Vec<Vec<usize>> = vec![Vec::new(); n];
    for i in 0..n {
        let (_, bi) = small[i];
        let wi = bi.width().max(1.0);
        let hi = bi.height().max(1.0);
        let horiz_i = wi >= hi * 0.92;
        for j in (i + 1)..n {
            let (_, bj) = small[j];
            let wj = bj.width().max(1.0);
            let hj = bj.height().max(1.0);
            let horiz_j = wj >= hj * 0.92;
            // Require same orientation & compatible physical size
            if horiz_i != horiz_j {
                continue;
            }
            let wr = wi / wj;
            let hr = hi / hj;
            if wr < 0.75 || wr > 1.33 || hr < 0.75 || hr > 1.33 {
                continue;
            }
            let dx = (bi.cx() - bj.cx()).abs();
            let dy = (bi.cy() - bj.cy()).abs();
            // Vertical column: closely aligned in X, adjacent in Y (tight pitch up to 2.0x body height)
            let max_y_pitch = ((hi + hj) * 1.45).max(hi.max(hj) + 28.0 * uu_per_mil);
            if dx <= wi.max(wj) * 0.35
                && dy > (hi + hj) * 0.40
                && dy <= max_y_pitch
            {
                vert_adj[i].push(j);
                vert_adj[j].push(i);
            }
            // Horizontal row: closely aligned in Y, adjacent in X (tight pitch up to 2.0x body width)
            let max_x_pitch = ((wi + wj) * 1.45).max(wi.max(wj) + 28.0 * uu_per_mil);
            if dy <= hi.max(hj) * 0.35
                && dx > (wi + wj) * 0.40
                && dx <= max_x_pitch
            {
                horiz_adj[i].push(j);
                horiz_adj[j].push(i);
            }
        }
    }

    let mut assigned = vec![false; n];
    let mut next_gid = 1usize;
    let probe_depth = 34.0 * uu_per_mil;
    let probe_gap = 5.0 * uu_per_mil;

    // 1. Vertical columns of HORIZONTAL/SQUARE passives (stacked Y -> LEFT/RIGHT horizontal table labels)
    for start in 0..n {
        if assigned[start] || vert_adj[start].is_empty() {
            continue;
        }
        let (_, bs) = small[start];
        if bs.height() > bs.width() * 1.12 {
            continue;
        }
        if horiz_adj[start].len() > vert_adj[start].len() {
            continue;
        }
        let mut comp = Vec::new();
        let mut stack = vec![start];
        assigned[start] = true;
        while let Some(u) = stack.pop() {
            comp.push(u);
            for &v in &vert_adj[u] {
                if !assigned[v] {
                    assigned[v] = true;
                    stack.push(v);
                }
            }
        }
        if comp.len() < 2 {
            continue;
        }
        let mut left_hits = 0usize;
        let mut right_hits = 0usize;
        for &idx in &comp {
            let (s, b) = small[idx];
            let my_id = s.idx as i32;
            let q_left = Rect {
                lx: b.lx - probe_gap - probe_depth,
                ly: b.ly,
                rx: b.lx - probe_gap,
                ry: b.ry,
            };
            let q_right = Rect {
                lx: b.rx + probe_gap,
                ly: b.ly,
                rx: b.rx + probe_gap + probe_depth,
                ry: b.ry,
            };
            if ctx.body_grid.has_overlap(q_left, |it| it.owner_idx != my_id)
                || ctx.pin_grid.has_overlap(q_left, |_| true)
            {
                left_hits += 1;
            }
            if ctx.body_grid.has_overlap(q_right, |it| it.owner_idx != my_id)
                || ctx.pin_grid.has_overlap(q_right, |_| true)
            {
                right_hits += 1;
            }
        }
        let pref_dir = if left_hits <= right_hits { 2 } else { 3 };
        let mut ys: Vec<f64> = comp.iter().map(|&idx| small[idx].1.cy()).collect();
        ys.sort_by(|a, b| a.partial_cmp(b).unwrap_or(std::cmp::Ordering::Equal));
        let min_pitch_mil = ys
            .windows(2)
            .map(|w| (w[1] - w[0]) / uu_per_mil.max(1e-6))
            .fold(f64::INFINITY, f64::min);
        let pitch_cap = if min_pitch_mil < 21.0 {
            TIER_ULTRA
        } else if min_pitch_mil < 27.0 {
            TIER_MICRO
        } else if min_pitch_mil < 35.0 {
            TIER_COMPACT
        } else {
            TIER_SMALL
        };
        let gid = next_gid;
        next_gid += 1;
        for &idx in &comp {
            hints.insert(
                small[idx].0.idx,
                ArrayGroupHint {
                    group_id: gid,
                    is_vertical_col: true,
                    preferred_dir: pref_dir,
                    pitch_tier_cap: pitch_cap,
                },
            );
        }
    }

    // 2. Horizontal rows of VERTICAL passives (side-by-side X -> TOP/BOTTOM vertical comb labels)
    // Never force horizontal caps (e.g. 0603/0402 placed side-by-side) into awkward perpendicular vertical text!
    for start in 0..n {
        if assigned[start] || horiz_adj[start].is_empty() {
            continue;
        }
        let (_, bs) = small[start];
        if bs.width() >= bs.height() * 0.95 {
            continue;
        }
        let mut comp = Vec::new();
        let mut stack = vec![start];
        assigned[start] = true;
        while let Some(u) = stack.pop() {
            comp.push(u);
            for &v in &horiz_adj[u] {
                if !assigned[v] {
                    assigned[v] = true;
                    stack.push(v);
                }
            }
        }
        if comp.len() < 2 {
            continue;
        }
        let mut top_hits = 0usize;
        let mut bot_hits = 0usize;
        for &idx in &comp {
            let (s, b) = small[idx];
            let my_id = s.idx as i32;
            let q_top = Rect {
                lx: b.lx,
                ly: b.ry + probe_gap,
                rx: b.rx,
                ry: b.ry + probe_gap + probe_depth,
            };
            let q_bot = Rect {
                lx: b.lx,
                ly: b.ly - probe_gap - probe_depth,
                rx: b.rx,
                ry: b.ly - probe_gap,
            };
            if ctx.body_grid.has_overlap(q_top, |it| it.owner_idx != my_id)
                || ctx.pin_grid.has_overlap(q_top, |_| true)
            {
                top_hits += 1;
            }
            if ctx.body_grid.has_overlap(q_bot, |it| it.owner_idx != my_id)
                || ctx.pin_grid.has_overlap(q_bot, |_| true)
            {
                bot_hits += 1;
            }
        }
        let pref_dir = if top_hits <= bot_hits { 0 } else { 1 };
        let mut xs: Vec<f64> = comp.iter().map(|&idx| small[idx].1.cx()).collect();
        xs.sort_by(|a, b| a.partial_cmp(b).unwrap_or(std::cmp::Ordering::Equal));
        let min_pitch_mil = xs
            .windows(2)
            .map(|w| (w[1] - w[0]) / uu_per_mil.max(1e-6))
            .fold(f64::INFINITY, f64::min);
        let pitch_cap = if min_pitch_mil < 21.0 {
            TIER_ULTRA
        } else if min_pitch_mil < 27.0 {
            TIER_MICRO
        } else if min_pitch_mil < 35.0 {
            TIER_COMPACT
        } else {
            TIER_SMALL
        };
        let gid = next_gid;
        next_gid += 1;
        for &idx in &comp {
            hints.insert(
                small[idx].0.idx,
                ArrayGroupHint {
                    group_id: gid,
                    is_vertical_col: false,
                    preferred_dir: pref_dir,
                    pitch_tier_cap: pitch_cap,
                },
            );
        }
    }

    hints
}

fn generate_candidates(
    sym: &RawSymbol,
    metrics: TextMetrics,
    options: &AutoRefDesOptions,
    side: TargetSide,
    uu_per_mil: f64,
    array_hint: Option<ArrayGroupHint>,
    old_center: Option<(f64, f64)>,
) -> Vec<Candidate> {
    let (phys_body, hug_box) = symbol_phys_and_hug_boxes(sym, options.avoid_package_silk);
    let clr = options.min_clearance_mil.max(0.5) * uu_per_mil;

    // Tight component-proportional distance leash (DianLuJL + EDA365 correspondence discipline!):
    // Tiny 0201/TP NEVER wander 50-120 mil away; every label stays tightly hugging its own component.
    let body_max_mil = (phys_body.width().max(phys_body.height())) / uu_per_mil.max(1e-6);
    let body_leash_mil = if body_max_mil < 50.0 {
        22.0
    } else if body_max_mil < 92.0 {
        28.0
    } else if body_max_mil < 155.0 {
        36.0
    } else {
        48.0
    };
    let effective_max_mil = options
        .max_search_dist_mil
        .max(options.min_clearance_mil + 2.0)
        .min(body_leash_mil);
    let max_dist = effective_max_mil * uu_per_mil;

    let vert_angle = if side == TargetSide::Bottom {
        if options.bottom_vertical_angle == 90 {
            90.0
        } else {
            270.0
        }
    } else {
        90.0
    };

    let bw_mil = phys_body.width() / uu_per_mil.max(1e-6);
    let bh_mil = phys_body.height() / uu_per_mil.max(1e-6);
    let is_single_pin_tp = sym.pin_count <= 1 && bw_mil.max(bh_mil) <= 32.0;
    let body_is_horiz = phys_body.width() >= phys_body.height() * 0.90;
    let body_is_tall = phys_body.height() > phys_body.width() * 1.15;
    let body_is_narrow_tall = body_is_tall && bw_mil < 42.0;
    let body_is_large_square = !body_is_tall && phys_body.width() <= phys_body.height() * 1.15 && bw_mil >= 115.0;

    let primary_rot = if options.rotate_by_aspect {
        if body_is_horiz { 0.0 } else { vert_angle }
    } else {
        0.0
    };
    let secondary_rot = if primary_rot == 0.0 { vert_angle } else { 0.0 };

    let mut cands = Vec::with_capacity(96);

    // Special: Center-only preferred position (Assembly drawings!)
    if options.preferred_position == "center" {
        let (rect, anchor) =
            ink_center_to_rect_and_anchor(phys_body.cx(), phys_body.cy(), primary_rot, metrics);
        cands.push(Candidate {
            cx: phys_body.cx(),
            cy: phys_body.cy(),
            rot: primary_rot,
            rect,
            anchor,
            inside_body: true,
            dir: 5,
            base_cost: 0.0,
            comb_exempt: false,
        });
        return cands;
    }

    // 1. Inside-body center candidates ONLY when explicitly opted in AND only for giant open ICs/BGAs
    let inside_box = assembly_outline_box(sym, uu_per_mil);
    if options.allow_inside_large_body
        && sym.pin_count >= 16
        && inside_box.width() >= 220.0 * uu_per_mil
        && inside_box.height() >= 220.0 * uu_per_mil
    {
        for &(rot, rot_pen) in &[(primary_rot, 0.0), (secondary_rot, 6.0)] {
            let (tw, th) = if normalize_ortho_angle(rot) == 0 {
                (metrics.ink_w, metrics.ink_h)
            } else {
                (metrics.ink_h, metrics.ink_w)
            };
            if inside_box.width() >= tw + clr * 1.5 && inside_box.height() >= th + clr * 1.5 {
                let step_x = ((inside_box.width() - tw) * 0.25).min(45.0 * uu_per_mil);
                let step_y = ((inside_box.height() - th) * 0.25).min(45.0 * uu_per_mil);
                let offsets = [
                    (0.0, 0.0, 0.0),
                    (0.0, step_y, 2.0),
                    (0.0, -step_y, 2.0),
                    (-step_x, 0.0, 2.5),
                    (step_x, 0.0, 2.5),
                ];
                for &(ox, oy, off_pen) in &offsets {
                    let cx = inside_box.cx() + ox;
                    let cy = inside_box.cy() + oy;
                    let (rect, anchor) = ink_center_to_rect_and_anchor(cx, cy, rot, metrics);
                    cands.push(Candidate {
                        cx,
                        cy,
                        rot,
                        rect,
                        anchor,
                        inside_body: true,
                        dir: 5,
                        base_cost: -4.0 + rot_pen + off_pen,
                        comb_exempt: false,
                    });
                }
            }
        }
    }

    // 2. Tight cardinal-facing rings (NO diagonal corners, NO dangling off-body sliding!)
    let mut ring_dists_mil: Vec<f64> = Vec::new();
    // Tiny +0.02 mil epsilon avoids IEEE-754 boundary rejection when rect.expanded(clr) touches phys_body exactly
    let base_mil = options.min_clearance_mil.max(1.0) + 0.02;
    let step_offsets_mil = [0.0, 2.5, 5.5, 9.5, 14.5, 20.5, 28.0, 36.0];
    for &delta in &step_offsets_mil {
        let d = base_mil + delta;
        if d <= effective_max_mil + 0.1 {
            ring_dists_mil.push(d);
        }
    }
    if ring_dists_mil.is_empty() {
        ring_dists_mil.push(base_mil);
    }

    let dir_bonus = |dir: u8| -> f64 {
        let user_pen = match options.preferred_position.as_str() {
            "top" => if dir == 0 { -18.0 } else { 14.0 },
            "bottom" => if dir == 1 { -18.0 } else { 14.0 },
            "left" => if dir == 2 { -18.0 } else { 14.0 },
            "right" => if dir == 3 { -18.0 } else { 14.0 },
            _ => match dir {
                // Favor hugging the LONG side of non-square parts (parallel edge hug, like C2227/C2239 on left!)
                0 => if body_is_tall { 6.5 } else { 0.0 },
                1 => if body_is_tall { 7.0 } else { 0.5 },
                2 => if body_is_tall { 0.0 } else { 6.5 },
                3 => if body_is_tall { 0.5 } else { 7.0 },
                _ => 10.0,
            },
        };
        let arr_pen = if options.align_neighbor_rows {
            match array_hint {
                Some(h) if h.preferred_dir == dir => -18.0,
                Some(h) if h.is_vertical_col && (dir == 2 || dir == 3) => -6.0,
                Some(h) if !h.is_vertical_col && (dir == 0 || dir == 1) => -6.0,
                Some(_) => 14.0,
                None => 0.0,
            }
        } else {
            0.0
        };
        user_pen + arr_pen
    };

    // Strict Parallel-Edge & Component-Direction Orientation Discipline (DianLuJL + EDA365 + YepStudy):
    // Eliminates chaotic random 0/90 mixing between neighboring components!
    let rot_penalty_for_side = |dir: u8, rot: f64| -> f64 {
        let is_horiz_rot = normalize_ortho_angle(rot) == 0;
        if !options.rotate_by_aspect {
            return if is_horiz_rot { 0.0 } else { 24.0 };
        }
        match dir {
            0 | 1 => {
                // TOP / BOTTOM edge
                if array_hint.map_or(false, |h| !h.is_vertical_col) {
                    // Horizontal row of vertical parts -> prefer vertical comb, but allow wider parts (e.g. C0603) to flip 0 deg in tight ceilings
                    if !is_horiz_rot {
                        0.0
                    } else if bw_mil >= 34.0 {
                        16.0
                    } else {
                        36.0
                    }
                } else if body_is_narrow_tall {
                    // Narrow vertical 0201/0402 -> vertical matches narrow footprint width, allow horizontal fallback in cramped pockets
                    if !is_horiz_rot { 3.0 } else { 20.0 }
                } else if body_is_tall {
                    // Wide vertical inductor/IC (e.g. U2304 106x157, L2205 82x115):
                    // horizontal parallels the wide top/bottom edge cleanly; NEVER stab a vertical spear into neighbors!
                    if is_horiz_rot { 4.0 } else { 36.0 }
                } else {
                    // Horizontal or square component -> horizontal parallels top/bottom edge!
                    if is_horiz_rot { 0.0 } else { 28.0 }
                }
            }
            2 | 3 => {
                // LEFT / RIGHT edge
                if array_hint.map_or(false, |h| h.is_vertical_col) {
                    // Stacked vertical column of horizontal parts -> 1-to-1 horizontal table!
                    if is_horiz_rot {
                        0.0
                    } else if bh_mil >= 34.0 {
                        16.0
                    } else {
                        36.0
                    }
                } else if body_is_tall {
                    // Tall vertical component -> vertical parallels the tall left/right edge!
                    if !is_horiz_rot { 0.0 } else { 28.0 }
                } else if body_is_large_square {
                    // Large QFN/BGA left/right perimeter -> vertical parallels its tall side edge!
                    if !is_horiz_rot { 0.0 } else { 18.0 }
                } else if bh_mil >= 55.0 {
                    // Medium/large horizontal inductor/IC with tall side edge (e.g. IND_201610 106x67):
                    // vertical parallels the tall side edge cleanly; NEVER stick a horizontal spear out sideways!
                    if !is_horiz_rot { 2.0 } else { 32.0 }
                } else {
                    // Small/medium horizontal component placing on left/right -> keep horizontal consistent with part
                    if is_horiz_rot { 2.0 } else { 20.0 }
                }
            }
            _ => if is_horiz_rot { 0.0 } else { 16.0 },
        }
    };

    let both_rots = [0.0_f64, vert_angle];

    // Check which edges of hug_box actually extend past phys_body (e.g., package silkscreen)
    let top_edges: Vec<f64> = if hug_box.ry > phys_body.ry + 0.5 * uu_per_mil {
        vec![hug_box.ry, phys_body.ry]
    } else {
        vec![phys_body.ry]
    };
    let bot_edges: Vec<f64> = if hug_box.ly < phys_body.ly - 0.5 * uu_per_mil {
        vec![hug_box.ly, phys_body.ly]
    } else {
        vec![phys_body.ly]
    };
    let left_edges: Vec<f64> = if hug_box.lx < phys_body.lx - 0.5 * uu_per_mil {
        vec![hug_box.lx, phys_body.lx]
    } else {
        vec![phys_body.lx]
    };
    let right_edges: Vec<f64> = if hug_box.rx > phys_body.rx + 0.5 * uu_per_mil {
        vec![hug_box.rx, phys_body.rx]
    } else {
        vec![phys_body.rx]
    };

    for (ring_i, &d_mil) in ring_dists_mil.iter().enumerate() {
        let d = d_mil * uu_per_mil;
        if d > max_dist + 1e-3 {
            break;
        }
        // Steep distance penalty so tight hugging rings ALWAYS dominate distant rings
        let ring_pen = (ring_i as f64) * 9.0 + (d_mil - base_mil) * 0.85;

        for &rot in &both_rots {
            let (tw, th) = if normalize_ortho_angle(rot) == 0 {
                (metrics.ink_w, metrics.ink_h)
            } else {
                (metrics.ink_h, metrics.ink_w)
            };

            // Top (dir=0) & Bottom (dir=1): dead-center strongly preferred, plus flush-edge cantilever sliding for tight 0201/0402!
            let rp_tb = rot_penalty_for_side(0, rot);
            if rp_tb <= 30.0 {
                let wide_x = phys_body.width() > tw * 1.35;
                let xs: Vec<(f64, f64)> = if wide_x {
                    // Wide IC/connector/inductor: slide strictly INSIDE own edge span
                    let usable = ((phys_body.width() - tw) * 0.5).max(0.0);
                    vec![
                        (phys_body.cx(), 0.0),
                        (phys_body.cx() - usable * 0.55, 2.5),
                        (phys_body.cx() + usable * 0.55, 2.5),
                        (phys_body.cx() - usable * 0.95, 5.0),
                        (phys_body.cx() + usable * 0.95, 5.0),
                    ]
                } else if is_single_pin_tp {
                    // Tiny 1-pin testpoint (e.g. 16 mil dot with 75 mil "TP1100"): allow anchoring either end at the pad
                    let end_shift = ((tw - phys_body.width()) * 0.48).max(0.0);
                    vec![
                        (phys_body.cx(), -10.0),
                        (phys_body.cx() - end_shift * 0.5, 4.0),
                        (phys_body.cx() + end_shift * 0.5, 4.0),
                        (phys_body.cx() - end_shift, 8.0),
                        (phys_body.cx() + end_shift, 8.0),
                    ]
                } else {
                    // Small/medium part: dead-center strongly preferred, micro-nudge, PLUS flush-left/flush-right cantilever
                    // so a 55-65 mil label on a 12-31 mil 0201/0402 can flush-align to its open edge without hitting neighbors!
                    let half_w = phys_body.width() * 0.5;
                    let mut v: Vec<(f64, f64)> = Vec::with_capacity(9);
                    let fracs: &[f64] = if ring_i <= 2 {
                        &[0.0, -0.30, 0.30]
                    } else {
                        &[0.0]
                    };
                    for &f in fracs {
                        let cx = (phys_body.cx() + f * half_w).clamp(phys_body.lx, phys_body.rx);
                        let pen = if f == 0.0 { -10.0 } else { f.abs() * 12.0 };
                        v.push((cx, pen));
                    }
                    if ring_i <= 3 && tw > phys_body.width() + 3.0 * uu_per_mil {
                        let flush_shift = (tw - phys_body.width()) * 0.5;
                        // Half-cantilever & flush-left (lx == phys_body.lx) / flush-right (rx == phys_body.rx)
                        // Still covers 100% of phys_body's entire horizontal edge!
                        v.push((phys_body.cx() + flush_shift * 0.55, 4.5));
                        v.push((phys_body.cx() - flush_shift * 0.55, 4.5));
                        v.push((phys_body.lx + tw * 0.5, 7.5));
                        v.push((phys_body.rx - tw * 0.5, 7.5));
                    }
                    v
                };

                let min_ov_x = if is_single_pin_tp {
                    0.35 * phys_body.width()
                } else {
                    0.50 * tw.min(phys_body.width())
                };
                for &(cx, slide_pen) in &xs {
                    let edge_lim = if ring_i == 0 { top_edges.len() } else { 1 };
                    for &ey in top_edges.iter().take(edge_lim) {
                        let cy_top = ey + d + th * 0.5;
                        let (rect_t, anc_t) = ink_center_to_rect_and_anchor(cx, cy_top, rot, metrics);
                        let ov_x = (rect_t.rx.min(phys_body.rx) - rect_t.lx.max(phys_body.lx)).max(0.0);
                        if ov_x + 1e-3 < min_ov_x {
                            continue;
                        }
                        cands.push(Candidate {
                            cx,
                            cy: cy_top,
                            rot,
                            rect: rect_t,
                            anchor: anc_t,
                            inside_body: false,
                            dir: 0,
                            base_cost: ring_pen + rp_tb + dir_bonus(0) + slide_pen,
                            comb_exempt: false,
                        });
                    }

                    let edge_lim_b = if ring_i == 0 { bot_edges.len() } else { 1 };
                    for &ey in bot_edges.iter().take(edge_lim_b) {
                        let cy_bot = ey - d - th * 0.5;
                        let (rect_b, anc_b) = ink_center_to_rect_and_anchor(cx, cy_bot, rot, metrics);
                        let ov_x = (rect_b.rx.min(phys_body.rx) - rect_b.lx.max(phys_body.lx)).max(0.0);
                        if ov_x + 1e-3 < min_ov_x {
                            continue;
                        }
                        cands.push(Candidate {
                            cx,
                            cy: cy_bot,
                            rot,
                            rect: rect_b,
                            anchor: anc_b,
                            inside_body: false,
                            dir: 1,
                            base_cost: ring_pen + rp_tb + dir_bonus(1) + slide_pen,
                            comb_exempt: false,
                        });
                    }
                }
            }

            // Left (dir=2) & Right (dir=3): dead-center strongly preferred, plus flush-edge cantilever sliding!
            let rp_lr = rot_penalty_for_side(2, rot);
            if rp_lr <= 30.0 {
                let wide_y = phys_body.height() > th * 1.35;
                let ys: Vec<(f64, f64)> = if wide_y {
                    let usable = ((phys_body.height() - th) * 0.5).max(0.0);
                    vec![
                        (phys_body.cy(), 0.0),
                        (phys_body.cy() - usable * 0.55, 2.5),
                        (phys_body.cy() + usable * 0.55, 2.5),
                        (phys_body.cy() - usable * 0.95, 5.0),
                        (phys_body.cy() + usable * 0.95, 5.0),
                    ]
                } else if is_single_pin_tp {
                    let end_shift = ((th - phys_body.height()) * 0.48).max(0.0);
                    vec![
                        (phys_body.cy(), -10.0),
                        (phys_body.cy() - end_shift * 0.5, 4.0),
                        (phys_body.cy() + end_shift * 0.5, 4.0),
                        (phys_body.cy() - end_shift, 8.0),
                        (phys_body.cy() + end_shift, 8.0),
                    ]
                } else {
                    let half_h = phys_body.height() * 0.5;
                    let mut v: Vec<(f64, f64)> = Vec::with_capacity(9);
                    let fracs: &[f64] = if ring_i <= 2 {
                        &[0.0, -0.30, 0.30]
                    } else {
                        &[0.0]
                    };
                    for &f in fracs {
                        let cy = (phys_body.cy() + f * half_h).clamp(phys_body.ly, phys_body.ry);
                        let pen = if f == 0.0 { -10.0 } else { f.abs() * 12.0 };
                        v.push((cy, pen));
                    }
                    if ring_i <= 3 && th > phys_body.height() + 3.0 * uu_per_mil {
                        let flush_shift = (th - phys_body.height()) * 0.5;
                        v.push((phys_body.cy() + flush_shift * 0.55, 4.5));
                        v.push((phys_body.cy() - flush_shift * 0.55, 4.5));
                        v.push((phys_body.ly + th * 0.5, 7.5));
                        v.push((phys_body.ry - th * 0.5, 7.5));
                    }
                    v
                };

                let min_ov_y = if is_single_pin_tp {
                    0.35 * phys_body.height()
                } else {
                    0.50 * th.min(phys_body.height())
                };
                for &(cy, slide_pen) in &ys {
                    let edge_lim_l = if ring_i == 0 { left_edges.len() } else { 1 };
                    for &ex in left_edges.iter().take(edge_lim_l) {
                        let cx_l = ex - d - tw * 0.5;
                        let (rect_l, anc_l) = ink_center_to_rect_and_anchor(cx_l, cy, rot, metrics);
                        let ov_y = (rect_l.ry.min(phys_body.ry) - rect_l.ly.max(phys_body.ly)).max(0.0);
                        if ov_y + 1e-3 < min_ov_y {
                            continue;
                        }
                        cands.push(Candidate {
                            cx: cx_l,
                            cy,
                            rot,
                            rect: rect_l,
                            anchor: anc_l,
                            inside_body: false,
                            dir: 2,
                            base_cost: ring_pen + rp_lr + dir_bonus(2) + slide_pen,
                            comb_exempt: false,
                        });
                    }

                    let edge_lim_r = if ring_i == 0 { right_edges.len() } else { 1 };
                    for &ex in right_edges.iter().take(edge_lim_r) {
                        let cx_r = ex + d + tw * 0.5;
                        let (rect_r, anc_r) = ink_center_to_rect_and_anchor(cx_r, cy, rot, metrics);
                        let ov_y = (rect_r.ry.min(phys_body.ry) - rect_r.ly.max(phys_body.ly)).max(0.0);
                        if ov_y + 1e-3 < min_ov_y {
                            continue;
                        }
                        cands.push(Candidate {
                            cx: cx_r,
                            cy,
                            rot,
                            rect: rect_r,
                            anchor: anc_r,
                            inside_body: false,
                            dir: 3,
                            base_cost: ring_pen + rp_lr + dir_bonus(3) + slide_pen,
                            comb_exempt: false,
                        });
                    }
                }
            }

            // Tight Corner-Kissing Pockets (dir=4, ONLY ring 0..1 on compact passives <= 65 mil!):
            // rescues staggered BGA 0201/0402 checkerboard pockets without kicking medium inductors/ICs off their edges!
            if ring_i <= 1 && bw_mil <= 65.0 && bh_mil <= 65.0 {
                let corner_d = (d * 0.85).max(clr * 0.85);
                let corner_pen = ring_pen + 22.0;
                let corners = [
                    (hug_box.rx + corner_d + tw * 0.5, hug_box.ry + corner_d + th * 0.5),
                    (hug_box.lx - corner_d - tw * 0.5, hug_box.ry + corner_d + th * 0.5),
                    (hug_box.rx + corner_d + tw * 0.5, hug_box.ly - corner_d - th * 0.5),
                    (hug_box.lx - corner_d - tw * 0.5, hug_box.ly - corner_d - th * 0.5),
                ];
                for &(cx, cy) in &corners {
                    let (rect_c, anc_c) = ink_center_to_rect_and_anchor(cx, cy, rot, metrics);
                    cands.push(Candidate {
                        cx,
                        cy,
                        rot,
                        rect: rect_c,
                        anchor: anc_c,
                        inside_body: false,
                        dir: 4,
                        base_cost: corner_pen,
                        comb_exempt: false,
                    });
                }
            }
        }
    }

    // Subtle stability tie-breaker toward existing RefDes position
    if let Some((ox, oy)) = old_center {
        let norm_scale = (200.0 * uu_per_mil).max(1.0);
        for c in &mut cands {
            let dist = ((c.cx - ox).powi(2) + (c.cy - oy).powi(2)).sqrt();
            c.base_cost += (dist / norm_scale).min(1.5) * 0.4;
        }
    }

    cands.sort_by(|a, b| {
        a.base_cost
            .partial_cmp(&b.base_cost)
            .unwrap_or(std::cmp::Ordering::Equal)
    });
    cands
}

#[derive(Debug, Clone)]
struct PlacedRecord {
    cand: Candidate,
    grid_id: usize,
    link_id: usize,
    silk_soft_hit: bool,
    has_crossing: bool,
    has_ambiguity: bool,
}

fn evaluate_candidate(
    cand: &Candidate,
    sym_idx: usize,
    sym_pin_count: usize,
    own_body: Rect,
    ctx: &SideSolveContext,
    clr_uu: f64,
    txt_clr_uu: f64,
    tol_uu: f64,
    uu_per_mil: f64,
    options: &AutoRefDesOptions,
    outlines: &[Vec<[f64; 2]>],
    cutouts: &[Vec<[f64; 2]>],
    ignore_placed_owner: Option<i32>,
    relaxed_tier: bool,
    group_anchor: Option<(u8, f64, f64, bool)>,
    same_group_owners: Option<&HashSet<i32>>,
) -> Option<(f64, bool, bool, bool)> {
    if relaxed_tier {
        if ctx.hits_pad_or_outline_only(
            cand.rect,
            sym_idx,
            cand.inside_body,
            clr_uu,
            options,
            outlines,
            cutouts,
        ) {
            return None;
        }
    } else if ctx.hits_static_hard(
        cand.rect,
        sym_idx,
        cand.inside_body,
        clr_uu,
        options,
        outlines,
        cutouts,
    ) {
        return None;
    }

    // HARD Correspondence Rule 1: NEVER allow a silkscreen label to jump across another component's core!
    if !cand.inside_body
        && ctx.line_blocked_by_other_body(sym_idx, own_body, cand.cx, cand.cy, uu_per_mil)
    {
        return None;
    }

    let q_txt = cand
        .rect
        .expanded(if relaxed_tier { txt_clr_uu * 0.80 } else { txt_clr_uu });
    if ctx.placed_text_grid.has_overlap(q_txt, |it| {
        ignore_placed_owner.map_or(true, |ign| it.owner_idx != ign)
    }) || ctx.fixed_text_grid.has_overlap(q_txt, |_| true)
    {
        return None;
    }

    let mut cost = cand.base_cost;
    let mut silk_soft = false;
    if options.avoid_package_silk {
        // HARD Ink-on-Silk hygiene:
        // - Always hard-reject hitting ANY OTHER component's silkscreen lines!
        // - Always hard-reject hitting OWN silk in Tier 1; in Tier 2, multi-pin ICs (e.g. WLCSP/BGA with wide dashed
        //   silk courtyards) may lightly cross only their OWN silk line with a strong penalty if no clean outer slot exists.
        let allow_own_ic_silk_t2 = relaxed_tier && sym_pin_count >= 12;
        if ctx.hits_silk_hard_overlap(cand.rect, clr_uu, sym_idx, allow_own_ic_silk_t2) {
            return None;
        }
        if ctx.hits_package_silk(cand.rect, clr_uu, sym_idx, false) {
            if !relaxed_tier && ctx.hits_package_silk(cand.rect, clr_uu, sym_idx, true) {
                return None;
            }
            silk_soft = true;
            cost += if allow_own_ic_silk_t2 { 45.0 } else if relaxed_tier { 28.0 } else { 22.0 };
        }
    }

    // HARD Correspondence Rule 2: Dave Elder's Golden Nearest-Parent Ownership Invariant!
    // Text MUST be closer to its own physical component than to any other component on the board.
    // (Verified monotonic collective 1D array combs exempt intra-group siblings, while still checking all external components!)
    let mut has_ambiguity = false;
    if !cand.inside_body {
        let own_dist = cand.rect.edge_dist(own_body);
        let own_center_dist =
            ((cand.cx - own_body.cx()).powi(2) + (cand.cy - own_body.cy()).powi(2)).sqrt();
        let search_r = (own_dist + 26.0 * uu_per_mil).max(30.0 * uu_per_mil);
        let exclude_siblings = if cand.comb_exempt { same_group_owners } else { None };
        let (other_dist, other_center_dist) =
            ctx.nearest_other_body_metrics_filtered(cand.rect, sym_idx, search_r, exclude_siblings);
        let tight_tol = 1.5 * uu_per_mil;

        if options.enforce_nearest_parent {
            let strictly_closer_to_other = other_dist + tight_tol < own_dist;
            // Only apply center-distance theft guard when the label has drifted off direct hug (> clr + 3.5 mil),
            // so tiny 1-pin test points (16 mil) with 75-mil text strings directly hugging their pad aren't rejected!
            let drifted_stolen_center = !cand.comb_exempt
                && own_dist > clr_uu + 3.5 * uu_per_mil
                && other_dist <= own_dist + 1.0 * uu_per_mil
                && other_center_dist < own_center_dist * 0.82;
            if strictly_closer_to_other || drifted_stolen_center {
                return None;
            }
            if !cand.comb_exempt && other_dist + tol_uu < own_dist {
                has_ambiguity = true;
                cost += 65.0;
            }
        }
        let direct_hug_lim = (clr_uu + 8.0 * uu_per_mil).max(11.5 * uu_per_mil);
        if own_dist <= direct_hug_lim && own_dist <= other_dist + tight_tol {
            cost -= 20.0; // Clean direct hug (includes 0603/0805 silkscreen overhang)!
        }
    }

    // Proactive Neighbor Territory Contention Penalty (protects 1-exit boxed-in neighbors!)
    if !cand.inside_body {
        cost += ctx.territory_contention_cost(cand.rect, sym_idx, same_group_owners);
    }

    // Array group visual alignment bonus (keeps stacked columns / rows razor-aligned on same side!)
    if let Some((g_dir, gx, gy, is_vert_col)) = group_anchor {
        if cand.dir == g_dir {
            cost -= 20.0;
            let axis_err_mil = if is_vert_col {
                (cand.cx - gx).abs() / uu_per_mil.max(1e-6)
            } else {
                (cand.cy - gy).abs() / uu_per_mil.max(1e-6)
            };
            if axis_err_mil <= 5.0 {
                cost -= 14.0;
            } else {
                cost += (axis_err_mil * 0.45).min(14.0);
            }
        }
    }

    // Strong crossing & visual-occlusion avoidance:
    // NEVER allow a label's leader line to jump straight through another label's text box!
    if options.prevent_crossing && !cand.inside_body {
        if ctx.leader_hits_placed_text(sym_idx, own_body.cx(), own_body.cy(), cand.cx, cand.cy)
            || ctx.rect_hits_existing_link(sym_idx, cand.rect)
        {
            return None;
        }
    }
    let has_crossing = if options.prevent_crossing && !cand.inside_body {
        ctx.check_crossing(sym_idx, own_body.cx(), own_body.cy(), cand.cx, cand.cy)
    } else {
        false
    };
    if has_crossing {
        if !relaxed_tier {
            return None; // Zero crossings allowed in Tier 1!
        }
        cost += 280.0;
    }

    Some((cost, silk_soft, has_crossing, has_ambiguity))
}

#[derive(Debug, Clone, Copy)]
struct AutoFontTierSpec {
    key: &'static str,
    width_mil: f64,
    height_mil: f64,
    char_space_mil: f64,
    photo_width_mil: f64,
    line_space_mil: f64,
}

const TIER_ASSY_NANO: usize = 0;
const TIER_ASSY_01005: usize = 1;
const TIER_ASSY_0201: usize = 2;
const TIER_ASSY_0402: usize = 3;
const TIER_ASSY_0603: usize = 4;
const TIER_ULTRA: usize = 5;
const TIER_MICRO: usize = 6;
const TIER_COMPACT: usize = 7;
const TIER_SMALL: usize = 8;
const TIER_NORMAL: usize = 9;
const TIER_LARGE: usize = 10;
const TIER_XL: usize = 11;
const TIER_ASSY_2XL: usize = 12;
const TIER_ASSY_3XL: usize = 13;
const TIER_ASSY_4XL: usize = 14;
const AUTO_FONT_TIER_COUNT: usize = 15;

/// Progressive font tiers:
/// - Indices `0..5` (`assy_nano` .. `assy_0603`): crisp vector Assembly-only micro tiers (`PW 0.4..1.5 mil`)
///   engineered to fit 01005 / 0201 / 0402 RefDes cleanly inside outlines.
/// - Indices `5..12` (`ultra` .. `xl`): printable Silkscreen & medium-large Assembly tiers (`PW 3.0..6.0 mil`).
/// - Indices `12..15` (`assy_2xl` .. `assy_4xl`): bold Assembly-only giant tiers (`PW 8.0..14.0 mil`)
///   so big connectors, power jacks, and SoC BGAs stay clearly legible on assembly drawings.
const AUTO_FONT_TIERS: [AutoFontTierSpec; AUTO_FONT_TIER_COUNT] = [
    AutoFontTierSpec {
        key: "assy_nano",
        width_mil: 1.8,
        height_mil: 2.8,
        char_space_mil: 0.45,
        photo_width_mil: 0.4,
        line_space_mil: 3.8,
    },
    AutoFontTierSpec {
        key: "assy_01005",
        width_mil: 2.4,
        height_mil: 3.8,
        char_space_mil: 0.6,
        photo_width_mil: 0.5,
        line_space_mil: 5.0,
    },
    AutoFontTierSpec {
        key: "assy_0201",
        width_mil: 3.2,
        height_mil: 5.0,
        char_space_mil: 0.8,
        photo_width_mil: 0.7,
        line_space_mil: 6.5,
    },
    AutoFontTierSpec {
        key: "assy_0402",
        width_mil: 4.5,
        height_mil: 7.0,
        char_space_mil: 1.1,
        photo_width_mil: 1.0,
        line_space_mil: 9.0,
    },
    AutoFontTierSpec {
        key: "assy_0603",
        width_mil: 6.2,
        height_mil: 9.5,
        char_space_mil: 1.5,
        photo_width_mil: 1.5,
        line_space_mil: 12.5,
    },
    AutoFontTierSpec {
        key: "ultra",
        width_mil: 8.0,
        height_mil: 12.0,
        char_space_mil: 2.0,
        photo_width_mil: 3.0,
        line_space_mil: 16.0,
    },
    AutoFontTierSpec {
        key: "micro",
        width_mil: 10.0,
        height_mil: 15.0,
        char_space_mil: 3.0,
        photo_width_mil: 3.5,
        line_space_mil: 19.0,
    },
    AutoFontTierSpec {
        key: "compact",
        width_mil: 12.0,
        height_mil: 18.0,
        char_space_mil: 3.5,
        photo_width_mil: 3.5,
        line_space_mil: 23.0,
    },
    AutoFontTierSpec {
        key: "small",
        width_mil: 15.0,
        height_mil: 22.0,
        char_space_mil: 4.0,
        photo_width_mil: 4.0,
        line_space_mil: 28.0,
    },
    AutoFontTierSpec {
        key: "normal",
        width_mil: 18.0,
        height_mil: 26.0,
        char_space_mil: 4.5,
        photo_width_mil: 4.5,
        line_space_mil: 33.0,
    },
    AutoFontTierSpec {
        key: "large",
        width_mil: 22.0,
        height_mil: 32.0,
        char_space_mil: 5.0,
        photo_width_mil: 5.0,
        line_space_mil: 40.0,
    },
    AutoFontTierSpec {
        key: "xl",
        width_mil: 32.0,
        height_mil: 46.0,
        char_space_mil: 7.5,
        photo_width_mil: 6.0,
        line_space_mil: 58.0,
    },
    AutoFontTierSpec {
        key: "assy_2xl",
        width_mil: 46.0,
        height_mil: 66.0,
        char_space_mil: 11.0,
        photo_width_mil: 8.0,
        line_space_mil: 82.0,
    },
    AutoFontTierSpec {
        key: "assy_3xl",
        width_mil: 68.0,
        height_mil: 96.0,
        char_space_mil: 16.0,
        photo_width_mil: 10.0,
        line_space_mil: 120.0,
    },
    AutoFontTierSpec {
        key: "assy_4xl",
        width_mil: 100.0,
        height_mil: 140.0,
        char_space_mil: 24.0,
        photo_width_mil: 14.0,
        line_space_mil: 175.0,
    },
];

fn auto_font_tier_index(key: &str) -> Option<usize> {
    match key.trim().to_ascii_lowercase().as_str() {
        "assy_nano" => Some(TIER_ASSY_NANO),
        "assy_01005" => Some(TIER_ASSY_01005),
        "assy_0201" => Some(TIER_ASSY_0201),
        "assy_0402" => Some(TIER_ASSY_0402),
        "assy_0603" => Some(TIER_ASSY_0603),
        "ultra" => Some(TIER_ULTRA),
        "micro" => Some(TIER_MICRO),
        "compact" => Some(TIER_COMPACT),
        "small" => Some(TIER_SMALL),
        "normal" => Some(TIER_NORMAL),
        "large" => Some(TIER_LARGE),
        "xl" | "assy_xl" => Some(TIER_XL),
        "assy_2xl" => Some(TIER_ASSY_2XL),
        "assy_3xl" => Some(TIER_ASSY_3XL),
        "assy_4xl" => Some(TIER_ASSY_4XL),
        _ => None,
    }
}

/// Resolve the true visual component outline box used for Assembly RefDes centering & containment checks.
/// Priority:
///   1. Valid non-marker `PACKAGE GEOMETRY/ASSEMBLY_{side}` outline (`sym.assy_box`)
///   2. For 2-pin SMD passives without an assembly outline, tighter `pin_box` vs courtyard `body_box`
///   3. `body_box` (`PLACE_BOUND` / `DFA_BOUND` / fallback)
fn assembly_outline_box(sym: &RawSymbol, uu_per_mil: f64) -> Rect {
    let raw_body = Rect::from_arr(sym.body_box);
    if let Some(arr) = sym.assy_box {
        let assy = Rect::from_arr(arr);
        let min_side = 4.0 * uu_per_mil;
        if assy.width() >= min_side && assy.height() >= min_side {
            let rw = raw_body.width();
            let rh = raw_body.height();
            let valid_vs_body = if rw > min_side && rh > min_side {
                let not_tiny_marker = (assy.width() >= rw * 0.25 || assy.height() >= rh * 0.25)
                    && (assy.width() * assy.height()) >= (rw * rh) * 0.08;
                let not_stray_huge = assy.width() <= rw * 2.5 && assy.height() <= rh * 2.5;
                not_tiny_marker && not_stray_huge
            } else {
                true
            };
            if valid_vs_body {
                return assy;
            }
        }
    }
    let (phys_body, _) = symbol_phys_and_hug_boxes(sym, false);
    if sym.pin_count == 2 && phys_body.width() > 1e-3 && phys_body.height() > 1e-3 {
        if raw_body.width() > 1e-3 && raw_body.height() > 1e-3 {
            if phys_body.width() * phys_body.height() < raw_body.width() * raw_body.height() {
                return phys_body;
            }
        } else {
            return phys_body;
        }
    }
    raw_body
}

#[inline]
fn rotated_text_span(m: TextMetrics, rot_deg: f64) -> (f64, f64) {
    match normalize_ortho_angle(rot_deg) {
        90 | 270 => (m.ink_h, m.ink_w),
        _ => (m.ink_w, m.ink_h),
    }
}

#[inline]
fn metrics_fit_inside(
    m: TextMetrics,
    rot_deg: f64,
    avail_w: f64,
    avail_h: f64,
    w_ratio: f64,
    h_ratio: f64,
) -> bool {
    let (span_x, span_y) = rotated_text_span(m, rot_deg);
    let (lim_x, lim_y) = match normalize_ortho_angle(rot_deg) {
        90 | 270 => (avail_w * h_ratio, avail_h * w_ratio),
        _ => (avail_w * w_ratio, avail_h * h_ratio),
    };
    span_x <= lim_x && span_y <= lim_y
}

#[inline]
fn rect_exceeds_outline(rect: Rect, fit_box: Rect, diag_factor: f64, uu_per_mil: f64) -> bool {
    let eps = 0.25 * uu_per_mil;
    if diag_factor < 0.999 {
        rect.width() > fit_box.width() * diag_factor + eps
            || rect.height() > fit_box.height() * diag_factor + eps
    } else {
        rect.lx < fit_box.lx - eps
            || rect.rx > fit_box.rx + eps
            || rect.ly < fit_box.ly - eps
            || rect.ry > fit_box.ry + eps
    }
}

fn auto_font_tier_dims(idx: usize) -> (f64, f64, f64, f64, f64) {
    let t = AUTO_FONT_TIERS[idx.min(AUTO_FONT_TIERS.len() - 1)];
    (
        t.width_mil,
        t.height_mil,
        t.char_space_mil,
        t.photo_width_mil,
        t.line_space_mil,
    )
}

fn format_font_dims_label(w_mil: f64, h_mil: f64) -> String {
    let fmt_one = |v: f64| -> String {
        if (v - v.round()).abs() < 0.05 {
            format!("{}", v.round() as i32)
        } else {
            format!("{v:.1}")
        }
    };
    format!("{}×{}", fmt_one(w_mil), fmt_one(h_mil))
}

fn match_existing_tb_for_dims(
    text_blocks: &[AutoRefDesTextBlockInfo],
    w: f64,
    h: f64,
    cs: f64,
    pw: f64,
) -> Option<u32> {
    text_blocks
        .iter()
        .find(|tb| {
            (tb.width_mil - w).abs() <= 0.15
                && (tb.height_mil - h).abs() <= 0.15
                && (tb.char_space_mil - cs).abs() <= 0.15
                && (tb.photo_width_mil - pw).abs() <= 0.15
        })
        .map(|tb| tb.id)
}

fn refdes_alpha_prefix(refdes: &str) -> String {
    refdes
        .trim()
        .chars()
        .take_while(|c| c.is_ascii_alphabetic())
        .collect::<String>()
        .to_ascii_uppercase()
}

/// Classify a component's preferred starting font tier AND minimum readable floor tier
/// strictly by RefDes prefix, footprint name, pin count, and body dimensions.
/// On Silkscreen (`!is_assy`), ALL standard discrete passives (R/C/FB/D 0201..1206) unify cleanly
/// to a single uniform tier (`min_idx`) so neighboring resistors & capacitors never show uneven mixed sizes!
/// NOTE: Never trust Allegro/OrCAD `sym.comp_class` because OrCAD exports "IC" for resistors & testpoints!
fn classify_preferred_font_tier(
    sym: &RawSymbol,
    body: Rect,
    uu_per_mil: f64,
    min_idx: usize,
    max_idx: usize,
    is_assy: bool,
) -> (usize, usize) {
    let bw = body.width() / uu_per_mil.max(1e-6);
    let bh = body.height() / uu_per_mil.max(1e-6);
    let max_dim = bw.max(bh);
    let area = bw * bh;
    let pref = refdes_alpha_prefix(&sym.refdes);
    let fp = sym.sym_name.to_ascii_uppercase();

    let is_passive_or_tp = matches!(
        pref.as_str(),
        "R" | "C" | "FB" | "F" | "TP" | "D" | "LED" | "TVS" | "ESD" | "Z" | "Q" | "RN" | "RP" | "MH"
    ) || fp.contains("01005")
        || fp.contains("0201")
        || fp.contains("0402")
        || fp.contains("0603")
        || fp.contains("0805")
        || fp.contains("1206")
        || fp.starts_with("TP_");

    let is_major_ic_or_conn = !is_passive_or_tp
        && (sym.pin_count >= 24
            || max_dim >= 240.0
            || area >= 45_000.0
            || fp.contains("BGA")
            || fp.contains("QFN")
            || fp.contains("QFP")
            || fp.contains("BTB"));

    let is_medium_ic_or_ind = !is_passive_or_tp
        && (sym.pin_count >= 6
            || matches!(
                pref.as_str(),
                "U" | "IC" | "J" | "CN" | "CON" | "P" | "BTB" | "L" | "T" | "Y" | "X" | "OSC" | "SW" | "K"
            ));

    let is_sot_small = fp.contains("SOT") || fp.contains("SC70") || fp.contains("DFN");

    let (raw_pref, raw_floor) = if is_assy {
        // Assembly layer: allow proportional scaling from 01005 (1.8x2.8) all the way up to
        // giant connectors / BGAs (100x140); exact outline containment fitting selects the ideal tier.
        if max_dim >= 150.0 {
            (TIER_ASSY_4XL, TIER_ASSY_0402)
        } else if max_dim >= 82.0 {
            (TIER_LARGE, TIER_ASSY_0201)
        } else if max_dim >= 48.0 {
            (TIER_COMPACT, TIER_ASSY_NANO)
        } else {
            (TIER_MICRO, TIER_ASSY_NANO)
        }
    } else if is_passive_or_tp {
        // Silkscreen: UNIFY all standard resistors/capacitors/diodes (01005..1206) to one clean uniform tier!
        if max_dim < 160.0 {
            (min_idx, min_idx)
        } else {
            // Only oversized power/electrolytic discretes (> 160 mil) step up 1 tier
            ((min_idx + 1).min(max_idx), min_idx)
        }
    } else if is_major_ic_or_conn {
        if max_dim >= 420.0 {
            (TIER_XL, TIER_SMALL) // giant connectors / SoC BGAs (420+ mil) step up to printable XL 32x46
        } else {
            (TIER_LARGE, TIER_SMALL) // large 22x32, never shrink giant QFN/BGA below small (15x22) unless impossible
        }
    } else if is_sot_small {
        (TIER_SMALL, min_idx) // SOT-23 / SC70 / small DFN -> small (15x22), can shrink cleanly in tight corridors
    } else if is_medium_ic_or_ind {
        if pref == "L" && sym.pin_count <= 2 && max_dim < 112.0 {
            // Compact 2-pin SMD chip inductors (0402/0603/0805/2016, e.g. IND_201610) unify cleanly with R/C passives
            (min_idx, min_idx)
        } else if max_dim >= 135.0 || sym.pin_count >= 10 {
            (TIER_NORMAL, TIER_COMPACT) // normal 18x26 (large power inductors like 4040, medium ICs), floor compact
        } else {
            (TIER_SMALL, min_idx) // small 15x22 (2520+ inductors like L2205, crystals), can shrink to fit narrow channels
        }
    } else if max_dim < 160.0 {
        (min_idx, min_idx)
    } else if max_dim < 240.0 {
        (TIER_NORMAL, TIER_COMPACT)
    } else {
        (TIER_LARGE, TIER_SMALL)
    };

    let pref_clamped = raw_pref.clamp(min_idx, max_idx);
    let floor_clamped = raw_floor.clamp(min_idx, pref_clamped);
    (pref_clamped, floor_clamped)
}

#[derive(Debug, Clone)]
enum EffectiveFontPlan {
    KeepOriginal,
    UseExistingBlock {
        tb_id: u32,
        overwrite_mils: Option<(f64, f64, f64, f64, f64)>,
    },
    CustomAutoBlock {
        dims_mils: (f64, f64, f64, f64, f64),
        matched_existing_id: Option<u32>,
    },
    AutoAdaptive {
        min_idx: usize,
        max_idx: usize,
        matched_ids: [Option<u32>; AUTO_FONT_TIER_COUNT],
    },
}

fn sanitize_custom_dims(options: &AutoRefDesOptions) -> (f64, f64, f64, f64, f64) {
    let w = if options.custom_width_mil.is_finite() {
        options.custom_width_mil.clamp(1.0, 200.0)
    } else {
        16.0
    };
    let h = if options.custom_height_mil.is_finite() {
        options.custom_height_mil.clamp(1.5, 300.0)
    } else {
        25.0
    };
    let pw = if options.custom_photo_width_mil.is_finite() {
        options.custom_photo_width_mil.clamp(0.0, 50.0)
    } else {
        4.5
    };
    let cs = if options.custom_char_space_mil.is_finite() {
        options.custom_char_space_mil.clamp(0.0, 100.0)
    } else {
        4.0
    };
    let ls = if options.custom_line_space_mil.is_finite() && options.custom_line_space_mil > 0.0 {
        options.custom_line_space_mil.clamp(2.0, 400.0)
    } else {
        (h * 1.25).round().max(h + 1.0)
    };
    (w, h, cs, pw, ls)
}

fn resolve_effective_font(
    options: &AutoRefDesOptions,
    text_blocks: &[AutoRefDesTextBlockInfo],
    is_assy: bool,
) -> EffectiveFontPlan {
    let mode = options.font_mode.trim().to_ascii_lowercase();
    match mode.as_str() {
        "auto" => {
            let default_lo = if is_assy { TIER_ASSY_NANO } else { TIER_COMPACT };
            let default_hi = if is_assy { TIER_ASSY_4XL } else { TIER_LARGE };
            let mut lo = auto_font_tier_index(&options.auto_font_min_tier).unwrap_or(default_lo);
            let mut hi = auto_font_tier_index(&options.auto_font_max_tier).unwrap_or(default_hi);
            // Silkscreen must stay strictly within fab-printable range (`ultra` 8x12 .. `xl` 32x46 / PW 6.0 mil)
            if !is_assy {
                lo = lo.clamp(TIER_ULTRA, TIER_XL);
                hi = hi.clamp(TIER_ULTRA, TIER_XL);
            }
            let min_idx = lo.min(hi);
            let max_idx = lo.max(hi);
            let mut matched_ids = [None; AUTO_FONT_TIER_COUNT];
            for (i, t) in AUTO_FONT_TIERS.iter().enumerate() {
                matched_ids[i] = match_existing_tb_for_dims(
                    text_blocks,
                    t.width_mil,
                    t.height_mil,
                    t.char_space_mil,
                    t.photo_width_mil,
                );
            }
            EffectiveFontPlan::AutoAdaptive {
                min_idx,
                max_idx,
                matched_ids,
            }
        }
        "custom" => {
            let dims = sanitize_custom_dims(options);
            let (w, h, cs, pw, _) = dims;
            let matched = match_existing_tb_for_dims(text_blocks, w, h, cs, pw);
            EffectiveFontPlan::CustomAutoBlock {
                dims_mils: dims,
                matched_existing_id: matched,
            }
        }
        "block" => {
            if let Some(tb_id) = options.text_block_id {
                let overwrite_mils = if options.modify_selected_block {
                    Some(sanitize_custom_dims(options))
                } else {
                    options
                        .text_block_preset
                        .as_deref()
                        .and_then(preset_text_block_mils)
                };
                EffectiveFontPlan::UseExistingBlock {
                    tb_id,
                    overwrite_mils,
                }
            } else {
                EffectiveFontPlan::KeepOriginal
            }
        }
        "keep" => EffectiveFontPlan::KeepOriginal,
        _ => {
            if let Some(tb_id) = options.text_block_id {
                let overwrite_mils = options
                    .text_block_preset
                    .as_deref()
                    .and_then(preset_text_block_mils);
                EffectiveFontPlan::UseExistingBlock {
                    tb_id,
                    overwrite_mils,
                }
            } else {
                EffectiveFontPlan::KeepOriginal
            }
        }
    }
}

fn build_text_block_infos(raw: &RawBoardSnapshot, uu_per_mil: f64) -> Vec<AutoRefDesTextBlockInfo> {
    let mut usage_counts: HashMap<u32, usize> = HashMap::new();
    for sym in &raw.symbols {
        for rt in &sym.ref_texts {
            *usage_counts.entry(rt.text_block).or_insert(0) += 1;
        }
    }
    let mut text_blocks: Vec<AutoRefDesTextBlockInfo> = raw
        .text_blocks
        .iter()
        .filter(|tb| {
            let h_mil = tb.height / uu_per_mil;
            let w_mil = tb.width / uu_per_mil;
            h_mil >= 1.0 && h_mil <= 400.0 && w_mil >= 0.5 && w_mil <= 400.0
        })
        .map(|tb| AutoRefDesTextBlockInfo {
            id: tb.id,
            width_uu: tb.width,
            height_uu: tb.height,
            char_space_uu: tb.char_space,
            photo_width_uu: tb.photo_width,
            line_space_uu: tb.line_space,
            width_mil: (tb.width / uu_per_mil * 100.0).round() / 100.0,
            height_mil: (tb.height / uu_per_mil * 100.0).round() / 100.0,
            photo_width_mil: (tb.photo_width / uu_per_mil * 100.0).round() / 100.0,
            char_space_mil: (tb.char_space / uu_per_mil * 100.0).round() / 100.0,
            line_space_mil: (tb.line_space / uu_per_mil * 100.0).round() / 100.0,
            refdes_count: usage_counts.get(&tb.id).copied().unwrap_or(0),
        })
        .collect();
    text_blocks.sort_by_key(|tb| tb.id);
    text_blocks
}

/// Dense 2D concentric-ring pocket scanner: searches outward from `body` for the nearest 100%-clean
/// silkscreen pocket (0 pad/via/drill/body/silk/text overlap) without skipping narrow 18-25 mil corridors.
/// Used by Pass 2.9 (strict planar bank-edge spillover) and Pass 4B (zero-overlap deconfliction).
#[allow(clippy::too_many_arguments)]
fn find_clean_spillover_pocket(
    sym_idx: usize,
    body: Rect,
    metrics: TextMetrics,
    vert_angle: f64,
    max_r_mil: f64,
    allow_crossing: bool,
    ctx: &SideSolveContext,
    clr_uu: f64,
    txt_clr_uu: f64,
    uu_per_mil: f64,
    options: &AutoRefDesOptions,
    outlines: &[Vec<[f64; 2]>],
    cutouts: &[Vec<[f64; 2]>],
) -> Option<(f64, Candidate, bool, bool)> {
    let prim_rot = if options.rotate_by_aspect && body.height() > body.width() * 1.12 {
        vert_angle
    } else {
        0.0
    };
    let sec_rot = if prim_rot == 0.0 { vert_angle } else { 0.0 };

    let step_mil = if max_r_mil <= 55.0 {
        6.0
    } else if max_r_mil <= 95.0 {
        7.5
    } else {
        9.5
    };
    let step_uu = step_mil * uu_per_mil;
    let body_half_max_mil = (body.width().max(body.height()) * 0.5) / uu_per_mil.max(1e-6);
    let txt_half_max_mil = (metrics.ink_w.max(metrics.ink_h) * 0.5) / uu_per_mil.max(1e-6);
    let max_center_r_mil = max_r_mil + body_half_max_mil + txt_half_max_mil + step_mil;
    let max_k = ((max_center_r_mil / step_mil).ceil() as i32).clamp(2, 24);
    let q_txt_pad = txt_clr_uu * 0.88;

    let mut best_sp: Option<(f64, Candidate, bool, bool)> = None;
    let try_point = |cx: f64, cy: f64, best_sp: &mut Option<(f64, Candidate, bool, bool)>| {
        for &(rot, rot_pen) in &[(prim_rot, 0.0_f64), (sec_rot, 8.5_f64)] {
            let (rect, anc) = ink_center_to_rect_and_anchor(cx, cy, rot, metrics);
            if rect.overlaps(body) {
                continue;
            }
            let edge_d_mil = rect.edge_dist(body) / uu_per_mil.max(1e-6);
            if edge_d_mil > max_r_mil {
                continue;
            }
            // Cheap cost lower bound before expensive obstacle/crossing checks
            if let Some((bc, _, _, _)) = *best_sp {
                if edge_d_mil * 2.2 + rot_pen >= bc {
                    continue;
                }
            }
            let q_txt = rect.expanded(q_txt_pad);
            if ctx.placed_text_grid.has_overlap(q_txt, |_| true)
                || ctx.fixed_text_grid.has_overlap(q_txt, |_| true)
            {
                continue;
            }
            if ctx.hits_pad_or_outline_only(
                rect, sym_idx, false, clr_uu, options, outlines, cutouts,
            ) {
                continue;
            }
            if options.avoid_package_silk
                && ctx.hits_silk_hard_overlap(rect, clr_uu, sym_idx, false)
            {
                continue;
            }
            // Enforce nearest-parent & anti-edge-theft in spillover so C2239 NEVER parks beside C2227
            // and C2228 NEVER steals L2204's left channel!
            if options.enforce_nearest_parent {
                let edge_d_uu = edge_d_mil * uu_per_mil;
                let own_cd = ((cx - body.cx()).powi(2) + (cy - body.cy()).powi(2)).sqrt();
                let (other_d, other_cd) = ctx.nearest_other_body_metrics(
                    rect,
                    sym_idx,
                    (edge_d_uu + 26.0 * uu_per_mil).max(30.0 * uu_per_mil),
                );
                if other_d + 2.0 * uu_per_mil < edge_d_uu || other_cd < own_cd * 0.78 {
                    continue;
                }
            }
            let has_cross = options.prevent_crossing
                && ctx.check_crossing(sym_idx, body.cx(), body.cy(), cx, cy);
            let occluded = options.prevent_crossing
                && (ctx.leader_hits_placed_text(sym_idx, body.cx(), body.cy(), cx, cy)
                    || ctx.rect_hits_existing_link(sym_idx, rect));
            if !allow_crossing && (has_cross || occluded) {
                continue;
            }

            let dx = cx - body.cx();
            let dy = cy - body.cy();
            let is_axis = dx.abs() <= step_uu * 0.6 || dy.abs() <= step_uu * 0.6;
            let ortho_pen = if is_axis { 0.0 } else { 4.5 };
            let silk_soft = options.avoid_package_silk
                && ctx.hits_package_silk(rect, clr_uu, sym_idx, false);
            let silk_pen = if silk_soft { 16.0 } else { 0.0 };
            let cross_pen =
                if has_cross { 140.0 } else { 0.0 } + if occluded { 80.0 } else { 0.0 };
            let dir_code = if dy.abs() >= dx.abs() {
                if dy >= 0.0 { 0 } else { 1 }
            } else if dx <= 0.0 {
                2
            } else {
                3
            };
            let cost = edge_d_mil * 2.2 + rot_pen + ortho_pen + silk_pen + cross_pen;
            if best_sp.map_or(true, |(bc, _, _, _)| cost < bc) {
                *best_sp = Some((
                    cost,
                    Candidate {
                        cx,
                        cy,
                        rot,
                        rect,
                        anchor: anc,
                        inside_body: false,
                        dir: dir_code,
                        base_cost: cost,
                        comb_exempt: true,
                    },
                    silk_soft,
                    has_cross,
                ));
            }
        }
    };

    for k in 1..=max_k {
        let ring_min_edge_mil =
            ((k as f64) * step_mil - body_half_max_mil - txt_half_max_mil).max(0.0);
        if let Some((bc, _, _, _)) = best_sp {
            if ring_min_edge_mil * 2.2 > bc + 12.0 {
                break;
            }
        }
        // Top & bottom edges of square ring k
        for ix in -k..=k {
            let cx = body.cx() + (ix as f64) * step_uu;
            try_point(cx, body.cy() + (k as f64) * step_uu, &mut best_sp);
            try_point(cx, body.cy() - (k as f64) * step_uu, &mut best_sp);
        }
        // Left & right edges of square ring k (excluding corners already tested)
        for iy in (-k + 1)..=(k - 1) {
            let cy = body.cy() + (iy as f64) * step_uu;
            try_point(body.cx() - (k as f64) * step_uu, cy, &mut best_sp);
            try_point(body.cx() + (k as f64) * step_uu, cy, &mut best_sp);
        }
    }
    best_sp
}

fn solve_snapshot(
    raw: &RawBoardSnapshot,
    options: &AutoRefDesOptions,
    export_ms: u64,
    has_undo: bool,
    has_saved_view: bool,
    link_side: &str,
) -> AutoRefDesSolveResult {
    let t0 = Instant::now();
    let uu_per_mil = if raw.design.uu_per_mil > 0.0 {
        raw.design.uu_per_mil
    } else {
        1.0
    };
    let uu_per_mm = if raw.design.uu_per_mm > 0.0 {
        raw.design.uu_per_mm
    } else {
        39.37007874
    };

    let text_blocks = build_text_block_infos(raw, uu_per_mil);
    let tb_map: HashMap<u32, AutoRefDesTextBlockInfo> =
        text_blocks.iter().map(|tb| (tb.id, tb.clone())).collect();

    // Pick a nice recommended TextBlock (closest to ~25-32 mil height)
    let recommended_tb = text_blocks
        .iter()
        .min_by(|a, b| {
            let da = (a.height_mil - 25.0).abs();
            let db = (b.height_mil - 25.0).abs();
            da.partial_cmp(&db).unwrap_or(std::cmp::Ordering::Equal)
        })
        .map(|tb| tb.id);

    let target_layer_key = options.target_layer.trim().to_ascii_lowercase();
    let is_assy = target_layer_key.starts_with("assy_");
    let target_sides: Vec<TargetSide> = match target_layer_key.as_str() {
        "silk_top" | "assy_top" => vec![TargetSide::Top],
        "silk_bottom" | "assy_bottom" => vec![TargetSide::Bottom],
        _ => vec![TargetSide::Top, TargetSide::Bottom],
    };

    let font_plan = resolve_effective_font(options, &text_blocks, is_assy);
    let fixed_override_dims = match &font_plan {
        EffectiveFontPlan::KeepOriginal => None,
        EffectiveFontPlan::UseExistingBlock { overwrite_mils, .. } => *overwrite_mils,
        EffectiveFontPlan::CustomAutoBlock { dims_mils, .. } => Some(*dims_mils),
        EffectiveFontPlan::AutoAdaptive { .. } => None,
    };

    let selected_set: Option<HashSet<String>> =
        if options.scope_mode.eq_ignore_ascii_case("selected") && !options.selected_refdes.is_empty()
        {
            Some(
                options
                    .selected_refdes
                    .iter()
                    .map(|s| s.trim().to_string())
                    .filter(|s| !s.is_empty())
                    .collect(),
            )
        } else {
            None
        };

    let clr_uu = options.min_clearance_mil.max(0.5) * uu_per_mil;
    let txt_clr_uu = options.text_to_text_clearance_mil.max(0.5) * uu_per_mil;
    let tol_uu = 2.0 * uu_per_mil;

    let mut all_items: Vec<AutoRefDesItemResult> = Vec::new();
    let mut stats = AutoRefDesStats {
        export_ms,
        ..Default::default()
    };

    for side in &target_sides {
        let side_str = side.as_str();
        let layer_name = side.layer_name(is_assy);
        let mirrored = *side == TargetSide::Bottom;
        let side_syms: Vec<&RawSymbol> = raw
            .symbols
            .iter()
            .filter(|s| s.side == side_str)
            .collect();

        let mut ctx = SideSolveContext::from_raw(raw, *side, uu_per_mil);

        // Lock non-selected symbols' existing target-layer RefDes into placed_text_grid so moved labels never collide with them!
        if let Some(ref sel) = selected_set {
            for sym in &side_syms {
                if !sel.contains(&sym.refdes) {
                    if let Some(rt) = sym.ref_texts.iter().find(|t| t.layer == layer_name) {
                        ctx.fixed_text_grid
                            .insert(existing_text_ink_rect(rt), sym.idx as i32, 1);
                    }
                }
            }
        }

        // Partition target symbols into skipped vs active to solve
        struct ActiveTask<'a> {
            sym: &'a RawSymbol,
            existing: Option<&'a RawRefText>,
            tb_id: u32,
            font_tier: String,
            font_size_label: String,
            min_tier_idx: usize,
            active_tier_idx: Option<usize>,
            metrics: TextMetrics,
            body: Rect,
            raw_body: Rect,
            old_ink: Rect,
            array_hint: Option<ArrayGroupHint>,
            old_center: Option<(f64, f64)>,
            candidates: Vec<Candidate>,
            open_sides: u8,
            free_count_est: usize,
        }

        let mut array_hints = if options.align_neighbor_rows && !is_assy {
            detect_array_groups(&side_syms, &ctx, uu_per_mil)
        } else {
            HashMap::new()
        };

        let mut active: Vec<ActiveTask<'_>> = Vec::new();

        for &sym in &side_syms {
            if let Some(ref sel) = selected_set {
                if !sel.contains(&sym.refdes) {
                    continue;
                }
            }
            stats.total_target += 1;

            let raw_body = Rect::from_arr(sym.body_box);
            let (phys_body, _) = symbol_phys_and_hug_boxes(sym, options.avoid_package_silk);
            let existing = sym.ref_texts.iter().find(|t| t.layer == layer_name);

            if matches_ignore_pattern(&sym.refdes, &options.ignore_refdes_pattern) {
                stats.skipped_ignored += 1;
                if let Some(rt) = existing {
                    let old_ink = existing_text_ink_rect(rt);
                    ctx.fixed_text_grid.insert(old_ink, sym.idx as i32, 1);
                    all_items.push(make_skipped_item(
                        sym,
                        layer_name,
                        "skipped_ignored",
                        "ignored_pattern",
                        Some(rt),
                        old_ink,
                        raw_body,
                    ));
                } else {
                    all_items.push(make_skipped_item(
                        sym,
                        layer_name,
                        "skipped_ignored",
                        "ignored_pattern",
                        None,
                        raw_body,
                        raw_body,
                    ));
                }
                continue;
            }

            if existing.is_none() && !options.restore_missing {
                stats.skipped_missing += 1;
                all_items.push(make_skipped_item(
                    sym,
                    layer_name,
                    "skipped_missing",
                    "missing_refdes",
                    None,
                    raw_body,
                    raw_body,
                ));
                continue;
            }

            // Only skip if the RefDes text itself is FIXED; locked components (like connectors/BGAs)
            // still get their RefDes placed/resized while keeping the component itself FIXED in Allegro.
            let is_locked = existing.map_or(false, |t| t.is_fixed);
            if options.skip_fixed && is_locked {
                stats.skipped_fixed += 1;
                if let Some(rt) = existing {
                    let old_ink = existing_text_ink_rect(rt);
                    ctx.fixed_text_grid.insert(old_ink, sym.idx as i32, 1);
                    all_items.push(make_skipped_item(
                        sym,
                        layer_name,
                        "skipped_fixed",
                        "fixed_locked",
                        Some(rt),
                        old_ink,
                        raw_body,
                    ));
                } else {
                    all_items.push(make_skipped_item(
                        sym,
                        layer_name,
                        "skipped_fixed",
                        "fixed_locked",
                        None,
                        raw_body,
                        raw_body,
                    ));
                }
                continue;
            }

            let (mut chosen_tb, chosen_tier_idx, sym_floor_idx, mut font_tier_str, mut font_size_label, mut metrics) =
                match &font_plan {
                    EffectiveFontPlan::AutoAdaptive {
                        min_idx,
                        max_idx,
                        matched_ids,
                    } => {
                        let (mut pref_idx, mut floor_idx) = classify_preferred_font_tier(
                            sym, raw_body, uu_per_mil, *min_idx, *max_idx, is_assy,
                        );
                        // Uniform pitch-safe font cap for 1D arrays (so stacked 0603/0402 caps all match!)
                        if let Some(arr_h) = array_hints.get(&sym.idx) {
                            let capped = arr_h.pitch_tier_cap.clamp(*min_idx, *max_idx);
                            if pref_idx > capped {
                                pref_idx = capped;
                                floor_idx = floor_idx.min(pref_idx);
                            }
                        }
                        let dims = auto_font_tier_dims(pref_idx);
                        let m = compute_text_metrics(
                            &sym.refdes,
                            0,
                            &tb_map,
                            Some(dims),
                            uu_per_mil,
                        );
                        (
                            matched_ids[pref_idx].unwrap_or(0),
                            Some(pref_idx),
                            floor_idx,
                            AUTO_FONT_TIERS[pref_idx].key.to_string(),
                            format_font_dims_label(dims.0, dims.1),
                            m,
                        )
                    }
                    EffectiveFontPlan::KeepOriginal => {
                        let tb = existing
                            .map(|t| t.text_block)
                            .or(recommended_tb)
                            .unwrap_or(1);
                        let m = compute_text_metrics(&sym.refdes, tb, &tb_map, None, uu_per_mil);
                        let lbl = tb_map
                            .get(&tb)
                            .map(|info| format_font_dims_label(info.width_mil, info.height_mil))
                            .unwrap_or_default();
                        (tb, None, 0, String::new(), lbl, m)
                    }
                    EffectiveFontPlan::UseExistingBlock {
                        tb_id,
                        overwrite_mils,
                    } => {
                        let m = compute_text_metrics(
                            &sym.refdes,
                            *tb_id,
                            &tb_map,
                            *overwrite_mils,
                            uu_per_mil,
                        );
                        let lbl = if let Some((w, h, _, _, _)) = overwrite_mils {
                            format_font_dims_label(*w, *h)
                        } else {
                            tb_map
                                .get(tb_id)
                                .map(|info| format_font_dims_label(info.width_mil, info.height_mil))
                                .unwrap_or_default()
                        };
                        (*tb_id, None, 0, String::new(), lbl, m)
                    }
                    EffectiveFontPlan::CustomAutoBlock {
                        dims_mils,
                        matched_existing_id,
                    } => {
                        let m = compute_text_metrics(
                            &sym.refdes,
                            0,
                            &tb_map,
                            Some(*dims_mils),
                            uu_per_mil,
                        );
                        (
                            matched_existing_id.unwrap_or(0),
                            None,
                            0,
                            String::new(),
                            format_font_dims_label(dims_mils.0, dims_mils.1),
                            m,
                        )
                    }
                };
            let _ = fixed_override_dims;
            let old_ink = existing
                .map(existing_text_ink_rect)
                .unwrap_or_else(|| {
                    ink_center_to_rect_and_anchor(raw_body.cx(), raw_body.cy(), 0.0, metrics).0
                });
            let old_center = existing.map(|_| (old_ink.cx(), old_ink.cy()));

            // Special Mode: Angle-Only Normalization (no position relocation!)
            if options.angle_only_mode {
                let (cx, cy) = old_center.unwrap_or((raw_body.cx(), raw_body.cy()));
                let cur_rot = existing.map_or(sym.rotation, |t| t.rotation);
                let new_rot = readable_angle_for_current(cur_rot, side_str, options.bottom_vertical_angle);
                let (new_rect, anchor) = ink_center_to_rect_and_anchor(cx, cy, new_rot, metrics);
                stats.angle_fixed += 1;
                if existing.is_none() {
                    stats.restored_missing += 1;
                }
                all_items.push(AutoRefDesItemResult {
                    refdes: sym.refdes.clone(),
                    sym_name: sym.sym_name.clone(),
                    side: side_str.to_string(),
                    target_layer: layer_name.to_string(),
                    status: "angle_fixed".to_string(),
                    reason: "angle_normalized".to_string(),
                    will_apply: true,
                    created_missing: existing.is_none(),
                    old_x: existing.map_or(sym.x, |t| t.x),
                    old_y: existing.map_or(sym.y, |t| t.y),
                    old_rotation: existing.map_or(0.0, |t| t.rotation),
                    old_text_block: existing.map_or(chosen_tb, |t| t.text_block),
                    old_ink_box: old_ink.to_arr(),
                    new_x: anchor.0,
                    new_y: anchor.1,
                    new_rotation: new_rot,
                    new_mirrored: mirrored,
                    new_justify: "CENTER".to_string(),
                    new_text_block: chosen_tb,
                    new_font_tier: font_tier_str,
                    new_font_size_label: font_size_label,
                    new_ink_box: new_rect.to_arr(),
                    body_box: raw_body.to_arr(),
                    body_center_x: raw_body.cx(),
                    body_center_y: raw_body.cy(),
                    distance_mil: (new_rect.edge_dist(phys_body) / uu_per_mil * 10.0).round() / 10.0,
                    moved_mil: 0.0,
                    has_crossing: false,
                    has_ambiguity: false,
                    exceeds_body: false,
                });
                continue;
            }

            // Special Mode: Assembly Layer Center / Preferred Center
            if is_assy || options.preferred_position == "center" {
                let fit_box = if is_assy {
                    assembly_outline_box(sym, uu_per_mil)
                } else {
                    raw_body
                };
                let vert_angle = if *side == TargetSide::Bottom {
                    if options.bottom_vertical_angle == 90 { 90.0 } else { 270.0 }
                } else {
                    90.0
                };
                let rem_rot = sym.rotation.rem_euclid(90.0);
                let is_diagonal_sym = rem_rot > 10.0 && rem_rot < 80.0;
                let diag_factor = if is_diagonal_sym { 0.60 } else { 1.0 };
                let avail_w = fit_box.width() * diag_factor;
                let avail_h = fit_box.height() * diag_factor;
                let fit_major_mil = avail_w.max(avail_h) / uu_per_mil.max(1e-6);
                let fit_minor_mil = avail_w.min(avail_h) / uu_per_mil.max(1e-6);
                // Proportional visual fill targets:
                // - Small SMD passives (<= 120 mil): fill up to 90%x85% to maximize readability inside tiny boxes
                // - Medium packages (120..260 mil): 82%x72% clean breathing margin around pins/pads
                // - Large connectors / BGAs (> 260 mil): bold 78% width, 45% height (58% on narrow strip connectors)
                let (comfort_w_ratio, comfort_h_ratio) = if fit_major_mil <= 120.0 {
                    (0.90, 0.85)
                } else if fit_major_mil <= 260.0 {
                    (0.82, 0.72)
                } else if fit_minor_mil <= 160.0 {
                    (0.78, 0.58)
                } else {
                    (0.78, 0.45)
                };
                let new_rot = if options.rotate_by_aspect && fit_box.height() > fit_box.width() * 1.02 {
                    vert_angle
                } else {
                    0.0
                };

                // Assembly outline containment detection & automatic inside-outline font fitting
                match &font_plan {
                    EffectiveFontPlan::AutoAdaptive {
                        min_idx,
                        matched_ids,
                        ..
                    } => {
                        if options.assy_fit_inside_body {
                            if let Some(pref_idx) = chosen_tier_idx {
                                // Pass 1: proportional comfortable inside fit
                                let mut fitted_idx: Option<usize> = None;
                                for t_idx in (*min_idx..=pref_idx).rev() {
                                    let dims = auto_font_tier_dims(t_idx);
                                    let m_try = compute_text_metrics(
                                        &sym.refdes,
                                        0,
                                        &tb_map,
                                        Some(dims),
                                        uu_per_mil,
                                    );
                                    if metrics_fit_inside(
                                        m_try,
                                        new_rot,
                                        avail_w,
                                        avail_h,
                                        comfort_w_ratio,
                                        comfort_h_ratio,
                                    ) {
                                        fitted_idx = Some(t_idx);
                                        break;
                                    }
                                }
                                // Pass 2: snug strictly-inside fit if comfortable margin failed for all tiers
                                if fitted_idx.is_none() {
                                    for t_idx in (*min_idx..=pref_idx).rev() {
                                        let dims = auto_font_tier_dims(t_idx);
                                        let m_try = compute_text_metrics(
                                            &sym.refdes,
                                            0,
                                            &tb_map,
                                            Some(dims),
                                            uu_per_mil,
                                        );
                                        if metrics_fit_inside(m_try, new_rot, avail_w, avail_h, 0.98, 0.96) {
                                            fitted_idx = Some(t_idx);
                                            break;
                                        }
                                    }
                                }
                                let final_idx = fitted_idx.unwrap_or(*min_idx);
                                let dims = auto_font_tier_dims(final_idx);
                                chosen_tb = matched_ids[final_idx].unwrap_or(0);
                                font_tier_str = AUTO_FONT_TIERS[final_idx].key.to_string();
                                font_size_label = format_font_dims_label(dims.0, dims.1);
                                metrics = compute_text_metrics(&sym.refdes, 0, &tb_map, Some(dims), uu_per_mil);
                            }
                        }
                    }
                    EffectiveFontPlan::KeepOriginal
                    | EffectiveFontPlan::UseExistingBlock { .. }
                    | EffectiveFontPlan::CustomAutoBlock { .. } => {
                        // Even when using Keep / Block / Custom on Assembly, detect overflowing small
                        // components (like 0201/01005) and auto-shrink ONLY those overflowing labels inside!
                        if is_assy
                            && options.assy_fit_inside_body
                            && !metrics_fit_inside(metrics, new_rot, avail_w, avail_h, 0.98, 0.96)
                        {
                            let mut fitted_idx: Option<usize> = None;
                            for t_idx in (TIER_ASSY_NANO..=TIER_ASSY_4XL).rev() {
                                let dims = auto_font_tier_dims(t_idx);
                                let m_try = compute_text_metrics(
                                    &sym.refdes,
                                    0,
                                    &tb_map,
                                    Some(dims),
                                    uu_per_mil,
                                );
                                // Never grow larger than the user's chosen font
                                if m_try.ink_w > metrics.ink_w + 1e-3 && m_try.ink_h > metrics.ink_h + 1e-3 {
                                    continue;
                                }
                                if metrics_fit_inside(
                                    m_try,
                                    new_rot,
                                    avail_w,
                                    avail_h,
                                    comfort_w_ratio,
                                    comfort_h_ratio,
                                ) {
                                    fitted_idx = Some(t_idx);
                                    break;
                                }
                            }
                            if fitted_idx.is_none() {
                                for t_idx in (TIER_ASSY_NANO..=TIER_ASSY_4XL).rev() {
                                    let dims = auto_font_tier_dims(t_idx);
                                    let m_try = compute_text_metrics(
                                        &sym.refdes,
                                        0,
                                        &tb_map,
                                        Some(dims),
                                        uu_per_mil,
                                    );
                                    if m_try.ink_w > metrics.ink_w + 1e-3 && m_try.ink_h > metrics.ink_h + 1e-3 {
                                        continue;
                                    }
                                    if metrics_fit_inside(m_try, new_rot, avail_w, avail_h, 0.98, 0.96) {
                                        fitted_idx = Some(t_idx);
                                        break;
                                    }
                                }
                            }
                            let final_idx = fitted_idx.unwrap_or(TIER_ASSY_NANO);
                            let dims = auto_font_tier_dims(final_idx);
                            let m_shrunk = compute_text_metrics(&sym.refdes, 0, &tb_map, Some(dims), uu_per_mil);
                            if m_shrunk.ink_w < metrics.ink_w - 1e-3 || m_shrunk.ink_h < metrics.ink_h - 1e-3 {
                                chosen_tb = match_existing_tb_for_dims(
                                    &text_blocks,
                                    dims.0,
                                    dims.1,
                                    dims.2,
                                    dims.3,
                                )
                                .unwrap_or(0);
                                font_tier_str = AUTO_FONT_TIERS[final_idx].key.to_string();
                                font_size_label = format_font_dims_label(dims.0, dims.1);
                                metrics = m_shrunk;
                            }
                        }
                    }
                }

                let (new_rect, anchor) =
                    ink_center_to_rect_and_anchor(fit_box.cx(), fit_box.cy(), new_rot, metrics);
                let exceeds_body = rect_exceeds_outline(new_rect, fit_box, diag_factor, uu_per_mil);
                stats.placed_inside += 1;
                if exceeds_body {
                    stats.body_overflow_count += 1;
                }
                if existing.is_none() {
                    stats.restored_missing += 1;
                }
                let moved = ((new_rect.cx() - old_ink.cx()).powi(2)
                    + (new_rect.cy() - old_ink.cy()).powi(2))
                .sqrt()
                    / uu_per_mil;
                all_items.push(AutoRefDesItemResult {
                    refdes: sym.refdes.clone(),
                    sym_name: sym.sym_name.clone(),
                    side: side_str.to_string(),
                    target_layer: layer_name.to_string(),
                    status: "placed_inside".to_string(),
                    reason: if exceeds_body {
                        "center_overflow".to_string()
                    } else {
                        "center_inside".to_string()
                    },
                    will_apply: true,
                    created_missing: existing.is_none(),
                    old_x: existing.map_or(sym.x, |t| t.x),
                    old_y: existing.map_or(sym.y, |t| t.y),
                    old_rotation: existing.map_or(0.0, |t| t.rotation),
                    old_text_block: existing.map_or(chosen_tb, |t| t.text_block),
                    old_ink_box: old_ink.to_arr(),
                    new_x: anchor.0,
                    new_y: anchor.1,
                    new_rotation: new_rot,
                    new_mirrored: mirrored,
                    new_justify: "CENTER".to_string(),
                    new_text_block: chosen_tb,
                    new_font_tier: font_tier_str,
                    new_font_size_label: font_size_label,
                    new_ink_box: new_rect.to_arr(),
                    body_box: fit_box.to_arr(),
                    body_center_x: fit_box.cx(),
                    body_center_y: fit_box.cy(),
                    distance_mil: 0.0,
                    moved_mil: (moved * 10.0).round() / 10.0,
                    has_crossing: false,
                    has_ambiguity: false,
                    exceeds_body,
                });
                continue;
            }

            let arr_hint = array_hints.get(&sym.idx).copied();
            let candidates = generate_candidates(
                sym,
                metrics,
                options,
                *side,
                uu_per_mil,
                arr_hint,
                old_center,
            );

            let min_tier_idx = match &font_plan {
                EffectiveFontPlan::AutoAdaptive { min_idx, .. } => sym_floor_idx.max(*min_idx),
                _ => 0,
            };

            active.push(ActiveTask {
                sym,
                existing,
                tb_id: chosen_tb,
                font_tier: font_tier_str,
                font_size_label,
                min_tier_idx,
                active_tier_idx: chosen_tier_idx,
                metrics,
                body: phys_body,
                raw_body,
                old_ink,
                array_hint: arr_hint,
                old_center,
                candidates,
                open_sides: 0,
                free_count_est: 0,
            });
        }

        if active.is_empty() {
            continue;
        }

        // Build array group owner sets for territory-contention exemption & synchronized side selection
        let mut group_owner_sets: HashMap<usize, HashSet<i32>> = HashMap::new();
        let mut group_task_indices: HashMap<usize, Vec<usize>> = HashMap::new();
        for (ti, task) in active.iter().enumerate() {
            if let Some(h) = task.array_hint {
                group_owner_sets
                    .entry(h.group_id)
                    .or_default()
                    .insert(task.sym.idx as i32);
                group_task_indices.entry(h.group_id).or_default().push(ti);
            }
        }

        // Pass 0A: Collective 1D Dense Passive Array Solver
        // Evaluates 4 high-density PCB silkscreen bank strategies on every detected 1D row/column:
        //   (S1) Single-Side 1:1 Aligned Comb (sideA or sideB)
        //   (S2) Dual-Side Alternating Stagger (even->A, odd->B or even->B, odd->A) — doubles pitch!
        //   (S3) Single-Side Monotonic Fan-Out Comb (uniform tight pitch with bounded <= 18mil shift)
        //   (S4) Single-Side 2-Tier Staggered Comb (even Tier 1, odd Tier 2 directly above open lane)
        // Picks whichever strategy cleanly fits the MAXIMUM number of members with 0 overlaps & 0 crossings!
        let array_vert_angle = if *side == TargetSide::Bottom {
            if options.bottom_vertical_angle == 90 { 90.0 } else { 270.0 }
        } else {
            90.0
        };
        for (&gid, raw_members) in &group_task_indices {
            if raw_members.len() < 2 {
                continue;
            }
            let Some(sample_h) = active[raw_members[0]].array_hint else {
                continue;
            };
            let mut members = raw_members.clone();
            if sample_h.is_vertical_col {
                // Top-to-bottom monotonic order
                members.sort_by(|&a, &b| {
                    active[b]
                        .body
                        .cy()
                        .partial_cmp(&active[a].body.cy())
                        .unwrap_or(std::cmp::Ordering::Equal)
                });
            } else {
                // Left-to-right monotonic order
                members.sort_by(|&a, &b| {
                    active[a]
                        .body
                        .cx()
                        .partial_cmp(&active[b].body.cx())
                        .unwrap_or(std::cmp::Ordering::Equal)
                });
            }

            let pair_dirs = if sample_h.is_vertical_col { [2u8, 3u8] } else { [0u8, 1u8] };
            let comb_rot = if sample_h.is_vertical_col { 0.0 } else { array_vert_angle };
            let same_grp_set = group_owner_sets.get(&gid);

            // Best plan: (fit_count, priority_rank, -total_cost, preferred_dir, assigned_slots)
            // priority_rank: S1 single-side=4, S2 dual-side=3, S3 fan-out=2, S4 2-tier=1
            let mut best_plan: (usize, u8, f64, u8, Vec<(usize, Candidate)>) =
                (0, 0, f64::NEG_INFINITY, sample_h.preferred_dir, Vec::new());

            let consider_plan = |best: &mut (usize, u8, f64, u8, Vec<(usize, Candidate)>),
                                 cand_plan: (usize, u8, f64, u8, Vec<(usize, Candidate)>)| {
                let better = cand_plan.0 > best.0
                    || (cand_plan.0 == best.0 && cand_plan.1 > best.1)
                    || (cand_plan.0 == best.0 && cand_plan.1 == best.1 && cand_plan.2 > best.2);
                if better {
                    *best = cand_plan;
                }
            };

            // (S1) Single-Side 1:1 evaluation on sideA and sideB
            for &try_dir in &pair_dirs {
                let mut fit_count = 0usize;
                let mut total_cost = 0.0_f64;
                let mut sim_rects: Vec<Rect> = Vec::with_capacity(members.len());
                let mut slots: Vec<(usize, Candidate)> = Vec::with_capacity(members.len());
                for &mi in &members {
                    let t = &active[mi];
                    let mut best_m: Option<(f64, Candidate)> = None;
                    for cand in &t.candidates {
                        if cand.dir != try_dir {
                            continue;
                        }
                        if sim_rects
                            .iter()
                            .any(|r| cand.rect.expanded(txt_clr_uu).overlaps(*r))
                        {
                            continue;
                        }
                        if let Some((cost, _, _, _)) = evaluate_candidate(
                            cand,
                            t.sym.idx,
                            t.sym.pin_count,
                            t.body,
                            &ctx,
                            clr_uu,
                            txt_clr_uu,
                            tol_uu,
                            uu_per_mil,
                            options,
                            &raw.outlines,
                            &raw.cutouts,
                            None,
                            false,
                            None,
                            same_grp_set,
                        ) {
                            if best_m.map_or(true, |(bc, _)| cost < bc) {
                                best_m = Some((cost, *cand));
                            }
                        }
                    }
                    if let Some((c, mut cand)) = best_m {
                        fit_count += 1;
                        total_cost += c;
                        sim_rects.push(cand.rect);
                        cand.base_cost = cand.base_cost.min(-18.0);
                        slots.push((mi, cand));
                    }
                }
                consider_plan(&mut best_plan, (fit_count, 4, -total_cost, try_dir, slots));
            }

            // If single-side 1:1 could NOT fit every member cleanly, try high-density collective strategies (S2, S3, S4)!
            if best_plan.0 < members.len() {
                // (S2) Dual-Side Alternating Stagger: even->dir0, odd->dir1 (and reversed!)
                for &(dir_even, dir_odd) in &[(pair_dirs[0], pair_dirs[1]), (pair_dirs[1], pair_dirs[0])] {
                    let mut fit_count = 0usize;
                    let mut total_cost = 0.0_f64;
                    let mut sim_rects: Vec<Rect> = Vec::with_capacity(members.len());
                    let mut slots: Vec<(usize, Candidate)> = Vec::with_capacity(members.len());
                    for (k, &mi) in members.iter().enumerate() {
                        let try_dir = if k % 2 == 0 { dir_even } else { dir_odd };
                        let t = &active[mi];
                        let mut best_m: Option<(f64, Candidate)> = None;
                        for cand in &t.candidates {
                            if cand.dir != try_dir {
                                continue;
                            }
                            if sim_rects
                                .iter()
                                .any(|r| cand.rect.expanded(txt_clr_uu).overlaps(*r))
                            {
                                continue;
                            }
                            if let Some((cost, _, _, _)) = evaluate_candidate(
                                cand,
                                t.sym.idx,
                                t.sym.pin_count,
                                t.body,
                                &ctx,
                                clr_uu,
                                txt_clr_uu,
                                tol_uu,
                                uu_per_mil,
                                options,
                                &raw.outlines,
                                &raw.cutouts,
                                None,
                                false,
                                None,
                                same_grp_set,
                            ) {
                                if best_m.map_or(true, |(bc, _)| cost < bc) {
                                    best_m = Some((cost, *cand));
                                }
                            }
                        }
                        if let Some((c, mut cand)) = best_m {
                            fit_count += 1;
                            total_cost += c;
                            sim_rects.push(cand.rect);
                            cand.base_cost = -28.0;
                            slots.push((mi, cand));
                        }
                    }
                    consider_plan(&mut best_plan, (fit_count, 3, -total_cost, dir_even, slots));
                }

                // (S3) Single-Side Monotonic Fan-Out Comb (for tight 20-mil 0201 combs blocked on 1 side by an IC!)
                let max_minor = members
                    .iter()
                    .map(|&mi| active[mi].metrics.ink_h)
                    .fold(0.0_f64, f64::max);
                let step_uu = max_minor + txt_clr_uu + 0.6 * uu_per_mil;
                let max_member_shift_uu = 19.0 * uu_per_mil;

                let grp_union_hug: Rect = members
                    .iter()
                    .map(|&mi| symbol_phys_and_hug_boxes(active[mi].sym, options.avoid_package_silk).1)
                    .reduce(|a, b| a.union(b))
                    .unwrap_or(active[members[0]].body);

                let mean_axis: f64 = if sample_h.is_vertical_col {
                    members.iter().map(|&mi| active[mi].body.cy()).sum::<f64>() / (members.len() as f64)
                } else {
                    members.iter().map(|&mi| active[mi].body.cx()).sum::<f64>() / (members.len() as f64)
                };

                for &try_dir in &pair_dirs {
                    let shift_offsets = [0.0, -0.5 * step_uu, 0.5 * step_uu, -step_uu, step_uu];
                    for &global_shift in &shift_offsets {
                        let mut fit_count = 0usize;
                        let mut total_shift = 0.0_f64;
                        let mut slots: Vec<(usize, Candidate)> = Vec::with_capacity(members.len());
                        let mut sim_rects: Vec<Rect> = Vec::with_capacity(members.len());
                        let m_len = members.len();
                        for (k, &mi) in members.iter().enumerate() {
                            let t = &active[mi];
                            let (tw, th) = if normalize_ortho_angle(comb_rot) == 0 {
                                (t.metrics.ink_w, t.metrics.ink_h)
                            } else {
                                (t.metrics.ink_h, t.metrics.ink_w)
                            };
                            let target_axis = if sample_h.is_vertical_col {
                                // Top-to-bottom descending Y
                                mean_axis + (((m_len - 1) as f64 * 0.5) - (k as f64)) * step_uu + global_shift
                            } else {
                                // Left-to-right ascending X
                                mean_axis + ((k as f64) - ((m_len - 1) as f64 * 0.5)) * step_uu + global_shift
                            };
                            let member_shift = if sample_h.is_vertical_col {
                                (target_axis - t.body.cy()).abs()
                            } else {
                                (target_axis - t.body.cx()).abs()
                            };
                            if member_shift > max_member_shift_uu {
                                continue;
                            }
                            let (cx, cy) = match try_dir {
                                2 => (grp_union_hug.lx - clr_uu - tw * 0.5, target_axis),
                                3 => (grp_union_hug.rx + clr_uu + tw * 0.5, target_axis),
                                0 => (target_axis, grp_union_hug.ry + clr_uu + th * 0.5),
                                _ => (target_axis, grp_union_hug.ly - clr_uu - th * 0.5),
                            };
                            let (rect, anchor) = ink_center_to_rect_and_anchor(cx, cy, comb_rot, t.metrics);
                            if sim_rects
                                .iter()
                                .any(|r| rect.expanded(txt_clr_uu * 0.92).overlaps(*r))
                            {
                                continue;
                            }
                            let cand = Candidate {
                                cx,
                                cy,
                                rot: comb_rot,
                                rect,
                                anchor,
                                inside_body: false,
                                dir: try_dir,
                                base_cost: -30.0 + (member_shift / uu_per_mil.max(1e-6)) * 0.3,
                                comb_exempt: true,
                            };
                            if evaluate_candidate(
                                &cand,
                                t.sym.idx,
                                t.sym.pin_count,
                                t.body,
                                &ctx,
                                clr_uu,
                                txt_clr_uu,
                                tol_uu,
                                uu_per_mil,
                                options,
                                &raw.outlines,
                                &raw.cutouts,
                                None,
                                false,
                                None,
                                same_grp_set,
                            )
                            .is_some()
                            {
                                fit_count += 1;
                                total_shift += member_shift / uu_per_mil.max(1e-6);
                                sim_rects.push(rect);
                                slots.push((mi, cand));
                            }
                        }
                        if fit_count >= 2 {
                            consider_plan(&mut best_plan, (fit_count, 2, -total_shift, try_dir, slots));
                        }
                    }

                    // (S4) Single-Side 2-Tier Staggered Comb (even at Tier 1, odd at Tier 2 behind open lane)
                    let max_major = members
                        .iter()
                        .map(|&mi| active[mi].metrics.ink_w)
                        .fold(0.0_f64, f64::max);
                    let tier2_offset = clr_uu + max_major + txt_clr_uu + 1.5 * uu_per_mil;
                    let mut fit_count = 0usize;
                    let mut slots: Vec<(usize, Candidate)> = Vec::with_capacity(members.len());
                    let mut sim_rects: Vec<Rect> = Vec::with_capacity(members.len());
                    // Evaluate even (Tier 1) first, then odd (Tier 2) checking clean leader lane between even rects!
                    let order: Vec<usize> = (0..members.len())
                        .filter(|k| k % 2 == 0)
                        .chain((0..members.len()).filter(|k| k % 2 == 1))
                        .collect();
                    for k in order {
                        let mi = members[k];
                        let t = &active[mi];
                        let (tw, th) = if normalize_ortho_angle(comb_rot) == 0 {
                            (t.metrics.ink_w, t.metrics.ink_h)
                        } else {
                            (t.metrics.ink_h, t.metrics.ink_w)
                        };
                        let d_out = if k % 2 == 0 { clr_uu } else { tier2_offset };
                        let (cx, cy) = match try_dir {
                            2 => (grp_union_hug.lx - d_out - tw * 0.5, t.body.cy()),
                            3 => (grp_union_hug.rx + d_out + tw * 0.5, t.body.cy()),
                            0 => (t.body.cx(), grp_union_hug.ry + d_out + th * 0.5),
                            _ => (t.body.cx(), grp_union_hug.ly - d_out - th * 0.5),
                        };
                        let (rect, anchor) = ink_center_to_rect_and_anchor(cx, cy, comb_rot, t.metrics);
                        if sim_rects
                            .iter()
                            .any(|r| rect.expanded(txt_clr_uu * 0.92).overlaps(*r))
                        {
                            continue;
                        }
                        if k % 2 == 1
                            && sim_rects
                                .iter()
                                .any(|r| segment_rect_t_range(t.body.cx(), t.body.cy(), cx, cy, *r).is_some())
                        {
                            continue;
                        }
                        let cand = Candidate {
                            cx,
                            cy,
                            rot: comb_rot,
                            rect,
                            anchor,
                            inside_body: false,
                            dir: try_dir,
                            base_cost: if k % 2 == 0 { -28.0 } else { -24.0 },
                            comb_exempt: true,
                        };
                        if evaluate_candidate(
                            &cand,
                            t.sym.idx,
                            t.sym.pin_count,
                            t.body,
                            &ctx,
                            clr_uu,
                            txt_clr_uu,
                            tol_uu,
                            uu_per_mil,
                            options,
                            &raw.outlines,
                            &raw.cutouts,
                            None,
                            false,
                            None,
                            same_grp_set,
                        )
                        .is_some()
                        {
                            fit_count += 1;
                            sim_rects.push(rect);
                            slots.push((mi, cand));
                        }
                    }
                    if fit_count >= 2 {
                        consider_plan(&mut best_plan, (fit_count, 1, -(fit_count as f64), try_dir, slots));
                    }
                }
            }

            let (_, win_rank, _, best_dir, win_slots) = best_plan;
            if best_dir != sample_h.preferred_dir {
                for &mi in &members {
                    let s_idx = active[mi].sym.idx;
                    if let Some(ref mut h) = active[mi].array_hint {
                        h.preferred_dir = best_dir;
                        array_hints.insert(s_idx, *h);
                    }
                    let new_cands = generate_candidates(
                        active[mi].sym,
                        active[mi].metrics,
                        options,
                        *side,
                        uu_per_mil,
                        active[mi].array_hint,
                        active[mi].old_center,
                    );
                    active[mi].candidates = new_cands;
                }
            }
            // Inject winning collective comb slots (S2 dual-side, S3 fan-out, S4 2-tier) at the top of each member's candidates!
            if win_rank <= 3 && !win_slots.is_empty() {
                for (mi, slot_cand) in win_slots {
                    active[mi].candidates.insert(0, slot_cand);
                }
            }
        }

        // Pass 0B: Precompute TRUE static open cardinal sides & populate proactive Territory Grid
        // so easy 3-4 exit parts automatically yield to 1-exit boxed-in neighbors!
        for ti in 0..active.len() {
            let sym_idx = active[ti].sym.idx;
            let sym_pins = active[ti].sym.pin_count;
            let own_body = active[ti].body;
            let same_grp = active[ti]
                .array_hint
                .and_then(|h| group_owner_sets.get(&h.group_id));
            let mut best_rect_by_dir: [Option<(f64, Rect)>; 4] = [None, None, None, None];
            let mut free_est = 0usize;
            for cand in &active[ti].candidates {
                if cand.inside_body || cand.dir > 3 {
                    continue;
                }
                if let Some((cost, _, _, _)) = evaluate_candidate(
                    cand,
                    sym_idx,
                    sym_pins,
                    own_body,
                    &ctx,
                    clr_uu,
                    txt_clr_uu,
                    tol_uu,
                    uu_per_mil,
                    options,
                    &raw.outlines,
                    &raw.cutouts,
                    None,
                    false,
                    None,
                    same_grp,
                ) {
                    free_est += 1;
                    let slot = &mut best_rect_by_dir[cand.dir as usize];
                    if slot.map_or(true, |(bc, _)| cost < bc) {
                        *slot = Some((cost, cand.rect));
                    }
                }
            }
            let open_cnt = best_rect_by_dir.iter().filter(|x| x.is_some()).count() as u8;
            active[ti].open_sides = open_cnt;
            active[ti].free_count_est = free_est.min(32);
            if open_cnt > 0 {
                for entry in best_rect_by_dir.iter().flatten() {
                    ctx.territory_grid
                        .insert(entry.1, sym_idx as i32, open_cnt);
                }
            }
        }

        // Smart Constrained-First Ordering:
        //  1) Critical 1-exit bottlenecks (`open_sides == 1`, non-array) claim their ONLY open exit first!
        //  2) Detected 1D array groups solved contiguously in monotonic spatial order for razor-straight alignment!
        //  3) Remaining components by ascending `open_sides`, then major ICs, then ascending `free_count_est` (true MRV),
        //     then deterministic top-to-bottom / left-to-right spatial sweep.
        active.sort_by(|a, b| {
            let a_bucket: u8 = if a.open_sides == 1 && a.array_hint.is_none() {
                0
            } else if a.array_hint.is_some() {
                1
            } else if a.sym.pin_count >= 16 {
                2
            } else {
                3
            };
            let b_bucket: u8 = if b.open_sides == 1 && b.array_hint.is_none() {
                0
            } else if b.array_hint.is_some() {
                1
            } else if b.sym.pin_count >= 16 {
                2
            } else {
                3
            };
            let a_gid = a.array_hint.map_or(usize::MAX, |h| h.group_id);
            let b_gid = b.array_hint.map_or(usize::MAX, |h| h.group_id);

            a_bucket
                .cmp(&b_bucket)
                .then_with(|| a_gid.cmp(&b_gid))
                .then_with(|| a.open_sides.cmp(&b.open_sides))
                .then_with(|| a.free_count_est.cmp(&b.free_count_est))
                .then_with(|| {
                    b.body
                        .cy()
                        .partial_cmp(&a.body.cy())
                        .unwrap_or(std::cmp::Ordering::Equal)
                })
                .then_with(|| {
                    a.body
                        .cx()
                        .partial_cmp(&b.body.cx())
                        .unwrap_or(std::cmp::Ordering::Equal)
                })
        });

        let mut placed_by_task: Vec<Option<PlacedRecord>> = vec![None; active.len()];
        let mut sym_to_task: HashMap<i32, usize> = HashMap::with_capacity(active.len());
        let mut sorted_group_tasks: HashMap<usize, Vec<usize>> = HashMap::new();
        for (ti, task) in active.iter().enumerate() {
            sym_to_task.insert(task.sym.idx as i32, ti);
            if let Some(h) = task.array_hint {
                sorted_group_tasks.entry(h.group_id).or_default().push(ti);
            }
        }

        let auto_matched_ids: Option<[Option<u32>; AUTO_FONT_TIER_COUNT]> = match &font_plan {
            EffectiveFontPlan::AutoAdaptive { matched_ids, .. } => Some(*matched_ids),
            _ => None,
        };
        let global_auto_min_idx: usize = match &font_plan {
            EffectiveFontPlan::AutoAdaptive { min_idx, .. } => *min_idx,
            _ => 0,
        };
        // Tracks (dir, anchor_cx, anchor_cy, is_vertical_col) per array group so members line up cleanly!
        let mut group_anchors: HashMap<usize, (u8, f64, f64, bool)> = HashMap::new();

        // Pass 1: Constrained-First Greedy Placement (Tier 1 Strict Clean + Territory Protection + Space-Adaptive Auto Font)
        for ti in 0..active.len() {
            let grp_anchor = active[ti]
                .array_hint
                .and_then(|h| group_anchors.get(&h.group_id).copied());
            let same_grp = active[ti]
                .array_hint
                .and_then(|h| group_owner_sets.get(&h.group_id));

            let mut best: Option<(f64, Candidate, bool, bool, bool)> = None;
            {
                let task = &active[ti];
                for cand in &task.candidates {
                    if let Some((best_cost, _, _, _, _)) = best {
                        if cand.base_cost >= best_cost + 60.0 {
                            break;
                        }
                    }
                    if let Some((cost, silk_soft, cross, ambig)) = evaluate_candidate(
                        cand,
                        task.sym.idx,
                        task.sym.pin_count,
                        task.body,
                        &ctx,
                        clr_uu,
                        txt_clr_uu,
                        tol_uu,
                        uu_per_mil,
                        options,
                        &raw.outlines,
                        &raw.cutouts,
                        None,
                        false,
                        grp_anchor,
                        same_grp,
                    ) {
                        if best.map_or(true, |(bc, _, _, _, _)| cost < bc) {
                            best = Some((cost, *cand, silk_soft, cross, ambig));
                        }
                    }
                }
            }

            // Space-adaptive downscaling in Auto font mode:
            // Step down cleanly when preferred tier couldn't fit tightly near own component,
            // OR when it had to invade a 1-exit neighbor's territory (e.g. C2326 invading C2315!).
            if let Some(matched_ids) = auto_matched_ids {
                if let Some(pref_idx) = active[ti].active_tier_idx {
                    let floor_idx = active[ti].min_tier_idx;
                    let needs_shrink = match best {
                        None => true,
                        Some((_, ref c, _, cross, ambig)) => {
                            let contention = ctx.territory_contention_cost(
                                c.rect,
                                active[ti].sym.idx,
                                same_grp,
                            );
                            cross
                                || ambig
                                || c.dir == 4
                                || contention >= 50.0
                                || (c.rect.edge_dist(active[ti].body) > 20.0 * uu_per_mil)
                        }
                    };
                    if needs_shrink && pref_idx > floor_idx {
                        let mut best_tier_choice: Option<(
                            usize,
                            f64,
                            Candidate,
                            bool,
                            bool,
                            bool,
                            TextMetrics,
                            Vec<Candidate>,
                        )> = None;
                        let base_best_score = best.map(|(bc, _, _, _, _)| bc);

                        for t_idx in (floor_idx..pref_idx).rev() {
                            let dims = auto_font_tier_dims(t_idx);
                            let try_metrics = compute_text_metrics(
                                &active[ti].sym.refdes,
                                0,
                                &tb_map,
                                Some(dims),
                                uu_per_mil,
                            );
                            let try_cands = generate_candidates(
                                active[ti].sym,
                                try_metrics,
                                options,
                                *side,
                                uu_per_mil,
                                active[ti].array_hint,
                                active[ti].old_center,
                            );
                            let mut try_best: Option<(f64, Candidate, bool, bool, bool)> = None;
                            for cand in &try_cands {
                                if let Some((bc, _, _, _, _)) = try_best {
                                    if cand.base_cost >= bc + 60.0 {
                                        break;
                                    }
                                }
                                if let Some((cost, silk_soft, cross, ambig)) = evaluate_candidate(
                                    cand,
                                    active[ti].sym.idx,
                                    active[ti].sym.pin_count,
                                    active[ti].body,
                                    &ctx,
                                    clr_uu,
                                    txt_clr_uu,
                                    tol_uu,
                                    uu_per_mil,
                                    options,
                                    &raw.outlines,
                                    &raw.cutouts,
                                    None,
                                    false,
                                    grp_anchor,
                                    same_grp,
                                ) {
                                    if try_best.map_or(true, |(bc, _, _, _, _)| cost < bc) {
                                        try_best = Some((cost, *cand, silk_soft, cross, ambig));
                                    }
                                }
                            }
                            if let Some((tc, cand, silk_soft, cross, ambig)) = try_best {
                                let step_pen = ((pref_idx - t_idx) as f64) * 14.0;
                                let adj_score = tc + step_pen;
                                let beats_pref =
                                    base_best_score.map_or(true, |pb| adj_score + 1.0 < pb);
                                if beats_pref
                                    && best_tier_choice
                                        .as_ref()
                                        .map_or(true, |prev| adj_score < prev.1)
                                {
                                    best_tier_choice = Some((
                                        t_idx,
                                        adj_score,
                                        cand,
                                        silk_soft,
                                        cross,
                                        ambig,
                                        try_metrics,
                                        try_cands,
                                    ));
                                    if !cross
                                        && !ambig
                                        && ctx.territory_contention_cost(
                                            cand.rect,
                                            active[ti].sym.idx,
                                            same_grp,
                                        ) < 50.0
                                        && cand.rect.edge_dist(active[ti].body)
                                            <= 16.0 * uu_per_mil
                                    {
                                        break;
                                    }
                                }
                            }
                        }

                        if let Some((
                            chosen_idx,
                            adj_score,
                            cand,
                            silk_soft,
                            cross,
                            ambig,
                            new_metrics,
                            new_cands,
                        )) = best_tier_choice
                        {
                            let dims = auto_font_tier_dims(chosen_idx);
                            active[ti].active_tier_idx = Some(chosen_idx);
                            active[ti].tb_id = matched_ids[chosen_idx].unwrap_or(0);
                            active[ti].font_tier = AUTO_FONT_TIERS[chosen_idx].key.to_string();
                            active[ti].font_size_label = format_font_dims_label(dims.0, dims.1);
                            active[ti].metrics = new_metrics;
                            active[ti].candidates = new_cands;
                            best = Some((adj_score, cand, silk_soft, cross, ambig));
                        }
                    }
                }
            }

            if let Some((_, cand, silk_soft, cross, ambig)) = best {
                let task = &active[ti];
                let grid_id = ctx
                    .placed_text_grid
                    .insert(cand.rect, task.sym.idx as i32, 0);
                let link_id = ctx.links.len();
                ctx.links.push(LinkSeg {
                    sym_idx: task.sym.idx,
                    ax: task.body.cx(),
                    ay: task.body.cy(),
                    bx: cand.cx,
                    by: cand.cy,
                    alive: !cand.inside_body,
                });
                if let Some(h) = task.array_hint {
                    if !cand.inside_body && cand.dir <= 3 {
                        group_anchors
                            .entry(h.group_id)
                            .or_insert((cand.dir, cand.cx, cand.cy, h.is_vertical_col));
                    }
                }
                placed_by_task[ti] = Some(PlacedRecord {
                    cand,
                    grid_id,
                    link_id,
                    silk_soft_hit: silk_soft,
                    has_crossing: cross,
                    has_ambiguity: ambig,
                });
            }
        }

        // Before Pass 2 (Rip-Up) & Pass 2.5 (Tier 2): for any still-unplaced Auto font task,
        // step down to global_auto_min_idx so dense components can squeeze into tight adjacent gaps!
        if let Some(matched_ids) = auto_matched_ids {
            for ti in 0..active.len() {
                if placed_by_task[ti].is_some() {
                    continue;
                }
                let target_idx = global_auto_min_idx;
                if active[ti].active_tier_idx != Some(target_idx) {
                    let dims = auto_font_tier_dims(target_idx);
                    let m = compute_text_metrics(
                        &active[ti].sym.refdes,
                        0,
                        &tb_map,
                        Some(dims),
                        uu_per_mil,
                    );
                    let cands = generate_candidates(
                        active[ti].sym,
                        m,
                        options,
                        *side,
                        uu_per_mil,
                        active[ti].array_hint,
                        active[ti].old_center,
                    );
                    active[ti].active_tier_idx = Some(target_idx);
                    active[ti].tb_id = matched_ids[target_idx].unwrap_or(0);
                    active[ti].font_tier = AUTO_FONT_TIERS[target_idx].key.to_string();
                    active[ti].font_size_label = format_font_dims_label(dims.0, dims.1);
                    active[ti].metrics = m;
                    active[ti].candidates = cands;
                }
            }
            // Pass 1.5: Direct Strict Tier-1 Retry for shrunk Auto-font tasks before Rip-Up!
            for ti in 0..active.len() {
                if placed_by_task[ti].is_some() {
                    continue;
                }
                let task = &active[ti];
                let grp_anchor = task
                    .array_hint
                    .and_then(|h| group_anchors.get(&h.group_id).copied());
                let same_grp = task
                    .array_hint
                    .and_then(|h| group_owner_sets.get(&h.group_id));
                let mut best: Option<(f64, Candidate, bool, bool, bool)> = None;
                for cand in &task.candidates {
                    if let Some((bc, _, _, _, _)) = best {
                        if cand.base_cost >= bc + 60.0 {
                            break;
                        }
                    }
                    if let Some((cost, silk_soft, cross, ambig)) = evaluate_candidate(
                        cand,
                        task.sym.idx,
                        task.sym.pin_count,
                        task.body,
                        &ctx,
                        clr_uu,
                        txt_clr_uu,
                        tol_uu,
                        uu_per_mil,
                        options,
                        &raw.outlines,
                        &raw.cutouts,
                        None,
                        false,
                        grp_anchor,
                        same_grp,
                    ) {
                        if best.map_or(true, |(bc, _, _, _, _)| cost < bc) {
                            best = Some((cost, *cand, silk_soft, cross, ambig));
                        }
                    }
                }
                if let Some((_, cand, silk_soft, cross, ambig)) = best {
                    let grid_id = ctx
                        .placed_text_grid
                        .insert(cand.rect, task.sym.idx as i32, 0);
                    let link_id = ctx.links.len();
                    ctx.links.push(LinkSeg {
                        sym_idx: task.sym.idx,
                        ax: task.body.cx(),
                        ay: task.body.cy(),
                        bx: cand.cx,
                        by: cand.cy,
                        alive: !cand.inside_body,
                    });
                    placed_by_task[ti] = Some(PlacedRecord {
                        cand,
                        grid_id,
                        link_id,
                        silk_soft_hit: silk_soft,
                        has_crossing: cross,
                        has_ambiguity: ambig,
                    });
                }
            }
        }

        // Pass 2: Iterative 1-Blocker & 2-Blocker Rip-Up & Relocate WITH Font-Aware Blocker Shrink (Strict Tier 1)
        for _round in 0..3 {
            let mut improved_any = false;
            for ti in 0..active.len() {
                if placed_by_task[ti].is_some() {
                    continue;
                }
                let a_sym_idx = active[ti].sym.idx;
                let a_body = active[ti].body;
                let a_same_grp = active[ti]
                    .array_hint
                    .and_then(|h| group_owner_sets.get(&h.group_id));
                let cand_list_a: Vec<Candidate> = active[ti].candidates.iter().take(160).copied().collect();
                'cand_loop: for cand_a in &cand_list_a {
                    if ctx.hits_static_hard(
                        cand_a.rect,
                        a_sym_idx,
                        cand_a.inside_body,
                        clr_uu,
                        options,
                        &raw.outlines,
                        &raw.cutouts,
                    ) {
                        continue;
                    }
                    if !cand_a.inside_body
                        && ctx.line_blocked_by_other_body(
                            a_sym_idx,
                            a_body,
                            cand_a.cx,
                            cand_a.cy,
                            uu_per_mil,
                        )
                    {
                        continue;
                    }
                    if options.avoid_package_silk {
                        if ctx.hits_silk_hard_overlap(cand_a.rect, clr_uu, a_sym_idx, false)
                            || ctx.hits_package_silk(cand_a.rect, clr_uu, a_sym_idx, true)
                        {
                            continue;
                        }
                    }
                    // Enforce Dave Elder nearest-parent on cand_a before attempting rip-up!
                    if options.enforce_nearest_parent && !cand_a.inside_body {
                        let own_dist = cand_a.rect.edge_dist(a_body);
                        let own_cd = ((cand_a.cx - a_body.cx()).powi(2)
                            + (cand_a.cy - a_body.cy()).powi(2))
                        .sqrt();
                        let excl = if cand_a.comb_exempt { a_same_grp } else { None };
                        let (other_d, other_cd) = ctx.nearest_other_body_metrics_filtered(
                            cand_a.rect,
                            a_sym_idx,
                            (own_dist + 26.0 * uu_per_mil).max(30.0 * uu_per_mil),
                            excl,
                        );
                        if other_d + 1.5 * uu_per_mil < own_dist
                            || (!cand_a.comb_exempt
                                && own_dist > clr_uu + 3.5 * uu_per_mil
                                && other_d <= own_dist + 1.0 * uu_per_mil
                                && other_cd < own_cd * 0.82)
                        {
                            continue;
                        }
                    }

                    let q_txt = cand_a.rect.expanded(txt_clr_uu);
                    if ctx.fixed_text_grid.has_overlap(q_txt, |_| true) {
                        continue;
                    }
                    let blockers = ctx.placed_text_grid.collect_overlaps(q_txt, 3, |_| true);
                    if blockers.is_empty() || blockers.len() > 2 {
                        continue;
                    }

                    let mut blocker_tasks: Vec<(usize, PlacedRecord)> = Vec::with_capacity(blockers.len());
                    let mut valid_blockers = true;
                    for &bid in &blockers {
                        let b_sym = ctx.placed_text_grid.items[bid].owner_idx;
                        let Some(&tb_idx) = sym_to_task.get(&b_sym) else {
                            valid_blockers = false;
                            break;
                        };
                        if blocker_tasks.iter().any(|(idx, _)| *idx == tb_idx) {
                            continue;
                        }
                        let Some(rec_b) = placed_by_task[tb_idx].clone() else {
                            valid_blockers = false;
                            break;
                        };
                        blocker_tasks.push((tb_idx, rec_b));
                    }
                    if !valid_blockers || blocker_tasks.is_empty() {
                        continue;
                    }

                    for (_, rec_b) in &blocker_tasks {
                        ctx.placed_text_grid.set_alive(rec_b.grid_id, false);
                        ctx.links[rec_b.link_id].alive = false;
                    }
                    let a_occluded_or_cross = options.prevent_crossing
                        && !cand_a.inside_body
                        && (ctx.leader_hits_placed_text(
                            a_sym_idx,
                            a_body.cx(),
                            a_body.cy(),
                            cand_a.cx,
                            cand_a.cy,
                        ) || ctx.rect_hits_existing_link(a_sym_idx, cand_a.rect)
                            || ctx.check_crossing(
                                a_sym_idx,
                                a_body.cx(),
                                a_body.cy(),
                                cand_a.cx,
                                cand_a.cy,
                            ));
                    if a_occluded_or_cross {
                        for (_, rec_b) in &blocker_tasks {
                            ctx.placed_text_grid.set_alive(rec_b.grid_id, true);
                            ctx.links[rec_b.link_id].alive = !rec_b.cand.inside_body;
                        }
                        continue;
                    }

                    let temp_a_grid =
                        ctx.placed_text_grid
                            .insert(cand_a.rect, a_sym_idx as i32, 0);
                    let temp_a_link = ctx.links.len();
                    ctx.links.push(LinkSeg {
                        sym_idx: a_sym_idx,
                        ax: a_body.cx(),
                        ay: a_body.cy(),
                        bx: cand_a.cx,
                        by: cand_a.cy,
                        alive: !cand_a.inside_body,
                    });

                    // Relocate each lifted blocker — trying current font first, then stepping down font tier in Auto mode!
                    struct BlockerReloc {
                        tb_idx: usize,
                        cand: Candidate,
                        grid_id: usize,
                        link_id: usize,
                        silk_soft: bool,
                        cross: bool,
                        ambig: bool,
                        shrunk_tier: Option<(usize, TextMetrics, Vec<Candidate>)>,
                    }
                    let mut new_placements: Vec<BlockerReloc> = Vec::with_capacity(blocker_tasks.len());
                    let mut all_relocated = true;

                    for &(tb_idx, _) in &blocker_tasks {
                        let task_b = &active[tb_idx];
                        let grp_b = task_b
                            .array_hint
                            .and_then(|h| group_anchors.get(&h.group_id).copied());
                        let same_grp_b = task_b
                            .array_hint
                            .and_then(|h| group_owner_sets.get(&h.group_id));

                        let mut alt_b: Option<(f64, Candidate, bool, bool, bool)> = None;
                        for cand_b in task_b.candidates.iter().take(160) {
                            if let Some((bc, _, _, _, _)) = alt_b {
                                if cand_b.base_cost >= bc + 65.0 {
                                    break;
                                }
                            }
                            if let Some((cost, silk_soft, cross, ambig)) = evaluate_candidate(
                                cand_b,
                                task_b.sym.idx,
                                task_b.sym.pin_count,
                                task_b.body,
                                &ctx,
                                clr_uu,
                                txt_clr_uu,
                                tol_uu,
                                uu_per_mil,
                                options,
                                &raw.outlines,
                                &raw.cutouts,
                                None,
                                false,
                                grp_b,
                                same_grp_b,
                            ) {
                                if alt_b.map_or(true, |(bc, _, _, _, _)| cost < bc) {
                                    alt_b = Some((cost, *cand_b, silk_soft, cross, ambig));
                                }
                            }
                        }

                        let mut shrunk_choice: Option<(usize, TextMetrics, Vec<Candidate>)> = None;
                        // Font-aware blocker shrink: if blocker B couldn't relocate at its big font (e.g. C2213 / L2303),
                        // allow stepping B down to a tighter font tier so BOTH A and B fit cleanly in the corridor!
                        if alt_b.is_none() && auto_matched_ids.is_some() {
                            if let Some(cur_t) = task_b.active_tier_idx {
                                let floor_t = task_b.min_tier_idx.min(cur_t);
                                for try_t in (floor_t..cur_t).rev() {
                                    let dims = auto_font_tier_dims(try_t);
                                    let m_try = compute_text_metrics(
                                        &task_b.sym.refdes,
                                        0,
                                        &tb_map,
                                        Some(dims),
                                        uu_per_mil,
                                    );
                                    let cands_try = generate_candidates(
                                        task_b.sym,
                                        m_try,
                                        options,
                                        *side,
                                        uu_per_mil,
                                        task_b.array_hint,
                                        task_b.old_center,
                                    );
                                    let mut sub_best: Option<(f64, Candidate, bool, bool, bool)> = None;
                                    for cand_b in cands_try.iter().take(140) {
                                        if let Some((bc, _, _, _, _)) = sub_best {
                                            if cand_b.base_cost >= bc + 65.0 {
                                                break;
                                            }
                                        }
                                        if let Some((cost, silk_soft, cross, ambig)) = evaluate_candidate(
                                            cand_b,
                                            task_b.sym.idx,
                                            task_b.sym.pin_count,
                                            task_b.body,
                                            &ctx,
                                            clr_uu,
                                            txt_clr_uu,
                                            tol_uu,
                                            uu_per_mil,
                                            options,
                                            &raw.outlines,
                                            &raw.cutouts,
                                            None,
                                            false,
                                            grp_b,
                                            same_grp_b,
                                        ) {
                                            if sub_best.map_or(true, |(bc, _, _, _, _)| cost < bc) {
                                                sub_best = Some((cost, *cand_b, silk_soft, cross, ambig));
                                            }
                                        }
                                    }
                                    if sub_best.is_some() {
                                        alt_b = sub_best;
                                        shrunk_choice = Some((try_t, m_try, cands_try));
                                        break;
                                    }
                                }
                            }
                        }

                        if let Some((_, cand_b, silk_b, cross_b, ambig_b)) = alt_b {
                            let nb_grid = ctx
                                .placed_text_grid
                                .insert(cand_b.rect, task_b.sym.idx as i32, 0);
                            let nb_link = ctx.links.len();
                            ctx.links.push(LinkSeg {
                                sym_idx: task_b.sym.idx,
                                ax: task_b.body.cx(),
                                ay: task_b.body.cy(),
                                bx: cand_b.cx,
                                by: cand_b.cy,
                                alive: !cand_b.inside_body,
                            });
                            new_placements.push(BlockerReloc {
                                tb_idx,
                                cand: cand_b,
                                grid_id: nb_grid,
                                link_id: nb_link,
                                silk_soft: silk_b,
                                cross: cross_b,
                                ambig: ambig_b,
                                shrunk_tier: shrunk_choice,
                            });
                        } else {
                            all_relocated = false;
                            break;
                        }
                    }

                    if all_relocated {
                        for rel in new_placements {
                            if let (Some(matched_ids), Some((new_t, new_m, new_cands))) =
                                (auto_matched_ids, rel.shrunk_tier)
                            {
                                let dims = auto_font_tier_dims(new_t);
                                active[rel.tb_idx].active_tier_idx = Some(new_t);
                                active[rel.tb_idx].tb_id = matched_ids[new_t].unwrap_or(0);
                                active[rel.tb_idx].font_tier = AUTO_FONT_TIERS[new_t].key.to_string();
                                active[rel.tb_idx].font_size_label =
                                    format_font_dims_label(dims.0, dims.1);
                                active[rel.tb_idx].metrics = new_m;
                                active[rel.tb_idx].candidates = new_cands;
                            }
                            placed_by_task[rel.tb_idx] = Some(PlacedRecord {
                                cand: rel.cand,
                                grid_id: rel.grid_id,
                                link_id: rel.link_id,
                                silk_soft_hit: rel.silk_soft,
                                has_crossing: rel.cross,
                                has_ambiguity: rel.ambig,
                            });
                        }
                        let a_ambig = options.enforce_nearest_parent
                            && !cand_a.inside_body
                            && !cand_a.comb_exempt
                            && ctx.check_ambiguity(cand_a.rect, a_sym_idx, a_body, tol_uu);
                        placed_by_task[ti] = Some(PlacedRecord {
                            cand: *cand_a,
                            grid_id: temp_a_grid,
                            link_id: temp_a_link,
                            silk_soft_hit: options.avoid_package_silk
                                && ctx.hits_package_silk(cand_a.rect, clr_uu, a_sym_idx, false),
                            has_crossing: false,
                            has_ambiguity: a_ambig,
                        });
                        stats.ripup_swaps += 1;
                        improved_any = true;
                        break 'cand_loop;
                    } else {
                        for rel in new_placements {
                            ctx.placed_text_grid.set_alive(rel.grid_id, false);
                            ctx.links[rel.link_id].alive = false;
                        }
                        ctx.placed_text_grid.set_alive(temp_a_grid, false);
                        ctx.links[temp_a_link].alive = false;
                        for (_, rec_b) in &blocker_tasks {
                            ctx.placed_text_grid.set_alive(rec_b.grid_id, true);
                            ctx.links[rec_b.link_id].alive = !rec_b.cand.inside_body;
                        }
                    }
                }
            }
            if !improved_any {
                break;
            }
        }

        // Pass 2.5: Tier 2 Strict Off-Body / Off-Pad / Off-Silk-Ink / Nearest-Parent Placement
        for ti in 0..active.len() {
            if placed_by_task[ti].is_some() {
                continue;
            }
            let task = &active[ti];
            let grp_anchor = task
                .array_hint
                .and_then(|h| group_anchors.get(&h.group_id).copied());
            let same_grp = task
                .array_hint
                .and_then(|h| group_owner_sets.get(&h.group_id));
            let mut best: Option<(f64, Candidate, bool, bool, bool)> = None;
            for cand in &task.candidates {
                if let Some((best_cost, _, _, _, _)) = best {
                    if cand.base_cost >= best_cost + 60.0 {
                        break;
                    }
                }
                if let Some((cost, silk_soft, cross, ambig)) = evaluate_candidate(
                    cand,
                    task.sym.idx,
                    task.sym.pin_count,
                    task.body,
                    &ctx,
                    clr_uu,
                    txt_clr_uu,
                    tol_uu,
                    uu_per_mil,
                    options,
                    &raw.outlines,
                    &raw.cutouts,
                    None,
                    true,
                    grp_anchor,
                    same_grp,
                ) {
                    if best.map_or(true, |(bc, _, _, _, _)| cost < bc) {
                        best = Some((cost, *cand, silk_soft, cross, ambig));
                    }
                }
            }
            if let Some((_, cand, silk_soft, cross, ambig)) = best {
                let grid_id = ctx
                    .placed_text_grid
                    .insert(cand.rect, task.sym.idx as i32, 0);
                let link_id = ctx.links.len();
                ctx.links.push(LinkSeg {
                    sym_idx: task.sym.idx,
                    ax: task.body.cx(),
                    ay: task.body.cy(),
                    bx: cand.cx,
                    by: cand.cy,
                    alive: !cand.inside_body,
                });
                placed_by_task[ti] = Some(PlacedRecord {
                    cand,
                    grid_id,
                    link_id,
                    silk_soft_hit: silk_soft,
                    has_crossing: cross,
                    has_ambiguity: ambig,
                });
            }
        }

        // Pass 2.8: Tier-2 Tight-Clearance Rip-Up & Font-Shrink Rescue (still 100% off-pad, off-body, off-silk-ink, 0 crossing!)
        for _round in 0..2 {
            let mut improved_any = false;
            for ti in 0..active.len() {
                if placed_by_task[ti].is_some() {
                    continue;
                }
                let a_sym_idx = active[ti].sym.idx;
                let a_body = active[ti].body;
                let a_same_grp = active[ti]
                    .array_hint
                    .and_then(|h| group_owner_sets.get(&h.group_id));
                let cand_list_a: Vec<Candidate> = active[ti].candidates.iter().take(140).copied().collect();
                'cand_t2: for cand_a in &cand_list_a {
                    if ctx.hits_pad_or_outline_only(
                        cand_a.rect,
                        a_sym_idx,
                        cand_a.inside_body,
                        clr_uu,
                        options,
                        &raw.outlines,
                        &raw.cutouts,
                    ) {
                        continue;
                    }
                    if !cand_a.inside_body
                        && ctx.line_blocked_by_other_body(
                            a_sym_idx,
                            a_body,
                            cand_a.cx,
                            cand_a.cy,
                            uu_per_mil,
                        )
                    {
                        continue;
                    }
                    if options.avoid_package_silk
                        && ctx.hits_silk_hard_overlap(cand_a.rect, clr_uu, a_sym_idx, false)
                    {
                        continue;
                    }
                    if options.enforce_nearest_parent && !cand_a.inside_body {
                        let own_dist = cand_a.rect.edge_dist(a_body);
                        let own_cd = ((cand_a.cx - a_body.cx()).powi(2)
                            + (cand_a.cy - a_body.cy()).powi(2))
                        .sqrt();
                        let excl = if cand_a.comb_exempt { a_same_grp } else { None };
                        let (other_d, other_cd) = ctx.nearest_other_body_metrics_filtered(
                            cand_a.rect,
                            a_sym_idx,
                            (own_dist + 26.0 * uu_per_mil).max(30.0 * uu_per_mil),
                            excl,
                        );
                        if other_d + 1.5 * uu_per_mil < own_dist
                            || (!cand_a.comb_exempt
                                && own_dist > clr_uu + 3.5 * uu_per_mil
                                && other_d <= own_dist + 1.0 * uu_per_mil
                                && other_cd < own_cd * 0.82)
                        {
                            continue;
                        }
                    }

                    let q_txt = cand_a.rect.expanded(txt_clr_uu * 0.80);
                    if ctx.fixed_text_grid.has_overlap(q_txt, |_| true) {
                        continue;
                    }
                    let blockers = ctx.placed_text_grid.collect_overlaps(q_txt, 3, |_| true);
                    if blockers.is_empty() || blockers.len() > 2 {
                        continue;
                    }
                    let mut blocker_tasks: Vec<(usize, PlacedRecord)> = Vec::with_capacity(blockers.len());
                    let mut valid_blockers = true;
                    for &bid in &blockers {
                        let b_sym = ctx.placed_text_grid.items[bid].owner_idx;
                        let Some(&tb_idx) = sym_to_task.get(&b_sym) else {
                            valid_blockers = false;
                            break;
                        };
                        if blocker_tasks.iter().any(|(idx, _)| *idx == tb_idx) {
                            continue;
                        }
                        let Some(rec_b) = placed_by_task[tb_idx].clone() else {
                            valid_blockers = false;
                            break;
                        };
                        blocker_tasks.push((tb_idx, rec_b));
                    }
                    if !valid_blockers || blocker_tasks.is_empty() {
                        continue;
                    }

                    for (_, rec_b) in &blocker_tasks {
                        ctx.placed_text_grid.set_alive(rec_b.grid_id, false);
                        ctx.links[rec_b.link_id].alive = false;
                    }
                    let a_occluded_or_cross = options.prevent_crossing
                        && !cand_a.inside_body
                        && (ctx.leader_hits_placed_text(
                            a_sym_idx,
                            a_body.cx(),
                            a_body.cy(),
                            cand_a.cx,
                            cand_a.cy,
                        ) || ctx.rect_hits_existing_link(a_sym_idx, cand_a.rect)
                            || ctx.check_crossing(
                                a_sym_idx,
                                a_body.cx(),
                                a_body.cy(),
                                cand_a.cx,
                                cand_a.cy,
                            ));
                    if a_occluded_or_cross {
                        for (_, rec_b) in &blocker_tasks {
                            ctx.placed_text_grid.set_alive(rec_b.grid_id, true);
                            ctx.links[rec_b.link_id].alive = !rec_b.cand.inside_body;
                        }
                        continue;
                    }

                    let temp_a_grid =
                        ctx.placed_text_grid
                            .insert(cand_a.rect, a_sym_idx as i32, 0);
                    let temp_a_link = ctx.links.len();
                    ctx.links.push(LinkSeg {
                        sym_idx: a_sym_idx,
                        ax: a_body.cx(),
                        ay: a_body.cy(),
                        bx: cand_a.cx,
                        by: cand_a.cy,
                        alive: !cand_a.inside_body,
                    });

                    let mut new_placements: Vec<(usize, Candidate, usize, usize, bool, bool, bool, Option<(usize, TextMetrics, Vec<Candidate>)>)> =
                        Vec::with_capacity(blocker_tasks.len());
                    let mut all_relocated = true;

                    for &(tb_idx, _) in &blocker_tasks {
                        let task_b = &active[tb_idx];
                        let grp_b = task_b
                            .array_hint
                            .and_then(|h| group_anchors.get(&h.group_id).copied());
                        let same_grp_b = task_b
                            .array_hint
                            .and_then(|h| group_owner_sets.get(&h.group_id));
                        let mut alt_b: Option<(f64, Candidate, bool, bool, bool)> = None;
                        for cand_b in task_b.candidates.iter().take(140) {
                            if let Some((bc, _, _, _, _)) = alt_b {
                                if cand_b.base_cost >= bc + 65.0 {
                                    break;
                                }
                            }
                            if let Some((cost, silk_soft, cross, ambig)) = evaluate_candidate(
                                cand_b,
                                task_b.sym.idx,
                                task_b.sym.pin_count,
                                task_b.body,
                                &ctx,
                                clr_uu,
                                txt_clr_uu,
                                tol_uu,
                                uu_per_mil,
                                options,
                                &raw.outlines,
                                &raw.cutouts,
                                None,
                                true,
                                grp_b,
                                same_grp_b,
                            ) {
                                if !cross && alt_b.map_or(true, |(bc, _, _, _, _)| cost < bc) {
                                    alt_b = Some((cost, *cand_b, silk_soft, cross, ambig));
                                }
                            }
                        }
                        let mut shrunk_choice: Option<(usize, TextMetrics, Vec<Candidate>)> = None;
                        if alt_b.is_none() && auto_matched_ids.is_some() {
                            if let Some(cur_t) = task_b.active_tier_idx {
                                let floor_t = task_b.min_tier_idx.min(cur_t);
                                for try_t in (floor_t..cur_t).rev() {
                                    let dims = auto_font_tier_dims(try_t);
                                    let m_try = compute_text_metrics(
                                        &task_b.sym.refdes,
                                        0,
                                        &tb_map,
                                        Some(dims),
                                        uu_per_mil,
                                    );
                                    let cands_try = generate_candidates(
                                        task_b.sym,
                                        m_try,
                                        options,
                                        *side,
                                        uu_per_mil,
                                        task_b.array_hint,
                                        task_b.old_center,
                                    );
                                    let mut sub_best: Option<(f64, Candidate, bool, bool, bool)> = None;
                                    for cand_b in cands_try.iter().take(120) {
                                        if let Some((bc, _, _, _, _)) = sub_best {
                                            if cand_b.base_cost >= bc + 65.0 {
                                                break;
                                            }
                                        }
                                        if let Some((cost, silk_soft, cross, ambig)) = evaluate_candidate(
                                            cand_b,
                                            task_b.sym.idx,
                                            task_b.sym.pin_count,
                                            task_b.body,
                                            &ctx,
                                            clr_uu,
                                            txt_clr_uu,
                                            tol_uu,
                                            uu_per_mil,
                                            options,
                                            &raw.outlines,
                                            &raw.cutouts,
                                            None,
                                            true,
                                            grp_b,
                                            same_grp_b,
                                        ) {
                                            if !cross && sub_best.map_or(true, |(bc, _, _, _, _)| cost < bc) {
                                                sub_best = Some((cost, *cand_b, silk_soft, cross, ambig));
                                            }
                                        }
                                    }
                                    if sub_best.is_some() {
                                        alt_b = sub_best;
                                        shrunk_choice = Some((try_t, m_try, cands_try));
                                        break;
                                    }
                                }
                            }
                        }

                        if let Some((_, cand_b, silk_b, cross_b, ambig_b)) = alt_b {
                            let nb_grid = ctx
                                .placed_text_grid
                                .insert(cand_b.rect, task_b.sym.idx as i32, 0);
                            let nb_link = ctx.links.len();
                            ctx.links.push(LinkSeg {
                                sym_idx: task_b.sym.idx,
                                ax: task_b.body.cx(),
                                ay: task_b.body.cy(),
                                bx: cand_b.cx,
                                by: cand_b.cy,
                                alive: !cand_b.inside_body,
                            });
                            new_placements.push((
                                tb_idx, cand_b, nb_grid, nb_link, silk_b, cross_b, ambig_b, shrunk_choice,
                            ));
                        } else {
                            all_relocated = false;
                            break;
                        }
                    }

                    if all_relocated {
                        for (tb_idx, cand_b, nb_grid, nb_link, silk_b, cross_b, ambig_b, shrunk) in
                            new_placements
                        {
                            if let (Some(matched_ids), Some((new_t, new_m, new_cands))) =
                                (auto_matched_ids, shrunk)
                            {
                                let dims = auto_font_tier_dims(new_t);
                                active[tb_idx].active_tier_idx = Some(new_t);
                                active[tb_idx].tb_id = matched_ids[new_t].unwrap_or(0);
                                active[tb_idx].font_tier = AUTO_FONT_TIERS[new_t].key.to_string();
                                active[tb_idx].font_size_label =
                                    format_font_dims_label(dims.0, dims.1);
                                active[tb_idx].metrics = new_m;
                                active[tb_idx].candidates = new_cands;
                            }
                            placed_by_task[tb_idx] = Some(PlacedRecord {
                                cand: cand_b,
                                grid_id: nb_grid,
                                link_id: nb_link,
                                silk_soft_hit: silk_b,
                                has_crossing: cross_b,
                                has_ambiguity: ambig_b,
                            });
                        }
                        let a_ambig = options.enforce_nearest_parent
                            && !cand_a.inside_body
                            && !cand_a.comb_exempt
                            && ctx.check_ambiguity(cand_a.rect, a_sym_idx, a_body, tol_uu);
                        placed_by_task[ti] = Some(PlacedRecord {
                            cand: *cand_a,
                            grid_id: temp_a_grid,
                            link_id: temp_a_link,
                            silk_soft_hit: options.avoid_package_silk
                                && ctx.hits_package_silk(cand_a.rect, clr_uu, a_sym_idx, false),
                            has_crossing: false,
                            has_ambiguity: a_ambig,
                        });
                        stats.ripup_swaps += 1;
                        improved_any = true;
                        break 'cand_t2;
                    } else {
                        for (_, _, nb_grid, nb_link, _, _, _, _) in new_placements {
                            ctx.placed_text_grid.set_alive(nb_grid, false);
                            ctx.links[nb_link].alive = false;
                        }
                        ctx.placed_text_grid.set_alive(temp_a_grid, false);
                        ctx.links[temp_a_link].alive = false;
                        for (_, rec_b) in &blocker_tasks {
                            ctx.placed_text_grid.set_alive(rec_b.grid_id, true);
                            ctx.links[rec_b.link_id].alive = !rec_b.cand.inside_body;
                        }
                    }
                }
            }
            if !improved_any {
                break;
            }
        }

        // Pass 2.9: Tight Planar Bank-Edge Spillover for Boxed-In Dense Cap/Res Components
        // Strictly capped to local proximity <= min(max_search_dist_mil, 42 mil) so every placed silkscreen label
        // stays unmistakably right beside its own component (NEVER flying across the board!).
        // Strictly enforces: 0 pad/drill/body/outline/silk/text overlaps AND 0 crossings / leader occlusions.
        if !is_assy && options.preferred_position != "center" {
            let spillover_cap_mil = options.max_search_dist_mil.clamp(12.0, 42.0);
            let spillover_vert_angle = if *side == TargetSide::Bottom {
                if options.bottom_vertical_angle == 90 { 90.0 } else { 270.0 }
            } else {
                90.0
            };

            let mut unplaced_indices: Vec<usize> = (0..active.len())
                .filter(|&ti| placed_by_task[ti].is_none())
                .collect();

            if !unplaced_indices.is_empty() {
                // Sort boxed-in components from bank perimeter inward so outer-edge caps claim the closest bank edge first
                let radii_mil: &[f64] = &[8.0, 14.0, 22.0, 30.0, 40.0, 52.0, 66.0, 82.0];
                let dirs_8: [(f64, f64); 8] = [
                    (0.0, 1.0),
                    (0.0, -1.0),
                    (-1.0, 0.0),
                    (1.0, 0.0),
                    (0.7071, 0.7071),
                    (-0.7071, 0.7071),
                    (0.7071, -0.7071),
                    (-0.7071, -0.7071),
                ];
                let mut est_dist: Vec<(usize, f64)> = Vec::with_capacity(unplaced_indices.len());
                for &ti in &unplaced_indices {
                    let task = &active[ti];
                    let body = task.body;
                    let prim_rot = if options.rotate_by_aspect && body.height() > body.width() * 1.12 {
                        spillover_vert_angle
                    } else {
                        0.0
                    };
                    let mut min_r = 999.0_f64;
                    'est: for &r_mil in radii_mil {
                        if r_mil > spillover_cap_mil {
                            break;
                        }
                        let r_uu = r_mil * uu_per_mil;
                        let (tw, th) = if normalize_ortho_angle(prim_rot) == 0 {
                            (task.metrics.ink_w, task.metrics.ink_h)
                        } else {
                            (task.metrics.ink_h, task.metrics.ink_w)
                        };
                        for &(ux, uy) in &dirs_8 {
                            let cx = body.cx() + ux * (body.width() * 0.5 + tw * 0.5 + r_uu);
                            let cy = body.cy() + uy * (body.height() * 0.5 + th * 0.5 + r_uu);
                            let (rect, _) = ink_center_to_rect_and_anchor(cx, cy, prim_rot, task.metrics);
                            if !ctx.hits_pad_or_outline_only(
                                rect,
                                task.sym.idx,
                                false,
                                clr_uu,
                                options,
                                &raw.outlines,
                                &raw.cutouts,
                            ) && (!options.avoid_package_silk
                                || !ctx.hits_silk_hard_overlap(rect, clr_uu, task.sym.idx, false))
                            {
                                min_r = r_mil;
                                break 'est;
                            }
                        }
                    }
                    est_dist.push((ti, min_r));
                }
                est_dist.sort_by(|a, b| {
                    a.1.partial_cmp(&b.1)
                        .unwrap_or(std::cmp::Ordering::Equal)
                        .then_with(|| {
                            active[b.0]
                                .body
                                .cy()
                                .partial_cmp(&active[a.0].body.cy())
                                .unwrap_or(std::cmp::Ordering::Equal)
                        })
                        .then_with(|| {
                            active[a.0]
                                .body
                                .cx()
                                .partial_cmp(&active[b.0].body.cx())
                                .unwrap_or(std::cmp::Ordering::Equal)
                        })
                });
                unplaced_indices = est_dist.into_iter().map(|(ti, _)| ti).collect();

                for _pass in 0..2 {
                    let mut placed_any = false;
                    for &ti in &unplaced_indices {
                        if placed_by_task[ti].is_some() {
                            continue;
                        }
                        let task = &active[ti];
                        if let Some((_, cand, silk_soft, has_cross)) = find_clean_spillover_pocket(
                            task.sym.idx,
                            task.body,
                            task.metrics,
                            spillover_vert_angle,
                            spillover_cap_mil,
                            false,
                            &ctx,
                            clr_uu,
                            txt_clr_uu,
                            uu_per_mil,
                            options,
                            &raw.outlines,
                            &raw.cutouts,
                        ) {
                            let grid_id = ctx
                                .placed_text_grid
                                .insert(cand.rect, task.sym.idx as i32, 0);
                            let link_id = ctx.links.len();
                            ctx.links.push(LinkSeg {
                                sym_idx: task.sym.idx,
                                ax: task.body.cx(),
                                ay: task.body.cy(),
                                bx: cand.cx,
                                by: cand.cy,
                                alive: true,
                            });
                            placed_by_task[ti] = Some(PlacedRecord {
                                cand,
                                grid_id,
                                link_id,
                                silk_soft_hit: silk_soft,
                                has_crossing: has_cross,
                                has_ambiguity: false,
                            });
                            placed_any = true;
                        }
                    }
                    if !placed_any {
                        break;
                    }
                }
            }
        }

        // Pass 3A: Verified Pairwise 2-Opt Crossing Swap (strictly preserves nearest-parent & silk hygiene!)
        if options.prevent_crossing {
            for _sweep in 0..3 {
                let mut swapped_any = false;
                for ti in 0..active.len() {
                    let Some(rec_i) = placed_by_task[ti].clone() else {
                        continue;
                    };
                    if rec_i.cand.inside_body {
                        continue;
                    }
                    let task_i = &active[ti];
                    for tj in (ti + 1)..active.len() {
                        let Some(rec_j) = placed_by_task[tj].clone() else {
                            continue;
                        };
                        if rec_j.cand.inside_body {
                            continue;
                        }
                        let task_j = &active[tj];
                        if !segments_cross(
                            task_i.body.cx(),
                            task_i.body.cy(),
                            rec_i.cand.cx,
                            rec_i.cand.cy,
                            task_j.body.cx(),
                            task_j.body.cy(),
                            rec_j.cand.cx,
                            rec_j.cand.cy,
                        ) {
                            continue;
                        }
                        let (rect_i_new, anc_i_new) = ink_center_to_rect_and_anchor(
                            rec_j.cand.cx,
                            rec_j.cand.cy,
                            rec_j.cand.rot,
                            task_i.metrics,
                        );
                        let (rect_j_new, anc_j_new) = ink_center_to_rect_and_anchor(
                            rec_i.cand.cx,
                            rec_i.cand.cy,
                            rec_i.cand.rot,
                            task_j.metrics,
                        );
                        if rect_i_new.expanded(txt_clr_uu * 0.8).overlaps(rect_j_new) {
                            continue;
                        }
                        if ctx.hits_pad_or_outline_only(
                            rect_i_new,
                            task_i.sym.idx,
                            false,
                            clr_uu,
                            options,
                            &raw.outlines,
                            &raw.cutouts,
                        ) || ctx.hits_pad_or_outline_only(
                            rect_j_new,
                            task_j.sym.idx,
                            false,
                            clr_uu,
                            options,
                            &raw.outlines,
                            &raw.cutouts,
                        ) {
                            continue;
                        }
                        if options.avoid_package_silk
                            && (ctx.hits_silk_hard_overlap(rect_i_new, clr_uu, task_i.sym.idx, false)
                                || ctx.hits_silk_hard_overlap(rect_j_new, clr_uu, task_j.sym.idx, false))
                        {
                            continue;
                        }
                        if ctx.line_blocked_by_other_body(
                            task_i.sym.idx,
                            task_i.body,
                            rec_j.cand.cx,
                            rec_j.cand.cy,
                            uu_per_mil,
                        ) || ctx.line_blocked_by_other_body(
                            task_j.sym.idx,
                            task_j.body,
                            rec_i.cand.cx,
                            rec_i.cand.cy,
                            uu_per_mil,
                        ) {
                            continue;
                        }
                        // Strictly preserve nearest-parent ownership on swap!
                        if options.enforce_nearest_parent {
                            let di = rect_i_new.edge_dist(task_i.body);
                            let oi = ctx.nearest_other_body_dist(
                                rect_i_new,
                                task_i.sym.idx,
                                di + 20.0 * uu_per_mil,
                            );
                            let dj = rect_j_new.edge_dist(task_j.body);
                            let oj = ctx.nearest_other_body_dist(
                                rect_j_new,
                                task_j.sym.idx,
                                dj + 20.0 * uu_per_mil,
                            );
                            if oi + 1.5 * uu_per_mil < di || oj + 1.5 * uu_per_mil < dj {
                                continue;
                            }
                        }
                        let id_i = task_i.sym.idx as i32;
                        let id_j = task_j.sym.idx as i32;
                        let hit_other = ctx
                            .placed_text_grid
                            .has_overlap(rect_i_new.expanded(txt_clr_uu * 0.8), |it| {
                                it.owner_idx != id_i && it.owner_idx != id_j
                            })
                            || ctx
                                .placed_text_grid
                                .has_overlap(rect_j_new.expanded(txt_clr_uu * 0.8), |it| {
                                    it.owner_idx != id_i && it.owner_idx != id_j
                                })
                            || ctx
                                .fixed_text_grid
                                .has_overlap(rect_i_new.expanded(txt_clr_uu * 0.8), |_| true)
                            || ctx
                                .fixed_text_grid
                                .has_overlap(rect_j_new.expanded(txt_clr_uu * 0.8), |_| true);
                        if hit_other {
                            continue;
                        }
                        ctx.placed_text_grid.set_alive(rec_i.grid_id, false);
                        ctx.placed_text_grid.set_alive(rec_j.grid_id, false);
                        ctx.links[rec_i.link_id].alive = false;
                        ctx.links[rec_j.link_id].alive = false;

                        let new_i_cross = ctx.check_crossing(
                            task_i.sym.idx,
                            task_i.body.cx(),
                            task_i.body.cy(),
                            rec_j.cand.cx,
                            rec_j.cand.cy,
                        );
                        let new_j_cross = ctx.check_crossing(
                            task_j.sym.idx,
                            task_j.body.cx(),
                            task_j.body.cy(),
                            rec_i.cand.cx,
                            rec_i.cand.cy,
                        );
                        let still_cross_each_other = segments_cross(
                            task_i.body.cx(),
                            task_i.body.cy(),
                            rec_j.cand.cx,
                            rec_j.cand.cy,
                            task_j.body.cx(),
                            task_j.body.cy(),
                            rec_i.cand.cx,
                            rec_i.cand.cy,
                        );

                        if !still_cross_each_other && !(new_i_cross && new_j_cross) {
                            let new_i_grid = ctx.placed_text_grid.insert(rect_i_new, id_i, 0);
                            let new_j_grid = ctx.placed_text_grid.insert(rect_j_new, id_j, 0);
                            let new_i_link = ctx.links.len();
                            ctx.links.push(LinkSeg {
                                sym_idx: task_i.sym.idx,
                                ax: task_i.body.cx(),
                                ay: task_i.body.cy(),
                                bx: rec_j.cand.cx,
                                by: rec_j.cand.cy,
                                alive: true,
                            });
                            let new_j_link = ctx.links.len();
                            ctx.links.push(LinkSeg {
                                sym_idx: task_j.sym.idx,
                                ax: task_j.body.cx(),
                                ay: task_j.body.cy(),
                                bx: rec_i.cand.cx,
                                by: rec_i.cand.cy,
                                alive: true,
                            });
                            placed_by_task[ti] = Some(PlacedRecord {
                                cand: Candidate {
                                    cx: rec_j.cand.cx,
                                    cy: rec_j.cand.cy,
                                    rot: rec_j.cand.rot,
                                    rect: rect_i_new,
                                    anchor: anc_i_new,
                                    inside_body: false,
                                    dir: rec_j.cand.dir,
                                    base_cost: rec_i.cand.base_cost,
                                    comb_exempt: false,
                                },
                                grid_id: new_i_grid,
                                link_id: new_i_link,
                                silk_soft_hit: rec_i.silk_soft_hit,
                                has_crossing: new_i_cross,
                                has_ambiguity: ctx.check_ambiguity(
                                    rect_i_new,
                                    task_i.sym.idx,
                                    task_i.body,
                                    tol_uu,
                                ),
                            });
                            placed_by_task[tj] = Some(PlacedRecord {
                                cand: Candidate {
                                    cx: rec_i.cand.cx,
                                    cy: rec_i.cand.cy,
                                    rot: rec_i.cand.rot,
                                    rect: rect_j_new,
                                    anchor: anc_j_new,
                                    inside_body: false,
                                    dir: rec_i.cand.dir,
                                    base_cost: rec_j.cand.base_cost,
                                    comb_exempt: false,
                                },
                                grid_id: new_j_grid,
                                link_id: new_j_link,
                                silk_soft_hit: rec_j.silk_soft_hit,
                                has_crossing: new_j_cross,
                                has_ambiguity: ctx.check_ambiguity(
                                    rect_j_new,
                                    task_j.sym.idx,
                                    task_j.body,
                                    tol_uu,
                                ),
                            });
                            stats.ripup_swaps += 1;
                            swapped_any = true;
                            break;
                        } else {
                            ctx.placed_text_grid.set_alive(rec_i.grid_id, true);
                            ctx.placed_text_grid.set_alive(rec_j.grid_id, true);
                            ctx.links[rec_i.link_id].alive = true;
                            ctx.links[rec_j.link_id].alive = true;
                        }
                    }
                }
                if !swapped_any {
                    break;
                }
            }

            // Pass 3B: Single-Item Crossing-Reduction Relocation
            for ti in 0..active.len() {
                let Some(rec) = placed_by_task[ti].clone() else {
                    continue;
                };
                if rec.cand.inside_body {
                    continue;
                }
                let task = &active[ti];
                if !ctx.check_crossing(
                    task.sym.idx,
                    task.body.cx(),
                    task.body.cy(),
                    rec.cand.cx,
                    rec.cand.cy,
                ) {
                    continue;
                }
                let grp_anchor = task
                    .array_hint
                    .and_then(|h| group_anchors.get(&h.group_id).copied());
                let same_grp = task
                    .array_hint
                    .and_then(|h| group_owner_sets.get(&h.group_id));
                ctx.placed_text_grid.set_alive(rec.grid_id, false);
                ctx.links[rec.link_id].alive = false;

                let mut best_alt: Option<(f64, Candidate, bool, bool)> = None;
                for &relaxed in &[false, true] {
                    for cand in task.candidates.iter().take(72) {
                        if let Some((cost, silk_soft, cross, ambig)) = evaluate_candidate(
                            cand,
                            task.sym.idx,
                            task.sym.pin_count,
                            task.body,
                            &ctx,
                            clr_uu,
                            txt_clr_uu,
                            tol_uu,
                            uu_per_mil,
                            options,
                            &raw.outlines,
                            &raw.cutouts,
                            None,
                            relaxed,
                            grp_anchor,
                            same_grp,
                        ) {
                            if !cross && best_alt.map_or(true, |(bc, _, _, _)| cost < bc) {
                                best_alt = Some((cost, *cand, silk_soft, ambig));
                            }
                        }
                    }
                    if best_alt.is_some() {
                        break;
                    }
                }
                if let Some((_, new_cand, silk_soft, ambig)) = best_alt {
                    let new_grid = ctx
                        .placed_text_grid
                        .insert(new_cand.rect, task.sym.idx as i32, 0);
                    let new_link = ctx.links.len();
                    ctx.links.push(LinkSeg {
                        sym_idx: task.sym.idx,
                        ax: task.body.cx(),
                        ay: task.body.cy(),
                        bx: new_cand.cx,
                        by: new_cand.cy,
                        alive: !new_cand.inside_body,
                    });
                    placed_by_task[ti] = Some(PlacedRecord {
                        cand: new_cand,
                        grid_id: new_grid,
                        link_id: new_link,
                        silk_soft_hit: silk_soft,
                        has_crossing: false,
                        has_ambiguity: ambig,
                    });
                    stats.ripup_swaps += 1;
                } else {
                    ctx.placed_text_grid.set_alive(rec.grid_id, true);
                    ctx.links[rec.link_id].alive = true;
                }
            }
        }

        // Pass 3C: Post-Placement Array Axis Alignment Snap (EDA365 / FanySkill Align Text polish!)
        // Snaps placed members of each 1D array sharing the same side & rotation onto a single clean line
        // whenever every snapped label stays 100% obstacle-, silk-, overlap-, crossing-, and ambiguity-free!
        if options.align_neighbor_rows && !is_assy {
            let max_snap_uu = 8.0 * uu_per_mil;
            for (&gid, members) in &sorted_group_tasks {
                if members.len() < 2 {
                    continue;
                }
                // Group placed members by (dir, ortho_rot)
                let mut mode_counts: HashMap<(u8, i32), Vec<usize>> = HashMap::new();
                for &ti in members {
                    if let Some(ref rec) = placed_by_task[ti] {
                        if !rec.cand.inside_body && rec.cand.dir <= 3 {
                            mode_counts
                                .entry((rec.cand.dir, normalize_ortho_angle(rec.cand.rot)))
                                .or_default()
                                .push(ti);
                        }
                    }
                }
                let Some((&(dir, _), cohort)) =
                    mode_counts.iter().max_by_key(|(_, v)| v.len())
                else {
                    continue;
                };
                if cohort.len() < 2 {
                    continue;
                }
                let same_grp = group_owner_sets.get(&gid);
                // Align to outermost clean edge facing the components (Left -> min rx, Right -> max lx, Top -> max ly, Bottom -> min ry)
                let target_edge: f64 = match dir {
                    2 => cohort
                        .iter()
                        .filter_map(|&ti| placed_by_task[ti].as_ref().map(|r| r.cand.rect.rx))
                        .fold(f64::INFINITY, f64::min),
                    3 => cohort
                        .iter()
                        .filter_map(|&ti| placed_by_task[ti].as_ref().map(|r| r.cand.rect.lx))
                        .fold(f64::NEG_INFINITY, f64::max),
                    0 => cohort
                        .iter()
                        .filter_map(|&ti| placed_by_task[ti].as_ref().map(|r| r.cand.rect.ly))
                        .fold(f64::NEG_INFINITY, f64::max),
                    _ => cohort
                        .iter()
                        .filter_map(|&ti| placed_by_task[ti].as_ref().map(|r| r.cand.rect.ry))
                        .fold(f64::INFINITY, f64::min),
                };

                for &ti in cohort {
                    let Some(rec) = placed_by_task[ti].clone() else {
                        continue;
                    };
                    let task = &active[ti];
                    let half_w = rec.cand.rect.width() * 0.5;
                    let half_h = rec.cand.rect.height() * 0.5;
                    let (new_cx, new_cy) = match dir {
                        2 => (target_edge - half_w, rec.cand.cy),
                        3 => (target_edge + half_w, rec.cand.cy),
                        0 => (rec.cand.cx, target_edge + half_h),
                        _ => (rec.cand.cx, target_edge - half_h),
                    };
                    let shift = ((new_cx - rec.cand.cx).powi(2) + (new_cy - rec.cand.cy).powi(2)).sqrt();
                    if shift < 0.25 * uu_per_mil || shift > max_snap_uu {
                        continue;
                    }
                    let (new_rect, new_anc) =
                        ink_center_to_rect_and_anchor(new_cx, new_cy, rec.cand.rot, task.metrics);
                    let snap_cand = Candidate {
                        cx: new_cx,
                        cy: new_cy,
                        rot: rec.cand.rot,
                        rect: new_rect,
                        anchor: new_anc,
                        inside_body: false,
                        dir,
                        base_cost: rec.cand.base_cost,
                        comb_exempt: rec.cand.comb_exempt,
                    };
                    ctx.placed_text_grid.set_alive(rec.grid_id, false);
                    ctx.links[rec.link_id].alive = false;
                    if let Some((_, silk_soft, cross, ambig)) = evaluate_candidate(
                        &snap_cand,
                        task.sym.idx,
                        task.sym.pin_count,
                        task.body,
                        &ctx,
                        clr_uu,
                        txt_clr_uu,
                        tol_uu,
                        uu_per_mil,
                        options,
                        &raw.outlines,
                        &raw.cutouts,
                        None,
                        false,
                        None,
                        same_grp,
                    ) {
                        if !cross && !ambig {
                            let ng = ctx
                                .placed_text_grid
                                .insert(snap_cand.rect, task.sym.idx as i32, 0);
                            let nl = ctx.links.len();
                            ctx.links.push(LinkSeg {
                                sym_idx: task.sym.idx,
                                ax: task.body.cx(),
                                ay: task.body.cy(),
                                bx: snap_cand.cx,
                                by: snap_cand.cy,
                                alive: true,
                            });
                            placed_by_task[ti] = Some(PlacedRecord {
                                cand: snap_cand,
                                grid_id: ng,
                                link_id: nl,
                                silk_soft_hit: silk_soft,
                                has_crossing: false,
                                has_ambiguity: false,
                            });
                            continue;
                        }
                    }
                    ctx.placed_text_grid.set_alive(rec.grid_id, true);
                    ctx.links[rec.link_id].alive = true;
                }
            }
        }

        let vert_angle = if *side == TargetSide::Bottom {
            if options.bottom_vertical_angle == 90 { 90.0 } else { 270.0 }
        } else {
            90.0
        };

        // Pass 3.9: Collision-Checked Center Fallback (ONLY when user explicitly enables `fallback_to_center`!)
        // Every accepted fallback_center is strictly verified against `placed_text_grid` AND `fixed_text_grid`
        // and immediately registered in `placed_text_grid`, guaranteeing 0 clean-vs-fb and 0 fb-vs-fb overlaps!
        let mut fallback_center_by_task: Vec<Option<(f64, Rect, (f64, f64), usize)>> =
            vec![None; active.len()];
        if options.fallback_to_center {
            let fb_clr = (txt_clr_uu * 0.45).max(1.5 * uu_per_mil);
            let mut fb_order: Vec<usize> = (0..active.len())
                .filter(|&ti| placed_by_task[ti].is_none())
                .collect();
            // Larger component bodies claim their own interior before tiny adjacent 0201s
            fb_order.sort_by(|&a, &b| {
                let area_a = active[a].body.width() * active[a].body.height();
                let area_b = active[b].body.width() * active[b].body.height();
                area_b
                    .partial_cmp(&area_a)
                    .unwrap_or(std::cmp::Ordering::Equal)
            });
            for ti in fb_order {
                let task = &active[ti];
                let prim_rot =
                    if options.rotate_by_aspect && task.body.height() > task.body.width() * 1.08 {
                        vert_angle
                    } else {
                        0.0
                    };
                let sec_rot = if prim_rot == 0.0 { vert_angle } else { 0.0 };
                for &rot in &[prim_rot, sec_rot] {
                    let (rect, anchor) = ink_center_to_rect_and_anchor(
                        task.body.cx(),
                        task.body.cy(),
                        rot,
                        task.metrics,
                    );
                    let q = rect.expanded(fb_clr);
                    if !ctx.placed_text_grid.has_overlap(q, |_| true)
                        && !ctx.fixed_text_grid.has_overlap(q, |_| true)
                    {
                        let gid = ctx
                            .placed_text_grid
                            .insert(rect, task.sym.idx as i32, 1);
                        fallback_center_by_task[ti] = Some((rot, rect, anchor, gid));
                        break;
                    }
                }
            }
        }

        let omit_unplaced = options.omit_unplaced_silk
            && !is_assy
            && !options.angle_only_mode
            && options.preferred_position != "center";

        // Pass 4: Zero-Overlap Guard Against Kept Unplaced Old Labels (skipped when `omit_unplaced` removes them!)
        // Strictly respects local proximity <= max_search_dist_mil (NEVER flings silkscreen 150-400 mil away!).
        let mut deconflicted_tasks: HashSet<usize> = HashSet::new();
        let mut locked_old_unplaced: HashSet<usize> = HashSet::new();
        if !omit_unplaced {
        let guard_clr = (txt_clr_uu * 0.45).max(1.5 * uu_per_mil);

        // Stage 4A.1: Lock unplaced items whose existing board position is ALREADY completely clean
        // Sort by ascending distance to own body first so tight, neat old labels lock before stale overlapping ones!
        let mut unp_lock_order: Vec<usize> = (0..active.len())
            .filter(|&ui| {
                placed_by_task[ui].is_none()
                    && fallback_center_by_task[ui].is_none()
                    && active[ui].existing.is_some()
            })
            .collect();
        unp_lock_order.sort_by(|&a, &b| {
            let da = active[a].old_ink.edge_dist(active[a].body);
            let db = active[b].old_ink.edge_dist(active[b].body);
            da.partial_cmp(&db).unwrap_or(std::cmp::Ordering::Equal)
        });
        for ui in unp_lock_order {
            let old_r = active[ui].old_ink;
            let q = old_r.expanded(guard_clr);
            if !ctx.placed_text_grid.has_overlap(q, |_| true)
                && !ctx.fixed_text_grid.has_overlap(q, |_| true)
            {
                ctx.fixed_text_grid
                    .insert(old_r, active[ui].sym.idx as i32, 2);
                locked_old_unplaced.insert(ui);
            }
        }

        // Stage 4A.2: Protect near (`<= 25 mil`) unplaced old labels by relocating colliding `placed_clean` neighbors
        for ui in 0..active.len() {
            if placed_by_task[ui].is_some()
                || fallback_center_by_task[ui].is_some()
                || locked_old_unplaced.contains(&ui)
                || active[ui].existing.is_none()
            {
                continue;
            }
            let old_r = active[ui].old_ink;
            if old_r.edge_dist(active[ui].body) > 25.0 * uu_per_mil {
                continue;
            }
            let q = old_r.expanded(guard_clr);
            if ctx.fixed_text_grid.has_overlap(q, |_| true) {
                continue;
            }
            let blockers = ctx.placed_text_grid.collect_overlaps(q, 3, |_| true);
            if blockers.is_empty() || blockers.len() > 2 {
                continue;
            }
            let mut blocker_tasks: Vec<(usize, PlacedRecord)> = Vec::with_capacity(blockers.len());
            let mut valid = true;
            for &bid in &blockers {
                let b_sym = ctx.placed_text_grid.items[bid].owner_idx;
                let Some(&tb_idx) = sym_to_task.get(&b_sym) else {
                    valid = false;
                    break;
                };
                if blocker_tasks.iter().any(|(idx, _)| *idx == tb_idx) {
                    continue;
                }
                let Some(rec_b) = placed_by_task[tb_idx].clone() else {
                    valid = false;
                    break;
                };
                blocker_tasks.push((tb_idx, rec_b));
            }
            if !valid || blocker_tasks.is_empty() {
                continue;
            }

            let temp_fixed_id = ctx
                .fixed_text_grid
                .insert(old_r, active[ui].sym.idx as i32, 2);
            for (_, rec_b) in &blocker_tasks {
                ctx.placed_text_grid.set_alive(rec_b.grid_id, false);
                ctx.links[rec_b.link_id].alive = false;
            }

            let mut moved: Vec<(
                usize,
                Candidate,
                usize,
                usize,
                bool,
                bool,
                bool,
                Option<(usize, TextMetrics, Vec<Candidate>)>,
            )> = Vec::with_capacity(blocker_tasks.len());
            let mut all_ok = true;

            for &(tb_idx, _) in &blocker_tasks {
                let grp_anchor = active[tb_idx]
                    .array_hint
                    .and_then(|h| group_anchors.get(&h.group_id).copied());
                let same_grp = active[tb_idx]
                    .array_hint
                    .and_then(|h| group_owner_sets.get(&h.group_id));
                let mut best_alt: Option<(f64, Candidate, bool, bool, bool)> = None;
                let mut shrunk_alt: Option<(usize, TextMetrics, Vec<Candidate>)> = None;

                for &relaxed in &[false, true] {
                    for cand in &active[tb_idx].candidates {
                        if let Some((cost, silk_soft, cross, ambig)) = evaluate_candidate(
                            cand,
                            active[tb_idx].sym.idx,
                            active[tb_idx].sym.pin_count,
                            active[tb_idx].body,
                            &ctx,
                            clr_uu,
                            txt_clr_uu,
                            tol_uu,
                            uu_per_mil,
                            options,
                            &raw.outlines,
                            &raw.cutouts,
                            None,
                            relaxed,
                            grp_anchor,
                            same_grp,
                        ) {
                            if !cross && best_alt.map_or(true, |(bc, _, _, _, _)| cost < bc) {
                                best_alt = Some((cost, *cand, silk_soft, cross, ambig));
                            }
                        }
                    }
                    if best_alt.is_some() {
                        break;
                    }
                }
                if best_alt.is_none() && auto_matched_ids.is_some() {
                    if let Some(cur_t) = active[tb_idx].active_tier_idx {
                        let floor_t = active[tb_idx].min_tier_idx.min(cur_t);
                        for try_t in (floor_t..cur_t).rev() {
                            let dims = auto_font_tier_dims(try_t);
                            let m_try = compute_text_metrics(
                                &active[tb_idx].sym.refdes,
                                0,
                                &tb_map,
                                Some(dims),
                                uu_per_mil,
                            );
                            let cands_try = generate_candidates(
                                active[tb_idx].sym,
                                m_try,
                                options,
                                *side,
                                uu_per_mil,
                                active[tb_idx].array_hint,
                                active[tb_idx].old_center,
                            );
                            for &relaxed in &[false, true] {
                                for cand in &cands_try {
                                    if let Some((cost, silk_soft, cross, ambig)) =
                                        evaluate_candidate(
                                            cand,
                                            active[tb_idx].sym.idx,
                                            active[tb_idx].sym.pin_count,
                                            active[tb_idx].body,
                                            &ctx,
                                            clr_uu,
                                            txt_clr_uu,
                                            tol_uu,
                                            uu_per_mil,
                                            options,
                                            &raw.outlines,
                                            &raw.cutouts,
                                            None,
                                            relaxed,
                                            grp_anchor,
                                            same_grp,
                                        )
                                    {
                                        if !cross
                                            && best_alt.map_or(true, |(bc, _, _, _, _)| cost < bc)
                                        {
                                            best_alt = Some((cost, *cand, silk_soft, cross, ambig));
                                        }
                                    }
                                }
                                if best_alt.is_some() {
                                    break;
                                }
                            }
                            if best_alt.is_some() {
                                shrunk_alt = Some((try_t, m_try, cands_try));
                                break;
                            }
                        }
                    }
                }

                if let Some((_, new_cand, silk_soft, cross, ambig)) = best_alt {
                    let ng = ctx
                        .placed_text_grid
                        .insert(new_cand.rect, active[tb_idx].sym.idx as i32, 0);
                    let nl = ctx.links.len();
                    ctx.links.push(LinkSeg {
                        sym_idx: active[tb_idx].sym.idx,
                        ax: active[tb_idx].body.cx(),
                        ay: active[tb_idx].body.cy(),
                        bx: new_cand.cx,
                        by: new_cand.cy,
                        alive: !new_cand.inside_body,
                    });
                    moved.push((tb_idx, new_cand, ng, nl, silk_soft, cross, ambig, shrunk_alt));
                } else {
                    all_ok = false;
                    break;
                }
            }

            if all_ok {
                for (tb_idx, new_cand, ng, nl, silk_soft, cross, ambig, shrunk) in moved {
                    if let (Some(matched_ids), Some((new_t, new_m, new_cands))) =
                        (auto_matched_ids, shrunk)
                    {
                        let dims = auto_font_tier_dims(new_t);
                        active[tb_idx].active_tier_idx = Some(new_t);
                        active[tb_idx].tb_id = matched_ids[new_t].unwrap_or(0);
                        active[tb_idx].font_tier = AUTO_FONT_TIERS[new_t].key.to_string();
                        active[tb_idx].font_size_label = format_font_dims_label(dims.0, dims.1);
                        active[tb_idx].metrics = new_m;
                        active[tb_idx].candidates = new_cands;
                    }
                    placed_by_task[tb_idx] = Some(PlacedRecord {
                        cand: new_cand,
                        grid_id: ng,
                        link_id: nl,
                        silk_soft_hit: silk_soft,
                        has_crossing: cross,
                        has_ambiguity: ambig,
                    });
                }
                locked_old_unplaced.insert(ui);
            } else {
                for (_, _, ng, nl, _, _, _, _) in moved {
                    ctx.placed_text_grid.set_alive(ng, false);
                    ctx.links[nl].alive = false;
                }
                ctx.fixed_text_grid.set_alive(temp_fixed_id, false);
                for (_, rec_b) in &blocker_tasks {
                    ctx.placed_text_grid.set_alive(rec_b.grid_id, true);
                    ctx.links[rec_b.link_id].alive = !rec_b.cand.inside_body;
                }
            }
        }

        // Stage 4B: Local Open-Space Pocket Rescue (`deconflicted_pocket`) for Still-Colliding Unplaced Items
        // Strictly bounded to local proximity <= min(max_search_dist_mil, 50 mil) — NEVER flings labels across the board!
        if !is_assy && options.preferred_position != "center" {
            let local_cap_mil = options.max_search_dist_mil.clamp(15.0, 50.0);
            let mut colliding_unp: Vec<usize> = (0..active.len())
                .filter(|&ui| {
                    placed_by_task[ui].is_none()
                        && fallback_center_by_task[ui].is_none()
                        && !locked_old_unplaced.contains(&ui)
                        && active[ui].existing.is_some()
                })
                .collect();
            colliding_unp.sort_by(|&a, &b| {
                let da = active[a].old_ink.edge_dist(active[a].body);
                let db = active[b].old_ink.edge_dist(active[b].body);
                da.partial_cmp(&db).unwrap_or(std::cmp::Ordering::Equal)
            });

            for ui in colliding_unp {
                let task = &active[ui];
                let pocket = find_clean_spillover_pocket(
                    task.sym.idx,
                    task.body,
                    task.metrics,
                    vert_angle,
                    local_cap_mil,
                    false,
                    &ctx,
                    clr_uu,
                    txt_clr_uu,
                    uu_per_mil,
                    options,
                    &raw.outlines,
                    &raw.cutouts,
                )
                .or_else(|| {
                    find_clean_spillover_pocket(
                        task.sym.idx,
                        task.body,
                        task.metrics,
                        vert_angle,
                        local_cap_mil,
                        true,
                        &ctx,
                        clr_uu,
                        txt_clr_uu,
                        uu_per_mil,
                        options,
                        &raw.outlines,
                        &raw.cutouts,
                    )
                });
                if let Some((_, cand, silk_soft, has_cross)) = pocket {
                    let grid_id = ctx
                        .placed_text_grid
                        .insert(cand.rect, task.sym.idx as i32, 0);
                    let link_id = ctx.links.len();
                    ctx.links.push(LinkSeg {
                        sym_idx: task.sym.idx,
                        ax: task.body.cx(),
                        ay: task.body.cy(),
                        bx: cand.cx,
                        by: cand.cy,
                        alive: true,
                    });
                    placed_by_task[ui] = Some(PlacedRecord {
                        cand,
                        grid_id,
                        link_id,
                        silk_soft_hit: silk_soft,
                        has_crossing: has_cross,
                        has_ambiguity: false,
                    });
                    deconflicted_tasks.insert(ui);
                }
            }
        }

        // Stage 4C: Fixed-Point Zero-Overlap Safety Net!
        // Locks every remaining unplaced `old_ink` into `fixed_text_grid` and relocates (or cleanly reverts to `unplaced`)
        // any applied label whose stroke box would touch an unmovable `old_ink` — guaranteeing 0 applied-vs-unplaced overlaps!
        let stroke_guard = (0.5 * uu_per_mil).max(1e-3);
        for _iter in 0..12 {
            let mut unplaced_old_rects: Vec<(usize, Rect)> = Vec::new();
            for ui in 0..active.len() {
                if placed_by_task[ui].is_none()
                    && fallback_center_by_task[ui].is_none()
                    && active[ui].existing.is_some()
                {
                    let old_r = active[ui].old_ink;
                    if locked_old_unplaced.insert(ui) {
                        ctx.fixed_text_grid
                            .insert(old_r, active[ui].sym.idx as i32, 2);
                    }
                    unplaced_old_rects.push((ui, old_r));
                }
            }
            if unplaced_old_rects.is_empty() {
                break;
            }

            let mut changed = false;
            for ti in 0..active.len() {
                if let Some(rec) = placed_by_task[ti].clone() {
                    let q = rec.cand.rect.expanded(stroke_guard);
                    let hits_unplaced = unplaced_old_rects.iter().any(|&(_, u_r)| q.overlaps(u_r));
                    if !hits_unplaced {
                        continue;
                    }
                    changed = true;
                    ctx.placed_text_grid.set_alive(rec.grid_id, false);
                    ctx.links[rec.link_id].alive = false;

                    let grp_anchor = active[ti]
                        .array_hint
                        .and_then(|h| group_anchors.get(&h.group_id).copied());
                    let same_grp = active[ti]
                        .array_hint
                        .and_then(|h| group_owner_sets.get(&h.group_id));
                    let mut best_alt: Option<(f64, Candidate, bool, bool, bool)> = None;
                    for &relaxed in &[false, true] {
                        for cand in &active[ti].candidates {
                            if let Some((cost, silk_soft, cross, ambig)) = evaluate_candidate(
                                cand,
                                active[ti].sym.idx,
                                active[ti].sym.pin_count,
                                active[ti].body,
                                &ctx,
                                clr_uu,
                                txt_clr_uu,
                                tol_uu,
                                uu_per_mil,
                                options,
                                &raw.outlines,
                                &raw.cutouts,
                                None,
                                relaxed,
                                grp_anchor,
                                same_grp,
                            ) {
                                if !cross && best_alt.map_or(true, |(bc, _, _, _, _)| cost < bc) {
                                    best_alt = Some((cost, *cand, silk_soft, cross, ambig));
                                }
                            }
                        }
                        if best_alt.is_some() {
                            break;
                        }
                    }
                    let mut shrunk_4c: Option<(usize, TextMetrics, Vec<Candidate>)> = None;
                    if best_alt.is_none() && auto_matched_ids.is_some() {
                        if let Some(cur_t) = active[ti].active_tier_idx {
                            let floor_t = global_auto_min_idx.min(cur_t);
                            for try_t in (floor_t..cur_t).rev() {
                                let dims = auto_font_tier_dims(try_t);
                                let m_try = compute_text_metrics(
                                    &active[ti].sym.refdes,
                                    0,
                                    &tb_map,
                                    Some(dims),
                                    uu_per_mil,
                                );
                                let cands_try = generate_candidates(
                                    active[ti].sym,
                                    m_try,
                                    options,
                                    *side,
                                    uu_per_mil,
                                    active[ti].array_hint,
                                    active[ti].old_center,
                                );
                                for &relaxed in &[false, true] {
                                    for cand in &cands_try {
                                        if let Some((cost, silk_soft, cross, ambig)) =
                                            evaluate_candidate(
                                                cand,
                                                active[ti].sym.idx,
                                                active[ti].sym.pin_count,
                                                active[ti].body,
                                                &ctx,
                                                clr_uu,
                                                txt_clr_uu,
                                                tol_uu,
                                                uu_per_mil,
                                                options,
                                                &raw.outlines,
                                                &raw.cutouts,
                                                None,
                                                relaxed,
                                                grp_anchor,
                                                same_grp,
                                            )
                                        {
                                            if !cross
                                                && best_alt
                                                    .map_or(true, |(bc, _, _, _, _)| cost < bc)
                                            {
                                                best_alt =
                                                    Some((cost, *cand, silk_soft, cross, ambig));
                                            }
                                        }
                                    }
                                    if best_alt.is_some() {
                                        break;
                                    }
                                }
                                if best_alt.is_some() {
                                    shrunk_4c = Some((try_t, m_try, cands_try));
                                    break;
                                }
                            }
                        }
                    }
                    if best_alt.is_none() && !is_assy && options.preferred_position != "center" {
                        let local_cap_mil = options.max_search_dist_mil.clamp(15.0, 50.0);
                        let p = find_clean_spillover_pocket(
                            active[ti].sym.idx,
                            active[ti].body,
                            active[ti].metrics,
                            vert_angle,
                            local_cap_mil,
                            false,
                            &ctx,
                            clr_uu,
                            txt_clr_uu,
                            uu_per_mil,
                            options,
                            &raw.outlines,
                            &raw.cutouts,
                        );
                        if let Some((cost, cand, silk_soft, has_cross)) = p {
                            best_alt = Some((cost, cand, silk_soft, has_cross, false));
                        }
                    }
                    if let Some((_, new_cand, silk_soft, cross, ambig)) = best_alt {
                        if let (Some(matched_ids), Some((new_t, new_m, new_cands))) =
                            (auto_matched_ids, shrunk_4c)
                        {
                            let dims = auto_font_tier_dims(new_t);
                            active[ti].active_tier_idx = Some(new_t);
                            active[ti].tb_id = matched_ids[new_t].unwrap_or(0);
                            active[ti].font_tier = AUTO_FONT_TIERS[new_t].key.to_string();
                            active[ti].font_size_label = format_font_dims_label(dims.0, dims.1);
                            active[ti].metrics = new_m;
                            active[ti].candidates = new_cands;
                        }
                        let ng = ctx
                            .placed_text_grid
                            .insert(new_cand.rect, active[ti].sym.idx as i32, 0);
                        let nl = ctx.links.len();
                        ctx.links.push(LinkSeg {
                            sym_idx: active[ti].sym.idx,
                            ax: active[ti].body.cx(),
                            ay: active[ti].body.cy(),
                            bx: new_cand.cx,
                            by: new_cand.cy,
                            alive: !new_cand.inside_body,
                        });
                        placed_by_task[ti] = Some(PlacedRecord {
                            cand: new_cand,
                            grid_id: ng,
                            link_id: nl,
                            silk_soft_hit: silk_soft,
                            has_crossing: cross,
                            has_ambiguity: ambig,
                        });
                    } else {
                        // Cannot move without stepping on unmovable unplaced old text -> revert cleanly to unplaced!
                        placed_by_task[ti] = None;
                        deconflicted_tasks.remove(&ti);
                    }
                } else if let Some((_, fb_rect, _, fb_gid)) = fallback_center_by_task[ti] {
                    let q = fb_rect.expanded(stroke_guard);
                    if unplaced_old_rects.iter().any(|&(_, u_r)| q.overlaps(u_r)) {
                        ctx.placed_text_grid.set_alive(fb_gid, false);
                        fallback_center_by_task[ti] = None;
                        changed = true;
                    }
                }
            }
            if !changed {
                break;
            }
        }
        } // end if !omit_unplaced

        // Recompute final accurate crossing flags after all swaps & deconflictions
        for ti in 0..active.len() {
            if let Some(ref mut rec) = placed_by_task[ti] {
                if !rec.cand.inside_body && options.prevent_crossing {
                    let task = &active[ti];
                    rec.has_crossing = ctx.check_crossing(
                        task.sym.idx,
                        task.body.cx(),
                        task.body.cy(),
                        rec.cand.cx,
                        rec.cand.cy,
                    );
                }
            }
        }

        // Emit results for every active task on this side
        for (ti, task) in active.iter().enumerate() {
            let sym = task.sym;
            let existing = task.existing;
            let old_x = existing.map_or(sym.x, |t| t.x);
            let old_y = existing.map_or(sym.y, |t| t.y);
            let old_rot = existing.map_or(0.0, |t| t.rotation);
            let old_tb = existing.map_or(task.tb_id, |t| t.text_block);

            if let Some(ref rec) = placed_by_task[ti] {
                let (status, reason) = if rec.cand.inside_body {
                    stats.placed_inside += 1;
                    ("placed_inside", "clean_inside_body")
                } else {
                    stats.placed_clean += 1;
                    (
                        "placed_clean",
                        if deconflicted_tasks.contains(&ti) {
                            "deconflicted_pocket"
                        } else if rec.silk_soft_hit {
                            "clean_touch_own_silk"
                        } else {
                            "clean_outside"
                        },
                    )
                };
                if existing.is_none() {
                    stats.restored_missing += 1;
                }
                if rec.has_crossing {
                    stats.crossing_count += 1;
                }
                if rec.has_ambiguity {
                    stats.ambiguity_count += 1;
                }
                let dist_mil = (rec.cand.rect.edge_dist(task.body) / uu_per_mil * 10.0).round() / 10.0;
                let moved_mil = (((rec.cand.cx - task.old_ink.cx()).powi(2)
                    + (rec.cand.cy - task.old_ink.cy()).powi(2))
                .sqrt()
                    / uu_per_mil
                    * 10.0)
                    .round()
                    / 10.0;

                    let exceeds_inside = if rec.cand.inside_body {
                        let fit_box = assembly_outline_box(sym, uu_per_mil);
                        let ov = rect_exceeds_outline(rec.cand.rect, fit_box, 1.0, uu_per_mil);
                        if ov {
                            stats.body_overflow_count += 1;
                        }
                        ov
                    } else {
                        false
                    };
                    all_items.push(AutoRefDesItemResult {
                    refdes: sym.refdes.clone(),
                    sym_name: sym.sym_name.clone(),
                    side: side_str.to_string(),
                    target_layer: layer_name.to_string(),
                    status: status.to_string(),
                    reason: reason.to_string(),
                    will_apply: true,
                    created_missing: existing.is_none(),
                    old_x,
                    old_y,
                    old_rotation: old_rot,
                    old_text_block: old_tb,
                    old_ink_box: task.old_ink.to_arr(),
                    new_x: rec.cand.anchor.0,
                    new_y: rec.cand.anchor.1,
                    new_rotation: rec.cand.rot,
                    new_mirrored: mirrored,
                    new_justify: "CENTER".to_string(),
                    new_text_block: task.tb_id,
                    new_font_tier: task.font_tier.clone(),
                    new_font_size_label: task.font_size_label.clone(),
                    new_ink_box: rec.cand.rect.to_arr(),
                    body_box: task.raw_body.to_arr(),
                    body_center_x: task.body.cx(),
                    body_center_y: task.body.cy(),
                    distance_mil: dist_mil,
                    moved_mil,
                    has_crossing: rec.has_crossing,
                    has_ambiguity: rec.has_ambiguity,
                    exceeds_body: exceeds_inside,
                });
            } else if let Some((rot, rect, anchor, _)) = fallback_center_by_task[ti] {
                stats.fallback_center += 1;
                if existing.is_none() {
                    stats.restored_missing += 1;
                }
                let moved_mil = (((rect.cx() - task.old_ink.cx()).powi(2)
                    + (rect.cy() - task.old_ink.cy()).powi(2))
                .sqrt()
                    / uu_per_mil
                    * 10.0)
                    .round()
                    / 10.0;
                all_items.push(AutoRefDesItemResult {
                    refdes: sym.refdes.clone(),
                    sym_name: sym.sym_name.clone(),
                    side: side_str.to_string(),
                    target_layer: layer_name.to_string(),
                    status: "fallback_center".to_string(),
                    reason: "center_fallback".to_string(),
                    will_apply: true,
                    created_missing: existing.is_none(),
                    old_x,
                    old_y,
                    old_rotation: old_rot,
                    old_text_block: old_tb,
                    old_ink_box: task.old_ink.to_arr(),
                    new_x: anchor.0,
                    new_y: anchor.1,
                    new_rotation: rot,
                    new_mirrored: mirrored,
                    new_justify: "CENTER".to_string(),
                    new_text_block: task.tb_id,
                    new_font_tier: task.font_tier.clone(),
                    new_font_size_label: task.font_size_label.clone(),
                    new_ink_box: rect.to_arr(),
                    body_box: task.raw_body.to_arr(),
                    body_center_x: task.body.cx(),
                    body_center_y: task.body.cy(),
                    distance_mil: 0.0,
                    moved_mil,
                    has_crossing: false,
                    has_ambiguity: false,
                    exceeds_body: false,
                });
            } else if omit_unplaced {
                stats.omitted_silk += 1;
                all_items.push(AutoRefDesItemResult {
                    refdes: sym.refdes.clone(),
                    sym_name: sym.sym_name.clone(),
                    side: side_str.to_string(),
                    target_layer: layer_name.to_string(),
                    status: "omitted_silk".to_string(),
                    reason: "dense_omitted_keep_assy".to_string(),
                    will_apply: existing.is_some(),
                    created_missing: false,
                    old_x,
                    old_y,
                    old_rotation: old_rot,
                    old_text_block: old_tb,
                    old_ink_box: task.old_ink.to_arr(),
                    new_x: task.body.cx(),
                    new_y: task.body.cy(),
                    new_rotation: old_rot,
                    new_mirrored: mirrored,
                    new_justify: existing.map_or_else(|| "CENTER".to_string(), |t| t.justify.clone()),
                    new_text_block: old_tb,
                    new_font_tier: String::new(),
                    new_font_size_label: String::new(),
                    new_ink_box: task.body.to_arr(),
                    body_box: task.raw_body.to_arr(),
                    body_center_x: task.body.cx(),
                    body_center_y: task.body.cy(),
                    distance_mil: 0.0,
                    moved_mil: 0.0,
                    has_crossing: false,
                    has_ambiguity: false,
                    exceeds_body: false,
                });
            } else {
                stats.unplaced += 1;
                all_items.push(AutoRefDesItemResult {
                    refdes: sym.refdes.clone(),
                    sym_name: sym.sym_name.clone(),
                    side: side_str.to_string(),
                    target_layer: layer_name.to_string(),
                    status: "unplaced".to_string(),
                    reason: "no_free_space".to_string(),
                    will_apply: false,
                    created_missing: false,
                    old_x,
                    old_y,
                    old_rotation: old_rot,
                    old_text_block: old_tb,
                    old_ink_box: task.old_ink.to_arr(),
                    new_x: old_x,
                    new_y: old_y,
                    new_rotation: old_rot,
                    new_mirrored: mirrored,
                    new_justify: existing.map_or_else(|| "CENTER".to_string(), |t| t.justify.clone()),
                    new_text_block: old_tb,
                    new_font_tier: task.font_tier.clone(),
                    new_font_size_label: task.font_size_label.clone(),
                    new_ink_box: task.old_ink.to_arr(),
                    body_box: task.raw_body.to_arr(),
                    body_center_x: task.body.cx(),
                    body_center_y: task.body.cy(),
                    distance_mil: (task.old_ink.edge_dist(task.body) / uu_per_mil * 10.0).round() / 10.0,
                    moved_mil: 0.0,
                    has_crossing: false,
                    has_ambiguity: false,
                    exceeds_body: false,
                });
            }
        }
    }

    // Sort result items naturally by RefDes for clear UI browsing
    all_items.sort_by(|a, b| natural_cmp(&a.refdes, &b.refdes));

    let attempted = stats.placed_clean
        + stats.placed_inside
        + stats.fallback_center
        + stats.angle_fixed
        + stats.omitted_silk
        + stats.unplaced;
    let clean_total = (stats.placed_clean + stats.placed_inside + stats.angle_fixed)
        .saturating_sub(stats.body_overflow_count);
    stats.clean_rate_pct = if attempted > 0 {
        ((clean_total as f64 / attempted as f64) * 1000.0).round() / 10.0
    } else {
        100.0
    };
    stats.solve_ms = t0.elapsed().as_millis() as u64;

    let preview = build_preview_scene(raw);

    let top_symbol_count = raw.symbols.iter().filter(|s| s.side == "TOP").count();
    let bottom_symbol_count = raw.symbols.iter().filter(|s| s.side == "BOTTOM").count();
    let obstacle_count = raw.obstacles.top.pin_masks.len()
        + raw.obstacles.bottom.pin_masks.len()
        + raw.obstacles.top.via_masks.len()
        + raw.obstacles.bottom.via_masks.len()
        + raw.obstacles.top.sm_shapes.len()
        + raw.obstacles.bottom.sm_shapes.len()
        + raw.obstacles.top.silk_lines.len()
        + raw.obstacles.bottom.silk_lines.len()
        + raw.obstacles.drills.len();

    let context = AutoRefDesContext {
        design_name: raw.design.design_name.clone(),
        design_path: raw.design.design_path.clone(),
        units: raw.design.units.clone(),
        accuracy: raw.design.accuracy,
        uu_per_mil,
        uu_per_mm,
        symbol_count: raw.symbols.len(),
        top_symbol_count,
        bottom_symbol_count,
        obstacle_count,
        has_undo,
        has_saved_view,
        link_side: link_side.to_string(),
        text_blocks,
        recommended_text_block_id: recommended_tb,
    };

    AutoRefDesSolveResult {
        context,
        stats,
        items: all_items,
        preview,
    }
}

fn make_skipped_item(
    sym: &RawSymbol,
    layer_name: &str,
    status: &str,
    reason: &str,
    existing: Option<&RawRefText>,
    old_ink: Rect,
    body: Rect,
) -> AutoRefDesItemResult {
    AutoRefDesItemResult {
        refdes: sym.refdes.clone(),
        sym_name: sym.sym_name.clone(),
        side: sym.side.clone(),
        target_layer: layer_name.to_string(),
        status: status.to_string(),
        reason: reason.to_string(),
        will_apply: false,
        created_missing: false,
        old_x: existing.map_or(sym.x, |t| t.x),
        old_y: existing.map_or(sym.y, |t| t.y),
        old_rotation: existing.map_or(0.0, |t| t.rotation),
        old_text_block: existing.map_or(1, |t| t.text_block),
        old_ink_box: old_ink.to_arr(),
        new_x: existing.map_or(sym.x, |t| t.x),
        new_y: existing.map_or(sym.y, |t| t.y),
        new_rotation: existing.map_or(0.0, |t| t.rotation),
        new_mirrored: sym.side == "BOTTOM",
        new_justify: existing.map_or_else(|| "CENTER".to_string(), |t| t.justify.clone()),
        new_text_block: existing.map_or(1, |t| t.text_block),
        new_font_tier: String::new(),
        new_font_size_label: String::new(),
        new_ink_box: old_ink.to_arr(),
        body_box: body.to_arr(),
        body_center_x: body.cx(),
        body_center_y: body.cy(),
        distance_mil: 0.0,
        moved_mil: 0.0,
        has_crossing: false,
        has_ambiguity: false,
        exceeds_body: false,
    }
}

fn build_preview_scene(raw: &RawBoardSnapshot) -> AutoRefDesPreviewScene {
    let mut bbox: Option<Rect> = None;
    for poly in &raw.outlines {
        for pt in poly {
            let r = Rect {
                lx: pt[0],
                ly: pt[1],
                rx: pt[0],
                ry: pt[1],
            };
            bbox = Some(bbox.map_or(r, |b| b.union(r)));
        }
    }
    for sym in &raw.symbols {
        let r = Rect::from_arr(sym.body_box);
        bbox = Some(bbox.map_or(r, |b| b.union(r)));
    }
    let board_bbox = bbox
        .or_else(|| raw.design.extents.map(Rect::from_arr))
        .unwrap_or(Rect {
            lx: 0.0,
            ly: 0.0,
            rx: 1000.0,
            ry: 1000.0,
        })
        .to_arr();

    let top_bodies: Vec<[f64; 4]> = raw
        .symbols
        .iter()
        .filter(|s| s.side == "TOP")
        .map(|s| s.body_box)
        .collect();
    let bottom_bodies: Vec<[f64; 4]> = raw
        .symbols
        .iter()
        .filter(|s| s.side == "BOTTOM")
        .map(|s| s.body_box)
        .collect();
    let top_pads: Vec<[f64; 4]> = raw
        .obstacles
        .top
        .pin_masks
        .iter()
        .map(|p| [p[0], p[1], p[2], p[3]])
        .collect();
    let bottom_pads: Vec<[f64; 4]> = raw
        .obstacles
        .bottom
        .pin_masks
        .iter()
        .map(|p| [p[0], p[1], p[2], p[3]])
        .collect();
    let top_vias: Vec<[f64; 4]> = raw
        .obstacles
        .top
        .via_masks
        .iter()
        .map(|v| [v[0], v[1], v[2], v[3]])
        .collect();
    let bottom_vias: Vec<[f64; 4]> = raw
        .obstacles
        .bottom
        .via_masks
        .iter()
        .map(|v| [v[0], v[1], v[2], v[3]])
        .collect();

    AutoRefDesPreviewScene {
        board_bbox,
        outlines: raw.outlines.clone(),
        cutouts: raw.cutouts.clone(),
        top_bodies,
        bottom_bodies,
        top_pads,
        bottom_pads,
        top_vias,
        bottom_vias,
    }
}

fn split_natural(s: &str) -> (&str, u64) {
    let idx = s
        .find(|c: char| c.is_ascii_digit())
        .unwrap_or(s.len());
    let num = s[idx..].parse::<u64>().unwrap_or(0);
    (&s[..idx], num)
}

fn natural_cmp(a: &str, b: &str) -> std::cmp::Ordering {
    let (pa, na) = split_natural(a);
    let (pb, nb) = split_natural(b);
    pa.cmp(pb).then_with(|| na.cmp(&nb)).then_with(|| a.cmp(b))
}

fn parse_ar_json(
    res: &crate::models::BridgeCommandResult,
    code: &str,
    default_msg: &str,
) -> CommandResult<Value> {
    parse_skill_json_ok(
        res,
        "AUTO_REFDES_INVALID_RESPONSE",
        "Allegro returned an invalid JSON payload for Auto RefDes.",
        code,
        default_msg,
    )
}

// =============================================================================
// Bridge Orchestration Entrypoints
// =============================================================================

fn make_temp_file(prefix: &str, ext: &str) -> PathBuf {
    let ts = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis())
        .unwrap_or(0);
    let pid = std::process::id();
    ascii_temp_dir().join(format!("{prefix}_{pid}_{ts}.{ext}"))
}

fn path_to_skill_slash(path: &PathBuf) -> String {
    path.to_string_lossy().replace('\\', "/")
}

pub fn scan_and_solve(
    app: &AppHandle,
    options: AutoRefDesOptions,
) -> CommandResult<AutoRefDesSolveResult> {
    let out_path = make_temp_file("bf_autorefdes_board", "json");
    let out_skill = path_to_skill_slash(&out_path);
    let t0 = Instant::now();

    let raw_res = bridge::execute_allegro_command(
        app,
        "boomflow_AutoRefDes_ExportBoard",
        vec![Value::String(out_skill), Value::String("all".to_string())],
        Some(SKILL_TOOL_NAME),
        false,
        60_000,
    );

    let parsed_meta = match raw_res {
        Ok(res) => parse_ar_json(&res, "AUTO_REFDES_EXPORT_FAILED", "Failed to export Allegro board geometry."),
        Err(err) => {
            let _ = fs::remove_file(&out_path);
            return Err(err);
        }
    }?;
    let export_ms = t0.elapsed().as_millis() as u64;
    let has_undo = parsed_meta
        .get("hasUndo")
        .and_then(Value::as_bool)
        .unwrap_or(false);
    let has_saved_view = parsed_meta
        .get("hasSavedView")
        .and_then(Value::as_bool)
        .unwrap_or(false);

    let raw_bytes = fs::read(&out_path);
    let _ = fs::remove_file(&out_path);
    let raw_bytes = raw_bytes.map_err(|err| {
        CommandError::new(
            "AUTO_REFDES_READ_SNAPSHOT_FAILED",
            "Failed to read exported Allegro board snapshot.",
            format!("{}: {}", out_path.display(), err),
        )
    })?;

    let snapshot: RawBoardSnapshot = parse_allegro_json_bytes(&raw_bytes).map_err(|err| {
        CommandError::new(
            "AUTO_REFDES_PARSE_SNAPSHOT_FAILED",
            "Failed to parse exported Allegro board geometry.",
            err.to_string(),
        )
    })?;

    let state = app.state::<AutoRefDesState>();
    let link_side = state
        .snapshot
        .lock()
        .ok()
        .and_then(|g| g.as_ref().map(|c| c.link_side.clone()))
        .unwrap_or_else(|| "OFF".to_string());

    let solved = solve_snapshot(
        &snapshot,
        &options,
        export_ms,
        has_undo,
        has_saved_view,
        &link_side,
    );

    if let Ok(mut guard) = state.snapshot.lock() {
        *guard = Some(CachedSnapshot {
            raw: snapshot,
            export_ms,
            has_undo,
            has_saved_view,
            link_side,
        });
    }
    if let Ok(mut guard) = state.last_plan.lock() {
        *guard = Some(LastSolvedPlan {
            options_json: serde_json::to_string(&options).unwrap_or_default(),
            result: solved.clone(),
        });
    }

    Ok(solved)
}

/// Instant local re-solve using the cached board snapshot (zero Allegro IPC latency!).
pub fn solve_cached(
    app: &AppHandle,
    options: AutoRefDesOptions,
) -> CommandResult<AutoRefDesSolveResult> {
    let state = app.state::<AutoRefDesState>();
    let solved = {
        let guard = state.snapshot.lock().map_err(|_| {
            CommandError::new(
                "AUTO_REFDES_LOCK_ERROR",
                "Failed to acquire Auto RefDes state lock.",
                "",
            )
        })?;
        let Some(cached) = guard.as_ref() else {
            drop(guard);
            return scan_and_solve(app, options);
        };
        solve_snapshot(
            &cached.raw,
            &options,
            cached.export_ms,
            cached.has_undo,
            cached.has_saved_view,
            &cached.link_side,
        )
    };

    if let Ok(mut guard) = state.last_plan.lock() {
        *guard = Some(LastSolvedPlan {
            options_json: serde_json::to_string(&options).unwrap_or_default(),
            result: solved.clone(),
        });
    }

    Ok(solved)
}

pub fn pick_symbols(app: &AppHandle) -> CommandResult<AutoRefDesPickResult> {
    let res = bridge::execute_allegro_command(
        app,
        "boomflow_AutoRefDes_PickSymbols",
        vec![],
        Some(SKILL_TOOL_NAME),
        false,
        180_000,
    )?;
    let v = parse_ar_json(&res, "AUTO_REFDES_PICK_FAILED", "Failed to pick symbols in Allegro.")?;
    let refdes_list: Vec<String> = v
        .get("refdesList")
        .and_then(Value::as_array)
        .map(|arr| {
            arr.iter()
                .filter_map(|x| x.as_str().map(String::from))
                .collect()
        })
        .unwrap_or_default();
    Ok(AutoRefDesPickResult {
        count: refdes_list.len(),
        refdes_list,
    })
}

fn execute_plan_lines(
    app: &AppHandle,
    lines: &[String],
    t0: Instant,
) -> CommandResult<AutoRefDesApplyResult> {
    ensure_overlay_scope_registered(app);
    let plan_path = make_temp_file("bf_autorefdes_plan", "txt");
    let plan_bytes = encode_allegro_text(&lines.join("\n"));
    fs::write(&plan_path, plan_bytes).map_err(|err| {
        CommandError::new(
            "AUTO_REFDES_PLAN_WRITE_FAILED",
            "Failed to write RefDes placement plan file.",
            format!("{}: {}", plan_path.display(), err),
        )
    })?;

    let plan_skill = path_to_skill_slash(&plan_path);
    let raw_res = bridge::execute_allegro_command(
        app,
        "boomflow_AutoRefDes_ApplyPlan",
        vec![Value::String(plan_skill)],
        Some(SKILL_TOOL_NAME),
        false,
        120_000,
    );
    let _ = fs::remove_file(&plan_path);

    let v = parse_ar_json(
        &raw_res?,
        "AUTO_REFDES_APPLY_FAILED",
        "Failed to apply RefDes placement plan.",
    )?;
    let can_undo = v.get("canUndo").and_then(Value::as_bool).unwrap_or(false);
    let has_saved_view = v
        .get("hasSavedView")
        .and_then(Value::as_bool)
        .unwrap_or(false);

    if let Ok(mut guard) = app.state::<AutoRefDesState>().snapshot.lock() {
        if let Some(cached) = guard.as_mut() {
            cached.has_undo = can_undo;
            cached.has_saved_view = has_saved_view;
        }
    }

    Ok(AutoRefDesApplyResult {
        applied_count: v.get("appliedCount").and_then(Value::as_u64).unwrap_or(0) as usize,
        created_count: v.get("createdCount").and_then(Value::as_u64).unwrap_or(0) as usize,
        removed_count: v.get("removedCount").and_then(Value::as_u64).unwrap_or(0) as usize,
        skipped_fixed: v.get("skippedFixed").and_then(Value::as_u64).unwrap_or(0) as usize,
        failed_count: v.get("failedCount").and_then(Value::as_u64).unwrap_or(0) as usize,
        resolved_text_block: v
            .get("resolvedTextBlock")
            .and_then(Value::as_u64)
            .map(|x| x as u32),
        created_text_block: v
            .get("createdTextBlock")
            .and_then(Value::as_bool)
            .unwrap_or(false),
        duration_ms: t0.elapsed().as_millis() as u64,
        can_undo,
        has_saved_view,
    })
}

fn append_auto_tier_ensures(lines: &mut Vec<String>, items: &[AutoRefDesItemResult], only_will_apply: bool) {
    let mut used = [false; AUTO_FONT_TIER_COUNT];
    for item in items {
        if item.status == "omitted_silk" {
            continue;
        }
        if only_will_apply && !item.will_apply {
            continue;
        }
        if !only_will_apply && (item.status.starts_with("skipped_") || item.created_missing) {
            continue;
        }
        if let Some(idx) = auto_font_tier_index(&item.new_font_tier) {
            used[idx] = true;
        }
    }
    for (idx, is_used) in used.iter().enumerate() {
        if *is_used {
            let t = AUTO_FONT_TIERS[idx];
            lines.push(format!(
                "TB_ENSURE|AUTO:{}|{:.4}|{:.4}|{:.4}|{:.4}|{:.4}",
                t.key.to_ascii_uppercase(),
                t.width_mil,
                t.height_mil,
                t.char_space_mil,
                t.photo_width_mil,
                t.line_space_mil
            ));
        }
    }
}

fn take_cached_plan_if_matching(
    app: &AppHandle,
    options: &AutoRefDesOptions,
) -> Option<AutoRefDesSolveResult> {
    let key = serde_json::to_string(options).ok()?;
    let state = app.state::<AutoRefDesState>();
    let guard = state.last_plan.lock().ok()?;
    let plan = guard.as_ref()?;
    if !key.is_empty() && plan.options_json == key {
        Some(plan.result.clone())
    } else {
        None
    }
}

fn clear_cached_plan(app: &AppHandle) {
    if let Ok(mut guard) = app.state::<AutoRefDesState>().last_plan.lock() {
        *guard = None;
    }
}

fn build_apply_plan_lines(
    options: &AutoRefDesOptions,
    solved: &AutoRefDesSolveResult,
) -> Vec<String> {
    let is_assy = options.target_layer.trim().to_ascii_lowercase().starts_with("assy_");
    let font_plan = resolve_effective_font(options, &solved.context.text_blocks, is_assy);
    let mut lines: Vec<String> = Vec::with_capacity(solved.items.len() + 8);

    let tb_override_token: Option<String> = match &font_plan {
        EffectiveFontPlan::KeepOriginal => None,
        EffectiveFontPlan::UseExistingBlock {
            tb_id,
            overwrite_mils,
        } => {
            if let Some((w, h, cs, pw, ls)) = overwrite_mils {
                lines.push(format!("TB|{tb_id}|{w:.4}|{h:.4}|{cs:.4}|{pw:.4}|{ls:.4}"));
            }
            Some(tb_id.to_string())
        }
        EffectiveFontPlan::CustomAutoBlock {
            dims_mils: (w, h, cs, pw, ls),
            ..
        } => {
            lines.push(format!(
                "TB_ENSURE|AUTO|{w:.4}|{h:.4}|{cs:.4}|{pw:.4}|{ls:.4}"
            ));
            Some("AUTO".to_string())
        }
        EffectiveFontPlan::AutoAdaptive { .. } => None,
    };
    // Ensure any auto-selected / Assembly outline-shrunk tiers exist in Allegro
    append_auto_tier_ensures(&mut lines, &solved.items, true);

    let allow_fixed = if options.skip_fixed { "0" } else { "1" };
    for item in &solved.items {
        if !item.will_apply {
            continue;
        }
        if item.status == "omitted_silk" {
            lines.push(format!(
                "REMOVE|{}|{}|{}",
                item.refdes, item.target_layer, allow_fixed
            ));
            continue;
        }
        let mir = if item.new_mirrored { "1" } else { "0" };
        let create_miss = if item.created_missing { "1" } else { "0" };
        let tb_str = if !item.new_font_tier.is_empty() {
            format!("AUTO:{}", item.new_font_tier.to_ascii_uppercase())
        } else {
            tb_override_token
                .clone()
                .unwrap_or_else(|| item.new_text_block.to_string())
        };
        lines.push(format!(
            "MOVE|{}|{}|{:.4}|{:.4}|{:.2}|{}|{}|{}|{}|{}",
            item.refdes,
            item.target_layer,
            item.new_x,
            item.new_y,
            item.new_rotation,
            mir,
            item.new_justify,
            tb_str,
            create_miss,
            allow_fixed
        ));
    }
    lines
}

fn build_font_only_plan_lines(
    options: &AutoRefDesOptions,
    solved: &AutoRefDesSolveResult,
) -> CommandResult<Vec<String>> {
    let is_assy = options.target_layer.trim().to_ascii_lowercase().starts_with("assy_");
    let font_plan = resolve_effective_font(options, &solved.context.text_blocks, is_assy);

    let mut lines: Vec<String> = Vec::with_capacity(solved.items.len() + 8);
    let fixed_tb_token: Option<String> = match &font_plan {
        EffectiveFontPlan::KeepOriginal => {
            if !(is_assy && options.assy_fit_inside_body) {
                return Err(CommandError::new(
                    "AUTO_REFDES_FONT_MODE_KEEP",
                    "Select Auto Fit, a target TextBlock, or Custom Font Size before applying font changes.",
                    "",
                ));
            }
            None
        }
        EffectiveFontPlan::UseExistingBlock {
            tb_id,
            overwrite_mils,
        } => {
            if let Some((w, h, cs, pw, ls)) = overwrite_mils {
                lines.push(format!("TB|{tb_id}|{w:.4}|{h:.4}|{cs:.4}|{pw:.4}|{ls:.4}"));
            }
            Some(tb_id.to_string())
        }
        EffectiveFontPlan::CustomAutoBlock {
            dims_mils: (w, h, cs, pw, ls),
            ..
        } => {
            lines.push(format!(
                "TB_ENSURE|AUTO|{w:.4}|{h:.4}|{cs:.4}|{pw:.4}|{ls:.4}"
            ));
            Some("AUTO".to_string())
        }
        EffectiveFontPlan::AutoAdaptive { .. } => None,
    };
    append_auto_tier_ensures(&mut lines, &solved.items, false);

    let allow_fixed = if options.skip_fixed { "0" } else { "1" };
    for item in &solved.items {
        if item.status.starts_with("skipped_") || item.created_missing {
            continue;
        }
        let tb_token = if !item.new_font_tier.is_empty() {
            format!("AUTO:{}", item.new_font_tier.to_ascii_uppercase())
        } else if let Some(ref fixed) = fixed_tb_token {
            fixed.clone()
        } else if matches!(font_plan, EffectiveFontPlan::KeepOriginal) {
            // In Keep + Assembly outline-fit mode, skip items that already fit cleanly
            continue;
        } else {
            item.new_text_block.to_string()
        };
        lines.push(format!(
            "FONT|{}|{}|{}|{}",
            item.refdes, item.target_layer, tb_token, allow_fixed
        ));
    }
    Ok(lines)
}

/// One-click end-to-end placement:
/// - If `use_cached_preview` is true and a matching preview is already cached, applies it directly (0 re-scan, 0 re-solve).
/// - Otherwise runs a single fresh Scan + Solve + Atomic Apply with ZERO redundant post-apply re-solve.
pub fn run_place(
    app: &AppHandle,
    payload: AutoRefDesRunPayload,
) -> CommandResult<AutoRefDesRunResult> {
    let t0 = Instant::now();
    let mut solved = if payload.use_cached_preview {
        if let Some(cached_plan) = take_cached_plan_if_matching(app, &payload.options) {
            cached_plan
        } else {
            scan_and_solve(app, payload.options.clone())?
        }
    } else {
        scan_and_solve(app, payload.options.clone())?
    };

    let lines = build_apply_plan_lines(&payload.options, &solved);
    let apply = execute_plan_lines(app, &lines, t0)?;
    clear_cached_plan(app);
    solved.context.has_undo = apply.can_undo;
    solved.context.has_saved_view = apply.has_saved_view;
    Ok(AutoRefDesRunResult {
        solve: solved,
        apply,
    })
}

/// One-click in-place font size update (auto-scans fresh if no matching preview is cached; zero redundant post-solve).
pub fn run_font_only(
    app: &AppHandle,
    payload: AutoRefDesRunPayload,
) -> CommandResult<AutoRefDesRunResult> {
    let t0 = Instant::now();
    let mut solved = if payload.use_cached_preview {
        if let Some(cached_plan) = take_cached_plan_if_matching(app, &payload.options) {
            cached_plan
        } else {
            scan_and_solve(app, payload.options.clone())?
        }
    } else {
        scan_and_solve(app, payload.options.clone())?
    };

    let lines = build_font_only_plan_lines(&payload.options, &solved)?;
    let apply = execute_plan_lines(app, &lines, t0)?;
    clear_cached_plan(app);
    solved.context.has_undo = apply.can_undo;
    solved.context.has_saved_view = apply.has_saved_view;
    Ok(AutoRefDesRunResult {
        solve: solved,
        apply,
    })
}

pub fn apply_plan(
    app: &AppHandle,
    options: AutoRefDesOptions,
) -> CommandResult<AutoRefDesApplyResult> {
    let t0 = Instant::now();
    let solved = if let Some(cached_plan) = take_cached_plan_if_matching(app, &options) {
        cached_plan
    } else {
        solve_cached(app, options.clone())?
    };
    let lines = build_apply_plan_lines(&options, &solved);
    let res = execute_plan_lines(app, &lines, t0)?;
    clear_cached_plan(app);
    Ok(res)
}

/// Apply font / TextBlock changes in-place without relocating RefDes positions.
pub fn apply_font_only(
    app: &AppHandle,
    options: AutoRefDesOptions,
) -> CommandResult<AutoRefDesApplyResult> {
    let t0 = Instant::now();
    let solved = if let Some(cached_plan) = take_cached_plan_if_matching(app, &options) {
        cached_plan
    } else {
        solve_cached(app, options.clone())?
    };
    let lines = build_font_only_plan_lines(&options, &solved)?;
    let res = execute_plan_lines(app, &lines, t0)?;
    clear_cached_plan(app);
    Ok(res)
}

pub fn upsert_text_block(
    app: &AppHandle,
    payload: AutoRefDesUpsertTextBlockPayload,
) -> CommandResult<AutoRefDesUpsertTextBlockResult> {
    let tb_id = payload.id.unwrap_or(0);
    let w = payload.width_mil.clamp(1.0, 200.0);
    let h = payload.height_mil.clamp(1.5, 300.0);
    let pw = payload.photo_width_mil.clamp(0.0, 50.0);
    let cs = payload.char_space_mil.clamp(0.0, 100.0);
    let ls = if payload.line_space_mil > 0.0 {
        payload.line_space_mil.clamp(2.0, 400.0)
    } else {
        (h * 1.25).round().max(h + 1.0)
    };

    let res = bridge::execute_allegro_command(
        app,
        "boomflow_AutoRefDes_UpsertTextBlock",
        vec![
            Value::from(tb_id),
            Value::from(w),
            Value::from(h),
            Value::from(cs),
            Value::from(pw),
            Value::from(ls),
        ],
        Some(SKILL_TOOL_NAME),
        false,
        30_000,
    )?;
    let v = parse_ar_json(
        &res,
        "AUTO_REFDES_UPSERT_TB_FAILED",
        "Failed to save TextBlock in Allegro.",
    )?;
    Ok(AutoRefDesUpsertTextBlockResult {
        id: v.get("id").and_then(Value::as_u64).unwrap_or(tb_id as u64) as u32,
        created: v.get("created").and_then(Value::as_bool).unwrap_or(false),
    })
}

pub fn compact_text_blocks(app: &AppHandle) -> CommandResult<AutoRefDesCompactTextBlocksResult> {
    let res = bridge::execute_allegro_command(
        app,
        "boomflow_AutoRefDes_CompactTextBlocks",
        vec![],
        Some(SKILL_TOOL_NAME),
        false,
        30_000,
    )?;
    let v = parse_ar_json(
        &res,
        "AUTO_REFDES_COMPACT_TB_FAILED",
        "Failed to compact unused TextBlocks in Allegro.",
    )?;
    Ok(AutoRefDesCompactTextBlocksResult {
        removed_count: v.get("removedCount").and_then(Value::as_u64).unwrap_or(0) as usize,
    })
}

pub fn undo_last(app: &AppHandle) -> CommandResult<AutoRefDesUndoResult> {
    let res = bridge::execute_allegro_command(
        app,
        "boomflow_AutoRefDes_UndoLast",
        vec![],
        Some(SKILL_TOOL_NAME),
        false,
        60_000,
    )?;
    let v = parse_ar_json(&res, "AUTO_REFDES_UNDO_FAILED", "Failed to undo last Auto RefDes placement.")?;
    let can_undo = v.get("canUndo").and_then(Value::as_bool).unwrap_or(false);
    if let Ok(mut guard) = app.state::<AutoRefDesState>().snapshot.lock() {
        if let Some(cached) = guard.as_mut() {
            cached.has_undo = can_undo;
        }
    }
    Ok(AutoRefDesUndoResult {
        restored_count: v.get("restoredCount").and_then(Value::as_u64).unwrap_or(0) as usize,
        deleted_created_count: v
            .get("deletedCreatedCount")
            .and_then(Value::as_u64)
            .unwrap_or(0) as usize,
        can_undo,
    })
}

pub fn focus_refdes(
    app: &AppHandle,
    payload: AutoRefDesFocusPayload,
) -> CommandResult<AutoRefDesFocusResult> {
    ensure_overlay_scope_registered(app);
    let target_layer = if payload.target_layer.trim().is_empty() {
        "SILK".to_string()
    } else {
        payload.target_layer
    };
    let res = bridge::execute_allegro_command(
        app,
        "boomflow_AutoRefDes_Focus",
        vec![
            Value::String(payload.refdes),
            Value::String(payload.side),
            Value::from(payload.x),
            Value::from(payload.y),
            Value::Bool(payload.auto_switch_layer),
            Value::String(target_layer),
        ],
        Some(SKILL_TOOL_NAME),
        false,
        15_000,
    )?;
    let v = parse_ar_json(&res, "AUTO_REFDES_FOCUS_FAILED", "Failed to focus RefDes in Allegro.")?;
    let has_saved_view = v
        .get("hasSavedView")
        .and_then(Value::as_bool)
        .unwrap_or(false);
    if let Ok(mut guard) = app.state::<AutoRefDesState>().snapshot.lock() {
        if let Some(cached) = guard.as_mut() {
            cached.has_saved_view = has_saved_view;
        }
    }
    Ok(AutoRefDesFocusResult {
        found: v.get("found").and_then(Value::as_bool).unwrap_or(false),
        has_saved_view,
    })
}

pub fn toggle_links(
    app: &AppHandle,
    payload: AutoRefDesLinksPayload,
) -> CommandResult<AutoRefDesLinksResult> {
    ensure_overlay_scope_registered(app);
    let res = bridge::execute_allegro_command(
        app,
        "boomflow_AutoRefDes_ToggleLinks",
        vec![Value::String(payload.side)],
        Some(SKILL_TOOL_NAME),
        false,
        30_000,
    )?;
    let v = parse_ar_json(&res, "AUTO_REFDES_LINKS_FAILED", "Failed to toggle RefDes guide links.")?;
    let side = v
        .get("side")
        .and_then(Value::as_str)
        .unwrap_or("OFF")
        .to_string();
    if let Ok(mut guard) = app.state::<AutoRefDesState>().snapshot.lock() {
        if let Some(cached) = guard.as_mut() {
            cached.link_side = side.clone();
        }
    }
    Ok(AutoRefDesLinksResult {
        side,
        link_count: v.get("linkCount").and_then(Value::as_u64).unwrap_or(0) as usize,
    })
}

pub fn sync_layer_view(
    app: &AppHandle,
    payload: AutoRefDesSyncViewPayload,
) -> CommandResult<AutoRefDesSyncViewResult> {
    ensure_overlay_scope_registered(app);
    let target = payload.target_layer.trim().to_ascii_lowercase();
    let res = bridge::execute_allegro_command(
        app,
        "boomflow_AutoRefDes_SyncLayerView",
        vec![Value::String(target.clone())],
        Some(SKILL_TOOL_NAME),
        false,
        15_000,
    )?;
    let v = parse_ar_json(
        &res,
        "AUTO_REFDES_SYNC_VIEW_FAILED",
        "Failed to sync Allegro layer visibility.",
    )?;
    let resolved_target = v
        .get("targetLayer")
        .and_then(Value::as_str)
        .unwrap_or(&target)
        .to_string();
    let has_saved_view = v
        .get("hasSavedView")
        .and_then(Value::as_bool)
        .unwrap_or(true);
    if let Ok(mut guard) = app.state::<AutoRefDesState>().snapshot.lock() {
        if let Some(cached) = guard.as_mut() {
            cached.has_saved_view = has_saved_view;
        }
    }
    Ok(AutoRefDesSyncViewResult {
        target_layer: resolved_target,
        has_saved_view,
    })
}

pub fn clear_overlay(
    app: &AppHandle,
    payload: AutoRefDesClearOverlayPayload,
) -> CommandResult<AutoRefDesClearOverlayResult> {
    let res = bridge::execute_allegro_command(
        app,
        "boomflow_AutoRefDes_ClearOverlay",
        vec![Value::Bool(payload.restore_view)],
        Some(SKILL_TOOL_NAME),
        false,
        15_000,
    )?;
    let v = parse_ar_json(&res, "AUTO_REFDES_CLEAR_OVERLAY_FAILED", "Failed to clear Auto RefDes overlay.")?;
    let has_saved_view = v
        .get("hasSavedView")
        .and_then(Value::as_bool)
        .unwrap_or(false);
    if let Ok(mut guard) = app.state::<AutoRefDesState>().snapshot.lock() {
        if let Some(cached) = guard.as_mut() {
            cached.link_side = "OFF".to_string();
            cached.has_saved_view = has_saved_view;
        }
    }
    Ok(AutoRefDesClearOverlayResult {
        removed_links: v.get("removedLinks").and_then(Value::as_u64).unwrap_or(0) as usize,
        restored_view: v
            .get("restoredView")
            .and_then(Value::as_bool)
            .unwrap_or(false),
        has_saved_view,
    })
}

// =============================================================================
// DianLuJL-Style Native Allegro RefDes Entrypoints
// =============================================================================

pub fn dljl_change_layer(
    app: &AppHandle,
    payload: AutoRefDesDljlChangeLayerPayload,
) -> CommandResult<AutoRefDesDljlLayerInfo> {
    ensure_overlay_scope_registered(app);
    let layer_sel = if payload.layer_sel.trim().is_empty() {
        "Ref_Silk_Top".to_string()
    } else {
        payload.layer_sel.trim().to_string()
    };
    let res = bridge::execute_allegro_command(
        app,
        "boomflow_AutoRefDes_DljlChangeLayer",
        vec![Value::String(layer_sel.clone())],
        Some(SKILL_TOOL_NAME),
        false,
        30_000,
    )?;
    let v = parse_ar_json(
        &res,
        "AUTO_REFDES_DLJL_CHANGE_LAYER_FAILED",
        "Failed to switch Allegro RefDes layer.",
    )?;
    let text_blocks: Vec<AutoRefDesTextBlockInfo> = v
        .get("textBlocks")
        .cloned()
        .and_then(|arr| serde_json::from_value(arr).ok())
        .unwrap_or_default();
    Ok(AutoRefDesDljlLayerInfo {
        design_name: v
            .get("designName")
            .and_then(Value::as_str)
            .unwrap_or("")
            .to_string(),
        layer_sel: v
            .get("layerSel")
            .and_then(Value::as_str)
            .unwrap_or(&layer_sel)
            .to_string(),
        silk_layer: v
            .get("silkLayer")
            .and_then(Value::as_str)
            .unwrap_or("REF DES/SILKSCREEN_TOP")
            .to_string(),
        unit: v
            .get("unit")
            .and_then(Value::as_str)
            .unwrap_or("mils")
            .to_string(),
        default_gap: v.get("defaultGap").and_then(Value::as_f64).unwrap_or(6.0),
        max_text_block: v
            .get("maxTextBlock")
            .and_then(Value::as_u64)
            .unwrap_or(16) as u32,
        recommended_block: v
            .get("recommendedBlock")
            .and_then(Value::as_u64)
            .map(|x| x as u32),
        total_count: v.get("totalCount").and_then(Value::as_u64).unwrap_or(0) as usize,
        has_undo: v.get("hasUndo").and_then(Value::as_bool).unwrap_or(false),
        has_saved_view: v
            .get("hasSavedView")
            .and_then(Value::as_bool)
            .unwrap_or(false),
        text_blocks,
    })
}

pub fn dljl_auto_place(
    app: &AppHandle,
    payload: AutoRefDesDljlAutoPlacePayload,
) -> CommandResult<AutoRefDesDljlAutoPlaceResult> {
    ensure_overlay_scope_registered(app);
    let t0 = Instant::now();
    let layer_sel = if payload.layer_sel.trim().is_empty() {
        "Ref_Silk_Top".to_string()
    } else {
        payload.layer_sel.trim().to_string()
    };
    let is_around = payload.mode.eq_ignore_ascii_case("around");
    let gap_arg = if is_around {
        Value::from(payload.gap.max(0.0))
    } else {
        Value::from(-1.0)
    };
    let tb_arg = match payload.text_block_id {
        Some(id) if id > 0 => Value::from(id),
        _ => Value::Null,
    };

    let res = bridge::execute_allegro_command(
        app,
        "boomflow_AutoRefDes_DljlAutoPlace",
        vec![
            Value::String(layer_sel.clone()),
            tb_arg,
            Value::Bool(payload.ud_sel),
            gap_arg,
        ],
        Some(SKILL_TOOL_NAME),
        false,
        120_000,
    )?;
    let v = parse_ar_json(
        &res,
        "AUTO_REFDES_DLJL_PLACE_FAILED",
        "Failed to run DianLuJL RefDes placement in Allegro.",
    )?;
    let unplaced: Vec<String> = v
        .get("unplaced")
        .and_then(Value::as_array)
        .map(|arr| {
            arr.iter()
                .filter_map(Value::as_str)
                .map(ToString::to_string)
                .collect()
        })
        .unwrap_or_default();
    let total_count = v.get("totalCount").and_then(Value::as_u64).unwrap_or(0) as usize;
    let placed_count = v.get("placedCount").and_then(Value::as_u64).unwrap_or(0) as usize;
    let unplaced_count = v
        .get("unplacedCount")
        .and_then(Value::as_u64)
        .map(|x| x as usize)
        .unwrap_or(unplaced.len());
    Ok(AutoRefDesDljlAutoPlaceResult {
        layer_sel: v
            .get("layerSel")
            .and_then(Value::as_str)
            .unwrap_or(&layer_sel)
            .to_string(),
        silk_layer: v
            .get("silkLayer")
            .and_then(Value::as_str)
            .unwrap_or("REF DES/SILKSCREEN_TOP")
            .to_string(),
        mode: v
            .get("mode")
            .and_then(Value::as_str)
            .unwrap_or(if is_around { "around" } else { "center" })
            .to_string(),
        total_count,
        placed_count,
        unplaced_count,
        skipped_fixed: v.get("skippedFixed").and_then(Value::as_u64).unwrap_or(0) as usize,
        rate: v
            .get("rate")
            .and_then(Value::as_str)
            .map(ToString::to_string)
            .unwrap_or_else(|| format!("{unplaced_count}/{total_count}")),
        unplaced,
        duration_ms: t0.elapsed().as_millis() as u64,
        can_undo: v.get("canUndo").and_then(Value::as_bool).unwrap_or(false),
        has_saved_view: v
            .get("hasSavedView")
            .and_then(Value::as_bool)
            .unwrap_or(false),
    })
}

pub fn dljl_locate_place(
    app: &AppHandle,
    payload: AutoRefDesDljlLocatePayload,
) -> CommandResult<AutoRefDesDljlLocateResult> {
    let refdes = payload.refdes.trim().to_string();
    if refdes.is_empty() {
        return Err(CommandError::new(
            "AUTO_REFDES_EMPTY_REFDES",
            "RefDes cannot be empty.",
            "Select a RefDes entry from the unplaced list before locating it in Allegro.",
        ));
    }
    let res = bridge::execute_allegro_command(
        app,
        "boomflow_AutoRefDes_DljlLocatePlace",
        vec![Value::String(refdes.clone()), Value::String(payload.layer_sel)],
        Some(SKILL_TOOL_NAME),
        false,
        15_000,
    )?;
    let v = parse_ar_json(
        &res,
        "AUTO_REFDES_DLJL_LOCATE_FAILED",
        "Failed to locate RefDes in Allegro.",
    )?;
    Ok(AutoRefDesDljlLocateResult {
        found: v.get("found").and_then(Value::as_bool).unwrap_or(false),
        refdes: v
            .get("refdes")
            .and_then(Value::as_str)
            .unwrap_or(&refdes)
            .to_string(),
    })
}

pub fn dljl_update_unplaced(
    app: &AppHandle,
    payload: AutoRefDesDljlUpdateUnplacedPayload,
) -> CommandResult<AutoRefDesDljlUpdateUnplacedResult> {
    if payload.unplaced.is_empty() {
        return Ok(AutoRefDesDljlUpdateUnplacedResult {
            unplaced: Vec::new(),
            remaining_count: 0,
            removed_count: 0,
        });
    }
    let csv = payload.unplaced.join(",");
    let layer_sel = if payload.layer_sel.trim().is_empty() {
        "Ref_Silk_Top".to_string()
    } else {
        payload.layer_sel.trim().to_string()
    };
    let res = bridge::execute_allegro_command(
        app,
        "boomflow_AutoRefDes_DljlUpdateUnplaced",
        vec![Value::String(csv), Value::String(layer_sel)],
        Some(SKILL_TOOL_NAME),
        false,
        30_000,
    )?;
    let v = parse_ar_json(
        &res,
        "AUTO_REFDES_DLJL_UPDATE_UNPLACED_FAILED",
        "Failed to refresh unplaced RefDes list.",
    )?;
    let unplaced: Vec<String> = v
        .get("unplaced")
        .and_then(Value::as_array)
        .map(|arr| {
            arr.iter()
                .filter_map(Value::as_str)
                .map(ToString::to_string)
                .collect()
        })
        .unwrap_or_default();
    let remaining_count = v
        .get("remainingCount")
        .and_then(Value::as_u64)
        .map(|x| x as usize)
        .unwrap_or(unplaced.len());
    let removed_count = v.get("removedCount").and_then(Value::as_u64).unwrap_or(0) as usize;
    Ok(AutoRefDesDljlUpdateUnplacedResult {
        unplaced,
        remaining_count,
        removed_count,
    })
}

pub fn dljl_open_text_setup(app: &AppHandle) -> CommandResult<()> {
    let res = bridge::execute_allegro_command(
        app,
        "boomflow_AutoRefDes_DljlOpenTextSetup",
        vec![],
        Some(SKILL_TOOL_NAME),
        false,
        15_000,
    )?;
    let _ = parse_ar_json(
        &res,
        "AUTO_REFDES_DLJL_TEXT_SETUP_FAILED",
        "Failed to open Allegro native Text Setup dialog.",
    )?;
    Ok(())
}

pub fn dljl_exit(app: &AppHandle) -> CommandResult<()> {
    let res = bridge::execute_allegro_command(
        app,
        "boomflow_AutoRefDes_DljlExit",
        vec![],
        Some(SKILL_TOOL_NAME),
        false,
        10_000,
    )?;
    let _ = parse_ar_json(
        &res,
        "AUTO_REFDES_DLJL_EXIT_FAILED",
        "Failed to exit interactive RefDes placement mode.",
    )?;
    Ok(())
}

// =============================================================================
// Unit Tests (Geometry Calibration, Spatial Solver & Real Board Benchmark)
// =============================================================================

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn test_ink_center_to_anchor_matches_allegro_172_calibration() {
        // Calibrated directly against live Allegro 17.2 TextBlock 12 (w=38, h=50, cs=13, pw=0)
        // for "U3907" (len=5 => L=242, H=50):
        //   rot=0, CENTER, anchor=(-762.71, 646.8) => ink X=[-883.71, -641.71], ink Y=[646.8, 696.8]
        //   so ink center = (-762.71, 671.8)
        let m = TextMetrics {
            ink_w: 242.0,
            ink_h: 50.0,
            cap_h: 50.0,
        };
        let (rect0, anc0) = ink_center_to_rect_and_anchor(-762.71, 671.8, 0.0, m);
        assert!((anc0.0 - (-762.71)).abs() < 1e-6);
        assert!((anc0.1 - 646.8).abs() < 1e-6);
        assert!((rect0.lx - (-883.71)).abs() < 1e-6);
        assert!((rect0.rx - (-641.71)).abs() < 1e-6);
        assert!((rect0.ly - 646.8).abs() < 1e-6);
        assert!((rect0.ry - 696.8).abs() < 1e-6);

        // rot=90, CENTER, anchor=(-510, -705) => ink X=[-560, -510], ink Y=[-826, -584]
        //   so ink center = (-535, -705)
        let (rect90, anc90) = ink_center_to_rect_and_anchor(-535.0, -705.0, 90.0, m);
        assert!((anc90.0 - (-510.0)).abs() < 1e-6);
        assert!((anc90.1 - (-705.0)).abs() < 1e-6);
        assert!((rect90.lx - (-560.0)).abs() < 1e-6);
        assert!((rect90.rx - (-510.0)).abs() < 1e-6);
        assert!((rect90.ly - (-826.0)).abs() < 1e-6);
        assert!((rect90.ry - (-584.0)).abs() < 1e-6);
    }

    #[test]
    fn test_array_of_passives_placed_cleanly_without_overlap() {
        // 4 horizontal 0402 resistors stacked vertically (like EDA365 000055.png)
        let mut syms = Vec::new();
        let mut top_pins = Vec::new();
        for i in 0..4 {
            let cy = 500.0 - (i as f64) * 45.0;
            let body = [470.0, cy - 12.0, 530.0, cy + 12.0];
            top_pins.push([468.0, cy - 12.0, 488.0, cy + 12.0, 1.0, 0.0, i as f64]);
            top_pins.push([512.0, cy - 12.0, 532.0, cy + 12.0, 1.0, 0.0, i as f64]);
            syms.push(RawSymbol {
                idx: i,
                refdes: format!("R{}", i + 1),
                sym_name: "R0402".to_string(),
                side: "TOP".to_string(),
                x: 500.0,
                y: cy,
                rotation: 0.0,
                is_fixed: false,
                pin_count: 2,
                comp_class: "DISCRETE".to_string(),
                selected: true,
                body_box: body,
                silk_box: body,
                pin_box: [468.0, cy - 12.0, 532.0, cy + 12.0],
                assy_box: None,
                ref_texts: vec![RawRefText {
                    layer: "REF DES/SILKSCREEN_TOP".to_string(),
                    text: format!("R{}", i + 1),
                    x: 500.0,
                    y: cy,
                    rotation: 180.0,
                    mirrored: false,
                    justify: "LEFT".to_string(),
                    text_block: 1,
                    is_fixed: false,
                    bbox: [480.0, cy - 10.0, 520.0, cy + 20.0],
                }],
            });
        }
        let raw = RawBoardSnapshot {
            design: RawDesignInfo {
                design_name: "test_array".to_string(),
                design_path: "test_array.brd".to_string(),
                units: "mils".to_string(),
                accuracy: 2,
                uu_per_mil: 1.0,
                uu_per_mm: 39.37007874,
                extents: Some([0.0, 0.0, 1000.0, 1000.0]),
            },
            outlines: vec![vec![
                [0.0, 0.0],
                [1000.0, 0.0],
                [1000.0, 1000.0],
                [0.0, 1000.0],
            ]],
            cutouts: vec![],
            text_blocks: vec![RawTextBlock {
                id: 1,
                width: 16.0,
                height: 24.0,
                char_space: 4.0,
                photo_width: 4.0,
                line_space: 30.0,
            }],
            symbols: syms,
            obstacles: RawObstacles {
                top: RawSideObstacles {
                    pin_masks: top_pins,
                    ..Default::default()
                },
                bottom: RawSideObstacles::default(),
                drills: vec![],
            },
        };

        let opts = AutoRefDesOptions {
            target_layer: "silk_top".to_string(),
            min_clearance_mil: 5.0,
            text_to_text_clearance_mil: 5.0,
            ..Default::default()
        };
        let res = solve_snapshot(&raw, &opts, 0, false, false, "OFF");
        assert_eq!(res.stats.placed_clean, 4);
        assert_eq!(res.stats.fallback_center, 0);
        assert_eq!(res.stats.crossing_count, 0);
        assert_eq!(res.context.text_blocks[0].refdes_count, 4);
        // Verify zero overlap between placed RefDes rects and zero overlap with pins
        for i in 0..res.items.len() {
            let ri = Rect::from_arr(res.items[i].new_ink_box);
            assert_eq!(res.items[i].new_rotation, 0.0);
            for j in (i + 1)..res.items.len() {
                let rj = Rect::from_arr(res.items[j].new_ink_box);
                assert!(
                    ri.edge_dist(rj) >= 4.9,
                    "overlap between {} and {}",
                    res.items[i].refdes,
                    res.items[j].refdes
                );
            }
        }

        // Custom font mode: smaller 10x15/3.5 mil shrinks ink boxes & marks new_text_block = 0 (auto-create)
        let custom_opts = AutoRefDesOptions {
            target_layer: "silk_top".to_string(),
            font_mode: "custom".to_string(),
            custom_width_mil: 10.0,
            custom_height_mil: 15.0,
            custom_photo_width_mil: 3.5,
            custom_char_space_mil: 3.0,
            custom_line_space_mil: 19.0,
            ..Default::default()
        };
        let custom_res = solve_snapshot(&raw, &custom_opts, 0, false, false, "OFF");
        assert_eq!(custom_res.stats.placed_clean, 4);
        let orig_h = Rect::from_arr(res.items[0].new_ink_box).height();
        let custom_h = Rect::from_arr(custom_res.items[0].new_ink_box).height();
        assert!(custom_h < orig_h - 5.0, "expected custom font height ({custom_h}) < original ({orig_h})");
        assert_eq!(custom_res.items[0].new_text_block, 0);

        // Custom font mode matching existing TB #1 (16x24 / PW 4 / CS 4) reuses TB #1 automatically
        let matched_opts = AutoRefDesOptions {
            target_layer: "silk_top".to_string(),
            font_mode: "custom".to_string(),
            custom_width_mil: 16.0,
            custom_height_mil: 24.0,
            custom_photo_width_mil: 4.0,
            custom_char_space_mil: 4.0,
            custom_line_space_mil: 30.0,
            ..Default::default()
        };
        let matched_res = solve_snapshot(&raw, &matched_opts, 0, false, false, "OFF");
        assert_eq!(matched_res.items[0].new_text_block, 1);
    }

    #[test]
    fn test_segments_cross_detection() {
        assert!(segments_cross(0.0, 0.0, 10.0, 10.0, 0.0, 10.0, 10.0, 0.0));
        assert!(!segments_cross(0.0, 0.0, 10.0, 0.0, 0.0, 5.0, 10.0, 5.0));
    }

    #[test]
    fn test_ignore_pattern_matching() {
        assert!(matches_ignore_pattern("TP1100", "TP|MARK|FID"));
        assert!(matches_ignore_pattern("MARK1", "TP|MARK|FID"));
        assert!(!matches_ignore_pattern("TX1", "TP|MARK|FID"));
        assert!(!matches_ignore_pattern("R100", "TP|MARK|FID"));
    }

    #[test]
    fn test_silk_never_inside_passive_and_auto_font_matches_type_and_assy_centers() {
        // 1) Big 2-pin inductor L2301 (wide empty space between pads) -> Silk MUST stay OUTSIDE body!
        // 2) Big BGA IC U1 (36 pins, 350x350 mil) -> Auto font chooses large/normal!
        // 3) Tiny 0201 cap C1 (24x12 mil) -> Auto font chooses micro!
        let l_body = [200.0, 400.0, 360.0, 520.0];
        let u_body = [520.0, 350.0, 870.0, 700.0];
        let c_body = [120.0, 450.0, 144.0, 462.0];
        let syms = vec![
            RawSymbol {
                idx: 0,
                refdes: "L2301".to_string(),
                sym_name: "IND_4040".to_string(),
                side: "TOP".to_string(),
                x: 280.0,
                y: 460.0,
                rotation: 0.0,
                is_fixed: false,
                pin_count: 2,
                comp_class: "DISCRETE".to_string(),
                selected: true,
                body_box: l_body,
                silk_box: l_body,
                pin_box: l_body,
                assy_box: None,
                ref_texts: vec![
                    RawRefText {
                        layer: "REF DES/SILKSCREEN_TOP".to_string(),
                        text: "L2301".to_string(),
                        x: 280.0,
                        y: 460.0,
                        rotation: 0.0,
                        mirrored: false,
                        justify: "CENTER".to_string(),
                        text_block: 1,
                        is_fixed: false,
                        bbox: [240.0, 445.0, 320.0, 475.0],
                    },
                    RawRefText {
                        layer: "REF DES/ASSEMBLY_TOP".to_string(),
                        text: "L2301".to_string(),
                        x: 280.0,
                        y: 460.0,
                        rotation: 0.0,
                        mirrored: false,
                        justify: "CENTER".to_string(),
                        text_block: 1,
                        is_fixed: false,
                        bbox: [240.0, 445.0, 320.0, 475.0],
                    },
                ],
            },
            RawSymbol {
                idx: 1,
                refdes: "U1".to_string(),
                sym_name: "BGA36".to_string(),
                side: "TOP".to_string(),
                x: 695.0,
                y: 525.0,
                rotation: 0.0,
                is_fixed: false,
                pin_count: 36,
                comp_class: "IC".to_string(),
                selected: true,
                body_box: u_body,
                silk_box: u_body,
                pin_box: u_body,
                assy_box: None,
                ref_texts: vec![
                    RawRefText {
                        layer: "REF DES/SILKSCREEN_TOP".to_string(),
                        text: "U1".to_string(),
                        x: 695.0,
                        y: 525.0,
                        rotation: 0.0,
                        mirrored: false,
                        justify: "CENTER".to_string(),
                        text_block: 1,
                        is_fixed: false,
                        bbox: [670.0, 510.0, 720.0, 540.0],
                    },
                    RawRefText {
                        layer: "REF DES/ASSEMBLY_TOP".to_string(),
                        text: "U1".to_string(),
                        x: 695.0,
                        y: 525.0,
                        rotation: 0.0,
                        mirrored: false,
                        justify: "CENTER".to_string(),
                        text_block: 1,
                        is_fixed: false,
                        bbox: [670.0, 510.0, 720.0, 540.0],
                    },
                ],
            },
            RawSymbol {
                idx: 2,
                refdes: "C1".to_string(),
                sym_name: "C0201".to_string(),
                side: "TOP".to_string(),
                x: 132.0,
                y: 456.0,
                rotation: 0.0,
                is_fixed: false,
                pin_count: 2,
                comp_class: "DISCRETE".to_string(),
                selected: true,
                body_box: c_body,
                silk_box: c_body,
                pin_box: c_body,
                assy_box: None,
                ref_texts: vec![
                    RawRefText {
                        layer: "REF DES/SILKSCREEN_TOP".to_string(),
                        text: "C1".to_string(),
                        x: 132.0,
                        y: 456.0,
                        rotation: 0.0,
                        mirrored: false,
                        justify: "CENTER".to_string(),
                        text_block: 1,
                        is_fixed: false,
                        bbox: [120.0, 448.0, 144.0, 464.0],
                    },
                    RawRefText {
                        layer: "REF DES/ASSEMBLY_TOP".to_string(),
                        text: "C1".to_string(),
                        x: 132.0,
                        y: 456.0,
                        rotation: 0.0,
                        mirrored: false,
                        justify: "CENTER".to_string(),
                        text_block: 1,
                        is_fixed: false,
                        bbox: [120.0, 448.0, 144.0, 464.0],
                    },
                ],
            },
        ];

        let raw = RawBoardSnapshot {
            design: RawDesignInfo {
                design_name: "test_auto_font".to_string(),
                design_path: "test_auto_font.brd".to_string(),
                units: "mils".to_string(),
                accuracy: 2,
                uu_per_mil: 1.0,
                uu_per_mm: 39.37007874,
                extents: Some([0.0, 0.0, 1200.0, 1000.0]),
            },
            outlines: vec![vec![
                [0.0, 0.0],
                [1200.0, 0.0],
                [1200.0, 1000.0],
                [0.0, 1000.0],
            ]],
            cutouts: vec![],
            text_blocks: vec![RawTextBlock {
                id: 1,
                width: 16.0,
                height: 25.0,
                char_space: 4.0,
                photo_width: 4.5,
                line_space: 31.0,
            }],
            symbols: syms,
            obstacles: RawObstacles {
                top: RawSideObstacles {
                    pin_masks: vec![
                        [200.0, 400.0, 230.0, 520.0, 1.0, 0.0, 0.0],
                        [330.0, 400.0, 360.0, 520.0, 1.0, 0.0, 0.0],
                    ],
                    ..Default::default()
                },
                bottom: RawSideObstacles::default(),
                drills: vec![],
            },
        };

        // 1. Silkscreen + Auto font: ZERO inside body, L2301 outside body, U1 > C1 font tier!
        let silk_opts = AutoRefDesOptions {
            target_layer: "silk_top".to_string(),
            font_mode: "auto".to_string(),
            auto_font_min_tier: "micro".to_string(),
            auto_font_max_tier: "large".to_string(),
            ..Default::default()
        };
        let silk_res = solve_snapshot(&raw, &silk_opts, 0, false, false, "OFF");
        assert_eq!(silk_res.stats.placed_inside, 0, "Silkscreen must NOT place inside component bodies");
        assert_eq!(silk_res.stats.placed_clean, 3);
        let l_item = silk_res.items.iter().find(|i| i.refdes == "L2301").unwrap();
        let u_item = silk_res.items.iter().find(|i| i.refdes == "U1").unwrap();
        let c_item = silk_res.items.iter().find(|i| i.refdes == "C1").unwrap();
        assert!(
            !Rect::from_arr(l_item.new_ink_box).overlaps(Rect::from_arr(l_body)),
            "L2301 silkscreen must NOT overlap its own body!"
        );
        assert_eq!(u_item.new_font_tier, "large");
        assert_eq!(c_item.new_font_tier, "micro");

        // 2. Assembly + Auto font: ALL centered inside component body, U1 gets large, C1 gets micro!
        let assy_opts = AutoRefDesOptions {
            target_layer: "assy_top".to_string(),
            font_mode: "auto".to_string(),
            auto_font_min_tier: "micro".to_string(),
            auto_font_max_tier: "large".to_string(),
            ..Default::default()
        };
        let assy_res = solve_snapshot(&raw, &assy_opts, 0, false, false, "OFF");
        assert_eq!(assy_res.stats.placed_inside, 3);
        let assy_u = assy_res.items.iter().find(|i| i.refdes == "U1").unwrap();
        let assy_c = assy_res.items.iter().find(|i| i.refdes == "C1").unwrap();
        assert_eq!(assy_u.new_font_tier, "large");
        assert_eq!(assy_c.new_font_tier, "micro");
    }

    #[test]
    fn test_nearest_parent_hard_invariant_and_territory_protection() {
        // Two side-by-side vertical 0603 caps C1 (left) and C2 (right), plus a boxed-in 0201 R1
        // whose ONLY open exit is on its LEFT, right next to a 4-open-side testpoint TP1!
        // Verifies:
        //  1. C2 NEVER slides over onto the top of C1 (Dave Elder nearest-parent + strict edge-facing!)
        //  2. TP1 yields its top side to 1-exit R1 so BOTH R1 and TP1 place cleanly with 0 ambiguity & 0 crossings!
        let make_sym = |idx: usize, refdes: &str, sym_name: &str, pins: usize, bb: [f64; 4], pb: [f64; 4]| RawSymbol {
            idx,
            refdes: refdes.to_string(),
            sym_name: sym_name.to_string(),
            side: "TOP".to_string(),
            x: (bb[0] + bb[2]) * 0.5,
            y: (bb[1] + bb[3]) * 0.5,
            rotation: if (bb[3] - bb[1]) > (bb[2] - bb[0]) { 90.0 } else { 0.0 },
            is_fixed: false,
            pin_count: pins,
            comp_class: "IC".to_string(),
            selected: true,
            body_box: bb,
            silk_box: bb,
            pin_box: pb,
            assy_box: None,
            ref_texts: vec![RawRefText {
                layer: "REF DES/SILKSCREEN_TOP".to_string(),
                text: refdes.to_string(),
                x: (bb[0] + bb[2]) * 0.5,
                y: (bb[1] + bb[3]) * 0.5,
                rotation: 0.0,
                mirrored: false,
                justify: "CENTER".to_string(),
                text_block: 1,
                is_fixed: false,
                bbox: bb,
            }],
        };

        // C1 & C2 pair at x=[200..240] and x=[250..290], y=[200..290]; put a large wall to right of C2 and below both
        let c1_bb = [200.0, 200.0, 240.0, 290.0];
        let c2_bb = [250.0, 200.0, 290.0, 290.0];
        // R1 (horizontal 0201) boxed in on top, bottom, right by pads; ONLY left side open!
        let r1_bb = [600.0, 500.0, 640.0, 520.0];
        let r1_pb = [605.0, 504.0, 635.0, 516.0];
        // TP1 sits just below-left of R1 with wide open space below & left
        let tp1_bb = [565.0, 475.0, 581.0, 491.0];

        let syms = vec![
            make_sym(0, "C2309", "C0603", 2, c1_bb, c1_bb),
            make_sym(1, "C2308", "C0603", 2, c2_bb, c2_bb),
            make_sym(2, "R2233", "R0201", 2, r1_bb, r1_pb),
            make_sym(3, "TP1100", "TP_0R40", 1, tp1_bb, tp1_bb),
        ];

        let raw = RawBoardSnapshot {
            design: RawDesignInfo {
                design_name: "test_correspondence".to_string(),
                design_path: "test_correspondence.brd".to_string(),
                units: "mils".to_string(),
                accuracy: 2,
                uu_per_mil: 1.0,
                uu_per_mm: 39.37007874,
                extents: Some([0.0, 0.0, 1000.0, 1000.0]),
            },
            outlines: vec![vec![
                [0.0, 0.0],
                [1000.0, 0.0],
                [1000.0, 1000.0],
                [0.0, 1000.0],
            ]],
            cutouts: vec![],
            text_blocks: vec![RawTextBlock {
                id: 1,
                width: 10.0,
                height: 15.0,
                char_space: 3.0,
                photo_width: 3.5,
                line_space: 19.0,
            }],
            symbols: syms,
            obstacles: RawObstacles {
                top: RawSideObstacles {
                    pin_masks: vec![
                        // Block right & bottom of C2 so C2 must go TOP (strictly over C2, never over C1!)
                        [295.0, 180.0, 340.0, 300.0, 1.0, 0.0, -1.0],
                        [190.0, 140.0, 300.0, 194.0, 1.0, 0.0, -1.0],
                        // Box R1 on top, bottom, and right so ONLY R1's left is open
                        [600.0, 522.0, 660.0, 550.0, 1.0, 0.0, -1.0],
                        [600.0, 470.0, 660.0, 498.0, 1.0, 0.0, -1.0],
                        [642.0, 495.0, 675.0, 525.0, 1.0, 0.0, -1.0],
                    ],
                    ..Default::default()
                },
                bottom: RawSideObstacles::default(),
                drills: vec![],
            },
        };

        let opts = AutoRefDesOptions {
            target_layer: "silk_top".to_string(),
            font_mode: "keep".to_string(),
            min_clearance_mil: 4.0,
            text_to_text_clearance_mil: 4.0,
            ..Default::default()
        };
        let res = solve_snapshot(&raw, &opts, 0, false, false, "OFF");
        assert_eq!(res.stats.crossing_count, 0, "Expected 0 crossings");
        assert_eq!(res.stats.ambiguity_count, 0, "Expected 0 ambiguities");
        assert_eq!(res.stats.placed_clean, 4, "All 4 components including boxed-in R2233 should place cleanly!");

        // Verify C2308 did NOT slide over C2309 (its label center X must stay closer to C2308 than C2309)
        let c2 = res.items.iter().find(|i| i.refdes == "C2308").unwrap();
        let c2_rect = Rect::from_arr(c2.new_ink_box);
        assert!(
            c2_rect.edge_dist(Rect::from_arr(c2_bb)) <= c2_rect.edge_dist(Rect::from_arr(c1_bb)) + 1.5,
            "C2308 label {:?} drifted closer to C2309 than C2308!",
            c2.new_ink_box
        );
    }

    #[test]
    fn test_dense_20mil_0201_column_and_zero_stranded_overlap() {
        // 5 horizontal 0201s stacked vertically at 20-mil pitch (exact geometry of RK3588S Cluster #12)
        // blocked on the right by an IC wall, with open space on the left!
        let mut syms = Vec::new();
        let mut top_pins = vec![[540.0, 400.0, 620.0, 620.0, 1.0, 0.0, -1.0]]; // IC wall on right
        for i in 0..5 {
            let cy = 540.0 - (i as f64) * 20.0;
            let pb = [500.0, cy - 5.9, 531.0, cy + 5.9];
            let bb = [494.0, cy - 11.8, 537.0, cy + 11.8];
            top_pins.push([500.0, cy - 5.9, 511.0, cy + 5.9, 1.0, 0.0, i as f64]);
            top_pins.push([520.0, cy - 5.9, 531.0, cy + 5.9, 1.0, 0.0, i as f64]);
            syms.push(RawSymbol {
                idx: i,
                refdes: format!("C994{}", i + 1),
                sym_name: "C0201".to_string(),
                side: "TOP".to_string(),
                x: 515.5,
                y: cy,
                rotation: 0.0,
                is_fixed: false,
                pin_count: 2,
                comp_class: "DISCRETE".to_string(),
                selected: true,
                body_box: bb,
                silk_box: bb,
                pin_box: pb,
                assy_box: None,
                ref_texts: vec![RawRefText {
                    layer: "REF DES/SILKSCREEN_TOP".to_string(),
                    text: format!("C994{}", i + 1),
                    x: 515.5,
                    y: cy,
                    rotation: 0.0,
                    mirrored: false,
                    justify: "CENTER".to_string(),
                    text_block: 1,
                    is_fixed: false,
                    bbox: [490.0, cy - 8.0, 540.0, cy + 8.0],
                }],
            });
        }
        let raw = RawBoardSnapshot {
            design: RawDesignInfo {
                design_name: "test_dense_0201_col".to_string(),
                design_path: "test_dense_0201_col.brd".to_string(),
                units: "mils".to_string(),
                accuracy: 2,
                uu_per_mil: 1.0,
                uu_per_mm: 39.37007874,
                extents: Some([0.0, 0.0, 1000.0, 1000.0]),
            },
            outlines: vec![vec![
                [0.0, 0.0],
                [1000.0, 0.0],
                [1000.0, 1000.0],
                [0.0, 1000.0],
            ]],
            cutouts: vec![],
            text_blocks: vec![RawTextBlock {
                id: 1,
                width: 10.0,
                height: 15.0,
                char_space: 3.0,
                photo_width: 3.5,
                line_space: 19.0,
            }],
            symbols: syms,
            obstacles: RawObstacles {
                top: RawSideObstacles {
                    pin_masks: top_pins,
                    ..Default::default()
                },
                bottom: RawSideObstacles::default(),
                drills: vec![],
            },
        };

        // Even at micro (10x15, ink_h=18.5 + 3.5 = 22 > 20mil pitch!), collective monotonic fan-out places ALL 5 cleanly!
        let opts = AutoRefDesOptions {
            target_layer: "silk_top".to_string(),
            font_mode: "auto".to_string(),
            auto_font_min_tier: "micro".to_string(),
            auto_font_max_tier: "normal".to_string(),
            min_clearance_mil: 3.5,
            text_to_text_clearance_mil: 3.5,
            ..Default::default()
        };
        let res = solve_snapshot(&raw, &opts, 0, false, false, "OFF");
        assert_eq!(res.stats.placed_clean, 5, "All 5 20-mil pitch 0201s must place cleanly via monotonic fan-out!");
        assert_eq!(res.stats.crossing_count, 0, "Expected 0 crossings in 20-mil 0201 column");
        // Verify strict zero text-to-text overlap & strict monotonic top-to-bottom order
        let mut ys = Vec::new();
        for i in 0..res.items.len() {
            let ri = Rect::from_arr(res.items[i].new_ink_box);
            ys.push(ri.cy());
            for j in (i + 1)..res.items.len() {
                let rj = Rect::from_arr(res.items[j].new_ink_box);
                assert!(
                    !ri.overlaps(rj),
                    "Overlap between {} and {} in 20-mil 0201 column!",
                    res.items[i].refdes,
                    res.items[j].refdes
                );
            }
        }
        for w in ys.windows(2) {
            assert!(w[0] > w[1], "Labels must preserve strict top-to-bottom monotonic order!");
        }
    }

    /// Audits EVERY final displayed stroke ink box across all items per side.
    /// Returns `(applied_vs_applied, applied_vs_kept_old, kept_old_vs_kept_old)`.
    fn audit_true_ink_overlaps(items: &[AutoRefDesItemResult]) -> (usize, usize, usize) {
        let mut app_app = 0usize;
        let mut app_old = 0usize;
        let mut old_old = 0usize;
        for side in ["TOP", "BOTTOM"] {
            let side_items: Vec<&AutoRefDesItemResult> = items
                .iter()
                .filter(|it| {
                    it.side == side
                        && it.status != "skipped_missing"
                        && it.status != "omitted_silk"
                })
                .collect();
            for i in 0..side_items.len() {
                let a = side_items[i];
                let ra = Rect::from_arr(if a.will_apply { a.new_ink_box } else { a.old_ink_box });
                for j in (i + 1)..side_items.len() {
                    let b = side_items[j];
                    let rb = Rect::from_arr(if b.will_apply { b.new_ink_box } else { b.old_ink_box });
                    if ra.overlaps(rb) {
                        match (a.will_apply, b.will_apply) {
                            (true, true) => app_app += 1,
                            (true, false) | (false, true) => app_old += 1,
                            (false, false) => old_old += 1,
                        }
                    }
                }
            }
        }
        (app_app, app_old, old_old)
    }

    #[test]
    fn test_zero_overlap_for_dense_0201_fallback_and_stranded_old_labels() {
        // Reproduces the EXACT RK3588S BOTTOM 0201 BGA overlap bug:
        // 4 tightly-packed boxed-in 0201 caps (20 mil pitch, surrounded by BGA pad walls)
        // whose stale old RefDes texts sit stranded 55 mil away right on top of a free outer cap C_FREE!
        let mut syms = Vec::new();
        let mut bot_pins: Vec<[f64; 7]> = vec![
            // Walls boxing in the 4 interior 0201s on all 4 sides
            [450.0, 560.0, 620.0, 620.0, 1.0, 0.0, -1.0], // top wall
            [450.0, 420.0, 620.0, 480.0, 1.0, 0.0, -1.0], // bottom wall
            [420.0, 460.0, 482.0, 580.0, 1.0, 0.0, -1.0], // left wall
            [565.0, 460.0, 620.0, 580.0, 1.0, 0.0, -1.0], // right wall
        ];
        // 4 adjacent 0201s inside the box at 18 mil pitch (smaller than 65.5x18.5 micro text!)
        for i in 0..4 {
            let cx = 496.0 + (i as f64) * 18.0;
            let cy = 520.0;
            let pb = [cx - 5.9, cy - 15.5, cx + 5.9, cy + 15.5];
            bot_pins.push([cx - 5.9, cy - 15.5, cx + 5.9, cy - 4.5, 1.0, 0.0, i as f64]);
            bot_pins.push([cx - 5.9, cy + 4.5, cx + 5.9, cy + 15.5, 1.0, 0.0, i as f64]);
            // Stranded old RefDes sitting out at x=700 right where C_FREE wants to place!
            let old_x = 700.0;
            let old_y = 520.0 + (i as f64) * 4.0;
            syms.push(RawSymbol {
                idx: i,
                refdes: format!("C140{}", i + 1),
                sym_name: "C0201".to_string(),
                side: "BOTTOM".to_string(),
                x: cx,
                y: cy,
                rotation: 90.0,
                is_fixed: false,
                pin_count: 2,
                comp_class: "DISCRETE".to_string(),
                selected: true,
                body_box: pb,
                silk_box: pb,
                pin_box: pb,
                assy_box: None,
                ref_texts: vec![RawRefText {
                    layer: "REF DES/SILKSCREEN_BOTTOM".to_string(),
                    text: format!("C140{}", i + 1),
                    x: old_x,
                    y: old_y,
                    rotation: 0.0,
                    mirrored: true,
                    justify: "CENTER".to_string(),
                    text_block: 1,
                    is_fixed: false,
                    bbox: [old_x - 32.0, old_y - 5.0, old_x + 32.0, old_y + 18.0],
                }],
            });
        }
        // Free outer cap right next to the stranded old texts
        let f_pb = [684.5, 504.5, 715.5, 516.3];
        bot_pins.push([684.5, 504.5, 695.5, 516.3, 1.0, 0.0, 4.0]);
        bot_pins.push([704.5, 504.5, 715.5, 516.3, 1.0, 0.0, 4.0]);
        syms.push(RawSymbol {
            idx: 4,
            refdes: "C1073".to_string(),
            sym_name: "C0201".to_string(),
            side: "BOTTOM".to_string(),
            x: 700.0,
            y: 510.4,
            rotation: 0.0,
            is_fixed: false,
            pin_count: 2,
            comp_class: "DISCRETE".to_string(),
            selected: true,
            body_box: f_pb,
            silk_box: f_pb,
            pin_box: f_pb,
            assy_box: None,
            ref_texts: vec![RawRefText {
                layer: "REF DES/SILKSCREEN_BOTTOM".to_string(),
                text: "C1073".to_string(),
                x: 700.0,
                y: 510.4,
                rotation: 0.0,
                mirrored: true,
                justify: "CENTER".to_string(),
                text_block: 1,
                is_fixed: false,
                bbox: [668.0, 500.0, 732.0, 523.0],
            }],
        });

        let raw = RawBoardSnapshot {
            design: RawDesignInfo {
                design_name: "test_zero_ov".to_string(),
                design_path: "test_zero_ov.brd".to_string(),
                units: "mils".to_string(),
                accuracy: 2,
                uu_per_mil: 1.0,
                uu_per_mm: 39.37007874,
                extents: Some([0.0, 0.0, 1200.0, 1200.0]),
            },
            outlines: vec![vec![
                [0.0, 0.0],
                [1200.0, 0.0],
                [1200.0, 1200.0],
                [0.0, 1200.0],
            ]],
            cutouts: vec![],
            text_blocks: vec![RawTextBlock {
                id: 1,
                width: 10.0,
                height: 15.0,
                char_space: 3.0,
                photo_width: 3.5,
                line_space: 19.0,
            }],
            symbols: syms,
            obstacles: RawObstacles {
                top: RawSideObstacles::default(),
                bottom: RawSideObstacles {
                    pin_masks: bot_pins,
                    ..Default::default()
                },
                drills: vec![],
            },
        };

        // Case 1: fallback_to_center = false (Silkscreen default) -> MUST have 0 fallback_center AND 0 overlaps!
        let opts_no_fb = AutoRefDesOptions {
            target_layer: "silk_bottom".to_string(),
            font_mode: "auto".to_string(),
            auto_font_min_tier: "micro".to_string(),
            auto_font_max_tier: "large".to_string(),
            min_clearance_mil: 5.0,
            text_to_text_clearance_mil: 5.0,
            max_search_dist_mil: 75.0,
            fallback_to_center: false,
            ..Default::default()
        };
        let res1 = solve_snapshot(&raw, &opts_no_fb, 0, false, false, "OFF");
        assert_eq!(
            res1.stats.fallback_center, 0,
            "Silkscreen MUST NEVER emit fallback_center when fallback_to_center=false!"
        );
        let (aa1, ao1, _) = audit_true_ink_overlaps(&res1.items);
        assert_eq!(aa1, 0, "Expected 0 applied-vs-applied overlaps (fallback=false)");
        assert_eq!(ao1, 0, "Expected 0 applied-vs-unplaced overlaps (fallback=false)");

        // Case 2: fallback_to_center = true -> MUST STILL have 0 overlaps (adjacent 0201 centers never smash into each other!)
        let mut opts_fb = opts_no_fb.clone();
        opts_fb.fallback_to_center = true;
        let res2 = solve_snapshot(&raw, &opts_fb, 0, false, false, "OFF");
        let (aa2, ao2, _) = audit_true_ink_overlaps(&res2.items);
        assert_eq!(aa2, 0, "Expected 0 applied-vs-applied overlaps even when fallback_to_center=true");
        assert_eq!(ao2, 0, "Expected 0 applied-vs-unplaced overlaps even when fallback_to_center=true");
        // Case 3: omit_unplaced_silk = true -> unplaceable boxed-in 0201s cleanly omit silkscreen (keeping Assembly!)
        // with 0 overlaps, 0 fallback_center, and every placed label strictly close to its own component!
        let mut opts_omit = opts_no_fb.clone();
        opts_omit.max_search_dist_mil = 40.0;
        opts_omit.omit_unplaced_silk = true;
        let res3 = solve_snapshot(&raw, &opts_omit, 0, false, false, "OFF");
        assert_eq!(res3.stats.fallback_center, 0);
        assert_eq!(res3.stats.unplaced, 0);
        assert!(res3.stats.omitted_silk > 0, "Boxed-in 0201s should cleanly omit silkscreen");
        let (aa3, ao3, oo3) = audit_true_ink_overlaps(&res3.items);
        assert_eq!((aa3, ao3, oo3), (0, 0, 0), "Omit-unplaced mode MUST have 0 total overlaps!");
        for it in res3.items.iter().filter(|i| i.status == "placed_clean") {
            assert!(
                it.distance_mil <= 40.5,
                "Placed label {} drifted too far ({:.1} mil)!",
                it.refdes,
                it.distance_mil
            );
        }
    }

    #[test]
    fn test_uniform_passive_font_and_no_neighbor_row_theft() {
        // Reproduces the C2227/C2239 (0603 vertical) + R2241/R2236/C2229 (0402 horizontal row) + U2304 (SOT-23)
        // cluster: verifies (1) all R/C passives unify to ONE uniform font tier on Silkscreen, (2) C2227 & C2239
        // hug their own LEFT edges vertically without C2239 parking beside C2227, and (3) R2241/R2236/C2229 ALL
        // place vertically with ZERO omitted resistors and ZERO horizontal theft across neighbors!
        let make_sym = |idx: usize,
                        refdes: &str,
                        sym_name: &str,
                        pins: usize,
                        rot: f64,
                        bb: [f64; 4],
                        sb: [f64; 4],
                        pb: [f64; 4]| RawSymbol {
            idx,
            refdes: refdes.to_string(),
            sym_name: sym_name.to_string(),
            side: "TOP".to_string(),
            x: (bb[0] + bb[2]) * 0.5,
            y: (bb[1] + bb[3]) * 0.5,
            rotation: rot,
            is_fixed: false,
            pin_count: pins,
            comp_class: "DISCRETE".to_string(),
            selected: true,
            body_box: bb,
            silk_box: sb,
            pin_box: pb,
            assy_box: None,
            ref_texts: vec![RawRefText {
                layer: "REF DES/SILKSCREEN_TOP".to_string(),
                text: refdes.to_string(),
                x: (bb[0] + bb[2]) * 0.5,
                y: (bb[1] + bb[3]) * 0.5,
                rotation: 0.0,
                mirrored: false,
                justify: "CENTER".to_string(),
                text_block: 1,
                is_fixed: false,
                bbox: bb,
            }],
        };

        let syms = vec![
            // Vertical 0603 caps stacked on the left
            make_sym(
                0, "C2227", "C0603", 2, 90.0,
                [-1118.6, -153.1, -1071.4, -46.9],
                [-1121.6, -156.1, -1068.4, -43.9],
                [-1114.7, -145.3, -1075.3, -54.7],
            ),
            make_sym(
                1, "C2239", "C0603", 2, 90.0,
                [-1138.6, -253.1, -1091.4, -146.9],
                [-1141.6, -256.1, -1088.4, -143.9],
                [-1134.7, -245.3, -1095.3, -154.7],
            ),
            // Horizontal row of 3 vertical 0402 passives at 40 mil pitch
            make_sym(
                2, "R2241", "R0402", 2, 90.0,
                [-1065.0, -120.0, -1035.0, -50.0],
                [-1068.7, -123.4, -1031.3, -46.6],
                [-1062.8, -115.5, -1037.2, -54.5],
            ),
            make_sym(
                3, "R2236", "R0402", 2, 90.0,
                [-1025.0, -120.0, -995.0, -50.0],
                [-1028.7, -123.4, -991.3, -46.6],
                [-1022.8, -115.5, -997.2, -54.5],
            ),
            make_sym(
                4, "C2229", "C0402", 2, 90.0,
                [-985.7, -120.4, -954.2, -49.6],
                [-988.7, -123.4, -951.3, -46.6],
                [-982.8, -115.5, -957.2, -54.5],
            ),
            // Horizontal 0603 right underneath the 0402 row (blocking their bottom exit!)
            make_sym(
                5, "C2228", "C0603", 2, 0.0,
                [-1068.1, -168.6, -961.9, -121.4],
                [-1071.1, -171.6, -958.9, -118.4],
                [-1060.3, -164.7, -969.7, -125.3],
            ),
            // SOT-23 above the 0402 row
            make_sym(
                6, "U2304", "SOT_23_5", 5, 90.0,
                [-1068.2, 46.3, -961.9, 203.7],
                [-1076.6, 101.0, -953.4, 236.7],
                [-1068.2, 46.3, -961.9, 203.7],
            ),
            // Tiny 0201 right next to the cluster to verify uniform R/C sizing across 0201/0402/0603
            make_sym(
                7, "R2242", "R0201", 2, 90.0,
                [-931.8, -186.7, -908.2, -143.4],
                [-931.8, -186.7, -908.2, -143.4],
                [-925.9, -180.5, -914.1, -149.5],
            ),
        ];

        let mut pin_masks = Vec::new();
        let mut silk_lines = Vec::new();
        for s in &syms {
            pin_masks.push([
                s.pin_box[0],
                s.pin_box[1],
                s.pin_box[2],
                s.pin_box[3],
                1.0,
                0.0,
                s.idx as f64,
            ]);
            // Mirror Allegro's exported package silkscreen perimeter segments
            let sb = s.silk_box;
            let o = s.idx as f64;
            silk_lines.push([sb[0], sb[3] - 2.0, sb[2], sb[3], o]);
            silk_lines.push([sb[0], sb[1], sb[2], sb[1] + 2.0, o]);
            silk_lines.push([sb[0], sb[1], sb[0] + 2.0, sb[3], o]);
            silk_lines.push([sb[2] - 2.0, sb[1], sb[2], sb[3], o]);
        }

        let raw = RawBoardSnapshot {
            design: RawDesignInfo {
                design_name: "test_uniform_rc".to_string(),
                design_path: "test_uniform_rc.brd".to_string(),
                units: "mils".to_string(),
                accuracy: 2,
                uu_per_mil: 1.0,
                uu_per_mm: 39.37007874,
                extents: Some([-1400.0, -400.0, -600.0, 400.0]),
            },
            outlines: vec![vec![
                [-1400.0, -400.0],
                [-600.0, -400.0],
                [-600.0, 400.0],
                [-1400.0, 400.0],
            ]],
            cutouts: vec![],
            text_blocks: vec![RawTextBlock {
                id: 1,
                width: 12.0,
                height: 18.0,
                char_space: 3.5,
                photo_width: 3.5,
                line_space: 23.0,
            }],
            symbols: syms,
            obstacles: RawObstacles {
                top: RawSideObstacles {
                    pin_masks,
                    silk_lines,
                    ..Default::default()
                },
                bottom: RawSideObstacles::default(),
                drills: vec![],
            },
        };

        let opts = AutoRefDesOptions {
            target_layer: "silk_top".to_string(),
            font_mode: "auto".to_string(),
            auto_font_min_tier: "ultra".to_string(),
            auto_font_max_tier: "normal".to_string(),
            min_clearance_mil: 3.5,
            text_to_text_clearance_mil: 3.5,
            max_search_dist_mil: 40.0,
            avoid_package_silk: true,
            fallback_to_center: false,
            omit_unplaced_silk: true,
            ..Default::default()
        };

        let res = solve_snapshot(&raw, &opts, 0, false, false, "OFF");
        let (ov_aa, ov_ao, ov_oo) = audit_true_ink_overlaps(&res.items);
        assert_eq!((ov_aa, ov_ao, ov_oo), (0, 0, 0), "Expected 0 true ink overlaps!");

        // 1. ALL placed R/C passives across 0201, 0402, 0603 MUST unify to the exact same font tier ("ultra")
        for refdes in ["C2227", "C2239", "R2241", "R2236", "C2229", "R2242"] {
            let it = res
                .items
                .iter()
                .find(|i| i.refdes == refdes)
                .expect("item present");
            assert_eq!(
                it.status, "placed_clean",
                "{refdes} must place cleanly (not omitted)!"
            );
            assert_eq!(
                it.new_font_tier, "ultra",
                "{refdes} must unify to the same R/C passive font tier!"
            );
        }

        // 2. R2241, R2236, C2229 MUST all place vertically (90 deg) above their bodies
        for refdes in ["R2241", "R2236", "C2229"] {
            let it = res.items.iter().find(|i| i.refdes == refdes).unwrap();
            assert_eq!(
                normalize_ortho_angle(it.new_rotation),
                90,
                "{refdes} in horizontal 0402 row must stay vertical (90 deg), not flip horizontal!"
            );
        }

        // 3. C2227 and C2239 MUST both place vertically (90 deg) on their OWN LEFT sides
        for refdes in ["C2227", "C2239"] {
            let it = res.items.iter().find(|i| i.refdes == refdes).unwrap();
            assert_eq!(normalize_ortho_angle(it.new_rotation), 90);
            assert!(
                it.new_ink_box[2] < it.body_box[0],
                "{refdes} should hug its own LEFT edge (ink rx={:.1} < body lx={:.1})",
                it.new_ink_box[2],
                it.body_box[0]
            );
            let ink_cy = (it.new_ink_box[1] + it.new_ink_box[3]) * 0.5;
            assert!(
                (ink_cy - it.body_center_y).abs() <= 20.0,
                "{refdes} must stay aligned with its own Y center ({ink_cy:.1} vs {:.1})",
                it.body_center_y
            );
        }

        // 4. U2304 must NOT stab vertically (90 deg) from its bottom edge into R2236
        let u_item = res.items.iter().find(|i| i.refdes == "U2304").unwrap();
        assert_eq!(u_item.status, "placed_clean");
        assert_eq!(
            normalize_ortho_angle(u_item.new_rotation),
            0,
            "U2304 wide bottom edge must place horizontally (0 deg), never vertically into neighbors!"
        );
    }

    #[test]
    fn parses_and_solves_gbk_encoded_board_snapshot() {
        let (dsn_name_gbk, _, _) = encoding_rs::GB18030.encode("核心板_V2.brd");
        let (dsn_path_gbk, _, _) = encoding_rs::GB18030.encode("D:\\项目\\廫\\new_board.brd");
        let (sym_name_gbk, _, _) = encoding_rs::GB18030.encode("电阻_0402");

        let esc = |bytes: &[u8]| -> Vec<u8> {
            let mut out = Vec::new();
            for &b in bytes {
                if b == b'\\' {
                    out.extend_from_slice(b"\\\\");
                } else if b == b'"' {
                    out.extend_from_slice(b"\\\"");
                } else {
                    out.push(b);
                }
            }
            out
        };

        let mut raw = Vec::new();
        raw.extend_from_slice(br#"{"design":{"designName":""#);
        raw.extend_from_slice(&esc(&dsn_name_gbk));
        raw.extend_from_slice(br#"","designPath":""#);
        raw.extend_from_slice(&esc(&dsn_path_gbk));
        raw.extend_from_slice(
            br#"","units":"mils","accuracy":2,"uuPerMil":1.0,"uuPerMm":39.370079,"extents":[0.0,0.0,1000.0,1000.0]},"outlines":[[[0.0,0.0],[1000.0,0.0],[1000.0,1000.0],[0.0,1000.0]]],"cutouts":[],"textBlocks":[{"id":1,"width":20.0,"height":30.0,"charSpace":5.0,"photoWidth":5.0,"lineSpace":36.0}],"symbols":[{"idx":0,"refdes":"R1","symName":""#,
        );
        raw.extend_from_slice(&esc(&sym_name_gbk));
        raw.extend_from_slice(
            br#"","side":"TOP","x":500.0,"y":500.0,"rotation":0.0,"isFixed":false,"pinCount":2,"compClass":"DISCRETE","selected":true,"bodyBox":[470.0,485.0,530.0,515.0],"silkBox":[470.0,485.0,530.0,515.0],"pinBox":[470.0,485.0,530.0,515.0],"refTexts":[{"layer":"REF DES/SILKSCREEN_TOP","text":"R1","x":500.0,"y":500.0,"rotation":0.0,"mirrored":false,"justify":"CENTER","textBlock":1,"isFixed":false,"box":[480.0,485.0,520.0,515.0]}]}],"obstacles":{"top":{"pinMasks":[],"viaMasks":[],"smShapes":[],"silkLines":[],"fixedTexts":[]},"bottom":{"pinMasks":[],"viaMasks":[],"smShapes":[],"silkLines":[],"fixedTexts":[]},"drills":[]}}"#,
        );

        assert!(
            std::str::from_utf8(&raw).is_err(),
            "test snapshot must contain raw non-UTF-8 GBK bytes"
        );
        let snapshot: RawBoardSnapshot =
            parse_allegro_json_bytes(&raw).expect("parse GBK Allegro board snapshot");
        assert_eq!(snapshot.design.design_name, "核心板_V2.brd");
        assert_eq!(snapshot.design.design_path, "D:\\项目\\廫\\new_board.brd");
        assert_eq!(snapshot.symbols[0].sym_name, "电阻_0402");

        let solved = solve_snapshot(&snapshot, &AutoRefDesOptions::default(), 5, false, false, "OFF");
        assert_eq!(solved.context.design_name, "核心板_V2.brd");
        assert_eq!(solved.items.len(), 1);
        assert_eq!(solved.items[0].refdes, "R1");
    }

    #[test]
    fn bench_real_rk3588s_snapshot_if_present() {
        let env_path = std::env::var("BOOMFLOW_BENCH_SNAPSHOT").ok();
        let fallback_path = r"C:\Users\boom\AppData\Local\Temp\bf_ar_rk3588_audit.json";
        let path_str = env_path.as_deref().unwrap_or(fallback_path);
        let p = std::path::Path::new(path_str);
        if !p.is_file() {
            return;
        }
        let raw_bytes = fs::read(p).expect("read snapshot");
        let raw: RawBoardSnapshot = parse_allegro_json_bytes(&raw_bytes).expect("parse snapshot");
        for (label, layer, font_mode, min_t, max_t, clr, max_d, fb, omit) in [
            ("SILK_TOP smart omit (5mil,45,micro..large)", "silk_top", "auto", "micro", "large", 5.0, 45.0, false, true),
            ("SILK_BOT smart omit (5mil,45,micro..large)", "silk_bottom", "auto", "micro", "large", 5.0, 45.0, false, true),
            ("SILK_BOT smart keep (5mil,45,micro..large)", "silk_bottom", "auto", "micro", "large", 5.0, 45.0, false, false),
            ("SILK_TOP ultra SOM omit (3.5mil,40,ultra..normal)", "silk_top", "auto", "ultra", "normal", 3.5, 40.0, false, true),
            ("SILK_BOT ultra SOM omit (3.5mil,40,ultra..normal)", "silk_bottom", "auto", "ultra", "normal", 3.5, 40.0, false, true),
            ("SILK_BOTH ultra SOM omit (3.5mil,40,ultra..normal)", "silk_both", "auto", "ultra", "normal", 3.5, 40.0, false, true),
            ("ASSY_BOTH auto center", "assy_both", "auto", "assy_nano", "large", 5.0, 45.0, true, false),
        ] {
            let opts = AutoRefDesOptions {
                target_layer: layer.to_string(),
                font_mode: font_mode.to_string(),
                auto_font_min_tier: min_t.to_string(),
                auto_font_max_tier: max_t.to_string(),
                custom_width_mil: 10.0,
                custom_height_mil: 15.0,
                custom_photo_width_mil: 3.5,
                custom_char_space_mil: 3.0,
                custom_line_space_mil: 19.0,
                min_clearance_mil: clr,
                text_to_text_clearance_mil: clr,
                max_search_dist_mil: max_d,
                avoid_package_silk: true,
                fallback_to_center: fb,
                omit_unplaced_silk: omit,
                restore_missing: true,
                ..Default::default()
            };
            let res = solve_snapshot(&raw, &opts, 0, false, false, "OFF");
            if let Ok(dump_path) = std::env::var("BOOMFLOW_BENCH_DUMP") {
                if label.contains("SILK_BOT smart omit") {
                    let _ = fs::write(&dump_path, serde_json::to_string(&res).unwrap());
                }
            }
            if let Ok(dump_top) = std::env::var("BOOMFLOW_BENCH_DUMP_TOP") {
                if label.contains("SILK_TOP smart omit") {
                    let _ = fs::write(&dump_top, serde_json::to_string(&res).unwrap());
                }
            }
            if let Ok(dump_both) = std::env::var("BOOMFLOW_BENCH_DUMP_BOTH") {
                if label.contains("SILK_BOTH ultra SOM omit") {
                    let _ = fs::write(&dump_both, serde_json::to_string(&res).unwrap());
                }
            }
            let (ov_aa, ov_ao, ov_oo) = audit_true_ink_overlaps(&res.items);
            let mut dists: Vec<f64> = res
                .items
                .iter()
                .filter(|i| i.will_apply && i.status == "placed_clean")
                .map(|i| i.distance_mil)
                .collect();
            dists.sort_by(|a, b| a.partial_cmp(b).unwrap_or(std::cmp::Ordering::Equal));
            let avg_d = if dists.is_empty() {
                0.0
            } else {
                dists.iter().sum::<f64>() / dists.len() as f64
            };
            let p95_d = if dists.is_empty() {
                0.0
            } else {
                dists[((dists.len() - 1) * 95) / 100]
            };
            let max_obs_d = dists.last().copied().unwrap_or(0.0);
            println!(
                "[BENCH {label}] target={} clean={} inside={} fb={} omit={} unp={} cross={} ambig={} ov({},{},{}) avgD={:.1} p95D={:.1} maxD={:.1} rate={:.1}% solve={}ms",
                res.stats.total_target,
                res.stats.placed_clean,
                res.stats.placed_inside,
                res.stats.fallback_center,
                res.stats.omitted_silk,
                res.stats.unplaced,
                res.stats.crossing_count,
                res.stats.ambiguity_count,
                ov_aa,
                ov_ao,
                ov_oo,
                avg_d,
                p95_d,
                max_obs_d,
                res.stats.clean_rate_pct,
                res.stats.solve_ms
            );
            if layer.starts_with("silk_") {
                if !fb {
                    assert_eq!(
                        res.stats.fallback_center, 0,
                        "[{label}] fallback_center must be 0 when fallback_to_center=false!"
                    );
                }
                assert_eq!(
                    ov_aa, 0,
                    "[{label}] MUST have 0 applied-vs-applied true ink overlaps!"
                );
                assert_eq!(
                    ov_ao, 0,
                    "[{label}] MUST have 0 applied-vs-unplaced true ink overlaps!"
                );
                if omit {
                    assert_eq!(
                        ov_oo, 0,
                        "[{label}] omit_unplaced_silk=true MUST have 0 total overlaps!"
                    );
                }
                assert!(
                    max_obs_d <= max_d + 15.0,
                    "[{label}] Placed silkscreen drifted too far: maxD={max_obs_d:.1} > {:.1}",
                    max_d + 15.0
                );
            }
        }
    }

    #[test]
    fn test_assembly_0201_fit_inside_outline_and_overflow_detection() {
        // Verifies:
        // 1. Standard 0201 (0.6x0.3mm = 23.6x11.8 mil assyBox inside larger 42x24 mil PLACE_BOUND)
        //    with 5-char C3829 & 6-char C10001 shrinks cleanly inside the exact red ASSEMBLY outline!
        // 2. Tight imperial 0201 (20x10 mil), vertical 0201 (11.8x23.6 mil), 01005 (15.7x7.9 mil),
        //    45-deg rotated 0201 (C1007), 0402 (40x20 mil), and large BGA (350x350 mil) all fit inside!
        // 3. Overflow detection flags exceeds_body=true & body_overflow_count when min tier is too big
        //    or assy_fit_inside_body=false in Keep/Block mode.
        // 4. Keep/Block mode with assy_fit_inside_body=true shrinks ONLY overflowing 0201s while leaving
        //    non-overflowing BGA on the user's chosen TextBlock!
        // 5. Silkscreen NEVER drops below TIER_ULTRA even if auto_font_min_tier="assy_nano"!
        let make_assy_sym = |idx: usize,
                             refdes: &str,
                             sym_name: &str,
                             pins: usize,
                             rot: f64,
                             body: [f64; 4],
                             assy: Option<[f64; 4]>| RawSymbol {
            idx,
            refdes: refdes.to_string(),
            sym_name: sym_name.to_string(),
            side: "TOP".to_string(),
            x: (body[0] + body[2]) * 0.5,
            y: (body[1] + body[3]) * 0.5,
            rotation: rot,
            is_fixed: false,
            pin_count: pins,
            comp_class: "DISCRETE".to_string(),
            selected: true,
            body_box: body,
            silk_box: body,
            pin_box: body,
            assy_box: assy,
            ref_texts: vec![
                RawRefText {
                    layer: "REF DES/ASSEMBLY_TOP".to_string(),
                    text: refdes.to_string(),
                    x: (body[0] + body[2]) * 0.5,
                    y: (body[1] + body[3]) * 0.5,
                    rotation: 0.0,
                    mirrored: false,
                    justify: "CENTER".to_string(),
                    text_block: 1,
                    is_fixed: false,
                    bbox: body,
                },
                RawRefText {
                    layer: "REF DES/SILKSCREEN_TOP".to_string(),
                    text: refdes.to_string(),
                    x: (body[0] + body[2]) * 0.5,
                    y: (body[1] + body[3]) * 0.5,
                    rotation: 0.0,
                    mirrored: false,
                    justify: "CENTER".to_string(),
                    text_block: 1,
                    is_fixed: false,
                    bbox: body,
                },
            ],
        };

        let syms = vec![
            // Standard 0201 (23.6x11.8 mil assyBox, larger 42x24 PLACE_BOUND courtyard)
            make_assy_sym(
                0,
                "C3829",
                "C0201",
                2,
                0.0,
                [100.0, 100.0, 142.0, 124.0],
                Some([109.2, 106.1, 132.8, 117.9]),
            ),
            // 6-char 0201 (23.6x11.8 mil assyBox)
            make_assy_sym(
                1,
                "C10001",
                "C0201",
                2,
                0.0,
                [200.0, 100.0, 242.0, 124.0],
                Some([209.2, 106.1, 232.8, 117.9]),
            ),
            // Vertical 0201 (11.8x23.6 mil assyBox)
            make_assy_sym(
                2,
                "R3810",
                "R0201",
                2,
                90.0,
                [300.0, 100.0, 324.0, 142.0],
                Some([306.1, 109.2, 317.9, 132.8]),
            ),
            // Tight imperial 0201 (20x10 mil)
            make_assy_sym(
                3,
                "C1202",
                "C0201",
                2,
                0.0,
                [400.0, 100.0, 436.0, 120.0],
                Some([408.0, 105.0, 428.0, 115.0]),
            ),
            // 01005 (15.7x7.9 mil)
            make_assy_sym(
                4,
                "C9001",
                "C01005",
                2,
                0.0,
                [500.0, 100.0, 530.0, 116.0],
                Some([507.15, 104.05, 522.85, 111.95]),
            ),
            // 45-degree rotated 0201 (world AABB ~25x25 mil)
            make_assy_sym(
                5,
                "C1007",
                "C0201",
                2,
                45.0,
                [600.0, 100.0, 636.0, 136.0],
                Some([605.5, 105.5, 630.5, 130.5]),
            ),
            // 0402 (40x20 mil)
            make_assy_sym(
                6,
                "R1401",
                "R0402",
                2,
                0.0,
                [100.0, 250.0, 156.0, 282.0],
                Some([108.0, 256.0, 148.0, 276.0]),
            ),
            // Large BGA (350x350 mil)
            make_assy_sym(
                7,
                "U100",
                "BGA144",
                144,
                0.0,
                [300.0, 300.0, 650.0, 650.0],
                Some([305.0, 305.0, 645.0, 645.0]),
            ),
            // Large DC power jack J2000 (476x449 mil)
            make_assy_sym(
                8,
                "J2000",
                "DC3_DC_0007_5P",
                6,
                0.0,
                [100.0, 700.0, 576.0, 1149.0],
                Some([100.0, 700.0, 576.0, 1149.0]),
            ),
            // Giant SoC BGA U1000 (906x906 mil)
            make_assy_sym(
                9,
                "U1000",
                "BGA1088",
                1088,
                0.0,
                [1000.0, 100.0, 1906.0, 1006.0],
                Some([1000.0, 100.0, 1906.0, 1006.0]),
            ),
        ];

        let raw = RawBoardSnapshot {
            design: RawDesignInfo {
                design_name: "test_assy_0201".to_string(),
                design_path: "test_assy_0201.brd".to_string(),
                units: "mils".to_string(),
                accuracy: 2,
                uu_per_mil: 1.0,
                uu_per_mm: 39.37007874,
                extents: Some([0.0, 0.0, 2000.0, 1400.0]),
            },
            outlines: vec![vec![
                [0.0, 0.0],
                [2000.0, 0.0],
                [2000.0, 1400.0],
                [0.0, 1400.0],
            ]],
            cutouts: vec![],
            text_blocks: vec![RawTextBlock {
                id: 1,
                width: 15.0,
                height: 22.0,
                char_space: 4.0,
                photo_width: 4.0,
                line_space: 28.0,
            }],
            symbols: syms,
            obstacles: RawObstacles::default(),
        };

        // 1. Assembly Auto mode with assy_nano..assy_4xl -> ALL 10 components fit strictly inside their assyBox,
        //    AND large parts (J2000 476x449, U1000 906x906) scale up cleanly!
        let assy_auto = AutoRefDesOptions {
            target_layer: "assy_top".to_string(),
            font_mode: "auto".to_string(),
            auto_font_min_tier: "assy_nano".to_string(),
            auto_font_max_tier: "assy_4xl".to_string(),
            preferred_position: "center".to_string(),
            assy_fit_inside_body: true,
            ..Default::default()
        };
        let res = solve_snapshot(&raw, &assy_auto, 0, false, false, "OFF");
        assert_eq!(res.stats.placed_inside, 10);
        assert_eq!(
            res.stats.body_overflow_count, 0,
            "All 01005/0201/0402/45deg/BGA/connector assembly RefDes must fit cleanly inside their assyBox!"
        );
        assert_eq!(res.stats.clean_rate_pct, 100.0);
        for it in &res.items {
            assert!(
                !it.exceeds_body,
                "{} ({}) unexpectedly exceeded body: ink={:?}, box={:?}, tier={}",
                it.refdes, it.sym_name, it.new_ink_box, it.body_box, it.new_font_tier
            );
        }
        let c3829 = res.items.iter().find(|i| i.refdes == "C3829").unwrap();
        let c10001 = res.items.iter().find(|i| i.refdes == "C10001").unwrap();
        let r3810 = res.items.iter().find(|i| i.refdes == "R3810").unwrap();
        let c9001 = res.items.iter().find(|i| i.refdes == "C9001").unwrap();
        let c1007 = res.items.iter().find(|i| i.refdes == "C1007").unwrap();
        let r1401 = res.items.iter().find(|i| i.refdes == "R1401").unwrap();
        let u100 = res.items.iter().find(|i| i.refdes == "U100").unwrap();
        let j2000 = res.items.iter().find(|i| i.refdes == "J2000").unwrap();
        let u1000 = res.items.iter().find(|i| i.refdes == "U1000").unwrap();
        assert_eq!(c3829.new_font_tier, "assy_0201");
        assert_eq!(c10001.new_font_tier, "assy_01005");
        assert_eq!(r3810.new_font_tier, "assy_0201");
        assert_eq!(r3810.new_rotation, 90.0);
        assert_eq!(c9001.new_font_tier, "assy_nano");
        assert_eq!(c1007.new_font_tier, "assy_nano");
        assert_eq!(r1401.new_font_tier, "assy_0402");
        assert_eq!(u100.new_font_tier, "assy_2xl");
        assert_eq!(j2000.new_font_tier, "assy_2xl");
        assert_eq!(u1000.new_font_tier, "assy_4xl");

        // 1b. FIXED component (like locked PCIe slot / main SoC) with unlocked RefDes text MUST still update,
        //     while a FIXED RefDes text itself IS skipped when skip_fixed=true!
        let mut raw_fixed = raw.clone();
        raw_fixed.symbols[9].is_fixed = true; // U1000 component locked, text unlocked
        raw_fixed.symbols[8].ref_texts[0].is_fixed = true; // J2000 assembly text explicitly locked
        let res_fix = solve_snapshot(&raw_fixed, &assy_auto, 0, false, false, "OFF");
        let u1000_fix = res_fix.items.iter().find(|i| i.refdes == "U1000").unwrap();
        let j2000_fix = res_fix.items.iter().find(|i| i.refdes == "J2000").unwrap();
        assert_eq!(u1000_fix.status, "placed_inside");
        assert_eq!(u1000_fix.new_font_tier, "assy_4xl");
        assert_eq!(j2000_fix.status, "skipped_fixed");

        // 2. Overflow detection: if user sets min tier to "micro" (10x15), small parts MUST be flagged!
        let mut assy_high_floor = assy_auto.clone();
        assy_high_floor.auto_font_min_tier = "micro".to_string();
        let res_ov = solve_snapshot(&raw, &assy_high_floor, 0, false, false, "OFF");
        assert!(
            res_ov.stats.body_overflow_count >= 6,
            "Expected 0201/01005/0402 parts to be flagged as exceeding outline at micro floor, got {}",
            res_ov.stats.body_overflow_count
        );
        assert!(res_ov.items.iter().find(|i| i.refdes == "C3829").unwrap().exceeds_body);
        assert!(!res_ov.items.iter().find(|i| i.refdes == "U100").unwrap().exceeds_body);

        // 3. Keep / Block mode + assy_fit_inside_body=true: shrinks ONLY overflowing parts, leaves U100 on TB#1!
        let assy_keep_fit = AutoRefDesOptions {
            target_layer: "assy_top".to_string(),
            font_mode: "block".to_string(),
            text_block_id: Some(1),
            preferred_position: "center".to_string(),
            assy_fit_inside_body: true,
            ..Default::default()
        };
        let res_kf = solve_snapshot(&raw, &assy_keep_fit, 0, false, false, "OFF");
        assert_eq!(res_kf.stats.body_overflow_count, 0);
        let u100_kf = res_kf.items.iter().find(|i| i.refdes == "U100").unwrap();
        let c3829_kf = res_kf.items.iter().find(|i| i.refdes == "C3829").unwrap();
        assert_eq!(u100_kf.new_text_block, 1);
        assert!(u100_kf.new_font_tier.is_empty(), "Non-overflowing BGA must keep TB#1!");
        assert_eq!(c3829_kf.new_font_tier, "assy_0201", "Overflowing 0201 must auto-shrink inside!");

        // 4. Keep / Block mode + assy_fit_inside_body=false: keeps TB#1 everywhere and flags overflow!
        let mut assy_keep_nofit = assy_keep_fit.clone();
        assy_keep_nofit.assy_fit_inside_body = false;
        let res_knf = solve_snapshot(&raw, &assy_keep_nofit, 0, false, false, "OFF");
        assert!(res_knf.stats.body_overflow_count >= 7);
        assert!(res_knf.items.iter().find(|i| i.refdes == "C3829").unwrap().new_font_tier.is_empty());

        // 5. Silkscreen safety guard: even if min="assy_nano" & max="assy_4xl", Silkscreen clamps to ultra..xl!
        let silk_guard = AutoRefDesOptions {
            target_layer: "silk_top".to_string(),
            font_mode: "auto".to_string(),
            auto_font_min_tier: "assy_nano".to_string(),
            auto_font_max_tier: "assy_4xl".to_string(),
            ..Default::default()
        };
        let res_silk = solve_snapshot(&raw, &silk_guard, 0, false, false, "OFF");
        for it in &res_silk.items {
            if !it.new_font_tier.is_empty() {
                let idx = auto_font_tier_index(&it.new_font_tier).unwrap();
                assert!(
                    (TIER_ULTRA..=TIER_XL).contains(&idx),
                    "Silkscreen {} must stay strictly within ultra..xl, got {}",
                    it.refdes,
                    it.new_font_tier
                );
            }
        }
        // Giant 906x906 SoC BGA U1000 cleanly scales up to printable XL (32x46) on Silkscreen!
        assert_eq!(
            res_silk.items.iter().find(|i| i.refdes == "U1000").unwrap().new_font_tier,
            "xl"
        );
    }
}
