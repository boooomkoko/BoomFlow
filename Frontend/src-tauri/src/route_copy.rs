//! BoomFlow Cross-Board Route Copy Engine (Dual Allegro Window Live Sync).
//!
//! Designed specifically for high-speed / DDR cross-board route reuse across
//! heterogeneous stackups and heterogeneous ICs:
//!   1. `Cadence/allegro/tools/route_copy.il` extracts lossless Route-IR (clines
//!      with native lines & circular arcs, vias, optional nearby GND return vias,
//!      stackup, diff pairs, padstacks, component pin maps) from Source Allegro
//!      and board context from Target Allegro over isolated bridge ports.
//!   2. This Rust module caches both board contexts & Route-IR, computes rigid +
//!      mirror transforms (free / single-component / dual-pin / absolute), builds
//!      heterogeneous stackup & per-layer impedance width overrides, matches vias
//!      (flagging blind/buried span mismatches), runs 5-level intelligent net
//!      inference (anchor pin -> landing pad spatial hash -> DDR/high-speed bus
//!      fuzzy & diff-pair partner propagation -> exact/regex -> Dummy/skip), and
//!      performs diff-pair-safe Snap-to-Pin endpoint alignment.
//!   3. On Commit, emits a compact S-expression `.il` plan in exact target-board
//!      User Units and executes atomically via `axlDBTransactionStart` +
//!      `axlDBCloak` with 1-click Undo.

use std::{
    collections::{BTreeMap, HashMap, HashSet},
    f64::consts::PI,
    fs,
    path::PathBuf,
    sync::Mutex,
    time::{Instant, SystemTime, UNIX_EPOCH},
};

use regex::Regex;
use serde::{Deserialize, Serialize};
use serde_json::Value;
use tauri::{AppHandle, Manager};

use crate::{
    bridge,
    error::{CommandError, CommandResult},
    models::AllegroBridgeSession,
    settings,
    util::{ascii_temp_dir, parse_allegro_json_bytes, parse_skill_json_ok},
};

const SKILL_TOOL_NAME: &str = "route_copy";
const MAX_PREVIEW_PADS: usize = 16_000;
const MAX_PREVIEW_REF_TRACKS: usize = 18_000;
const PIN_HASH_CELL_MM: f64 = 0.5;

// =============================================================================
// Public DTOs (1:1 TypeScript contracts exported via ts-rs)
// =============================================================================

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[cfg_attr(feature = "ts-export", derive(ts_rs::TS))]
#[serde(rename_all = "camelCase")]
pub struct RouteCopyLayerInfo {
    pub index: usize,
    pub name: String,
    pub subclass: String,
    pub is_plane: bool,
    pub is_negative: bool,
    pub color_hex: String,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[cfg_attr(feature = "ts-export", derive(ts_rs::TS))]
#[serde(rename_all = "camelCase")]
pub struct RouteCopyDiffPair {
    pub name: String,
    pub primary: String,
    pub secondary: String,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[cfg_attr(feature = "ts-export", derive(ts_rs::TS))]
#[serde(rename_all = "camelCase")]
pub struct RouteCopyPadstackInfo {
    pub name: String,
    pub drill_mm: f64,
    pub pad_mm: f64,
    pub start_layer: String,
    pub end_layer: String,
    pub is_through: bool,
    pub used_count: usize,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[cfg_attr(feature = "ts-export", derive(ts_rs::TS))]
#[serde(rename_all = "camelCase")]
pub struct RouteCopyComponentSummary {
    pub refdes: String,
    pub package: String,
    pub xy_mm: [f64; 2],
    pub rotation: f64,
    pub is_mirrored: bool,
    pub bbox_mm: [f64; 4],
    pub pin_count: usize,
    #[serde(default)]
    pub sample_pins: Vec<String>,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[cfg_attr(feature = "ts-export", derive(ts_rs::TS))]
#[serde(rename_all = "camelCase")]
pub struct RouteCopySelectionSummary {
    pub cline_count: usize,
    pub seg_count: usize,
    pub via_count: usize,
    pub net_count: usize,
    #[serde(default)]
    pub net_names: Vec<String>,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[cfg_attr(feature = "ts-export", derive(ts_rs::TS))]
#[serde(rename_all = "camelCase")]
pub struct RouteCopyBoardSummary {
    pub port: u16,
    pub design_name: String,
    pub design_path: String,
    pub units: String,
    pub accuracy: i32,
    pub mm_per_uu: f64,
    pub uu_per_mm: f64,
    pub allegro_version: String,
    pub has_undo: bool,
    pub board_bbox_mm: [f64; 4],
    #[serde(default)]
    pub stackup: Vec<RouteCopyLayerInfo>,
    #[serde(default)]
    pub nets: Vec<String>,
    #[serde(default)]
    pub diff_pairs: Vec<RouteCopyDiffPair>,
    #[serde(default)]
    pub padstacks: Vec<RouteCopyPadstackInfo>,
    #[serde(default)]
    pub components: Vec<RouteCopyComponentSummary>,
    pub selection: RouteCopySelectionSummary,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[cfg_attr(feature = "ts-export", derive(ts_rs::TS))]
#[serde(rename_all = "camelCase")]
pub struct RouteCopySessionsPayload {
    pub source_port: Option<u16>,
    pub target_port: Option<u16>,
}

#[derive(Debug, Clone, Default, Serialize)]
#[cfg_attr(feature = "ts-export", derive(ts_rs::TS))]
#[serde(rename_all = "camelCase")]
pub struct RouteCopySessionsResult {
    pub sessions: Vec<AllegroBridgeSession>,
    pub source_port: Option<u16>,
    pub target_port: Option<u16>,
    pub source_board: Option<RouteCopyBoardSummary>,
    pub target_board: Option<RouteCopyBoardSummary>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[cfg_attr(feature = "ts-export", derive(ts_rs::TS))]
#[serde(rename_all = "camelCase")]
pub struct RouteCopyExtractPayload {
    pub source_port: u16,
    pub target_port: u16,
    /// "selection" | "nets" | "component"
    #[serde(default = "default_extract_mode")]
    pub mode: String,
    #[serde(default)]
    pub filter_csv: String,
    #[serde(default = "default_true")]
    pub include_gnd_vias: bool,
    #[serde(default = "default_gnd_radius_mm")]
    pub gnd_radius_mm: f64,
    #[serde(default = "default_true")]
    pub skip_fillets: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[cfg_attr(feature = "ts-export", derive(ts_rs::TS))]
#[serde(rename_all = "camelCase")]
pub struct RouteCopyAlignTransform {
    /// "free" | "component" | "dual_pin" | "absolute"
    #[serde(default = "default_align_mode")]
    pub mode: String,
    #[serde(default)]
    pub source_refdes: String,
    #[serde(default)]
    pub target_refdes: String,
    #[serde(default)]
    pub source_pin1: String,
    #[serde(default)]
    pub target_pin1: String,
    #[serde(default)]
    pub source_pin2: String,
    #[serde(default)]
    pub target_pin2: String,
    #[serde(default)]
    pub offset_x_mm: f64,
    #[serde(default)]
    pub offset_y_mm: f64,
    #[serde(default)]
    pub rotation_deg: f64,
    #[serde(default)]
    pub mirror_x: bool,
    #[serde(default)]
    pub mirror_y: bool,
    #[serde(default)]
    pub flip_board_side: bool,
}

impl Default for RouteCopyAlignTransform {
    fn default() -> Self {
        Self {
            mode: default_align_mode(),
            source_refdes: String::new(),
            target_refdes: String::new(),
            source_pin1: String::new(),
            target_pin1: String::new(),
            source_pin2: String::new(),
            target_pin2: String::new(),
            offset_x_mm: 0.0,
            offset_y_mm: 0.0,
            rotation_deg: 0.0,
            mirror_x: false,
            mirror_y: false,
            flip_board_side: false,
        }
    }
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[cfg_attr(feature = "ts-export", derive(ts_rs::TS))]
#[serde(rename_all = "camelCase")]
pub struct RouteCopyLayerMappingRule {
    pub source_layer: String,
    pub target_layer: Option<String>,
    pub source_seg_count: usize,
    pub is_plane_warning: bool,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[cfg_attr(feature = "ts-export", derive(ts_rs::TS))]
#[serde(rename_all = "camelCase")]
pub struct RouteCopyWidthBucketRule {
    pub source_layer: String,
    pub source_width_mm: f64,
    pub target_width_mm: Option<f64>,
    pub seg_count: usize,
    pub has_diff_pair: bool,
    pub diff_pair_warning: Option<String>,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[cfg_attr(feature = "ts-export", derive(ts_rs::TS))]
#[serde(rename_all = "camelCase")]
pub struct RouteCopyViaMappingRule {
    pub source_padstack: String,
    pub target_padstack: Option<String>,
    pub source_drill_mm: f64,
    pub source_pad_mm: f64,
    pub source_is_through: bool,
    pub source_span: String,
    pub used_count: usize,
    /// "exact" | "matched" | "bbvia_warning" | "missing" | "skip"
    pub status: String,
    pub warning: Option<String>,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[cfg_attr(feature = "ts-export", derive(ts_rs::TS))]
#[serde(rename_all = "camelCase")]
pub struct RouteCopyNetMappingRule {
    pub source_net: String,
    pub target_net: Option<String>,
    /// "map" | "dummy" | "skip"
    pub action: String,
    /// "anchor_pin" | "landing_pad" | "diff_partner" | "bus_fuzzy" | "exact" | "regex" | "manual" | "unmatched"
    pub match_source: String,
    pub confidence: f64,
    pub diff_pair_name: Option<String>,
    pub diff_partner: Option<String>,
    pub cline_count: usize,
    pub via_count: usize,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[cfg_attr(feature = "ts-export", derive(ts_rs::TS))]
#[serde(rename_all = "camelCase")]
pub struct RouteCopyCommitOptions {
    #[serde(default = "default_true")]
    pub snap_enabled: bool,
    #[serde(default = "default_snap_tol_mm")]
    pub snap_tolerance_mm: f64,
    #[serde(default = "default_true")]
    pub protect_diff_coupling: bool,
    /// "append" | "clear_region" | "clear_net"
    #[serde(default = "default_overwrite_mode")]
    pub overwrite_mode: String,
    #[serde(default)]
    pub keep_fixed: bool,
    #[serde(default = "default_true")]
    pub select_created: bool,
    #[serde(default = "default_landing_tol_mm")]
    pub landing_hit_tolerance_mm: f64,
}

impl Default for RouteCopyCommitOptions {
    fn default() -> Self {
        Self {
            snap_enabled: true,
            snap_tolerance_mm: default_snap_tol_mm(),
            protect_diff_coupling: true,
            overwrite_mode: default_overwrite_mode(),
            keep_fixed: false,
            select_created: true,
            landing_hit_tolerance_mm: default_landing_tol_mm(),
        }
    }
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[cfg_attr(feature = "ts-export", derive(ts_rs::TS))]
#[serde(rename_all = "camelCase")]
pub struct RouteCopyPreviewPayload {
    pub transform: RouteCopyAlignTransform,
    #[serde(default)]
    pub layer_mappings: Vec<RouteCopyLayerMappingRule>,
    #[serde(default)]
    pub width_overrides: Vec<RouteCopyWidthBucketRule>,
    #[serde(default)]
    pub via_mappings: Vec<RouteCopyViaMappingRule>,
    #[serde(default)]
    pub net_mappings: Vec<RouteCopyNetMappingRule>,
    #[serde(default)]
    pub options: RouteCopyCommitOptions,
    /// Re-run intelligent layer flip / L1-L4 net inference for non-manual rules
    #[serde(default)]
    pub recompute_layers: bool,
    #[serde(default)]
    pub recompute_nets: bool,
    #[serde(default)]
    pub regex_find: String,
    #[serde(default)]
    pub regex_replace: String,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[cfg_attr(feature = "ts-export", derive(ts_rs::TS))]
#[serde(rename_all = "camelCase")]
pub struct RouteCopyPreviewPad {
    pub x_mm: f64,
    pub y_mm: f64,
    pub size_mm: f64,
    pub refdes: String,
    pub pin_number: String,
    pub net: String,
    pub is_mirrored: bool,
    pub is_through: bool,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[cfg_attr(feature = "ts-export", derive(ts_rs::TS))]
#[serde(rename_all = "camelCase")]
pub struct RouteCopyPreviewCompBox {
    pub refdes: String,
    pub package: String,
    pub bbox_mm: [f64; 4],
    pub is_mirrored: bool,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[cfg_attr(feature = "ts-export", derive(ts_rs::TS))]
#[serde(rename_all = "camelCase")]
pub struct RouteCopyPreviewRefTrack {
    pub layer_idx: usize,
    pub x1: f64,
    pub y1: f64,
    pub x2: f64,
    pub y2: f64,
    pub width_mm: f64,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[cfg_attr(feature = "ts-export", derive(ts_rs::TS))]
#[serde(rename_all = "camelCase")]
pub struct RouteCopyPreviewSegment {
    /// "line" | "arc"
    pub kind: String,
    pub target_layer: String,
    pub color_hex: String,
    pub source_net: String,
    pub target_net: String,
    /// "mapped" | "dummy" | "skipped"
    pub net_status: String,
    pub is_diff_pair: bool,
    pub width_mm: f64,
    pub x1: f64,
    pub y1: f64,
    pub x2: f64,
    pub y2: f64,
    pub cx: f64,
    pub cy: f64,
    pub radius_mm: f64,
    pub is_clockwise: bool,
    pub snapped_start: bool,
    pub snapped_end: bool,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[cfg_attr(feature = "ts-export", derive(ts_rs::TS))]
#[serde(rename_all = "camelCase")]
pub struct RouteCopyPreviewVia {
    pub x_mm: f64,
    pub y_mm: f64,
    pub pad_mm: f64,
    pub drill_mm: f64,
    pub source_net: String,
    pub target_net: String,
    pub net_status: String,
    pub target_padstack: String,
    pub is_auto_gnd: bool,
    pub has_warning: bool,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[cfg_attr(feature = "ts-export", derive(ts_rs::TS))]
#[serde(rename_all = "camelCase")]
pub struct RouteCopyEffectiveTransform {
    pub dx_mm: f64,
    pub dy_mm: f64,
    pub angle_deg: f64,
    pub mirrored: bool,
    pub flipped_side: bool,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[cfg_attr(feature = "ts-export", derive(ts_rs::TS))]
#[serde(rename_all = "camelCase")]
pub struct RouteCopyPreviewStats {
    pub total_clines: usize,
    pub total_segs: usize,
    pub total_vias: usize,
    pub auto_gnd_vias: usize,
    pub mapped_nets: usize,
    pub dummy_nets: usize,
    pub skipped_nets: usize,
    pub snapped_endpoints: usize,
    pub layer_collision_warnings: usize,
    pub via_warnings: usize,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[cfg_attr(feature = "ts-export", derive(ts_rs::TS))]
#[serde(rename_all = "camelCase")]
pub struct RouteCopyPreviewResult {
    pub target_board_bbox_mm: [f64; 4],
    pub preview_bbox_mm: [f64; 4],
    pub effective_transform: RouteCopyEffectiveTransform,
    pub stats: RouteCopyPreviewStats,
    pub layer_mappings: Vec<RouteCopyLayerMappingRule>,
    pub width_overrides: Vec<RouteCopyWidthBucketRule>,
    pub via_mappings: Vec<RouteCopyViaMappingRule>,
    pub net_mappings: Vec<RouteCopyNetMappingRule>,
    pub target_components: Vec<RouteCopyPreviewCompBox>,
    pub target_pads: Vec<RouteCopyPreviewPad>,
    pub target_ref_tracks: Vec<RouteCopyPreviewRefTrack>,
    pub preview_segments: Vec<RouteCopyPreviewSegment>,
    pub preview_vias: Vec<RouteCopyPreviewVia>,
    pub warnings: Vec<String>,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[cfg_attr(feature = "ts-export", derive(ts_rs::TS))]
#[serde(rename_all = "camelCase")]
pub struct RouteCopyExtractResult {
    pub source_board: RouteCopyBoardSummary,
    pub target_board: RouteCopyBoardSummary,
    pub transform: RouteCopyAlignTransform,
    pub preview: RouteCopyPreviewResult,
    pub extract_ms: u64,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[cfg_attr(feature = "ts-export", derive(ts_rs::TS))]
#[serde(rename_all = "camelCase")]
pub struct RouteCopyCommitResult {
    pub created_clines: usize,
    pub created_segs: usize,
    pub created_vias: usize,
    pub failed_clines: usize,
    pub failed_vias: usize,
    pub deleted_old: usize,
    pub snapped_endpoints: usize,
    pub has_undo: bool,
    pub elapsed_ms: u64,
    #[serde(default)]
    pub warnings: Vec<String>,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[cfg_attr(feature = "ts-export", derive(ts_rs::TS))]
#[serde(rename_all = "camelCase")]
pub struct RouteCopyUndoPayload {
    pub target_port: u16,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[cfg_attr(feature = "ts-export", derive(ts_rs::TS))]
#[serde(rename_all = "camelCase")]
pub struct RouteCopyUndoResult {
    pub removed_count: usize,
    pub has_undo: bool,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[cfg_attr(feature = "ts-export", derive(ts_rs::TS))]
#[serde(rename_all = "camelCase")]
pub struct RouteCopyFocusPayload {
    pub port: u16,
    pub bbox_mm: [f64; 4],
}

fn default_true() -> bool {
    true
}
fn default_extract_mode() -> String {
    "selection".to_string()
}
fn default_gnd_radius_mm() -> f64 {
    0.8
}
fn default_align_mode() -> String {
    "free".to_string()
}
fn default_snap_tol_mm() -> f64 {
    0.06
}
fn default_landing_tol_mm() -> f64 {
    0.12
}
fn default_overwrite_mode() -> String {
    "append".to_string()
}

// =============================================================================
// Internal Raw Models (from SKILL JSON temp files)
// =============================================================================

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
struct RawPin {
    number: String,
    xy_mm: [f64; 2],
    net: String,
    size_mm: f64,
    is_through: bool,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
struct RawComponent {
    refdes: String,
    package: String,
    xy_mm: [f64; 2],
    rotation: f64,
    is_mirrored: bool,
    bbox_mm: [f64; 4],
    #[serde(default)]
    pins: Vec<RawPin>,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
struct RawBoardContext {
    #[allow(dead_code)]
    ok: bool,
    design_name: String,
    design_path: String,
    units: String,
    accuracy: i32,
    mm_per_uu: f64,
    uu_per_mm: f64,
    allegro_version: String,
    has_undo: bool,
    board_bbox_mm: [f64; 4],
    #[serde(default)]
    stackup: Vec<RouteCopyLayerInfo>,
    #[serde(default)]
    nets: Vec<String>,
    #[serde(default)]
    diff_pairs: Vec<RouteCopyDiffPair>,
    #[serde(default)]
    padstacks: Vec<RouteCopyPadstackInfo>,
    #[serde(default)]
    components: Vec<RawComponent>,
    #[serde(default)]
    selection: RouteCopySelectionSummary,
    #[serde(default)]
    ref_tracks: Vec<[f64; 6]>,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
struct RawSegment {
    kind: String,
    start_mm: [f64; 2],
    end_mm: [f64; 2],
    #[serde(default)]
    center_mm: Option<[f64; 2]>,
    #[serde(default)]
    radius_mm: Option<f64>,
    #[serde(default)]
    is_clockwise: Option<bool>,
    width_mm: f64,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
struct RawCline {
    #[allow(dead_code)]
    id: usize,
    net: String,
    layer: String,
    is_fixed: bool,
    #[serde(default)]
    segments: Vec<RawSegment>,
}

#[allow(dead_code)]
#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
struct RawVia {
    #[allow(dead_code)]
    id: usize,
    xy_mm: [f64; 2],
    padstack: String,
    net: String,
    start_layer: String,
    end_layer: String,
    is_through: bool,
    drill_mm: f64,
    pad_mm: f64,
    is_fixed: bool,
    is_auto_gnd: bool,
}

#[allow(dead_code)]
#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
struct RawExtractIr {
    #[allow(dead_code)]
    ok: bool,
    #[allow(dead_code)]
    version: u32,
    #[allow(dead_code)]
    source_design_name: String,
    #[allow(dead_code)]
    source_design_path: String,
    #[allow(dead_code)]
    source_units: String,
    #[serde(default)]
    auto_gnd_via_count: usize,
    #[serde(default)]
    stackup: Vec<RouteCopyLayerInfo>,
    #[serde(default)]
    diff_pairs: Vec<RouteCopyDiffPair>,
    #[serde(default)]
    clines: Vec<RawCline>,
    #[serde(default)]
    vias: Vec<RawVia>,
    #[serde(default)]
    padstacks: Vec<RouteCopyPadstackInfo>,
    bbox_mm: [f64; 4],
}

// =============================================================================
// Cached Engine State
// =============================================================================

#[derive(Default)]
struct RouteCopyCache {
    source_port: Option<u16>,
    target_port: Option<u16>,
    source_ctx: Option<RawBoardContext>,
    target_ctx: Option<RawBoardContext>,
    extracted: Option<RawExtractIr>,
}

pub struct RouteCopyState {
    cache: Mutex<RouteCopyCache>,
}

impl RouteCopyState {
    pub fn new() -> Self {
        Self {
            cache: Mutex::new(RouteCopyCache::default()),
        }
    }
}

// =============================================================================
// 2D Geometry, Spatial Pin Index & Affine Transform Engine
// =============================================================================

#[derive(Debug, Clone, Copy)]
struct Matrix2D {
    a: f64,
    b: f64,
    c: f64,
    d: f64,
    tx: f64,
    ty: f64,
}

impl Matrix2D {
    /// Build rigid + optional mirror transform mapping `src_origin -> dst_origin + user_offset`,
    /// mirroring around `src_origin` first, then rotating by `angle_deg` (CCW in Allegro Y-up).
    fn from_pivot(
        src_origin: [f64; 2],
        dst_origin: [f64; 2],
        angle_deg: f64,
        mirror_x: bool,
        mirror_y: bool,
    ) -> Self {
        let sx = if mirror_x { -1.0 } else { 1.0 };
        let sy = if mirror_y { -1.0 } else { 1.0 };
        let rad = angle_deg * PI / 180.0;
        let cos_a = rad.cos();
        let sin_a = rad.sin();
        // R * S
        let a = cos_a * sx;
        let b = -sin_a * sy;
        let c = sin_a * sx;
        let d = cos_a * sy;
        let tx = dst_origin[0] - (a * src_origin[0] + b * src_origin[1]);
        let ty = dst_origin[1] - (c * src_origin[0] + d * src_origin[1]);
        Self { a, b, c, d, tx, ty }
    }

