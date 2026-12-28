//! BoomFlow 2.5D DC IR Drop & Via Current Analysis Engine.
//!
//! Pure-Rust multi-layer Finite Volume Method (FVM) electrical + weakly coupled
//! thermal solver with runtime physics verification (KCL conservation, power balance,
//! dual-mesh convergence uncertainty, worst-case process corner) and live Cadence
//! Allegro SKILL extraction + spotlight focus.

pub mod demos;
pub mod solver;
pub mod triangulate;

use std::{
    collections::{BTreeMap, HashMap},
    fs,
    path::PathBuf,
    sync::Mutex,
    time::{SystemTime, UNIX_EPOCH},
};

use serde::{Deserialize, Serialize};
use serde_json::Value;
use tauri::AppHandle;

use crate::{
    bridge,
    error::{CommandError, CommandResult},
    util::{ascii_temp_dir, parse_allegro_json_bytes, parse_skill_json_ok},
};

const SKILL_TOOL_NAME: &str = "dc_ir";

// =============================================================================
// Public DTOs (1:1 TypeScript contracts exported via ts-rs)
// =============================================================================

#[derive(Debug, Clone, Serialize, Deserialize)]
#[cfg_attr(feature = "ts-export", derive(ts_rs::TS))]
#[serde(rename_all = "camelCase")]
pub struct DcIrLayerSpec {
    pub index: usize,
    pub name: String,
    pub thickness_mm: f64,
    pub z_mm: f64,
    pub dielectric_below_mm: f64,
    #[serde(default)]
    pub is_plane: bool,
    #[serde(default)]
    pub is_negative: bool,
    #[serde(default)]
    pub estimated_thickness: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[cfg_attr(feature = "ts-export", derive(ts_rs::TS))]
#[serde(rename_all = "camelCase")]
pub struct DcIrNetSummary {
    pub name: String,
    pub score: i32,
    pub shape_count: u32,
    pub via_count: u32,
    pub pin_count: u32,
    pub cline_count: u32,
    pub copper_area_mm2: f64,
    pub is_ground: bool,
    #[serde(default)]
    pub unconnected_count: u32,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[cfg_attr(feature = "ts-export", derive(ts_rs::TS))]
#[serde(rename_all = "camelCase")]
pub struct DcIrBoardContext {
    pub design_name: String,
    pub design_path: String,
    pub units: String,
    pub accuracy: i32,
    pub allegro_version: String,
    pub board_bbox_mm: [f64; 4],
    #[serde(default)]
    pub layers: Vec<DcIrLayerSpec>,
    #[serde(default)]
    pub nets: Vec<DcIrNetSummary>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[cfg_attr(feature = "ts-export", derive(ts_rs::TS))]
#[serde(rename_all = "camelCase")]
pub struct DcIrPolygon {
    pub layer_index: usize,
    pub outer: Vec<[f64; 2]>,
    #[serde(default)]
    pub holes: Vec<Vec<[f64; 2]>>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[cfg_attr(feature = "ts-export", derive(ts_rs::TS))]
#[serde(rename_all = "camelCase")]
pub struct DcIrTrace {
    pub layer_index: usize,
    pub x1: f64,
    pub y1: f64,
    pub x2: f64,
    pub y2: f64,
    pub width_mm: f64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[cfg_attr(feature = "ts-export", derive(ts_rs::TS))]
#[serde(rename_all = "camelCase")]
pub struct DcIrVia {
    pub id: String,
    pub padstack: String,
    pub x_mm: f64,
    pub y_mm: f64,
    pub drill_mm: f64,
    pub pad_mm: f64,
    pub start_layer: usize,
    pub end_layer: usize,
    #[serde(default)]
    pub estimated_drill: bool,
}

fn default_pin_shape() -> String {
    "rect".to_string()
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[cfg_attr(feature = "ts-export", derive(ts_rs::TS))]
#[serde(rename_all = "camelCase")]
pub struct DcIrPin {
    pub refdes: String,
    pub pin_number: String,
    #[serde(default)]
    pub comp_value: String,
    #[serde(default)]
    pub package_name: String,
    pub x_mm: f64,
    pub y_mm: f64,
    pub width_mm: f64,
    pub height_mm: f64,
    pub start_layer: usize,
    pub end_layer: usize,
    #[serde(default)]
    pub is_through: bool,
    /// Pad figure type: "circle" | "rect" | "oblong" | "rounded_rect" | "octagon" | "polygon".
    #[serde(default = "default_pin_shape")]
    pub shape: String,
    #[serde(default)]
    pub rotation_deg: f64,
    /// Optional exact world-mm contour polygon for custom Allegro SHAPE / rotated pads.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub outline: Vec<[f64; 2]>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "ts-export", derive(ts_rs::TS))]
#[serde(rename_all = "snake_case")]
pub enum DcIrTerminalRole {
    Vrm,
    Sink,
    Passive,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[cfg_attr(feature = "ts-export", derive(ts_rs::TS))]
#[serde(rename_all = "camelCase")]
pub struct DcIrComponentGroup {
    pub refdes: String,
    pub comp_value: String,
    pub package_name: String,
    pub pin_count: usize,
    pub center_x_mm: f64,
    pub center_y_mm: f64,
    pub primary_layer: usize,
    pub guessed_role: DcIrTerminalRole,
    pub suggested_current_a: f64,
    pub is_series_suspect: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[cfg_attr(feature = "ts-export", derive(ts_rs::TS))]
#[serde(rename_all = "camelCase")]
pub struct DcIrNetGeometry {
    pub source_id: String,
    pub is_demo: bool,
    pub design_name: String,
    pub design_path: String,
    pub net_name: String,
    pub nominal_voltage_v: f64,
    pub board_bbox_mm: [f64; 4],
    pub layers: Vec<DcIrLayerSpec>,
    pub shapes: Vec<DcIrPolygon>,
    pub traces: Vec<DcIrTrace>,
    pub vias: Vec<DcIrVia>,
    pub pins: Vec<DcIrPin>,
    #[serde(default)]
    pub shape_count: usize,
    #[serde(default)]
    pub trace_count: usize,
    #[serde(default)]
    pub via_count: usize,
    #[serde(default)]
    pub pin_count: usize,
    pub components: Vec<DcIrComponentGroup>,
    #[serde(default)]
    pub notes: Vec<String>,
    /// Optional exact analytical voltage drop (mV) for built-in verification benchmarks.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub analytical_drop_mv: Option<f64>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[cfg_attr(feature = "ts-export", derive(ts_rs::TS))]
#[serde(rename_all = "camelCase")]
pub struct DcIrDemoInfo {
    pub id: String,
    pub name: String,
    pub subtitle: String,
    pub layer_count: usize,
    pub net_name: String,
    pub nominal_voltage_v: f64,
    pub total_current_a: f64,
    pub is_benchmark: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[cfg_attr(feature = "ts-export", derive(ts_rs::TS))]
#[serde(rename_all = "camelCase")]
pub struct DcIrTerminalSpec {
    pub refdes: String,
    pub role: DcIrTerminalRole,
    /// For VRM: regulated voltage (V). Ignored for Sink/Passive.
    pub voltage_v: f64,
    /// For Sink: load draw current (A). Ignored for VRM/Passive.
    pub current_a: f64,
    /// Optional contact/sense resistance (mOhm) for VRM.
    #[serde(default)]
    pub contact_mohm: f64,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "ts-export", derive(ts_rs::TS))]
#[serde(rename_all = "snake_case")]
pub enum DcIrMeshQuality {
    Fast,
    Standard,
    Fine,
}

impl Default for DcIrMeshQuality {
    fn default() -> Self {
        Self::Standard
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[cfg_attr(feature = "ts-export", derive(ts_rs::TS))]
#[serde(rename_all = "camelCase")]
pub struct DcIrSolverOptions {
    #[serde(default)]
    pub mesh_quality: DcIrMeshQuality,
    /// Reference copper conductivity at 20 C in S/m (default 5.8e7 = 100% IACS).
    #[serde(default = "default_copper_conductivity")]
    pub copper_conductivity_s_m: f64,
    /// Via barrel copper plating thickness in um (default 20 um).
    #[serde(default = "default_via_plating_um")]
    pub via_plating_um: f64,
    /// Treat vias as solid copper-filled barrels.
    #[serde(default)]
    pub solid_filled_vias: bool,
    /// Ambient board temperature in C (default 25 C).
    #[serde(default = "default_ambient_temp_c")]
    pub ambient_temp_c: f64,
    /// Enable 2.5D Joule-heating electro-thermal coupling iterations.
    #[serde(default = "default_true")]
    pub thermal_coupling: bool,
    /// Run secondary coarse-mesh verification to quantify discretization uncertainty.
    #[serde(default = "default_true")]
    pub run_convergence_check: bool,
    /// Run worst-case manufacturing corner (copper -10%, 18um plating, +25C ambient).
    #[serde(default = "default_true")]
    pub run_corner_analysis: bool,
    /// Maximum allowed IR drop pass threshold in % of nominal voltage (default 3%).
    #[serde(default = "default_max_drop_pct")]
    pub max_drop_pct_limit: f64,
    /// Maximum allowed trace/plane current density in A/mm^2 (default 35 A/mm^2).
    #[serde(default = "default_max_j_limit")]
    pub max_j_a_per_mm2_limit: f64,
    /// Allowed via temperature rise in C for IPC-2152 ampacity rating (default 20 C).
    #[serde(default = "default_via_temp_rise_c")]
    pub via_temp_rise_limit_c: f64,
}

fn default_copper_conductivity() -> f64 {
    5.8e7
}
fn default_via_plating_um() -> f64 {
    20.0
}
fn default_ambient_temp_c() -> f64 {
    25.0
}
fn default_true() -> bool {
    true
}
fn default_max_drop_pct() -> f64 {
    3.0
}
fn default_max_j_limit() -> f64 {
    35.0
}
fn default_via_temp_rise_c() -> f64 {
    20.0
}

impl Default for DcIrSolverOptions {
    fn default() -> Self {
        Self {
            mesh_quality: DcIrMeshQuality::Standard,
            copper_conductivity_s_m: default_copper_conductivity(),
            via_plating_um: default_via_plating_um(),
            solid_filled_vias: false,
            ambient_temp_c: default_ambient_temp_c(),
            thermal_coupling: true,
            run_convergence_check: true,
            run_corner_analysis: true,
            max_drop_pct_limit: default_max_drop_pct(),
            max_j_a_per_mm2_limit: default_max_j_limit(),
            via_temp_rise_limit_c: default_via_temp_rise_c(),
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[cfg_attr(feature = "ts-export", derive(ts_rs::TS))]
#[serde(rename_all = "camelCase")]
pub struct DcIrExtractNetPayload {
    pub net_name: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[cfg_attr(feature = "ts-export", derive(ts_rs::TS))]
#[serde(rename_all = "camelCase")]
pub struct DcIrLoadDemoPayload {
    pub demo_id: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[cfg_attr(feature = "ts-export", derive(ts_rs::TS))]
#[serde(rename_all = "camelCase")]
pub struct DcIrSolvePayload {
    /// If omitted, solves the currently loaded geometry cached in `DcIrState`.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub geometry: Option<DcIrNetGeometry>,
    pub terminals: Vec<DcIrTerminalSpec>,
    #[serde(default)]
    pub options: DcIrSolverOptions,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[cfg_attr(feature = "ts-export", derive(ts_rs::TS))]
#[serde(rename_all = "camelCase")]
pub struct DcIrFocusPayload {
    pub x_mm: f64,
    pub y_mm: f64,
    pub layer_name: String,
    #[serde(default = "default_zoom_radius")]
    pub zoom_radius_mm: f64,
    #[serde(default = "default_true")]
    pub spotlight_dim: bool,
}

fn default_zoom_radius() -> f64 {
    5.0
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[cfg_attr(feature = "ts-export", derive(ts_rs::TS))]
#[serde(rename_all = "camelCase")]
pub struct DcIrViaResult {
    pub id: String,
    pub padstack: String,
    pub x_mm: f64,
    pub y_mm: f64,
    pub drill_mm: f64,
    pub pad_mm: f64,
    pub start_layer: usize,
    pub end_layer: usize,
    pub start_layer_name: String,
    pub end_layer_name: String,
    pub z_start_mm: f64,
    pub z_end_mm: f64,
    /// Peak barrel segment current (A).
    pub current_a: f64,
    /// Signed current flow (+ means top->bottom, - means bottom->top).
    pub signed_current_a: f64,
    /// Barrel resistance across traversed span (mOhm).
    pub resistance_mohm: f64,
    /// Voltage drop across the via barrel (mV).
    pub voltage_drop_mv: f64,
    /// Joule heating power dissipated inside the via barrel (mW).
    pub power_mw: f64,
    /// IPC-2152 safe current rating (A) at configured temperature rise limit.
    pub ipc_limit_a: f64,
    /// Utilization ratio in percent (`current_a / ipc_limit_a * 100`).
    pub utilization_pct: f64,
    /// Estimated peak barrel temperature rise (C).
    pub temp_rise_c: f64,
    /// "pass" | "warn" | "fail"
    pub status: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[cfg_attr(feature = "ts-export", derive(ts_rs::TS))]
#[serde(rename_all = "camelCase")]
pub struct DcIrTerminalResult {
    pub refdes: String,
    pub role: DcIrTerminalRole,
    pub center_x_mm: f64,
    pub center_y_mm: f64,
    pub primary_layer: usize,
    pub primary_layer_name: String,
    pub target_voltage_v: f64,
    pub actual_avg_voltage_v: f64,
    pub actual_min_voltage_v: f64,
    pub ir_drop_mv: f64,
    pub ir_drop_pct: f64,
    pub current_a: f64,
    pub status: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[cfg_attr(feature = "ts-export", derive(ts_rs::TS))]
#[serde(rename_all = "camelCase")]
pub struct DcIrHotspot {
    pub id: String,
    pub kind: String, // "current_density" | "voltage_drop" | "temperature" | "via_overload"
    pub label: String,
    pub layer_index: usize,
    pub layer_name: String,
    pub x_mm: f64,
    pub y_mm: f64,
    pub z_mm: f64,
    pub value: f64,
    pub unit: String,
    pub severity: String, // "fail" | "warn" | "info"
    pub suggestion: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[cfg_attr(feature = "ts-export", derive(ts_rs::TS))]
#[serde(rename_all = "camelCase")]
pub struct DcIrStreamlinePoint {
    pub x_mm: f64,
    pub y_mm: f64,
    pub layer_index: usize,
    pub j_a_per_mm2: f64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[cfg_attr(feature = "ts-export", derive(ts_rs::TS))]
#[serde(rename_all = "camelCase")]
pub struct DcIrStreamline {
    pub layer_index: usize,
    pub points: Vec<DcIrStreamlinePoint>,
}

/// Compact per-layer field data encoded as Little-Endian base64 typed arrays
/// for instant 60 FPS WebGL 3D & Canvas 2D rendering.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[cfg_attr(feature = "ts-export", derive(ts_rs::TS))]
#[serde(rename_all = "camelCase")]
pub struct DcIrLayerFieldResult {
    pub layer_index: usize,
    pub layer_name: String,
    pub thickness_mm: f64,
    pub z_mm: f64,
    pub active_cells: usize,
    pub copper_area_mm2: f64,
    pub min_voltage_v: f64,
    pub max_voltage_v: f64,
    pub max_drop_mv: f64,
    pub max_j_a_per_mm2: f64,
    pub max_temp_rise_c: f64,
    pub power_loss_mw: f64,
    /// Base64 of `Uint8Array` of length `nx * ny` (0 = empty, 1 = active copper, 2 = disconnected island).
    pub mask_b64: String,
    /// Base64 of `Float32Array` of length `nx * ny` (voltage in V, NaN outside active copper).
    pub voltage_b64: String,
    /// Base64 of `Float32Array` of length `nx * ny` (IR drop in mV).
    pub drop_mv_b64: String,
    /// Base64 of `Float32Array` of length `nx * ny` (current density magnitude in A/mm^2).
    pub j_mag_b64: String,
    /// Base64 of `Float32Array` of length `nx * ny` (Jx in A/mm^2).
    pub jx_b64: String,
    /// Base64 of `Float32Array` of length `nx * ny` (Jy in A/mm^2).
    pub jy_b64: String,
    /// Base64 of `Float32Array` of length `nx * ny` (temperature rise dT in C).
    pub temp_rise_b64: String,
    /// Base64 of `Float32Array` of exact triangulated 2D CAD copper vertices `[x0,y0, x1,y1, x2,y2, ...]`.
    #[serde(default)]
    pub mesh_xy_b64: String,
    /// Base64 of `Float32Array` of CAD perimeter & circular hole wall edges `[x0,y0, x1,y1, nx,ny, ...]`.
    #[serde(default)]
    pub wall_seg_b64: String,
    /// Base64 of `Float32Array` of pin pad rectangles on this layer `[x, y, w, h, ...]`.
    #[serde(default)]
    pub pin_rects_b64: String,
    /// Exact CAD shapes (outer + holes) on this layer for true-vector 2D Canvas clipping & stroking.
    #[serde(default)]
    pub vector_shapes: Vec<DcIrPolygon>,
    /// Exact CAD traces on this layer for true-vector 2D Canvas rounded-endcap rendering.
    #[serde(default)]
    pub vector_traces: Vec<DcIrTrace>,
    /// 4-pass boundary-dilated scalar fields for artifact-free GPU `gl.LINEAR` bilinear texture sampling.
    #[serde(default)]
    pub padded_active_b64: String,
    #[serde(default)]
    pub padded_voltage_b64: String,
    #[serde(default)]
    pub padded_drop_mv_b64: String,
    #[serde(default)]
    pub padded_j_mag_b64: String,
    #[serde(default)]
    pub padded_temp_rise_b64: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[cfg_attr(feature = "ts-export", derive(ts_rs::TS))]
#[serde(rename_all = "camelCase")]
pub struct DcIrVerificationReport {
    /// Total VRM supply vs total Sink draw relative KCL error (%).
    pub kcl_error_pct: f64,
    /// Power conservation error: |P_vrm - (P_loss + P_sink)| / P_vrm (%).
    pub power_balance_error_pct: f64,
    /// Linear solver final relative residual ||r||_2 / ||b||_2.
    pub linear_residual: f64,
    /// Number of PCG iterations in final electro-thermal pass.
    pub pcg_iterations: usize,
    /// Number of electro-thermal iterations executed.
    pub thermal_iterations: usize,
    /// Whether dual-mesh convergence verification was run.
    pub convergence_checked: bool,
    /// Difference (%) between primary mesh and secondary coarser mesh max IR drop.
    pub mesh_convergence_diff_pct: Option<f64>,
    /// Estimated numerical discretization uncertainty (+/- mV).
    pub drop_uncertainty_mv: Option<f64>,
    /// "verified" | "marginal" | "unverified"
    pub convergence_status: String,
    /// Worst-case process corner max IR drop (mV).
    pub corner_worst_drop_mv: Option<f64>,
    /// Worst-case process corner max via utilization (%).
    pub corner_worst_via_util_pct: Option<f64>,
    /// Worst-case process corner max temperature rise (C).
    pub corner_worst_temp_rise_c: Option<f64>,
    /// Optional comparison against analytical closed-form solution (for benchmark boards).
    pub analytical_drop_mv: Option<f64>,
    pub analytical_error_pct: Option<f64>,
    /// Count of copper island cells disconnected from all VRM sources.
    pub disconnected_island_cells: usize,
    #[serde(default)]
    pub warnings: Vec<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[cfg_attr(feature = "ts-export", derive(ts_rs::TS))]
#[serde(rename_all = "camelCase")]
pub struct DcIrSummaryStats {
    pub nominal_voltage_v: f64,
    pub min_voltage_v: f64,
    pub max_voltage_v: f64,
    pub max_ir_drop_mv: f64,
    pub max_ir_drop_pct: f64,
    pub effective_path_resistance_mohm: f64,
    pub total_vrm_current_a: f64,
    pub total_sink_current_a: f64,
    pub total_copper_loss_mw: f64,
    pub total_via_loss_mw: f64,
    pub total_power_loss_mw: f64,
    pub max_j_a_per_mm2: f64,
    pub max_temp_rise_c: f64,
    pub peak_board_temp_c: f64,
    pub overloaded_via_count: usize,
    pub warning_via_count: usize,
    pub total_via_count: usize,
    pub total_active_cells: usize,
    pub total_dof: usize,
    pub solve_ms: u64,
    /// "pass" | "warn" | "fail"
    pub overall_status: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[cfg_attr(feature = "ts-export", derive(ts_rs::TS))]
#[serde(rename_all = "camelCase")]
pub struct DcIrSolveResult {
    pub design_name: String,
    pub net_name: String,
    pub is_demo: bool,
    pub board_bbox_mm: [f64; 4],
    pub origin_x_mm: f64,
    pub origin_y_mm: f64,
    pub pitch_mm: f64,
    pub nx: usize,
    pub ny: usize,
    pub total_stackup_height_mm: f64,
    pub summary: DcIrSummaryStats,
    pub verification: DcIrVerificationReport,
    pub layers: Vec<DcIrLayerFieldResult>,
    pub vias: Vec<DcIrViaResult>,
    pub terminals: Vec<DcIrTerminalResult>,
    pub hotspots: Vec<DcIrHotspot>,
    pub streamlines: Vec<DcIrStreamline>,
}

// =============================================================================
// Managed State
// =============================================================================

#[derive(Default)]
pub struct DcIrState {
    pub cached_geometry: Mutex<Option<DcIrNetGeometry>>,
}

impl DcIrState {
    pub fn new() -> Self {
        Self::default()
    }
}

// =============================================================================
// Helpers: Voltage & Component Role Heuristics
// =============================================================================

pub fn infer_nominal_voltage_from_net(net_name: &str) -> f64 {
    let u = net_name.to_uppercase();
    let patterns: &[(&[&str], f64)] = &[
        (&["24V", "+24", "P24V"], 24.0),
        (&["12V", "+12", "P12V"], 12.0),
        (&["5V0", "5V", "+5", "P5V", "VBUS"], 5.0),
        (&["4V0", "4.0V", "4V2", "VBAT", "VSYS"], 4.0),
        (&["3V3", "3.3V", "+3V3", "P3V3", "VCC3", "VDD3"], 3.3),
        (&["2V8", "2.8V"], 2.8),
        (&["2V5", "2.5V"], 2.5),
        (&["1V8", "1.8V", "P1V8", "VDD18"], 1.8),
        (&["1V5", "1.5V"], 1.5),
        (&["1V2", "1.2V", "P1V2", "VDD12"], 1.2),
        (&["1V1", "1.1V", "VDD2_DDR", "VDDQ_DDR"], 1.1),
        (&["1V0", "1.0V"], 1.0),
        (&["0V9", "0.9V", "VCORE", "VDD_CORE", "VDD2L"], 0.9),
        (&["0V8", "0.8V", "0V85", "VDD_GPU", "VDD_CPU", "VDD_NPU", "VDD_LOGIC"], 0.85),
    ];
    for (keys, v) in patterns {
        if keys.iter().any(|k| u.contains(k)) {
            return *v;
        }
    }
    3.3
}

pub fn group_pins_into_components(pins: &[DcIrPin]) -> Vec<DcIrComponentGroup> {
    let mut grouped: BTreeMap<String, Vec<&DcIrPin>> = BTreeMap::new();
    for p in pins {
        grouped.entry(p.refdes.clone()).or_default().push(p);
    }

    let mut groups: Vec<DcIrComponentGroup> = Vec::with_capacity(grouped.len());
    for (refdes, list) in grouped {
        let count = list.len();
        let cx = list.iter().map(|p| p.x_mm).sum::<f64>() / count as f64;
        let cy = list.iter().map(|p| p.y_mm).sum::<f64>() / count as f64;
        let primary_layer = list[0].start_layer;
        let comp_value = list[0].comp_value.clone();
        let package_name = list[0].package_name.clone();

        let ru = refdes.to_uppercase();
        let vu = comp_value.to_uppercase();
        let pu = package_name.to_uppercase();

        let is_series_suspect = ru.starts_with("FB")
            || ru.starts_with("BEAD")
            || (ru.starts_with('R') && (vu.contains("0R") || vu.contains("0.0") || vu.contains("0M") || vu == "0"));

        let is_cap_or_esd = ru.starts_with('C') || ru.starts_with('D') || ru.starts_with("TVS") || ru.starts_with("TP");

        let is_inductor = ru.starts_with('L') || pu.contains("IND");
        let is_connector = ru.starts_with('J') || ru.starts_with("CN") || ru.starts_with("CON") || pu.contains("CONN") || pu.contains("PWR_IN");
        let is_vrm_like = is_inductor
            || is_connector
            || ru.starts_with("VRM")
            || vu.contains("BUCK")
            || vu.contains("LDO")
            || vu.contains("DC-DC")
            || vu.contains("DCDC")
            || vu.contains("PMIC")
            || vu.contains("TPS")
            || vu.contains("MP2")
            || vu.contains("SY8");

        // Single-pin IC connections on an inductor-fed rail are usually FB/VSENSE pins, not heavy loads
        let guessed_role = if is_cap_or_esd || is_series_suspect {
            DcIrTerminalRole::Passive
        } else if is_vrm_like {
            DcIrTerminalRole::Vrm
        } else if (ru.starts_with('U') || ru.starts_with("IC")) && count >= 2 {
            DcIrTerminalRole::Sink
        } else if count >= 3 {
            DcIrTerminalRole::Sink
        } else {
            DcIrTerminalRole::Passive
        };

        let suggested_current_a = match guessed_role {
            DcIrTerminalRole::Sink => ((count as f64) * 0.45).clamp(0.5, 6.0).round() * 0.5 + 0.5,
            _ => 0.0,
        };

        groups.push(DcIrComponentGroup {
            refdes,
            comp_value,
            package_name,
            pin_count: count,
            center_x_mm: cx,
            center_y_mm: cy,
            primary_layer,
            guessed_role,
            suggested_current_a,
            is_series_suspect,
        });
    }

    // If power inductors (L*) exist on this rail, prefer only L* as VRM (preventing 1-pin PMIC FB sense pins from clamping voltage).
    // Otherwise if power connectors (J*/CN*) exist alongside downstream ICs, prefer connectors as VRM.
    let has_inductor_vrm = groups
        .iter()
        .any(|g| g.guessed_role == DcIrTerminalRole::Vrm && (g.refdes.to_uppercase().starts_with('L') || g.package_name.to_uppercase().contains("IND")));
    if has_inductor_vrm {
        for g in &mut groups {
            let is_ind = g.refdes.to_uppercase().starts_with('L') || g.package_name.to_uppercase().contains("IND");
            if g.guessed_role == DcIrTerminalRole::Vrm && !is_ind {
                g.guessed_role = if g.pin_count >= 2 {
                    DcIrTerminalRole::Sink
                } else {
                    DcIrTerminalRole::Passive
                };
            }
        }
    } else {
        let has_conn_vrm = groups
            .iter()
            .any(|g| g.guessed_role == DcIrTerminalRole::Vrm && (g.refdes.to_uppercase().starts_with('J') || g.package_name.to_uppercase().contains("CONN")));
        if has_conn_vrm {
            for g in &mut groups {
                let is_conn = g.refdes.to_uppercase().starts_with('J') || g.package_name.to_uppercase().contains("CONN");
                if g.guessed_role == DcIrTerminalRole::Vrm && !is_conn {
                    g.guessed_role = if g.pin_count >= 2 {
                        DcIrTerminalRole::Sink
                    } else {
                        DcIrTerminalRole::Passive
                    };
                    if g.guessed_role == DcIrTerminalRole::Sink && g.suggested_current_a <= 0.0 {
                        g.suggested_current_a = ((g.pin_count as f64) * 0.4).clamp(0.5, 5.0).round() * 0.5 + 0.5;
                    }
                }
            }
        }
    }

    // Guarantee at least one VRM and one Sink suggestion if there are >= 2 non-passive or total groups
    let has_vrm = groups.iter().any(|g| g.guessed_role == DcIrTerminalRole::Vrm);
    let has_sink = groups.iter().any(|g| g.guessed_role == DcIrTerminalRole::Sink);
    if !has_vrm {
        if let Some(first) = groups.iter_mut().find(|g| g.guessed_role != DcIrTerminalRole::Sink) {
            first.guessed_role = DcIrTerminalRole::Vrm;
        } else if let Some(first) = groups.first_mut() {
            first.guessed_role = DcIrTerminalRole::Vrm;
        }
    }
    if !has_sink {
        if let Some(cand) = groups
            .iter_mut()
            .filter(|g| g.guessed_role != DcIrTerminalRole::Vrm)
            .max_by_key(|g| g.pin_count)
        {
            cand.guessed_role = DcIrTerminalRole::Sink;
            if cand.suggested_current_a <= 0.0 {
                cand.suggested_current_a = 2.0;
            }
        }
    }

    // Sort: VRM first, then Sink (by pin_count desc), then Passive
    groups.sort_by(|a, b| {
        let rank = |r: DcIrTerminalRole| match r {
            DcIrTerminalRole::Vrm => 0,
            DcIrTerminalRole::Sink => 1,
            DcIrTerminalRole::Passive => 2,
        };
        rank(a.guessed_role)
            .cmp(&rank(b.guessed_role))
            .then_with(|| b.pin_count.cmp(&a.pin_count))
            .then_with(|| a.refdes.cmp(&b.refdes))
    });

    groups
}

// =============================================================================
// Allegro Live Bridge Entrypoints
// =============================================================================

fn dcir_err(code: &str, msg: impl Into<String>) -> CommandError {
    let text = msg.into();
    CommandError::new(code, text.clone(), text)
}

fn unique_temp_json(prefix: &str) -> CommandResult<PathBuf> {
    let dir = ascii_temp_dir().join("boomflow_dc_ir");
    fs::create_dir_all(&dir)
        .map_err(|e| dcir_err("DCIR_TEMP_IO", format!("Failed to create temp directory: {e}")))?;
    let nanos = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_nanos())
        .unwrap_or(0);
    Ok(dir.join(format!("{prefix}_{nanos}.json")))
}

pub fn get_board_context(app: &AppHandle) -> CommandResult<DcIrBoardContext> {
    let out_path = unique_temp_json("dcir_ctx")?;
    let expr = format!(
        "boomflow_dcir_get_context({})",
        bridge::to_skill_path_literal(&out_path.to_string_lossy())
    );
    let res = bridge::execute_allegro_expression(
        app,
        &expr,
        Some(SKILL_TOOL_NAME),
        Some("boomflow_dcir_get_context"),
        false,
        30_000,
    )?;
    let _ack = parse_skill_json_ok(
        &res,
        "DCIR_CONTEXT_INVALID",
        "Invalid Allegro response when reading DC IR context.",
        "DCIR_CONTEXT_FAILED",
        "Allegro failed to read DC IR board context.",
    )?;

    let bytes = fs::read(&out_path)
        .map_err(|e| dcir_err("DCIR_CONTEXT_READ", format!("Failed to read context JSON: {e}")))?;
    let _ = fs::remove_file(&out_path);
    let raw: Value = parse_allegro_json_bytes(&bytes)
        .map_err(|e| dcir_err("DCIR_CONTEXT_JSON", format!("Invalid DC IR context JSON: {e}")))?;
    if !raw.get("ok").and_then(Value::as_bool).unwrap_or(false) {
        let msg = raw
            .get("error")
            .and_then(Value::as_str)
            .unwrap_or("Unknown Allegro DC IR context error");
        return Err(dcir_err("DCIR_CONTEXT_ERR", msg));
    }

    let ctx: DcIrBoardContext = serde_json::from_value(raw).map_err(|e| {
        dcir_err(
            "DCIR_CONTEXT_PARSE",
            format!("Failed to deserialize DC IR board context: {e}"),
        )
    })?;
    Ok(ctx)
}

pub fn extract_live_net(
    app: &AppHandle,
    state: &DcIrState,
    net_name: &str,
) -> CommandResult<DcIrNetGeometry> {
    let trimmed = net_name.trim();
    if trimmed.is_empty() {
        return Err(dcir_err("DCIR_EMPTY_NET", "Net name cannot be empty."));
    }

    let out_path = unique_temp_json("dcir_net")?;
    let expr = format!(
        "boomflow_dcir_extract_net({} {})",
        bridge::to_skill_literal(trimmed),
        bridge::to_skill_path_literal(&out_path.to_string_lossy())
    );
    let res = bridge::execute_allegro_expression(
        app,
        &expr,
        Some(SKILL_TOOL_NAME),
        Some("boomflow_dcir_extract_net"),
        false,
        90_000,
    )?;
    let _ack = parse_skill_json_ok(
        &res,
        "DCIR_EXTRACT_INVALID",
        "Invalid Allegro response when extracting net geometry.",
        "DCIR_EXTRACT_FAILED",
        "Allegro failed to extract power-net geometry.",
    )?;

    let bytes = fs::read(&out_path).map_err(|e| {
        dcir_err("DCIR_EXTRACT_READ", format!("Failed to read net geometry JSON: {e}"))
    })?;
    let _ = fs::remove_file(&out_path);
    let raw: Value = parse_allegro_json_bytes(&bytes)
        .map_err(|e| dcir_err("DCIR_EXTRACT_JSON", format!("Invalid net geometry JSON: {e}")))?;
    if !raw.get("ok").and_then(Value::as_bool).unwrap_or(false) {
        let msg = raw
            .get("error")
            .and_then(Value::as_str)
            .unwrap_or("Failed to extract net geometry from Allegro");
        return Err(dcir_err("DCIR_EXTRACT_ERR", msg));
    }

    #[derive(Deserialize)]
    #[serde(rename_all = "camelCase")]
    struct RawExtract {
        design_name: String,
        design_path: String,
        net_name: String,
        board_bbox_mm: [f64; 4],
        layers: Vec<DcIrLayerSpec>,
        #[serde(default)]
        shapes: Vec<DcIrPolygon>,
        #[serde(default)]
        traces: Vec<DcIrTrace>,
        #[serde(default)]
        vias: Vec<DcIrVia>,
        #[serde(default)]
        pins: Vec<DcIrPin>,
    }

    let parsed: RawExtract = serde_json::from_value(raw)
        .map_err(|e| dcir_err("DCIR_EXTRACT_PARSE", format!("Failed to parse net geometry: {e}")))?;

    let mut notes = Vec::new();
    let est_layers: Vec<String> = parsed
        .layers
        .iter()
        .filter(|l| l.estimated_thickness)
        .map(|l| l.name.clone())
        .collect();
    if !est_layers.is_empty() {
        notes.push(format!(
            "Layers missing thickness in Allegro Cross-Section (defaulted to 1oz / 0.035mm): {}",
            est_layers.join(", ")
        ));
    }
    let neg_layers: Vec<String> = parsed
        .layers
        .iter()
        .filter(|l| l.is_negative)
        .map(|l| l.name.clone())
        .collect();
    if !neg_layers.is_empty() {
        notes.push(format!(
            "Negative-artwork plane layers detected ({}); positive dynamic copper polygons are preferred for exact void fidelity.",
            neg_layers.join(", ")
        ));
    }
    let est_via_count = parsed.vias.iter().filter(|v| v.estimated_drill).count();
    if est_via_count > 0 {
        notes.push(format!(
            "{est_via_count} via(s) had missing drill metadata and defaulted to 0.30 mm drill."
        ));
    }

    let components = group_pins_into_components(&parsed.pins);
    let series_refs: Vec<String> = components
        .iter()
        .filter(|c| c.is_series_suspect)
        .map(|c| c.refdes.clone())
        .collect();
    if !series_refs.is_empty() {
        notes.push(format!(
            "Detected series/filter components on this net ({}); verify whether downstream rail segments are isolated across beads/shunts.",
            series_refs.join(", ")
        ));
    }

    let shape_count = parsed.shapes.len();
    let trace_count = parsed.traces.len();
    let via_count = parsed.vias.len();
    let pin_count = parsed.pins.len();
    let nominal_voltage_v = infer_nominal_voltage_from_net(&parsed.net_name);
    let geom = DcIrNetGeometry {
        source_id: format!("allegro:{}", parsed.net_name),
        is_demo: false,
        design_name: parsed.design_name,
        design_path: parsed.design_path,
        net_name: parsed.net_name,
        nominal_voltage_v,
        board_bbox_mm: parsed.board_bbox_mm,
        layers: parsed.layers,
        shapes: parsed.shapes,
        traces: parsed.traces,
        vias: parsed.vias,
        pins: parsed.pins,
        shape_count,
        trace_count,
        via_count,
        pin_count,
        components,
        notes,
        analytical_drop_mv: None,
    };

    if let Ok(mut guard) = state.cached_geometry.lock() {
        *guard = Some(geom.clone());
    }
    Ok(geom)
}

impl DcIrNetGeometry {
    /// Returns a lightweight metadata clone without heavy raw polygons/traces/pins
    /// so Tauri IPC never serializes multi-megabyte raw CAD arrays into the WebView
    /// (full geometry stays cached in `DcIrState` on the Rust side).
    pub fn to_ipc_summary(&self) -> Self {
        Self {
            source_id: self.source_id.clone(),
            is_demo: self.is_demo,
            design_name: self.design_name.clone(),
            design_path: self.design_path.clone(),
            net_name: self.net_name.clone(),
            nominal_voltage_v: self.nominal_voltage_v,
            board_bbox_mm: self.board_bbox_mm,
            layers: self.layers.clone(),
            shapes: Vec::new(),
            traces: Vec::new(),
            vias: Vec::new(),
            pins: Vec::new(),
            shape_count: self.shape_count.max(self.shapes.len()),
            trace_count: self.trace_count.max(self.traces.len()),
            via_count: self.via_count.max(self.vias.len()),
            pin_count: self.pin_count.max(self.pins.len()),
            components: self.components.clone(),
            notes: self.notes.clone(),
            analytical_drop_mv: self.analytical_drop_mv,
        }
    }
}

pub fn load_demo_board(state: &DcIrState, demo_id: &str) -> CommandResult<DcIrNetGeometry> {
    let geom = demos::build_demo_geometry(demo_id)
        .ok_or_else(|| dcir_err("DCIR_DEMO_NOT_FOUND", format!("Unknown demo board: {demo_id}")))?;
    if let Ok(mut guard) = state.cached_geometry.lock() {
        *guard = Some(geom.clone());
    }
    Ok(geom)
}

pub fn solve_request(state: &DcIrState, payload: DcIrSolvePayload) -> CommandResult<DcIrSolveResult> {
    let geom = match payload.geometry {
        Some(g) => {
            if let Ok(mut guard) = state.cached_geometry.lock() {
                *guard = Some(g.clone());
            }
            g
        }
        None => state
            .cached_geometry
            .lock()
            .ok()
            .and_then(|g| g.clone())
            .ok_or_else(|| {
                dcir_err(
                    "DCIR_NO_GEOMETRY",
                    "No PCB power-net geometry loaded. Extract a live Allegro net or load a demo board first.",
                )
            })?,
    };

    solver::solve_dc_ir(&geom, &payload.terminals, &payload.options)
}

pub fn focus_point_in_allegro(app: &AppHandle, payload: DcIrFocusPayload) -> CommandResult<()> {
    let expr = format!(
        "boomflow_dcir_focus_point({:.4} {:.4} {} {:.4} {})",
        payload.x_mm,
        payload.y_mm,
        bridge::to_skill_literal(&payload.layer_name),
        payload.zoom_radius_mm.clamp(1.5, 40.0),
        if payload.spotlight_dim { "t" } else { "nil" }
    );
    let res = bridge::execute_allegro_expression(
        app,
        &expr,
        Some(SKILL_TOOL_NAME),
        Some("boomflow_dcir_focus_point"),
        false,
        15_000,
    )?;
    let _ = parse_skill_json_ok(
        &res,
        "DCIR_FOCUS_INVALID",
        "Invalid Allegro response when focusing DC IR hotspot.",
        "DCIR_FOCUS_FAILED",
        "Allegro failed to focus DC IR coordinate.",
    )?;
    Ok(())
}

pub fn clear_highlight_in_allegro(app: &AppHandle) -> CommandResult<()> {
    let res = bridge::execute_allegro_expression(
        app,
        "boomflow_dcir_clear_highlight()",
        Some(SKILL_TOOL_NAME),
        Some("boomflow_dcir_clear_highlight"),
        false,
        10_000,
    )?;
    let _ = parse_skill_json_ok(
        &res,
        "DCIR_CLEAR_HL_INVALID",
        "Invalid Allegro response when clearing DC IR highlights.",
        "DCIR_CLEAR_HL_FAILED",
        "Allegro failed to clear DC IR highlights.",
    )?;
    Ok(())
}

/// Helper map for fast pin lookup by refdes.
pub(crate) fn pins_by_refdes(geom: &DcIrNetGeometry) -> HashMap<String, Vec<&DcIrPin>> {
    let mut map: HashMap<String, Vec<&DcIrPin>> = HashMap::new();
    for p in &geom.pins {
        map.entry(p.refdes.clone()).or_default().push(p);
    }
    map
}