    fn apply(&self, pt: [f64; 2]) -> [f64; 2] {
        [
            self.a * pt[0] + self.b * pt[1] + self.tx,
            self.c * pt[0] + self.d * pt[1] + self.ty,
        ]
    }

    fn determinant(&self) -> f64 {
        self.a * self.d - self.b * self.c
    }

    fn reverses_orientation(&self) -> bool {
        self.determinant() < 0.0
    }
}

#[derive(Debug, Clone)]
struct IndexedPin {
    x: f64,
    y: f64,
    net: String,
    refdes: String,
}

struct PinSpatialGrid {
    cell_size: f64,
    cells: HashMap<(i32, i32), Vec<usize>>,
    pins: Vec<IndexedPin>,
}

impl PinSpatialGrid {
    fn build(components: &[RawComponent]) -> Self {
        let mut pins = Vec::new();
        let mut cells: HashMap<(i32, i32), Vec<usize>> = HashMap::new();
        for comp in components {
            for pin in &comp.pins {
                let idx = pins.len();
                let cx = (pin.xy_mm[0] / PIN_HASH_CELL_MM).floor() as i32;
                let cy = (pin.xy_mm[1] / PIN_HASH_CELL_MM).floor() as i32;
                cells.entry((cx, cy)).or_default().push(idx);
                pins.push(IndexedPin {
                    x: pin.xy_mm[0],
                    y: pin.xy_mm[1],
                    net: pin.net.clone(),
                    refdes: comp.refdes.clone(),
                });
            }
        }
        Self {
            cell_size: PIN_HASH_CELL_MM,
            cells,
            pins,
        }
    }

    fn nearest_within(&self, pt: [f64; 2], max_dist: f64, required_net: Option<&str>) -> Option<&IndexedPin> {
        if max_dist <= 0.0 || self.pins.is_empty() {
            return None;
        }
        let rad_cells = (max_dist / self.cell_size).ceil() as i32 + 1;
        let cx0 = (pt[0] / self.cell_size).floor() as i32;
        let cy0 = (pt[1] / self.cell_size).floor() as i32;
        let max_sq = max_dist * max_dist;
        let mut best: Option<(f64, &IndexedPin)> = None;
        for dx in -rad_cells..=rad_cells {
            for dy in -rad_cells..=rad_cells {
                if let Some(bucket) = self.cells.get(&(cx0 + dx, cy0 + dy)) {
                    for &idx in bucket {
                        let p = &self.pins[idx];
                        if let Some(req) = required_net {
                            if p.net != req {
                                continue;
                            }
                        } else if p.net.is_empty() {
                            continue;
                        }
                        let ddx = p.x - pt[0];
                        let ddy = p.y - pt[1];
                        let d2 = ddx * ddx + ddy * ddy;
                        if d2 <= max_sq {
                            if best.map_or(true, |(bd, _)| d2 < bd) {
                                best = Some((d2, p));
                            }
                        }
                    }
                }
            }
        }
        best.map(|(_, p)| p)
    }
}

fn dist2(a: [f64; 2], b: [f64; 2]) -> f64 {
    let dx = a[0] - b[0];
    let dy = a[1] - b[1];
    dx * dx + dy * dy
}

fn normalize_angle_deg(deg: f64) -> f64 {
    let mut a = deg % 360.0;
    if a < 0.0 {
        a += 360.0;
    }
    if (a - 360.0).abs() < 1e-6 || a.abs() < 1e-6 {
        0.0
    } else {
        a
    }
}

fn resolve_transform(
    transform: &RouteCopyAlignTransform,
    ir: &RawExtractIr,
    src_ctx: &RawBoardContext,
    dst_ctx: &RawBoardContext,
) -> (Matrix2D, RouteCopyEffectiveTransform, bool) {
    let src_center = [
        0.5 * (ir.bbox_mm[0] + ir.bbox_mm[2]),
        0.5 * (ir.bbox_mm[1] + ir.bbox_mm[3]),
    ];
    let dst_center = [
        0.5 * (dst_ctx.board_bbox_mm[0] + dst_ctx.board_bbox_mm[2]),
        0.5 * (dst_ctx.board_bbox_mm[1] + dst_ctx.board_bbox_mm[3]),
    ];

    let mode = transform.mode.as_str();
    match mode {
        "absolute" => {
            let mx = transform.mirror_x ^ transform.flip_board_side;
            let my = transform.mirror_y;
            let m = Matrix2D::from_pivot(
                src_center,
                [
                    src_center[0] + transform.offset_x_mm,
                    src_center[1] + transform.offset_y_mm,
                ],
                transform.rotation_deg,
                mx,
                my,
            );
            let eff = RouteCopyEffectiveTransform {
                dx_mm: transform.offset_x_mm,
                dy_mm: transform.offset_y_mm,
                angle_deg: normalize_angle_deg(transform.rotation_deg),
                mirrored: m.reverses_orientation(),
                flipped_side: transform.flip_board_side,
            };
            (m, eff, transform.flip_board_side)
        }
        "component" => {
            let src_comp = src_ctx
                .components
                .iter()
                .find(|c| c.refdes.eq_ignore_ascii_case(&transform.source_refdes));
            let dst_comp = dst_ctx
                .components
                .iter()
                .find(|c| c.refdes.eq_ignore_ascii_case(&transform.target_refdes));
            if let (Some(sc), Some(dc)) = (src_comp, dst_comp) {
                let side_flipped = (sc.is_mirrored != dc.is_mirrored) ^ transform.flip_board_side;
                let mx = side_flipped ^ transform.mirror_x;
                let my = transform.mirror_y;
                // When a footprint is mirrored across Y-axis (X negated in Allegro),
                // its rotation sign reverses relative to unmirrored frame.
                let base_angle = if mx ^ my {
                    normalize_angle_deg(dc.rotation + sc.rotation)
                } else {
                    normalize_angle_deg(dc.rotation - sc.rotation)
                };
                let total_angle = normalize_angle_deg(base_angle + transform.rotation_deg);
                let dst_pt = [
                    dc.xy_mm[0] + transform.offset_x_mm,
                    dc.xy_mm[1] + transform.offset_y_mm,
                ];
                let m = Matrix2D::from_pivot(sc.xy_mm, dst_pt, total_angle, mx, my);
                let eff = RouteCopyEffectiveTransform {
                    dx_mm: dst_pt[0] - sc.xy_mm[0],
                    dy_mm: dst_pt[1] - sc.xy_mm[1],
                    angle_deg: total_angle,
                    mirrored: m.reverses_orientation(),
                    flipped_side: side_flipped,
                };
                return (m, eff, side_flipped);
            }
            // Fallback to free center alignment if component not found
            let mx = transform.mirror_x ^ transform.flip_board_side;
            let my = transform.mirror_y;
            let dst_pt = [
                dst_center[0] + transform.offset_x_mm,
                dst_center[1] + transform.offset_y_mm,
            ];
            let m = Matrix2D::from_pivot(src_center, dst_pt, transform.rotation_deg, mx, my);
            let eff = RouteCopyEffectiveTransform {
                dx_mm: dst_pt[0] - src_center[0],
                dy_mm: dst_pt[1] - src_center[1],
                angle_deg: normalize_angle_deg(transform.rotation_deg),
                mirrored: m.reverses_orientation(),
                flipped_side: transform.flip_board_side,
            };
            (m, eff, transform.flip_board_side)
        }
        "dual_pin" => {
            let src_comp = src_ctx
                .components
                .iter()
                .find(|c| c.refdes.eq_ignore_ascii_case(&transform.source_refdes));
            let dst_comp = dst_ctx
                .components
                .iter()
                .find(|c| c.refdes.eq_ignore_ascii_case(&transform.target_refdes));
            if let (Some(sc), Some(dc)) = (src_comp, dst_comp) {
                let sp1 = sc
                    .pins
                    .iter()
                    .find(|p| p.number.eq_ignore_ascii_case(&transform.source_pin1));
                let sp2 = sc
                    .pins
                    .iter()
                    .find(|p| p.number.eq_ignore_ascii_case(&transform.source_pin2));
                let dp1 = dc
                    .pins
                    .iter()
                    .find(|p| p.number.eq_ignore_ascii_case(&transform.target_pin1));
                let dp2 = dc
                    .pins
                    .iter()
                    .find(|p| p.number.eq_ignore_ascii_case(&transform.target_pin2));
                if let (Some(sp1), Some(sp2), Some(dp1), Some(dp2)) = (sp1, sp2, dp1, dp2) {
                    let side_flipped =
                        (sc.is_mirrored != dc.is_mirrored) ^ transform.flip_board_side;
                    let mx = side_flipped ^ transform.mirror_x;
                    let my = transform.mirror_y;
                    let sx = if mx { -1.0 } else { 1.0 };
                    let sy = if my { -1.0 } else { 1.0 };
                    let s_mid = [
                        0.5 * (sp1.xy_mm[0] + sp2.xy_mm[0]),
                        0.5 * (sp1.xy_mm[1] + sp2.xy_mm[1]),
                    ];
                    let d_mid = [
                        0.5 * (dp1.xy_mm[0] + dp2.xy_mm[0]) + transform.offset_x_mm,
                        0.5 * (dp1.xy_mm[1] + dp2.xy_mm[1]) + transform.offset_y_mm,
                    ];
                    let svx = (sp2.xy_mm[0] - sp1.xy_mm[0]) * sx;
                    let svy = (sp2.xy_mm[1] - sp1.xy_mm[1]) * sy;
                    let dvx = dp2.xy_mm[0] - dp1.xy_mm[0];
                    let dvy = dp2.xy_mm[1] - dp1.xy_mm[1];
                    let base_rad = if svx * svx + svy * svy > 1e-9 && dvx * dvx + dvy * dvy > 1e-9 {
                        dvy.atan2(dvx) - svy.atan2(svx)
                    } else {
                        0.0
                    };
                    let total_angle =
                        normalize_angle_deg(base_rad * 180.0 / PI + transform.rotation_deg);
                    let m = Matrix2D::from_pivot(s_mid, d_mid, total_angle, mx, my);
                    let eff = RouteCopyEffectiveTransform {
                        dx_mm: d_mid[0] - s_mid[0],
                        dy_mm: d_mid[1] - s_mid[1],
                        angle_deg: total_angle,
                        mirrored: m.reverses_orientation(),
                        flipped_side: side_flipped,
                    };
                    return (m, eff, side_flipped);
                }
            }
            let mx = transform.mirror_x ^ transform.flip_board_side;
            let my = transform.mirror_y;
            let dst_pt = [
                dst_center[0] + transform.offset_x_mm,
                dst_center[1] + transform.offset_y_mm,
            ];
            let m = Matrix2D::from_pivot(src_center, dst_pt, transform.rotation_deg, mx, my);
            let eff = RouteCopyEffectiveTransform {
                dx_mm: dst_pt[0] - src_center[0],
                dy_mm: dst_pt[1] - src_center[1],
                angle_deg: normalize_angle_deg(transform.rotation_deg),
                mirrored: m.reverses_orientation(),
                flipped_side: transform.flip_board_side,
            };
            (m, eff, transform.flip_board_side)
        }
        _ => {
            // "free" mode: place source selection center onto target anchor/board center + user drag offset
            let base_dst = dst_ctx
                .components
                .iter()
                .find(|c| {
                    !transform.target_refdes.is_empty()
                        && c.refdes.eq_ignore_ascii_case(&transform.target_refdes)
                })
                .map(|c| c.xy_mm)
                .unwrap_or(dst_center);
            let dst_pt = [
                base_dst[0] + transform.offset_x_mm,
                base_dst[1] + transform.offset_y_mm,
            ];
            let mx = transform.mirror_x ^ transform.flip_board_side;
            let my = transform.mirror_y;
            let m = Matrix2D::from_pivot(src_center, dst_pt, transform.rotation_deg, mx, my);
            let eff = RouteCopyEffectiveTransform {
                dx_mm: dst_pt[0] - src_center[0],
                dy_mm: dst_pt[1] - src_center[1],
                angle_deg: normalize_angle_deg(transform.rotation_deg),
                mirrored: m.reverses_orientation(),
                flipped_side: transform.flip_board_side,
            };
            (m, eff, transform.flip_board_side)
        }
    }
}

// =============================================================================
// Stackup, Width Bucket & Via Mapping Intelligence
// =============================================================================

fn build_default_layer_mappings(
    ir: &RawExtractIr,
    dst_stackup: &[RouteCopyLayerInfo],
    flipped_side: bool,
) -> Vec<RouteCopyLayerMappingRule> {
    let mut seg_counts: HashMap<String, usize> = HashMap::new();
    for cl in &ir.clines {
        *seg_counts.entry(cl.layer.clone()).or_insert(0) += cl.segments.len();
    }
    if seg_counts.is_empty() {
        return Vec::new();
    }

    let src_layers = &ir.stackup;
    let src_n = src_layers.len().max(1);
    let dst_n = dst_stackup.len();
    let dst_inner_sig_indices: Vec<usize> = dst_stackup
        .iter()
        .enumerate()
        .filter(|(i, l)| *i > 0 && *i + 1 < dst_n && !l.is_plane)
        .map(|(i, _)| i)
        .collect();
    let dst_sig_indices: Vec<usize> = dst_stackup
        .iter()
        .enumerate()
        .filter(|(_, l)| !l.is_plane)
        .map(|(i, _)| i)
        .collect();

    let mut rules = Vec::new();
    // Preserve top-to-bottom stackup order
    let mut ordered_src: Vec<String> = src_layers
        .iter()
        .filter(|l| seg_counts.contains_key(&l.name))
        .map(|l| l.name.clone())
        .collect();
    for k in seg_counts.keys() {
        if !ordered_src.iter().any(|s| s == k) {
            ordered_src.push(k.clone());
        }
    }

    for src_name in ordered_src {
        let count = *seg_counts.get(&src_name).unwrap_or(&0);
        let src_idx = src_layers
            .iter()
            .position(|l| l.name.eq_ignore_ascii_case(&src_name))
            .unwrap_or(0);
        let eff_src_idx = if flipped_side && src_n > 1 {
            src_n - 1 - src_idx
        } else {
            src_idx
        };

        let target_layer = if dst_n == 0 {
            None
        } else if eff_src_idx == 0 {
            Some(dst_stackup[0].name.clone())
        } else if src_n > 1 && eff_src_idx == src_n - 1 {
            Some(dst_stackup[dst_n - 1].name.clone())
        } else if !flipped_side
            && dst_stackup
                .iter()
                .any(|d| d.name.eq_ignore_ascii_case(&src_name))
        {
            dst_stackup
                .iter()
                .find(|d| d.name.eq_ignore_ascii_case(&src_name))
                .map(|d| d.name.clone())
        } else {
            // Map inner source layers proportionally to inner non-plane target signal layers
            // (never snapping an inner layer to TOP/BOTTOM when inner signal layers exist).
            let ratio = eff_src_idx as f64 / (src_n.saturating_sub(1).max(1) as f64);
            let ideal_dst_pos = ratio * ((dst_n.saturating_sub(1)) as f64);
            let pool = if !dst_inner_sig_indices.is_empty() {
                &dst_inner_sig_indices
            } else {
                &dst_sig_indices
            };
            let best_idx = pool
                .iter()
                .copied()
                .min_by(|&a, &b| {
                    let da = (a as f64 - ideal_dst_pos).abs();
                    let db = (b as f64 - ideal_dst_pos).abs();
                    da.partial_cmp(&db).unwrap_or(std::cmp::Ordering::Equal)
                })
                .unwrap_or((ideal_dst_pos.round() as usize).min(dst_n - 1));
            Some(dst_stackup[best_idx].name.clone())
        };

        let is_plane_warning = target_layer
            .as_deref()
            .and_then(|tn| dst_stackup.iter().find(|l| l.name == tn))
            .map_or(false, |l| l.is_plane);

        rules.push(RouteCopyLayerMappingRule {
            source_layer: src_name,
            target_layer,
            source_seg_count: count,
            is_plane_warning,
        });
    }
    rules
}

fn build_diff_pair_lookup(diff_pairs: &[RouteCopyDiffPair]) -> HashMap<String, (String, String)> {
    let mut map = HashMap::new();
    for dp in diff_pairs {
        map.insert(
            dp.primary.clone(),
            (dp.name.clone(), dp.secondary.clone()),
        );
        map.insert(
            dp.secondary.clone(),
            (dp.name.clone(), dp.primary.clone()),
        );
    }
    map
}

fn round_width_bucket(mm: f64) -> f64 {
    (mm * 1000.0).round() / 1000.0
}

fn build_width_buckets(
    ir: &RawExtractIr,
    existing: &[RouteCopyWidthBucketRule],
    diff_lookup: &HashMap<String, (String, String)>,
) -> Vec<RouteCopyWidthBucketRule> {
    let existing_map: HashMap<(String, i64), Option<f64>> = existing
        .iter()
        .map(|r| {
            (
                (r.source_layer.clone(), (r.source_width_mm * 1000.0).round() as i64),
                r.target_width_mm,
            )
        })
        .collect();

    let mut buckets: BTreeMap<(String, i64), (usize, bool)> = BTreeMap::new();
    for cl in &ir.clines {
        let is_dp = diff_lookup.contains_key(&cl.net) || detect_polarity(&cl.net).is_some();
        for seg in &cl.segments {
            let key = (
                cl.layer.clone(),
                (round_width_bucket(seg.width_mm) * 1000.0).round() as i64,
            );
            let entry = buckets.entry(key).or_insert((0, false));
            entry.0 += 1;
            if is_dp {
                entry.1 = true;
            }
        }
    }

    buckets
        .into_iter()
        .map(|((layer, w_um), (count, has_dp))| {
            let src_w = w_um as f64 / 1000.0;
            let target_w = existing_map
                .get(&(layer.clone(), w_um))
                .copied()
                .flatten();
            let diff_pair_warning = match (has_dp, target_w) {
                (true, Some(tw)) if (tw - src_w).abs() > 0.002 => {
                    let delta = tw - src_w;
                    Some(format!(
                        "Diff-pair edge gap shifts by {:+.3} mm (center pitch kept)",
                        -delta
                    ))
                }
                _ => None,
            };
            RouteCopyWidthBucketRule {
                source_layer: layer,
                source_width_mm: src_w,
                target_width_mm: target_w,
                seg_count: count,
                has_diff_pair: has_dp,
                diff_pair_warning,
            }
        })
        .collect()
}

fn build_via_mappings(
    ir: &RawExtractIr,
    dst_padstacks: &[RouteCopyPadstackInfo],
    existing: &[RouteCopyViaMappingRule],
    layer_map: &HashMap<String, Option<String>>,
) -> Vec<RouteCopyViaMappingRule> {
    let existing_map: HashMap<String, Option<String>> = existing
        .iter()
        .map(|r| (r.source_padstack.clone(), r.target_padstack.clone()))
        .collect();

    let mut rules = Vec::new();
    for sp in &ir.padstacks {
        let span = format!("{} -> {}", sp.start_layer, sp.end_layer);
        let mapped_start = layer_map
            .get(&sp.start_layer)
            .and_then(|o| o.as_deref())
            .unwrap_or(&sp.start_layer);
        let mapped_end = layer_map
            .get(&sp.end_layer)
            .and_then(|o| o.as_deref())
            .unwrap_or(&sp.end_layer);

        let user_override = existing_map.get(&sp.name);
        let chosen = if let Some(ov) = user_override {
            ov.clone()
        } else if let Some(exact) = dst_padstacks
            .iter()
            .find(|dp| dp.name.eq_ignore_ascii_case(&sp.name))
        {
            Some(exact.name.clone())
        } else {
            // Find closest specification match in target board
            dst_padstacks
                .iter()
                .min_by(|a, b| {
                    let score = |dp: &RouteCopyPadstackInfo| -> f64 {
                        let type_pen = if dp.is_through == sp.is_through { 0.0 } else { 5.0 };
                        let drill_diff = (dp.drill_mm - sp.drill_mm).abs() * 4.0;
                        let pad_diff = (dp.pad_mm - sp.pad_mm).abs();
                        type_pen + drill_diff + pad_diff
                    };
                    score(a)
                        .partial_cmp(&score(b))
                        .unwrap_or(std::cmp::Ordering::Equal)
                })
                .map(|dp| dp.name.clone())
        };

        let (status, warning) = match chosen.as_deref() {
            None => (
                if user_override.is_some() {
                    "skip".to_string()
                } else {
                    "missing".to_string()
                },
                if user_override.is_some() {
                    None
                } else {
                    Some("No available via padstack in target board".to_string())
                },
            ),
            Some(tn) => {
                let target_ps = dst_padstacks
                    .iter()
                    .find(|dp| dp.name.eq_ignore_ascii_case(tn));
                if !sp.is_through {
                    let span_ok = target_ps.map_or(false, |dp| {
                        dp.is_through
                            || (dp.start_layer.eq_ignore_ascii_case(mapped_start)
                                && dp.end_layer.eq_ignore_ascii_case(mapped_end))
                            || (dp.start_layer.eq_ignore_ascii_case(mapped_end)
                                && dp.end_layer.eq_ignore_ascii_case(mapped_start))
                    });
                    if !span_ok {
                        (
                            "bbvia_warning".to_string(),
                            Some(format!(
                                "Blind/buried span {} may not match target padstack {}",
                                span, tn
                            )),
                        )
                    } else if tn.eq_ignore_ascii_case(&sp.name) {
                        ("exact".to_string(), None)
                    } else {
                        ("matched".to_string(), None)
                    }
                } else if tn.eq_ignore_ascii_case(&sp.name) {
                    ("exact".to_string(), None)
                } else {
                    ("matched".to_string(), None)
                }
            }
        };

        rules.push(RouteCopyViaMappingRule {
            source_padstack: sp.name.clone(),
            target_padstack: chosen,
            source_drill_mm: sp.drill_mm,
            source_pad_mm: sp.pad_mm,
            source_is_through: sp.is_through,
            source_span: span,
            used_count: sp.used_count,
            status,
            warning,
        });
    }
    rules
}

// =============================================================================
// 5-Level Intelligent Net Inference (DDR / High-Speed Bus + Diff Pairs)
// =============================================================================

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Polarity {
    Pos,
    Neg,
}

fn detect_polarity(net: &str) -> Option<(String, Polarity)> {
    let up = net.trim().to_ascii_uppercase();
    if up.is_empty() {
        return None;
    }
    for (suf, pol) in [
        ("_POS", Polarity::Pos),
        ("_NEG", Polarity::Neg),
        ("_P", Polarity::Pos),
        ("_N", Polarity::Neg),
        ("_DP", Polarity::Pos),
        ("_DN", Polarity::Neg),
        ("+", Polarity::Pos),
        ("-", Polarity::Neg),
    ] {
        if up.ends_with(suf) && up.len() > suf.len() {
            return Some((up[..up.len() - suf.len()].to_string(), pol));
        }
    }
    // Single-letter P/N suffix after digit (e.g. DQS0P / DQS0N / CK0P / CK0N / CLKP / CLKN)
    if up.len() >= 3 {
        let bytes = up.as_bytes();
        let last = bytes[bytes.len() - 1] as char;
        let prev = bytes[bytes.len() - 2] as char;
        if (last == 'P' || last == 'N')
            && (prev.is_ascii_digit() || up.ends_with("CLKP") || up.ends_with("CLKN") || up.ends_with("CKP") || up.ends_with("CKN"))
        {
            let pol = if last == 'P' { Polarity::Pos } else { Polarity::Neg };
            return Some((up[..up.len() - 1].to_string(), pol));
        }
    }
    None
}

#[derive(Debug, Clone, PartialEq, Eq)]
struct BusSignature {
    kind: &'static str,
    index: Option<u32>,
    polarity: Option<Polarity>,
    tokens: Vec<String>,
}

fn extract_bus_signature(net: &str) -> BusSignature {
    let (base_raw, polarity) = detect_polarity(net)
        .unwrap_or_else(|| (net.trim().to_ascii_uppercase(), Polarity::Pos));
    let has_pol = detect_polarity(net).is_some();
    let base = if has_pol {
        base_raw
    } else {
        net.trim().to_ascii_uppercase()
    };
    let tokens: Vec<String> = base
        .split(|c: char| !c.is_ascii_alphanumeric())
        .filter(|s| !s.is_empty())
        .map(String::from)
        .collect();

    // Parse canonical high-speed / DDR signal family from trailing meaningful token
    let mut kind = "";
    let mut index = None;
    for tok in tokens.iter().rev() {
        let parse_num = |s: &str| -> Option<u32> {
            if s.is_empty() || !s.chars().all(|c| c.is_ascii_digit()) {
                return None;
            }
            s.parse::<u32>().ok()
        };
        if let Some(rest) = tok.strip_prefix("DQS") {
            kind = "DQS";
            index = parse_num(rest);
            break;
        }
        if let Some(rest) = tok.strip_prefix("DQM").or_else(|| tok.strip_prefix("DM")).or_else(|| tok.strip_prefix("DBI")) {
            if rest.is_empty() || parse_num(rest).is_some() {
                kind = "DM";
                index = parse_num(rest);
                break;
            }
        }
        if let Some(rest) = tok.strip_prefix("DATA").or_else(|| tok.strip_prefix("DQ")) {
            if let Some(n) = parse_num(rest) {
                kind = "DQ";
                index = Some(n);
                break;
            }
        }
        if let Some(rest) = tok.strip_prefix('D') {
            if let Some(n) = parse_num(rest) {
                kind = "DQ";
                index = Some(n);
                break;
            }
        }
        if let Some(rest) = tok.strip_prefix("CLK").or_else(|| tok.strip_prefix("CK")) {
            if rest.is_empty() || parse_num(rest).is_some() {
                kind = "CLK";
                index = parse_num(rest);
                break;
            }
        }
        if let Some(rest) = tok.strip_prefix("CA") {
            if let Some(n) = parse_num(rest) {
                kind = "CA";
                index = Some(n);
                break;
            }
        }
        if let Some(rest) = tok.strip_prefix("ADDR").or_else(|| tok.strip_prefix('A')) {
            if let Some(n) = parse_num(rest) {
                kind = "ADDR";
                index = Some(n);
                break;
            }
        }
        if let Some(rest) = tok.strip_prefix("BA") {
            if let Some(n) = parse_num(rest) {
                kind = "BA";
                index = Some(n);
                break;
            }
        }
        if let Some(rest) = tok.strip_prefix("BG") {
            if let Some(n) = parse_num(rest) {
                kind = "BG";
                index = Some(n);
                break;
            }
        }
        if let Some(rest) = tok.strip_prefix("CKE") {
            if rest.is_empty() || parse_num(rest).is_some() {
                kind = "CKE";
                index = parse_num(rest);
                break;
            }
        }
        if let Some(rest) = tok.strip_prefix("CS") {
            if rest.is_empty() || parse_num(rest).is_some() {
                kind = "CS";
                index = parse_num(rest);
                break;
            }
        }
        if let Some(rest) = tok.strip_prefix("ODT") {
            if rest.is_empty() || parse_num(rest).is_some() {
                kind = "ODT";
                index = parse_num(rest);
                break;
            }
        }
        if let Some(rest) = tok.strip_prefix("TX") {
            if let Some(n) = parse_num(rest) {
                kind = "TX";
                index = Some(n);
                break;
            }
        }
        if let Some(rest) = tok.strip_prefix("RX") {
            if let Some(n) = parse_num(rest) {
                kind = "RX";
                index = Some(n);
                break;
            }
        }
    }

    BusSignature {
        kind,
        index,
        polarity: if has_pol { Some(polarity) } else { None },
        tokens,
    }
}

fn bus_similarity(src_sig: &BusSignature, dst_sig: &BusSignature) -> f64 {
    if src_sig.kind.is_empty() || src_sig.kind != dst_sig.kind {
        return 0.0;
    }
    if src_sig.index != dst_sig.index {
        return 0.0;
    }
    if src_sig.polarity != dst_sig.polarity {
        return 0.0;
    }
    // Base score for exact signal family + bit index + polarity match
    let mut score = 0.72;
    let src_set: HashSet<&str> = src_sig.tokens.iter().map(String::as_str).collect();
    let dst_set: HashSet<&str> = dst_sig.tokens.iter().map(String::as_str).collect();
    let inter = src_set.intersection(&dst_set).count() as f64;
    let union = src_set.union(&dst_set).count().max(1) as f64;
    score += 0.25 * (inter / union);
    score.min(0.96)
}

fn infer_net_mappings(
    ir: &RawExtractIr,
    src_ctx: &RawBoardContext,
    dst_ctx: &RawBoardContext,
    matrix: &Matrix2D,
    transform: &RouteCopyAlignTransform,
    options: &RouteCopyCommitOptions,
    existing: &[RouteCopyNetMappingRule],
    recompute: bool,
    regex_find: &str,
    regex_replace: &str,
) -> Vec<RouteCopyNetMappingRule> {
    let mut net_counts: BTreeMap<String, (usize, usize)> = BTreeMap::new();
    for cl in &ir.clines {
        let key = cl.net.clone();
        net_counts.entry(key).or_insert((0, 0)).0 += 1;
    }
    for v in &ir.vias {
        let key = v.net.clone();
        net_counts.entry(key).or_insert((0, 0)).1 += 1;
    }

    let existing_by_net: HashMap<String, &RouteCopyNetMappingRule> = existing
        .iter()
        .map(|r| (r.source_net.clone(), r))
        .collect();

    let src_dp = build_diff_pair_lookup(&ir.diff_pairs);
    let dst_dp = build_diff_pair_lookup(&dst_ctx.diff_pairs);
    let dst_net_set: HashSet<String> = dst_ctx.nets.iter().cloned().collect();
    let dst_net_upper: HashMap<String, String> = dst_ctx
        .nets
        .iter()
        .map(|n| (n.to_ascii_uppercase(), n.clone()))
        .collect();

    // L1: Anchor component pin-to-pin net map (when component / dual_pin anchor is selected)
    let mut anchor_net_votes: HashMap<String, HashMap<String, usize>> = HashMap::new();
    if !transform.source_refdes.is_empty() && !transform.target_refdes.is_empty() {
        if let (Some(sc), Some(dc)) = (
            src_ctx
                .components
                .iter()
                .find(|c| c.refdes.eq_ignore_ascii_case(&transform.source_refdes)),
            dst_ctx
                .components
                .iter()
                .find(|c| c.refdes.eq_ignore_ascii_case(&transform.target_refdes)),
        ) {
            let dst_pin_map: HashMap<String, &str> = dc
                .pins
                .iter()
                .filter(|p| !p.net.is_empty())
                .map(|p| (p.number.to_ascii_uppercase(), p.net.as_str()))
                .collect();
            for sp in &sc.pins {
                if sp.net.is_empty() {
                    continue;
                }
                if let Some(&dn) = dst_pin_map.get(&sp.number.to_ascii_uppercase()) {
                    *anchor_net_votes
                        .entry(sp.net.clone())
                        .or_default()
                        .entry(dn.to_string())
                        .or_insert(0) += 1;
                }
            }
        }
    }

    // L2: Spatial hit-test of transformed route endpoints & vias against target board pads
    let dst_pin_grid = PinSpatialGrid::build(&dst_ctx.components);
    let mut landing_votes: HashMap<String, HashMap<String, usize>> = HashMap::new();
    let hit_tol = options.landing_hit_tolerance_mm.max(0.02);
    for cl in &ir.clines {
        if cl.net.is_empty() || cl.segments.is_empty() {
            continue;
        }
        // Sample start & end of each cline (and segment ends)
        let first_pt = matrix.apply(cl.segments[0].start_mm);
        let last_pt = matrix.apply(cl.segments[cl.segments.len() - 1].end_mm);
        for pt in [first_pt, last_pt] {
            if let Some(pin) = dst_pin_grid.nearest_within(pt, hit_tol, None) {
                *landing_votes
                    .entry(cl.net.clone())
                    .or_default()
                    .entry(pin.net.clone())
                    .or_insert(0) += 2;
            }
        }
    }
    for v in &ir.vias {
        if v.net.is_empty() {
            continue;
        }
        let pt = matrix.apply(v.xy_mm);
        if let Some(pin) = dst_pin_grid.nearest_within(pt, hit_tol, None) {
            *landing_votes
                .entry(v.net.clone())
                .or_default()
                .entry(pin.net.clone())
                .or_insert(0) += 1;
        }
    }

    // Precompute target bus signatures for L3 DDR/high-speed fuzzy matching
    let dst_bus_sigs: Vec<(String, BusSignature)> = dst_ctx
        .nets
        .iter()
        .map(|n| (n.clone(), extract_bus_signature(n)))
        .filter(|(_, s)| !s.kind.is_empty())
        .collect();

    let compiled_regex = if !regex_find.trim().is_empty() {
        Regex::new(regex_find.trim()).ok()
    } else {
        None
    };

    let mut rules: Vec<RouteCopyNetMappingRule> = Vec::with_capacity(net_counts.len());
    for (src_net, (cl_cnt, via_cnt)) in net_counts {
        let dp_info = src_dp.get(&src_net);
        let diff_pair_name = dp_info.map(|(n, _)| n.clone());
        let diff_partner = dp_info.map(|(_, p)| p.clone());

        // Preserve manual user overrides unless regex explicitly applied
        if !recompute && compiled_regex.is_none() {
            if let Some(prev) = existing_by_net.get(&src_net) {
                let mut cloned = (*prev).clone();
                cloned.cline_count = cl_cnt;
                cloned.via_count = via_cnt;
                cloned.diff_pair_name = diff_pair_name;
                cloned.diff_partner = diff_partner;
                rules.push(cloned);
                continue;
            }
        }
        if recompute && compiled_regex.is_none() {
            if let Some(prev) = existing_by_net.get(&src_net) {
                if prev.match_source == "manual" {
                    let mut cloned = (*prev).clone();
                    cloned.cline_count = cl_cnt;
                    cloned.via_count = via_cnt;
                    rules.push(cloned);
                    continue;
                }
            }
        }

        if src_net.is_empty() {
            rules.push(RouteCopyNetMappingRule {
                source_net: src_net,
                target_net: None,
                action: "dummy".to_string(),
                match_source: "unmatched".to_string(),
                confidence: 0.0,
                diff_pair_name: None,
                diff_partner: None,
                cline_count: cl_cnt,
                via_count: via_cnt,
            });
            continue;
        }

        // Optional explicit batch regex replacement takes top precedence when triggered
        if let Some(ref re) = compiled_regex {
            let candidate = re.replace_all(&src_net, regex_replace).to_string();
            if candidate != src_net {
                if let Some(actual) = dst_net_upper.get(&candidate.to_ascii_uppercase()) {
                    rules.push(RouteCopyNetMappingRule {
                        source_net: src_net,
                        target_net: Some(actual.clone()),
                        action: "map".to_string(),
                        match_source: "regex".to_string(),
                        confidence: 0.99,
                        diff_pair_name,
                        diff_partner,
                        cline_count: cl_cnt,
                        via_count: via_cnt,
                    });
                    continue;
                }
            }
        }

        // L1: Anchor pin-to-pin topology lookup
        if let Some(votes) = anchor_net_votes.get(&src_net) {
            if let Some((best_net, _)) = votes.iter().max_by_key(|(_, &v)| v) {
                rules.push(RouteCopyNetMappingRule {
                    source_net: src_net,
                    target_net: Some(best_net.clone()),
                    action: "map".to_string(),
                    match_source: "anchor_pin".to_string(),
                    confidence: 1.0,
                    diff_pair_name,
                    diff_partner,
                    cline_count: cl_cnt,
                    via_count: via_cnt,
                });
                continue;
            }
        }

        // L2: Landing pad spatial hit-test
        if let Some(votes) = landing_votes.get(&src_net) {
            if let Some((best_net, _)) = votes.iter().max_by_key(|(_, &v)| v) {
                rules.push(RouteCopyNetMappingRule {
                    source_net: src_net,
                    target_net: Some(best_net.clone()),
                    action: "map".to_string(),
                    match_source: "landing_pad".to_string(),
                    confidence: 0.98,
                    diff_pair_name,
                    diff_partner,
                    cline_count: cl_cnt,
                    via_count: via_cnt,
                });
                continue;
            }
        }

        // L4-early: Exact net name match (especially GND / Power / identical signal names)
        if dst_net_set.contains(&src_net) {
            rules.push(RouteCopyNetMappingRule {
                source_net: src_net.clone(),
                target_net: Some(src_net),
                action: "map".to_string(),
                match_source: "exact".to_string(),
                confidence: 0.95,
                diff_pair_name,
                diff_partner,
                cline_count: cl_cnt,
                via_count: via_cnt,
            });
            continue;
        }
        if let Some(ci_match) = dst_net_upper.get(&src_net.to_ascii_uppercase()) {
            rules.push(RouteCopyNetMappingRule {
                source_net: src_net,
                target_net: Some(ci_match.clone()),
                action: "map".to_string(),
                match_source: "exact".to_string(),
                confidence: 0.93,
                diff_pair_name,
                diff_partner,
                cline_count: cl_cnt,
                via_count: via_cnt,
            });
            continue;
        }

        // L3: DDR / high-speed bus semantic fuzzy match
        let src_sig = extract_bus_signature(&src_net);
        let mut best_fuzzy: Option<(f64, String)> = None;
        if !src_sig.kind.is_empty() {
            for (dn, dsig) in &dst_bus_sigs {
                let sc = bus_similarity(&src_sig, dsig);
                if sc >= 0.72 && best_fuzzy.as_ref().map_or(true, |(bs, _)| sc > *bs) {
                    best_fuzzy = Some((sc, dn.clone()));
                }
            }
        }
        if let Some((conf, target)) = best_fuzzy {
            rules.push(RouteCopyNetMappingRule {
                source_net: src_net,
                target_net: Some(target),
                action: "map".to_string(),
                match_source: "bus_fuzzy".to_string(),
                confidence: conf,
                diff_pair_name,
                diff_partner,
                cline_count: cl_cnt,
                via_count: via_cnt,
            });
            continue;
        }

        // L5: Unmatched -> safe Dummy Net fallback
        rules.push(RouteCopyNetMappingRule {
            source_net: src_net,
            target_net: None,
            action: "dummy".to_string(),
            match_source: "unmatched".to_string(),
            confidence: 0.0,
            diff_pair_name,
            diff_partner,
            cline_count: cl_cnt,
            via_count: via_cnt,
        });
    }

    // Second pass: differential pair partner propagation (if P matched, pair N automatically)
    let mapped_snapshot: HashMap<String, (String, f64)> = rules
        .iter()
        .filter(|r| r.action == "map")
        .filter_map(|r| {
            r.target_net
                .as_ref()
                .map(|tn| (r.source_net.clone(), (tn.clone(), r.confidence)))
        })
        .collect();

    for rule in &mut rules {
        if rule.action == "map" && rule.confidence >= 0.9 {
            continue;
        }
        let Some(ref partner) = rule.diff_partner else {
            continue;
        };
        let Some((partner_target, partner_conf)) = mapped_snapshot.get(partner) else {
            continue;
        };
        if let Some((_, dst_partner)) = dst_dp.get(partner_target) {
            rule.target_net = Some(dst_partner.clone());
            rule.action = "map".to_string();
            rule.match_source = "diff_partner".to_string();
            rule.confidence = (partner_conf * 0.99).min(0.99);
        }
    }

    rules
}

// =============================================================================
// Core Plan Computation (Shared by Preview & Commit)
// =============================================================================

struct ResolvedSegment {
    kind: String,
    x1: f64,
    y1: f64,
    x2: f64,
    y2: f64,
    cx: f64,
    cy: f64,
    radius_mm: f64,
    is_clockwise: bool,
    width_mm: f64,
    snapped_start: bool,
    snapped_end: bool,
}

struct ResolvedCline {
    source_net: String,
    target_net: String,
    net_status: String,
    target_layer: String,
    color_hex: String,
    is_fixed: bool,
    is_diff_pair: bool,
    segments: Vec<ResolvedSegment>,
}

struct ResolvedVia {
    source_net: String,
    target_net: String,
    net_status: String,
    target_padstack: String,
    x_mm: f64,
    y_mm: f64,
    pad_mm: f64,
    drill_mm: f64,
    is_fixed: bool,
    is_auto_gnd: bool,
    has_warning: bool,
}

struct EvaluatedPlan {
    clines: Vec<ResolvedCline>,
    vias: Vec<ResolvedVia>,
    preview_bbox_mm: [f64; 4],
    effective_transform: RouteCopyEffectiveTransform,
    stats: RouteCopyPreviewStats,
    layer_mappings: Vec<RouteCopyLayerMappingRule>,
    width_overrides: Vec<RouteCopyWidthBucketRule>,
    via_mappings: Vec<RouteCopyViaMappingRule>,
    net_mappings: Vec<RouteCopyNetMappingRule>,
    warnings: Vec<String>,
}

fn evaluate_plan(
    ir: &RawExtractIr,
    src_ctx: &RawBoardContext,
    dst_ctx: &RawBoardContext,
    payload: &RouteCopyPreviewPayload,
) -> EvaluatedPlan {
    let (matrix, eff_tf, flipped_side) =
        resolve_transform(&payload.transform, ir, src_ctx, dst_ctx);

    let layer_mappings = if payload.recompute_layers || payload.layer_mappings.is_empty() {
        build_default_layer_mappings(ir, &dst_ctx.stackup, flipped_side)
    } else {
        payload
            .layer_mappings
            .iter()
            .cloned()
            .map(|mut r| {
                r.is_plane_warning = r
                    .target_layer
                    .as_deref()
                    .and_then(|tn| dst_ctx.stackup.iter().find(|l| l.name == tn))
                    .map_or(false, |l| l.is_plane);
                r
            })
            .collect()
    };

    let layer_map: HashMap<String, Option<String>> = layer_mappings
        .iter()
        .map(|r| (r.source_layer.clone(), r.target_layer.clone()))
        .collect();

    let layer_color_map: HashMap<String, String> = dst_ctx
        .stackup
        .iter()
        .map(|l| (l.name.clone(), l.color_hex.clone()))
        .collect();

    let src_dp = build_diff_pair_lookup(&ir.diff_pairs);
    let width_overrides = build_width_buckets(ir, &payload.width_overrides, &src_dp);
    let width_map: HashMap<(String, i64), f64> = width_overrides
        .iter()
        .filter_map(|r| {
            r.target_width_mm.map(|tw| {
                (
                    (
                        r.source_layer.clone(),
                        (round_width_bucket(r.source_width_mm) * 1000.0).round() as i64,
                    ),
                    tw,
                )
            })
        })
        .collect();

    let via_mappings = build_via_mappings(ir, &dst_ctx.padstacks, &payload.via_mappings, &layer_map);
    let via_map: HashMap<String, &RouteCopyViaMappingRule> = via_mappings
        .iter()
        .map(|r| (r.source_padstack.clone(), r))
        .collect();

    let net_mappings = infer_net_mappings(
        ir,
        src_ctx,
        dst_ctx,
        &matrix,
        &payload.transform,
        &payload.options,
        &payload.net_mappings,
        payload.recompute_nets || payload.net_mappings.is_empty(),
        &payload.regex_find,
        &payload.regex_replace,
    );
    let net_map: HashMap<String, &RouteCopyNetMappingRule> = net_mappings
        .iter()
        .map(|r| (r.source_net.clone(), r))
        .collect();

    let dst_pin_grid = PinSpatialGrid::build(&dst_ctx.components);
    let src_pin_grid = PinSpatialGrid::build(&src_ctx.components);
    let reverse_arc = matrix.reverses_orientation();
    let snap_tol = if payload.options.snap_enabled {
        payload.options.snap_tolerance_mm.max(0.0)
    } else {
        0.0
    };

    let mut warnings = Vec::new();
    // Detect many-to-one layer collisions
    let mut dst_layer_sources: HashMap<&str, Vec<&str>> = HashMap::new();
    for lm in &layer_mappings {
        if let Some(ref tl) = lm.target_layer {
            dst_layer_sources
                .entry(tl.as_str())
                .or_default()
                .push(lm.source_layer.as_str());
        }
    }
    let mut layer_collision_warnings = 0usize;
    for (tl, srcs) in &dst_layer_sources {
        if srcs.len() > 1 {
            layer_collision_warnings += 1;
            warnings.push(format!(
                "Multiple source layers ({}) map to the same target layer {}",
                srcs.join(", "),
                tl
            ));
        }
    }
    for lm in &layer_mappings {
        if lm.is_plane_warning {
            if let Some(ref tl) = lm.target_layer {
                warnings.push(format!(
                    "Target layer {} is detected as a plane layer (from {})",
                    tl, lm.source_layer
                ));
            }
        }
    }

    let mut via_warnings = 0usize;
    for vm in &via_mappings {
        if let Some(ref w) = vm.warning {
            via_warnings += 1;
            warnings.push(w.clone());
        }
    }

    let mut resolved_clines = Vec::with_capacity(ir.clines.len());
    let mut resolved_vias = Vec::with_capacity(ir.vias.len());
    let mut snapped_endpoints = 0usize;
    let mut min_x = f64::INFINITY;
    let mut min_y = f64::INFINITY;
    let mut max_x = f64::NEG_INFINITY;
    let mut max_y = f64::NEG_INFINITY;

    let mut expand_bb = |x: f64, y: f64| {
        if x < min_x {
            min_x = x;
        }
        if y < min_y {
            min_y = y;
        }
        if x > max_x {
            max_x = x;
        }
        if y > max_y {
            max_y = y;
        }
    };

    for cl in &ir.clines {
        let Some(Some(target_layer)) = layer_map.get(&cl.layer) else {
            continue;
        };
        let (target_net, net_status) = match net_map.get(&cl.net) {
            Some(r) if r.action == "skip" => continue,
            Some(r) if r.action == "map" => (
                r.target_net.clone().unwrap_or_default(),
                "mapped".to_string(),
            ),
            _ => (String::new(), "dummy".to_string()),
        };

        let is_dp = src_dp.contains_key(&cl.net) || detect_polarity(&cl.net).is_some();
        let color_hex = layer_color_map
            .get(target_layer)
            .cloned()
            .unwrap_or_else(|| "#38BDF8".to_string());

        let seg_total = cl.segments.len();
        let mut out_segs = Vec::with_capacity(seg_total);
        for (idx, seg) in cl.segments.iter().enumerate() {
            let mut p1 = matrix.apply(seg.start_mm);
            let mut p2 = matrix.apply(seg.end_mm);
            let mut snapped_start = false;
            let mut snapped_end = false;

            // Terminal Snap-to-Pin: only snap outer endpoints of a cline (protecting diff trunk)
            let allow_start_snap = snap_tol > 0.0
                && !target_net.is_empty()
                && (idx == 0)
                && (!is_dp || !payload.options.protect_diff_coupling || seg_total == 1 || src_pin_grid.nearest_within(seg.start_mm, 0.08, None).is_some());
            let allow_end_snap = snap_tol > 0.0
                && !target_net.is_empty()
                && (idx + 1 == seg_total)
                && (!is_dp || !payload.options.protect_diff_coupling || seg_total == 1 || src_pin_grid.nearest_within(seg.end_mm, 0.08, None).is_some());

            if seg.kind != "arc" {
                if allow_start_snap {
                    if let Some(tp) = dst_pin_grid.nearest_within(p1, snap_tol, Some(&target_net)) {
                        if dist2(p1, [tp.x, tp.y]) > 1e-10 {
                            p1 = [tp.x, tp.y];
                            snapped_start = true;
                            snapped_endpoints += 1;
                        }
                    }
                }
                if allow_end_snap {
                    if let Some(tp) = dst_pin_grid.nearest_within(p2, snap_tol, Some(&target_net)) {
                        if dist2(p2, [tp.x, tp.y]) > 1e-10 {
                            p2 = [tp.x, tp.y];
                            snapped_end = true;
                            snapped_endpoints += 1;
                        }
                    }
                }
            }

            let bucket_key = (
                cl.layer.clone(),
                (round_width_bucket(seg.width_mm) * 1000.0).round() as i64,
            );
            let eff_width = width_map
                .get(&bucket_key)
                .copied()
                .unwrap_or(seg.width_mm)
                .max(0.01);

            let (cx, cy, radius_mm, is_cw) = if seg.kind == "arc" {
                let c = matrix.apply(seg.center_mm.unwrap_or(seg.start_mm));
                let r = seg.radius_mm.unwrap_or_else(|| dist2(p1, c).sqrt());
                let cw = seg.is_clockwise.unwrap_or(false) ^ reverse_arc;
                (c[0], c[1], r, cw)
            } else {
                (0.0, 0.0, 0.0, false)
            };

            expand_bb(p1[0], p1[1]);
            expand_bb(p2[0], p2[1]);
            out_segs.push(ResolvedSegment {
                kind: seg.kind.clone(),
                x1: p1[0],
                y1: p1[1],
                x2: p2[0],
                y2: p2[1],
                cx,
                cy,
                radius_mm,
                is_clockwise: is_cw,
                width_mm: eff_width,
                snapped_start,
                snapped_end,
            });
        }

        if !out_segs.is_empty() {
            resolved_clines.push(ResolvedCline {
                source_net: cl.net.clone(),
                target_net,
                net_status,
                target_layer: target_layer.clone(),
                color_hex,
                is_fixed: cl.is_fixed,
                is_diff_pair: is_dp,
                segments: out_segs,
            });
        }
    }

    let mut auto_gnd_vias = 0usize;
    for v in &ir.vias {
        let Some(vrule) = via_map.get(&v.padstack) else {
            continue;
        };
        let Some(ref target_ps_name) = vrule.target_padstack else {
            continue;
        };
        if vrule.status == "skip" {
            continue;
        }
        let (target_net, net_status) = match net_map.get(&v.net) {
            Some(r) if r.action == "skip" => continue,
            Some(r) if r.action == "map" => (
                r.target_net.clone().unwrap_or_default(),
                "mapped".to_string(),
            ),
            _ => (String::new(), "dummy".to_string()),
        };

        let pt = matrix.apply(v.xy_mm);
        expand_bb(pt[0], pt[1]);
        if v.is_auto_gnd {
            auto_gnd_vias += 1;
        }
        let dst_ps = dst_ctx
            .padstacks
            .iter()
            .find(|p| p.name.eq_ignore_ascii_case(target_ps_name));
        resolved_vias.push(ResolvedVia {
            source_net: v.net.clone(),
            target_net,
            net_status,
            target_padstack: target_ps_name.clone(),
            x_mm: pt[0],
            y_mm: pt[1],
            pad_mm: dst_ps.map_or(v.pad_mm, |p| p.pad_mm).max(0.15),
            drill_mm: dst_ps.map_or(v.drill_mm, |p| p.drill_mm).max(0.08),
            is_fixed: v.is_fixed,
            is_auto_gnd: v.is_auto_gnd,
            has_warning: vrule.warning.is_some(),
        });
    }

    let preview_bbox_mm = if min_x.is_finite() {
        [min_x, min_y, max_x, max_y]
    } else {
        dst_ctx.board_bbox_mm
    };

    let total_segs: usize = resolved_clines.iter().map(|c| c.segments.len()).sum();
    let mapped_nets = net_mappings.iter().filter(|r| r.action == "map").count();
    let dummy_nets = net_mappings.iter().filter(|r| r.action == "dummy").count();
    let skipped_nets = net_mappings.iter().filter(|r| r.action == "skip").count();

    let stats = RouteCopyPreviewStats {
        total_clines: resolved_clines.len(),
        total_segs,
        total_vias: resolved_vias.len(),
        auto_gnd_vias,
        mapped_nets,
        dummy_nets,
        skipped_nets,
        snapped_endpoints,
        layer_collision_warnings,
        via_warnings,
    };

    EvaluatedPlan {
        clines: resolved_clines,
        vias: resolved_vias,
        preview_bbox_mm,
        effective_transform: eff_tf,
        stats,
        layer_mappings,
        width_overrides,
        via_mappings,
        net_mappings,
        warnings,
    }
}

fn build_preview_result(dst_ctx: &RawBoardContext, plan: EvaluatedPlan) -> RouteCopyPreviewResult {
    let target_components: Vec<RouteCopyPreviewCompBox> = dst_ctx
        .components
        .iter()
        .map(|c| RouteCopyPreviewCompBox {
            refdes: c.refdes.clone(),
            package: c.package.clone(),
            bbox_mm: c.bbox_mm,
            is_mirrored: c.is_mirrored,
        })
        .collect();

    let mut target_pads = Vec::new();
    for c in &dst_ctx.components {
        for p in &c.pins {
            if target_pads.len() >= MAX_PREVIEW_PADS {
                break;
            }
            target_pads.push(RouteCopyPreviewPad {
                x_mm: p.xy_mm[0],
                y_mm: p.xy_mm[1],
                size_mm: p.size_mm,
                refdes: c.refdes.clone(),
                pin_number: p.number.clone(),
                net: p.net.clone(),
                is_mirrored: c.is_mirrored,
                is_through: p.is_through,
            });
        }
    }

    let target_ref_tracks: Vec<RouteCopyPreviewRefTrack> = dst_ctx
        .ref_tracks
        .iter()
        .take(MAX_PREVIEW_REF_TRACKS)
        .map(|t| RouteCopyPreviewRefTrack {
            layer_idx: t[0].max(0.0) as usize,
            x1: t[1],
            y1: t[2],
            x2: t[3],
            y2: t[4],
            width_mm: t[5],
        })
        .collect();

    let mut preview_segments = Vec::with_capacity(plan.stats.total_segs);
    for cl in &plan.clines {
        for seg in &cl.segments {
            preview_segments.push(RouteCopyPreviewSegment {
                kind: seg.kind.clone(),
                target_layer: cl.target_layer.clone(),
                color_hex: cl.color_hex.clone(),
                source_net: cl.source_net.clone(),
                target_net: cl.target_net.clone(),
                net_status: cl.net_status.clone(),
                is_diff_pair: cl.is_diff_pair,
                width_mm: seg.width_mm,
                x1: seg.x1,
                y1: seg.y1,
                x2: seg.x2,
                y2: seg.y2,
                cx: seg.cx,
                cy: seg.cy,
                radius_mm: seg.radius_mm,
                is_clockwise: seg.is_clockwise,
                snapped_start: seg.snapped_start,
                snapped_end: seg.snapped_end,
            });
        }
    }

    let preview_vias: Vec<RouteCopyPreviewVia> = plan
        .vias
        .iter()
        .map(|v| RouteCopyPreviewVia {
            x_mm: v.x_mm,
            y_mm: v.y_mm,
            pad_mm: v.pad_mm,
            drill_mm: v.drill_mm,
            source_net: v.source_net.clone(),
            target_net: v.target_net.clone(),
            net_status: v.net_status.clone(),
            target_padstack: v.target_padstack.clone(),
            is_auto_gnd: v.is_auto_gnd,
            has_warning: v.has_warning,
        })
        .collect();

    RouteCopyPreviewResult {
        target_board_bbox_mm: dst_ctx.board_bbox_mm,
        preview_bbox_mm: plan.preview_bbox_mm,
        effective_transform: plan.effective_transform,
        stats: plan.stats,
        layer_mappings: plan.layer_mappings,
        width_overrides: plan.width_overrides,
        via_mappings: plan.via_mappings,
        net_mappings: plan.net_mappings,
        target_components,
        target_pads,
        target_ref_tracks,
        preview_segments,
        preview_vias,
        warnings: plan.warnings,
    }
}

// =============================================================================
// SKILL S-Expression Plan Emitter (Exact Target UU Coordinates)
// =============================================================================

fn skill_escape(s: &str) -> String {
    bridge::to_skill_literal(s)
}

fn fmt_uu(mm: f64, uu_per_mm: f64, accuracy: i32) -> String {
    let uu = mm * uu_per_mm;
    let prec = accuracy.clamp(0, 6) as usize;
    let factor = 10_f64.powi(prec as i32);
    let rounded = (uu * factor).round() / factor;
    let clean = if rounded.abs() < 1e-9 { 0.0 } else { rounded };
    format!("{:.prec$}", clean, prec = prec)
}

fn emit_commit_plan_il(
    plan: &EvaluatedPlan,
    dst_ctx: &RawBoardContext,
    options: &RouteCopyCommitOptions,
) -> String {
    let k = dst_ctx.uu_per_mm;
    let acc = dst_ctx.accuracy;
    let mut buf = String::with_capacity(plan.stats.total_segs * 72 + plan.vias.len() * 56 + 512);
    buf.push_str("; Auto-generated BoomFlow RouteCopy Commit Plan\n");
    buf.push_str("boomflow_rc_plan = list(nil\n");

    // Optional clearNets
    buf.push_str("  'clearNets ");
    if options.overwrite_mode == "clear_region" || options.overwrite_mode == "clear_net" {
        let clear_nets: Vec<&str> = plan
            .net_mappings
            .iter()
            .filter(|r| r.action == "map")
            .filter_map(|r| r.target_net.as_deref())
            .filter(|n| !n.is_empty())
            .collect();
        if clear_nets.is_empty() {
            buf.push_str("nil\n");
        } else {
            buf.push_str("list(");
            for n in clear_nets {
                buf.push_str(&skill_escape(n));
                buf.push(' ');
            }
            buf.push_str(")\n");
        }
    } else {
        buf.push_str("nil\n");
    }

    // Optional clearBbox (only for clear_region)
    buf.push_str("  'clearBbox ");
    if options.overwrite_mode == "clear_region" {
        let pad = 0.5;
        buf.push_str(&format!(
            "list(list({} {}) list({} {}))\n",
            fmt_uu(plan.preview_bbox_mm[0] - pad, k, acc),
            fmt_uu(plan.preview_bbox_mm[1] - pad, k, acc),
            fmt_uu(plan.preview_bbox_mm[2] + pad, k, acc),
            fmt_uu(plan.preview_bbox_mm[3] + pad, k, acc),
        ));
    } else {
        buf.push_str("nil\n");
    }

    buf.push_str(&format!(
        "  'selectCreated {}\n  'keepFixed {}\n",
        if options.select_created { "t" } else { "nil" },
        if options.keep_fixed { "t" } else { "nil" }
    ));

    // Vias: list(net padstack x y isFixed)
    buf.push_str("  'vias list(\n");
    for v in &plan.vias {
        buf.push_str(&format!(
            "    list({} {} {} {} {})\n",
            skill_escape(&v.target_net),
            skill_escape(&v.target_padstack),
            fmt_uu(v.x_mm, k, acc),
            fmt_uu(v.y_mm, k, acc),
            if v.is_fixed { "t" } else { "nil" }
        ));
    }
    buf.push_str("  )\n");

    // Clines: list(net targetLayer isFixed list(seg ...))
    buf.push_str("  'clines list(\n");
    for cl in &plan.clines {
        buf.push_str(&format!(
            "    list({} {} {} list(\n",
            skill_escape(&cl.target_net),
            skill_escape(&cl.target_layer),
            if cl.is_fixed { "t" } else { "nil" }
        ));
        for seg in &cl.segments {
            if seg.kind == "arc" {
                buf.push_str(&format!(
                    "      list('arc {} {} {} {} {} {} {} {})\n",
                    fmt_uu(seg.x1, k, acc),
                    fmt_uu(seg.y1, k, acc),
                    fmt_uu(seg.x2, k, acc),
                    fmt_uu(seg.y2, k, acc),
                    fmt_uu(seg.cx, k, acc),
                    fmt_uu(seg.cy, k, acc),
                    if seg.is_clockwise { "t" } else { "nil" },
                    fmt_uu(seg.width_mm, k, acc),
                ));
            } else {
                buf.push_str(&format!(
                    "      list('line {} {} {} {} {})\n",
                    fmt_uu(seg.x1, k, acc),
                    fmt_uu(seg.y1, k, acc),
                    fmt_uu(seg.x2, k, acc),
                    fmt_uu(seg.y2, k, acc),
                    fmt_uu(seg.width_mm, k, acc),
                ));
            }
        }
        buf.push_str("    ))\n");
    }
    buf.push_str("  )\n)\n");
    buf
}

// =============================================================================
// Allegro Bridge Orchestration (Public Entry Points for Tauri Commands)
// =============================================================================

fn make_temp_file(_app: &AppHandle, prefix: &str, ext: &str) -> CommandResult<PathBuf> {
    let dir = ascii_temp_dir().join("route_copy");
    fs::create_dir_all(&dir).map_err(|err| {
        CommandError::new(
            "ROUTE_COPY_TEMP_DIR_FAILED",
            "Failed to create route copy temp directory.",
            err.to_string(),
        )
    })?;
    let ts = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis())
        .unwrap_or(0);
    let pid = std::process::id();
    Ok(dir.join(format!("{prefix}_{pid}_{ts}.{ext}")))
}

fn summarize_board(port: u16, ctx: &RawBoardContext) -> RouteCopyBoardSummary {
    let mut components: Vec<RouteCopyComponentSummary> = ctx
        .components
        .iter()
        .map(|c| RouteCopyComponentSummary {
            refdes: c.refdes.clone(),
            package: c.package.clone(),
            xy_mm: c.xy_mm,
            rotation: c.rotation,
            is_mirrored: c.is_mirrored,
            bbox_mm: c.bbox_mm,
            pin_count: c.pins.len(),
            sample_pins: c.pins.iter().take(64).map(|p| p.number.clone()).collect(),
        })
        .collect();
    components.sort_by(|a, b| b.pin_count.cmp(&a.pin_count).then(a.refdes.cmp(&b.refdes)));

    RouteCopyBoardSummary {
        port,
        design_name: ctx.design_name.clone(),
        design_path: ctx.design_path.clone(),
        units: ctx.units.clone(),
        accuracy: ctx.accuracy,
        mm_per_uu: ctx.mm_per_uu,
        uu_per_mm: ctx.uu_per_mm,
        allegro_version: ctx.allegro_version.clone(),
        has_undo: ctx.has_undo,
        board_bbox_mm: ctx.board_bbox_mm,
        stackup: ctx.stackup.clone(),
        nets: ctx.nets.clone(),
        diff_pairs: ctx.diff_pairs.clone(),
        padstacks: ctx.padstacks.clone(),
        components,
        selection: ctx.selection.clone(),
    }
}

fn fetch_board_context(
    app: &AppHandle,
    port: u16,
    include_ref_tracks: bool,
) -> CommandResult<RawBoardContext> {
    let out_path = make_temp_file(app, &format!("ctx_{port}"), "json")?;
    let skill_path = bridge::to_skill_path(&out_path.to_string_lossy());
    let res = bridge::execute_allegro_command_on_port(
        app,
        port,
        "boomflow_RouteCopy_ExportContext",
        vec![Value::String(skill_path), Value::Bool(include_ref_tracks)],
        Some(SKILL_TOOL_NAME),
        false,
        45_000,
    );
    let _meta = match res {
        Ok(r) => parse_skill_json_ok(
            &r,
            "ROUTE_COPY_CONTEXT_INVALID",
            "Invalid Allegro board context response.",
            "ROUTE_COPY_CONTEXT_FAILED",
            "Failed to inspect Allegro board context.",
        )?,
        Err(err) => {
            let _ = fs::remove_file(&out_path);
            return Err(err);
        }
    };
    let raw_bytes = fs::read(&out_path);
    let _ = fs::remove_file(&out_path);
    let raw_bytes = raw_bytes.map_err(|err| {
        CommandError::new(
            "ROUTE_COPY_READ_FAILED",
            "Failed to read exported Allegro context file.",
            err.to_string(),
        )
    })?;
    parse_allegro_json_bytes::<RawBoardContext>(&raw_bytes).map_err(|err| {
        CommandError::new(
            "ROUTE_COPY_PARSE_FAILED",
            "Failed to parse Allegro board context JSON.",
            err.to_string(),
        )
    })
}

pub fn get_sessions(
    app: &AppHandle,
    payload: RouteCopySessionsPayload,
) -> CommandResult<RouteCopySessionsResult> {
    bridge::invalidate_allegro_session_cache();
    let cfg = settings::read_settings(app);
    let status = bridge::get_bridge_status(&cfg);
    let sessions: Vec<AllegroBridgeSession> = status.sessions;

    let resolved_src = payload
        .source_port
        .filter(|p| sessions.iter().any(|s| s.port == *p))
        .or_else(|| sessions.first().map(|s| s.port));
    let resolved_dst = payload
        .target_port
        .filter(|p| sessions.iter().any(|s| s.port == *p))
        .or_else(|| {
            sessions
                .iter()
                .find(|s| Some(s.port) != resolved_src)
                .map(|s| s.port)
        })
        .or(resolved_src);

    let mut source_board = None;
    let mut target_board = None;

    let state = app.state::<RouteCopyState>();
    let mut guard = state.cache.lock().map_err(|_| {
        CommandError::new(
            "ROUTE_COPY_LOCK_FAILED",
            "Internal route copy cache lock poisoned.",
            String::new(),
        )
    })?;

    if let Some(sp) = resolved_src {
        if let Ok(ctx) = fetch_board_context(app, sp, false) {
            source_board = Some(summarize_board(sp, &ctx));
            guard.source_port = Some(sp);
            guard.source_ctx = Some(ctx);
        }
    }
    if let Some(dp) = resolved_dst {
        if let Ok(ctx) = fetch_board_context(app, dp, true) {
            target_board = Some(summarize_board(dp, &ctx));
            guard.target_port = Some(dp);
            guard.target_ctx = Some(ctx);
        }
    }

    Ok(RouteCopySessionsResult {
        sessions,
        source_port: resolved_src,
        target_port: resolved_dst,
        source_board,
        target_board,
    })
}

fn pick_smart_initial_transform(
    ir: &RawExtractIr,
    src_ctx: &RawBoardContext,
    dst_ctx: &RawBoardContext,
) -> RouteCopyAlignTransform {
    // Check if an extracted route touches a source component whose exact package exists on target board
    let mut comp_hits: HashMap<&str, usize> = HashMap::new();
    let src_grid = PinSpatialGrid::build(&src_ctx.components);
    for cl in &ir.clines {
        if cl.segments.is_empty() {
            continue;
        }
        for pt in [
            cl.segments[0].start_mm,
            cl.segments[cl.segments.len() - 1].end_mm,
        ] {
            if let Some(pin) = src_grid.nearest_within(pt, 0.12, None) {
                *comp_hits.entry(pin.refdes.as_str()).or_insert(0) += 1;
            }
        }
    }
    let mut ranked: Vec<(&str, usize)> = comp_hits.into_iter().collect();
    ranked.sort_by(|a, b| b.1.cmp(&a.1));

    for (src_ref, hits) in ranked {
        if hits < 2 {
            break;
        }
        if let Some(sc) = src_ctx.components.iter().find(|c| c.refdes == src_ref) {
            // Prefer exact refdes + same package, else unique same-package IC on target board
            if let Some(dc) = dst_ctx
                .components
                .iter()
                .find(|c| c.refdes.eq_ignore_ascii_case(&sc.refdes) && c.package.eq_ignore_ascii_case(&sc.package))
            {
                return RouteCopyAlignTransform {
                    mode: "component".to_string(),
                    source_refdes: sc.refdes.clone(),
                    target_refdes: dc.refdes.clone(),
                    ..Default::default()
                };
            }
            let same_pkg: Vec<&RawComponent> = dst_ctx
                .components
                .iter()
                .filter(|c| !sc.package.is_empty() && c.package.eq_ignore_ascii_case(&sc.package))
                .collect();
            if same_pkg.len() == 1 {
                return RouteCopyAlignTransform {
                    mode: "component".to_string(),
                    source_refdes: sc.refdes.clone(),
                    target_refdes: same_pkg[0].refdes.clone(),
                    ..Default::default()
                };
            }
        }
    }

    // Default to "free" mode for heterogeneous chips
    RouteCopyAlignTransform {
        mode: "free".to_string(),
        ..Default::default()
    }
}

pub fn extract(
    app: &AppHandle,
    payload: RouteCopyExtractPayload,
) -> CommandResult<RouteCopyExtractResult> {
    let t0 = Instant::now();

    // Run extraction first so interactive Box-Pick (axlSelect) starts immediately
    // in the source Allegro window without waiting for context exports.
    let out_path = make_temp_file(app, "extract", "json")?;
    let skill_out = bridge::to_skill_path(&out_path.to_string_lossy());
    let timeout_ms = if payload.mode == "selection" || payload.mode == "pick" {
        180_000
    } else {
        60_000
    };
    let raw_res = bridge::execute_allegro_command_on_port(
        app,
        payload.source_port,
        "boomflow_RouteCopy_Extract",
        vec![
            Value::String(skill_out),
            Value::String(payload.mode.clone()),
            Value::String(payload.filter_csv.clone()),
            Value::Bool(payload.include_gnd_vias),
            Value::from(payload.gnd_radius_mm),
            Value::Bool(payload.skip_fillets),
        ],
        Some(SKILL_TOOL_NAME),
        false,
        timeout_ms,
    );
    let _meta = match raw_res {
        Ok(r) => parse_skill_json_ok(
            &r,
            "ROUTE_COPY_EXTRACT_INVALID",
            "Invalid Allegro extract response.",
            "ROUTE_COPY_EXTRACT_FAILED",
            "Failed to extract routes from source Allegro window.",
        )?,
        Err(err) => {
            let _ = fs::remove_file(&out_path);
            return Err(err);
        }
    };

    let raw_bytes = fs::read(&out_path);
    let _ = fs::remove_file(&out_path);
    let raw_bytes = raw_bytes.map_err(|err| {
        CommandError::new(
            "ROUTE_COPY_READ_FAILED",
            "Failed to read extracted Route-IR JSON.",
            err.to_string(),
        )
    })?;

    let ir: RawExtractIr = parse_allegro_json_bytes(&raw_bytes).map_err(|err| {
        CommandError::new(
            "ROUTE_COPY_PARSE_FAILED",
            "Failed to parse extracted Route-IR JSON.",
            err.to_string(),
        )
    })?;

    let src_ctx = fetch_board_context(app, payload.source_port, false)?;
    let dst_ctx = fetch_board_context(app, payload.target_port, true)?;

    let initial_transform = pick_smart_initial_transform(&ir, &src_ctx, &dst_ctx);
    let preview_req = RouteCopyPreviewPayload {
        transform: initial_transform.clone(),
        recompute_layers: true,
        recompute_nets: true,
        ..Default::default()
    };
    let evaluated = evaluate_plan(&ir, &src_ctx, &dst_ctx, &preview_req);
    let preview = build_preview_result(&dst_ctx, evaluated);

    let source_board = summarize_board(payload.source_port, &src_ctx);
    let target_board = summarize_board(payload.target_port, &dst_ctx);

    {
        let state = app.state::<RouteCopyState>();
        let mut guard = state.cache.lock().map_err(|_| {
            CommandError::new(
                "ROUTE_COPY_LOCK_FAILED",
                "Internal route copy cache lock poisoned.",
                String::new(),
            )
        })?;
        guard.source_port = Some(payload.source_port);
        guard.target_port = Some(payload.target_port);
        guard.source_ctx = Some(src_ctx);
        guard.target_ctx = Some(dst_ctx);
        guard.extracted = Some(ir);
    }

    Ok(RouteCopyExtractResult {
        source_board,
        target_board,
        transform: initial_transform,
        preview,
        extract_ms: t0.elapsed().as_millis() as u64,
    })
}

pub fn preview(
    app: &AppHandle,
    payload: RouteCopyPreviewPayload,
) -> CommandResult<RouteCopyPreviewResult> {
    let state = app.state::<RouteCopyState>();
    let guard = state.cache.lock().map_err(|_| {
        CommandError::new(
            "ROUTE_COPY_LOCK_FAILED",
            "Internal route copy cache lock poisoned.",
            String::new(),
        )
    })?;
    let (Some(ir), Some(src_ctx), Some(dst_ctx)) =
        (&guard.extracted, &guard.source_ctx, &guard.target_ctx)
    else {
        return Err(CommandError::new(
            "ROUTE_COPY_NOT_EXTRACTED",
            "Extract routes from the source Allegro window first.",
            String::new(),
        ));
    };

    let evaluated = evaluate_plan(ir, src_ctx, dst_ctx, &payload);
    Ok(build_preview_result(dst_ctx, evaluated))
}

pub fn commit(
    app: &AppHandle,
    payload: RouteCopyPreviewPayload,
) -> CommandResult<RouteCopyCommitResult> {
    let t0 = Instant::now();
    let (target_port, plan_il, snapped_endpoints) = {
        let state = app.state::<RouteCopyState>();
        let guard = state.cache.lock().map_err(|_| {
            CommandError::new(
                "ROUTE_COPY_LOCK_FAILED",
                "Internal route copy cache lock poisoned.",
                String::new(),
            )
        })?;
        let (Some(tp), Some(ir), Some(src_ctx), Some(dst_ctx)) = (
            guard.target_port,
            &guard.extracted,
            &guard.source_ctx,
            &guard.target_ctx,
        ) else {
            return Err(CommandError::new(
                "ROUTE_COPY_NOT_EXTRACTED",
                "Extract routes from the source Allegro window before committing.",
                String::new(),
            ));
        };
        let evaluated = evaluate_plan(ir, src_ctx, dst_ctx, &payload);
        if evaluated.clines.is_empty() && evaluated.vias.is_empty() {
            return Err(CommandError::new(
                "ROUTE_COPY_EMPTY_PLAN",
                "Nothing to commit after applying layer, via, and net filters.",
                String::new(),
            ));
        }
        let il = emit_commit_plan_il(&evaluated, dst_ctx, &payload.options);
        (tp, il, evaluated.stats.snapped_endpoints)
    };

    let plan_path = make_temp_file(app, "commit_plan", "il")?;
    fs::write(&plan_path, plan_il.as_bytes()).map_err(|err| {
        CommandError::new(
            "ROUTE_COPY_WRITE_FAILED",
            "Failed to write commit plan file.",
            err.to_string(),
        )
    })?;

    let skill_plan = bridge::to_skill_path(&plan_path.to_string_lossy());
    let raw_res = bridge::execute_allegro_command_on_port(
        app,
        target_port,
        "boomflow_RouteCopy_Commit",
        vec![Value::String(skill_plan)],
        Some(SKILL_TOOL_NAME),
        false,
        120_000,
    );
    let _ = fs::remove_file(&plan_path);

    let parsed = parse_skill_json_ok(
        &raw_res?,
        "ROUTE_COPY_COMMIT_INVALID",
        "Invalid Allegro commit response.",
        "ROUTE_COPY_COMMIT_FAILED",
        "Failed to commit copied routes to target Allegro board.",
    )?;

    let warnings: Vec<String> = parsed
        .get("warnings")
        .and_then(Value::as_array)
        .map(|arr| {
            arr.iter()
                .filter_map(Value::as_str)
                .map(String::from)
                .collect()
        })
        .unwrap_or_default();

    Ok(RouteCopyCommitResult {
        created_clines: parsed
            .get("createdClines")
            .and_then(Value::as_u64)
            .unwrap_or(0) as usize,
        created_segs: parsed
            .get("createdSegs")
            .and_then(Value::as_u64)
            .unwrap_or(0) as usize,
        created_vias: parsed
            .get("createdVias")
            .and_then(Value::as_u64)
            .unwrap_or(0) as usize,
        failed_clines: parsed
            .get("failedClines")
            .and_then(Value::as_u64)
            .unwrap_or(0) as usize,
        failed_vias: parsed
            .get("failedVias")
            .and_then(Value::as_u64)
            .unwrap_or(0) as usize,
        deleted_old: parsed
            .get("deletedOld")
            .and_then(Value::as_u64)
            .unwrap_or(0) as usize,
        snapped_endpoints,
        has_undo: parsed
            .get("hasUndo")
            .and_then(Value::as_bool)
            .unwrap_or(true),
        elapsed_ms: t0.elapsed().as_millis() as u64,
        warnings,
    })
}

pub fn undo(
    app: &AppHandle,
    payload: RouteCopyUndoPayload,
) -> CommandResult<RouteCopyUndoResult> {
    let raw_res = bridge::execute_allegro_command_on_port(
        app,
        payload.target_port,
        "boomflow_RouteCopy_Undo",
        vec![],
        Some(SKILL_TOOL_NAME),
        false,
        60_000,
    )?;
    let parsed = parse_skill_json_ok(
        &raw_res,
        "ROUTE_COPY_UNDO_INVALID",
        "Invalid Allegro undo response.",
        "ROUTE_COPY_UNDO_FAILED",
        "Failed to undo last route copy commit.",
    )?;
    Ok(RouteCopyUndoResult {
        removed_count: parsed
            .get("removedCount")
            .and_then(Value::as_u64)
            .unwrap_or(0) as usize,
        has_undo: parsed
            .get("hasUndo")
            .and_then(Value::as_bool)
            .unwrap_or(false),
    })
}

pub fn focus_bbox(app: &AppHandle, payload: RouteCopyFocusPayload) -> CommandResult<bool> {
    let raw_res = bridge::execute_allegro_command_on_port(
        app,
        payload.port,
        "boomflow_RouteCopy_FocusBbox",
        vec![
            Value::from(payload.bbox_mm[0]),
            Value::from(payload.bbox_mm[1]),
            Value::from(payload.bbox_mm[2]),
            Value::from(payload.bbox_mm[3]),
        ],
        Some(SKILL_TOOL_NAME),
        false,
        15_000,
    )?;
    let _ = parse_skill_json_ok(
        &raw_res,
        "ROUTE_COPY_FOCUS_INVALID",
        "Invalid Allegro focus response.",
        "ROUTE_COPY_FOCUS_FAILED",
        "Failed to focus Allegro viewport.",
    )?;
    Ok(true)
}

// =============================================================================
// Unit Tests
// =============================================================================

#[cfg(test)]
mod tests {
    use super::*;

    fn sample_layer(index: usize, name: &str, is_plane: bool) -> RouteCopyLayerInfo {
        RouteCopyLayerInfo {
            index,
            name: name.to_string(),
            subclass: format!("ETCH/{name}"),
            is_plane,
            is_negative: false,
            color_hex: "#38BDF8".to_string(),
        }
    }

    #[test]
    fn skill_file_is_strictly_pure_ascii() {
        let manifest = std::path::Path::new(env!("CARGO_MANIFEST_DIR"));
        let skill_path = manifest.join("../../Cadence/allegro/tools/route_copy.il");
        let content = fs::read_to_string(&skill_path).expect("read route_copy.il");
        assert!(
            content.is_ascii(),
            "route_copy.il must stay strictly pure ASCII for Allegro SPB 16.6 compatibility"
        );
    }

    #[test]
    fn skill_escape_preserves_non_ascii_via_pure_ascii_acp_octal() {
        let lit = skill_escape("电源_网络\\廫");
        assert!(lit.is_ascii(), "commit_plan.il literal must be pure ASCII: {lit}");
        assert_eq!(
            bridge::normalize_skill_result_text(&Value::String(lit)),
            "电源_网络\\廫"
        );
    }

    #[test]
    fn matrix_rotation_and_mirror_arc_reversal() {
        let m90 = Matrix2D::from_pivot([10.0, 20.0], [100.0, 200.0], 90.0, false, false);
        assert!(!m90.reverses_orientation());
        let p = m90.apply([15.0, 20.0]);
        assert!((p[0] - 100.0).abs() < 1e-6);
        assert!((p[1] - 205.0).abs() < 1e-6);

        let mmir = Matrix2D::from_pivot([10.0, 20.0], [100.0, 200.0], 0.0, true, false);
        assert!(mmir.reverses_orientation());
        let pm = mmir.apply([15.0, 20.0]);
        assert!((pm[0] - 95.0).abs() < 1e-6);
        assert!((pm[1] - 200.0).abs() < 1e-6);
    }

    #[test]
    fn heterogeneous_stackup_8_to_6_and_flip_mapping() {
        let src_stackup = vec![
            sample_layer(0, "TOP", false),
            sample_layer(1, "L2_GND", true),
            sample_layer(2, "L3_SIG", false),
            sample_layer(3, "L4_PWR", true),
            sample_layer(4, "L5_GND", true),
            sample_layer(5, "L6_SIG", false),
            sample_layer(6, "L7_GND", true),
            sample_layer(7, "BOTTOM", false),
        ];
        let dst_stackup = vec![
            sample_layer(0, "TOP", false),
            sample_layer(1, "GND02", true),
            sample_layer(2, "SIG03", false),
            sample_layer(3, "SIG04", false),
            sample_layer(4, "PWR05", true),
            sample_layer(5, "BOTTOM", false),
        ];
        let ir = RawExtractIr {
            ok: true,
            version: 1,
            source_design_name: "src".into(),
            source_design_path: "src.brd".into(),
            source_units: "mils".into(),
            auto_gnd_via_count: 0,
            stackup: src_stackup,
            diff_pairs: vec![],
            clines: vec![
                RawCline {
                    id: 1,
                    net: "DDR_D0".into(),
                    layer: "TOP".into(),
                    is_fixed: false,
                    segments: vec![RawSegment {
                        kind: "line".into(),
                        start_mm: [0.0, 0.0],
                        end_mm: [1.0, 0.0],
                        center_mm: None,
                        radius_mm: None,
                        is_clockwise: None,
                        width_mm: 0.1,
                    }],
                },
                RawCline {
                    id: 2,
                    net: "DDR_D1".into(),
                    layer: "L3_SIG".into(),
                    is_fixed: false,
                    segments: vec![RawSegment {
                        kind: "line".into(),
                        start_mm: [0.0, 1.0],
                        end_mm: [1.0, 1.0],
                        center_mm: None,
                        radius_mm: None,
                        is_clockwise: None,
                        width_mm: 0.089,
                    }],
                },
                RawCline {
                    id: 3,
                    net: "DDR_D2".into(),
                    layer: "L6_SIG".into(),
                    is_fixed: false,
                    segments: vec![RawSegment {
                        kind: "line".into(),
                        start_mm: [0.0, 2.0],
                        end_mm: [1.0, 2.0],
                        center_mm: None,
                        radius_mm: None,
                        is_clockwise: None,
                        width_mm: 0.089,
                    }],
                },
            ],
            vias: vec![],
            padstacks: vec![],
            bbox_mm: [0.0, 0.0, 1.0, 2.0],
        };

        let normal = build_default_layer_mappings(&ir, &dst_stackup, false);
        assert_eq!(normal[0].target_layer.as_deref(), Some("TOP"));
        assert_eq!(normal[1].target_layer.as_deref(), Some("SIG03"));
        assert_eq!(normal[2].target_layer.as_deref(), Some("SIG04"));

        let flipped = build_default_layer_mappings(&ir, &dst_stackup, true);
        assert_eq!(flipped[0].target_layer.as_deref(), Some("BOTTOM"));
        assert_eq!(flipped[1].target_layer.as_deref(), Some("SIG04"));
        assert_eq!(flipped[2].target_layer.as_deref(), Some("SIG03"));
    }

    #[test]
    fn ddr_bus_fuzzy_matching_and_polarity_guard() {
        let s_dq0 = extract_bus_signature("DDR4_D0");
        let t_dq0 = extract_bus_signature("DRAM0_DQ0");
        let t_dq1 = extract_bus_signature("DRAM0_DQ1");
        assert!(bus_similarity(&s_dq0, &t_dq0) >= 0.72);
        assert_eq!(bus_similarity(&s_dq0, &t_dq1), 0.0);

        let s_dqs_p = extract_bus_signature("DDR_DQS0_P");
        let t_dqs_p = extract_bus_signature("LPDDR_DQS0+");
        let t_dqs_n = extract_bus_signature("LPDDR_DQS0-");
        assert!(bus_similarity(&s_dqs_p, &t_dqs_p) >= 0.72);
        assert_eq!(bus_similarity(&s_dqs_p, &t_dqs_n), 0.0);
    }

    #[test]
    fn dual_pin_registration_and_snap_with_diff_protection() {
        let src_ctx = RawBoardContext {
            ok: true,
            design_name: "src".into(),
            design_path: "src.brd".into(),
            units: "mils".into(),
            accuracy: 2,
            mm_per_uu: 0.0254,
            uu_per_mm: 1.0 / 0.0254,
            allegro_version: "17.4".into(),
            has_undo: false,
            board_bbox_mm: [0.0, 0.0, 100.0, 100.0],
            stackup: vec![sample_layer(0, "TOP", false), sample_layer(1, "BOTTOM", false)],
            nets: vec!["DDR_D0".into(), "DDR_CK_P".into(), "DDR_CK_N".into()],
            diff_pairs: vec![RouteCopyDiffPair {
                name: "DP_CK".into(),
                primary: "DDR_CK_P".into(),
                secondary: "DDR_CK_N".into(),
            }],
            padstacks: vec![],
            components: vec![RawComponent {
                refdes: "U1".into(),
                package: "BGA200".into(),
                xy_mm: [10.0, 10.0],
                rotation: 0.0,
                is_mirrored: false,
                bbox_mm: [5.0, 5.0, 15.0, 15.0],
                pins: vec![
                    RawPin {
                        number: "A1".into(),
                        xy_mm: [10.0, 10.0],
                        net: "DDR_D0".into(),
                        size_mm: 0.3,
                        is_through: false,
                    },
                    RawPin {
                        number: "B1".into(),
                        xy_mm: [20.0, 10.0],
                        net: "DDR_CK_P".into(),
                        size_mm: 0.3,
                        is_through: false,
                    },
                ],
            }],
            selection: Default::default(),
            ref_tracks: vec![],
        };

        // Target chip has shifted origin AND 90-degree rotation AND renamed nets!
        let dst_ctx = RawBoardContext {
            ok: true,
            design_name: "dst".into(),
            design_path: "dst.brd".into(),
            units: "millimeters".into(),
            accuracy: 4,
            mm_per_uu: 1.0,
            uu_per_mm: 1.0,
            allegro_version: "23.1".into(),
            has_undo: false,
            board_bbox_mm: [0.0, 0.0, 100.0, 100.0],
            stackup: vec![sample_layer(0, "TOP", false), sample_layer(1, "BOTTOM", false)],
            nets: vec!["DRAM_DQ0".into(), "LPDDR_CLK_P".into(), "LPDDR_CLK_N".into()],
            diff_pairs: vec![RouteCopyDiffPair {
                name: "DP_LPDDR_CLK".into(),
                primary: "LPDDR_CLK_P".into(),
                secondary: "LPDDR_CLK_N".into(),
            }],
            padstacks: vec![],
            components: vec![RawComponent {
                refdes: "U20".into(),
                package: "BGA200_NEW_ORIGIN".into(),
                xy_mm: [52.0, 48.0],
                rotation: 90.0,
                is_mirrored: false,
                bbox_mm: [45.0, 45.0, 60.0, 65.0],
                pins: vec![
                    RawPin {
                        number: "A1".into(),
                        xy_mm: [50.0, 50.02], // 0.02mm offset to verify Snap-to-Pin
                        net: "DRAM_DQ0".into(),
                        size_mm: 0.3,
                        is_through: false,
                    },
                    RawPin {
                        number: "B1".into(),
                        xy_mm: [50.0, 60.0],
                        net: "LPDDR_CLK_P".into(),
                        size_mm: 0.3,
                        is_through: false,
                    },
                ],
            }],
            selection: Default::default(),
            ref_tracks: vec![],
        };

        let ir = RawExtractIr {
            ok: true,
            version: 1,
            source_design_name: "src".into(),
            source_design_path: "src.brd".into(),
            source_units: "mils".into(),
            auto_gnd_via_count: 0,
            stackup: src_ctx.stackup.clone(),
            diff_pairs: src_ctx.diff_pairs.clone(),
            clines: vec![
                RawCline {
                    id: 1,
                    net: "DDR_D0".into(),
                    layer: "TOP".into(),
                    is_fixed: false,
                    segments: vec![RawSegment {
                        kind: "line".into(),
                        start_mm: [10.0, 10.0],
                        end_mm: [10.0, 15.0],
                        center_mm: None,
                        radius_mm: None,
                        is_clockwise: None,
                        width_mm: 0.1,
                    }],
                },
                RawCline {
                    id: 2,
                    net: "DDR_CK_P".into(),
                    layer: "TOP".into(),
                    is_fixed: false,
                    segments: vec![RawSegment {
                        kind: "line".into(),
                        start_mm: [20.0, 10.0],
                        end_mm: [20.0, 14.0],
                        center_mm: None,
                        radius_mm: None,
                        is_clockwise: None,
                        width_mm: 0.1,
                    }],
                },
                RawCline {
                    id: 3,
                    net: "DDR_CK_N".into(),
                    layer: "TOP".into(),
                    is_fixed: false,
                    segments: vec![RawSegment {
                        kind: "arc".into(),
                        start_mm: [21.0, 10.0],
                        end_mm: [22.0, 11.0],
                        center_mm: Some([21.0, 11.0]),
                        radius_mm: Some(1.0),
                        is_clockwise: Some(false),
                        width_mm: 0.1,
                    }],
                },
            ],
            vias: vec![],
            padstacks: vec![],
            bbox_mm: [10.0, 10.0, 21.0, 15.0],
        };

        let payload = RouteCopyPreviewPayload {
            transform: RouteCopyAlignTransform {
                mode: "dual_pin".into(),
                source_refdes: "U1".into(),
                target_refdes: "U20".into(),
                source_pin1: "A1".into(),
                target_pin1: "A1".into(),
                source_pin2: "B1".into(),
                target_pin2: "B1".into(),
                ..Default::default()
            },
            recompute_layers: true,
            recompute_nets: true,
            ..Default::default()
        };

        let plan = evaluate_plan(&ir, &src_ctx, &dst_ctx, &payload);
        assert!((plan.effective_transform.angle_deg - 90.0).abs() < 0.2);

        // Anchor pin mapping resolves DDR_D0 -> DRAM_DQ0, and diff_partner resolves DDR_CK_N -> LPDDR_CLK_N
        let d0 = plan.net_mappings.iter().find(|r| r.source_net == "DDR_D0").unwrap();
        assert_eq!(d0.target_net.as_deref(), Some("DRAM_DQ0"));
        assert_eq!(d0.match_source, "anchor_pin");

        let ckn = plan.net_mappings.iter().find(|r| r.source_net == "DDR_CK_N").unwrap();
        assert_eq!(ckn.target_net.as_deref(), Some("LPDDR_CLK_N"));

        // Snap-to-Pin snaps start of DDR_D0 onto U20.A1 and DDR_CK_P onto U20.B1
        assert_eq!(plan.stats.snapped_endpoints, 2);
        assert!((plan.clines[0].segments[0].x1 - 50.0).abs() < 1e-6);
        assert!((plan.clines[0].segments[0].y1 - 50.02).abs() < 1e-6);

        // Commit IL emits valid DPL S-expression (leading nil!) containing both 'line and 'arc
        let il = emit_commit_plan_il(&plan, &dst_ctx, &payload.options);
        assert!(il.contains("boomflow_rc_plan = list(nil"));
        assert!(il.contains("'line"));
        assert!(il.contains("'arc"));
        assert!(il.contains("\"DRAM_DQ0\""));
    }
}
