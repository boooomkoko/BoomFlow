//! BoomFlow Allegro Stackup & Impedance Constraint Manager Engine.
//!
//! End-to-end PCB board setup pipeline:
//!   1. Import stackup from built-in fab presets (JLCPCB / HQPCB / High-Speed),
//!      Excel `.xlsx`, CSV/TSV/clipboard tables, Allegro `.tcf`/`.tcfx`/`.xml`,
//!      KiCad `.kicad_pcb`, JSON profiles, AI Vision screenshots/PDFs, or live Allegro `.brd`.
//!   2. Solve exact single-ended & differential trace widths/spacings for every signal
//!      layer using a 2D Non-Uniform Finite-Volume Electrostatic Field Solver (`solver.rs`).
//!   3. Emit an atomic S-expression SKILL plan and execute via `Cadence/allegro/tools/stackup_manager.il`
//!      to update Allegro Cross-Section AND populate Physical CSets, Spacing CSets,
//!      optional Net Classes, and optional Electrical CSets — with 1-click Undo!

pub mod importer;
pub mod presets;
pub mod solver;

use std::{
    collections::{HashMap, HashSet},
    fs,
    path::PathBuf,
    sync::Mutex,
    time::{SystemTime, UNIX_EPOCH},
};

use rayon::prelude::*;
use serde::{Deserialize, Serialize};
use serde_json::Value;
use tauri::AppHandle;

use crate::{
    bridge,
    error::{CommandError, CommandResult},
    util::{ascii_temp_dir, parse_allegro_json_bytes, parse_skill_json_ok},
};

use self::solver::{extract_layer_geometry, solve_forward_2d, synthesize_rule_for_layer, MIL_PER_MM, MM_PER_MIL};

const SKILL_TOOL_NAME: &str = "stackup_manager";

#[derive(Default)]
pub struct StackupState {
    #[allow(dead_code)]
    pub last_plan_path: Mutex<Option<PathBuf>>,
}

impl StackupState {
    pub fn new() -> Self {
        Self::default()
    }
}

// =============================================================================
// Public DTOs (1:1 TypeScript contracts exported via ts-rs)
// =============================================================================

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "ts-export", derive(ts_rs::TS))]
#[serde(rename_all = "snake_case")]
pub enum StackupLayerRole {
    SolderMask,
    Signal,
    Plane,
    Prepreg,
    Core,
    Dielectric,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "ts-export", derive(ts_rs::TS))]
#[serde(rename_all = "snake_case")]
pub enum ImpedanceTargetMode {
    SingleEnded,
    Differential,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "ts-export", derive(ts_rs::TS))]
#[serde(rename_all = "snake_case")]
pub enum ImpedanceTopology {
    Microstrip,
    CoatedMicrostrip,
    EmbeddedMicrostrip,
    Stripline,
    AsymmetricStripline,
    CoplanarMicrostrip,
    CoplanarStripline,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[cfg_attr(feature = "ts-export", derive(ts_rs::TS))]
#[serde(rename_all = "camelCase")]
pub struct StackupLayer {
    pub id: String,
    pub name: String,
    pub role: StackupLayerRole,
    pub material: String,
    pub thickness_mm: f64,
    pub dk: f64,
    pub df: f64,
    pub copper_oz: Option<f64>,
    #[serde(default)]
    pub is_negative: bool,
    #[serde(default = "default_conductivity")]
    pub conductivity: f64,
    #[serde(default = "default_etch_factor")]
    pub etch_factor: f64,
    #[serde(default)]
    pub notes: String,
}

fn default_conductivity() -> f64 {
    595_900.0
}

fn default_etch_factor() -> f64 {
    80.0
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[cfg_attr(feature = "ts-export", derive(ts_rs::TS))]
#[serde(rename_all = "camelCase")]
pub struct StackupPreset {
    pub id: String,
    pub vendor: String,
    pub name: String,
    pub description: String,
    pub layer_count: usize,
    pub nominal_thickness_mm: f64,
    pub min_trace_mil: f64,
    pub min_space_mil: f64,
    pub layers: Vec<StackupLayer>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[cfg_attr(feature = "ts-export", derive(ts_rs::TS))]
#[serde(rename_all = "camelCase")]
pub struct ImpedanceRuleConfig {
    pub id: String,
    pub name: String,
    pub mode: ImpedanceTargetMode,
    pub target_ohm: f64,
    pub preferred_spacing_mm: Option<f64>,
    pub spacing_ratio: Option<f64>,
    pub coplanar_gap_mm: Option<f64>,
    pub topology_override: Option<ImpedanceTopology>,
    #[serde(default = "default_true")]
    pub enabled: bool,
    #[serde(default)]
    pub create_spacing_cset: bool,
    #[serde(default = "default_spacing_mult")]
    pub spacing_multiplier: f64,
    #[serde(default)]
    pub description: String,
}

fn default_true() -> bool {
    true
}

fn default_spacing_mult() -> f64 {
    3.0
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[cfg_attr(feature = "ts-export", derive(ts_rs::TS))]
#[serde(rename_all = "camelCase")]
pub struct SolverOptions {
    #[serde(default = "default_min_trace_mm")]
    pub min_trace_width_mm: f64,
    #[serde(default = "default_min_space_mm")]
    pub min_trace_space_mm: f64,
    #[serde(default = "default_grid_step_mil")]
    pub grid_step_mil: f64,
    #[serde(default = "default_true")]
    pub include_solder_mask: bool,
    #[serde(default = "default_sm_c1")]
    pub solder_mask_c1_mm: f64,
    #[serde(default = "default_sm_c2")]
    pub solder_mask_c2_mm: f64,
    #[serde(default = "default_sm_dk")]
    pub solder_mask_dk: f64,
    #[serde(default = "default_etch_factor")]
    pub etch_angle_deg: f64,
    #[serde(default = "default_tol_pct")]
    pub tolerance_pct: f64,
}

fn default_min_trace_mm() -> f64 {
    3.5 * MM_PER_MIL
}
fn default_min_space_mm() -> f64 {
    3.5 * MM_PER_MIL
}
fn default_grid_step_mil() -> f64 {
    0.05
}
fn default_sm_c1() -> f64 {
    0.020
}
fn default_sm_c2() -> f64 {
    0.015
}
fn default_sm_dk() -> f64 {
    3.8
}
fn default_tol_pct() -> f64 {
    5.0
}

impl Default for SolverOptions {
    fn default() -> Self {
        Self {
            min_trace_width_mm: default_min_trace_mm(),
            min_trace_space_mm: default_min_space_mm(),
            grid_step_mil: default_grid_step_mil(),
            include_solder_mask: true,
            solder_mask_c1_mm: default_sm_c1(),
            solder_mask_c2_mm: default_sm_c2(),
            solder_mask_dk: default_sm_dk(),
            etch_angle_deg: default_etch_factor(),
            tolerance_pct: default_tol_pct(),
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[cfg_attr(feature = "ts-export", derive(ts_rs::TS))]
#[serde(rename_all = "camelCase")]
pub struct CellManualOverride {
    pub rule_id: String,
    pub layer_name: String,
    pub width_mm: Option<f64>,
    pub spacing_mm: Option<f64>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[cfg_attr(feature = "ts-export", derive(ts_rs::TS))]
#[serde(rename_all = "camelCase")]
pub struct ImpedanceSolvedCell {
    pub rule_id: String,
    pub rule_name: String,
    pub layer_name: String,
    pub mode: ImpedanceTargetMode,
    pub topology: ImpedanceTopology,
    pub ref_plane_1: Option<String>,
    pub ref_plane_2: Option<String>,
    pub target_ohm: f64,
    pub width_mm: f64,
    pub width_mil: f64,
    pub spacing_mm: f64,
    pub spacing_mil: f64,
    pub coplanar_gap_mm: Option<f64>,
    pub achieved_ohm: f64,
    pub error_pct: f64,
    pub z0_ohm: f64,
    pub zodd_ohm: f64,
    pub zeven_ohm: f64,
    pub zcomm_ohm: f64,
    pub coupling_pct: f64,
    pub er_eff: f64,
    pub delay_ps_per_mm: f64,
    pub delay_ps_per_in: f64,
    pub l_nh_per_in: f64,
    pub c_pf_per_in: f64,
    pub is_manual_override: bool,
    pub warning: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[cfg_attr(feature = "ts-export", derive(ts_rs::TS))]
#[serde(rename_all = "camelCase")]
pub struct StackupSolveMatrixPayload {
    pub layers: Vec<StackupLayer>,
    pub rules: Vec<ImpedanceRuleConfig>,
    pub options: SolverOptions,
    #[serde(default)]
    pub overrides: Vec<CellManualOverride>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[cfg_attr(feature = "ts-export", derive(ts_rs::TS))]
#[serde(rename_all = "camelCase")]
pub struct StackupSolveMatrixResult {
    pub signal_layers: Vec<String>,
    pub cells: Vec<ImpedanceSolvedCell>,
    pub total_thickness_mm: f64,
    pub total_thickness_mil: f64,
    pub copper_layer_count: usize,
    pub signal_layer_count: usize,
    pub plane_layer_count: usize,
    pub is_symmetric: bool,
    pub elapsed_ms: u64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[cfg_attr(feature = "ts-export", derive(ts_rs::TS))]
#[serde(rename_all = "camelCase")]
pub struct StackupSolveSinglePayload {
    pub layers: Vec<StackupLayer>,
    pub layer_name: String,
    pub mode: ImpedanceTargetMode,
    pub topology_override: Option<ImpedanceTopology>,
    pub solve_for_width: bool,
    pub target_ohm: f64,
    pub width_mm: f64,
    pub spacing_mm: f64,
    pub coplanar_gap_mm: Option<f64>,
    pub options: SolverOptions,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[cfg_attr(feature = "ts-export", derive(ts_rs::TS))]
#[serde(rename_all = "camelCase")]
pub struct SpacingConfig {
    #[serde(default = "default_true")]
    pub update_default_spacing: bool,
    pub line_line_mm: f64,
    pub line_shape_mm: f64,
    pub line_via_mm: f64,
    pub line_smd_mm: f64,
    pub line_thru_mm: f64,
    pub shape_shape_mm: f64,
    pub via_via_mm: f64,
    pub via_shape_mm: f64,
    pub hole_line_mm: f64,
    pub hole_shape_mm: f64,
}

impl Default for SpacingConfig {
    fn default() -> Self {
        presets::default_spacing_config(4.0)
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[cfg_attr(feature = "ts-export", derive(ts_rs::TS))]
#[serde(rename_all = "camelCase")]
pub struct StackupBoardLayerSummary {
    pub position: i32,
    pub name: String,
    pub role: StackupLayerRole,
    pub layer_type: String,
    pub material: String,
    pub thickness_mm: f64,
    pub dk: f64,
    pub df: f64,
    pub conductivity: f64,
    pub is_negative: bool,
    pub etch_object_count: usize,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[cfg_attr(feature = "ts-export", derive(ts_rs::TS))]
#[serde(rename_all = "camelCase")]
pub struct StackupBoardCsetSummary {
    pub name: String,
    pub is_locked: bool,
    pub top_width_mil: Option<f64>,
    pub top_dp_gap_mil: Option<f64>,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[cfg_attr(feature = "ts-export", derive(ts_rs::TS))]
#[serde(rename_all = "camelCase")]
pub struct StackupBoardContext {
    pub design_name: String,
    pub design_path: String,
    pub allegro_version: String,
    pub units: String,
    pub accuracy: i32,
    pub mm_per_uu: f64,
    pub uu_per_mm: f64,
    pub supports_modern_xsection: bool,
    pub has_undo: bool,
    pub total_thickness_mm: f64,
    pub layers: Vec<StackupBoardLayerSummary>,
    pub imported_layers: Vec<StackupLayer>,
    pub physical_csets: Vec<StackupBoardCsetSummary>,
    pub spacing_csets: Vec<String>,
    pub electrical_csets: Vec<String>,
    pub net_classes: Vec<String>,
    pub diff_pair_count: usize,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[cfg_attr(feature = "ts-export", derive(ts_rs::TS))]
#[serde(rename_all = "camelCase")]
pub struct StackupImportFilePayload {
    pub path: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[cfg_attr(feature = "ts-export", derive(ts_rs::TS))]
#[serde(rename_all = "camelCase")]
pub struct StackupImportTextPayload {
    pub text: String,
    pub source_name: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[cfg_attr(feature = "ts-export", derive(ts_rs::TS))]
#[serde(rename_all = "camelCase")]
pub struct StackupImportAiImageItem {
    pub base64: String,
    pub mime_type: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[cfg_attr(feature = "ts-export", derive(ts_rs::TS))]
#[serde(rename_all = "camelCase")]
pub struct StackupImportAiPayload {
    pub images: Vec<StackupImportAiImageItem>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[cfg_attr(feature = "ts-export", derive(ts_rs::TS))]
#[serde(rename_all = "camelCase")]
pub struct StackupImportResult {
    pub source_format: String,
    pub profile_name: String,
    pub layers: Vec<StackupLayer>,
    pub suggested_rules: Vec<ImpedanceRuleConfig>,
    pub warnings: Vec<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[cfg_attr(feature = "ts-export", derive(ts_rs::TS))]
#[serde(rename_all = "camelCase")]
pub struct StackupPresetsBundle {
    pub presets: Vec<StackupPreset>,
    pub default_rules: Vec<ImpedanceRuleConfig>,
    pub default_spacing: SpacingConfig,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[cfg_attr(feature = "ts-export", derive(ts_rs::TS))]
#[serde(rename_all = "camelCase")]
pub struct StackupApplyOptions {
    #[serde(default = "default_true")]
    pub apply_stackup: bool,
    #[serde(default = "default_true")]
    pub include_solder_mask: bool,
    #[serde(default = "default_true")]
    pub apply_physical_csets: bool,
    #[serde(default = "default_true")]
    pub update_default_physical: bool,
    #[serde(default = "default_true")]
    pub apply_spacing_csets: bool,
    #[serde(default)]
    pub create_net_classes: bool,
    #[serde(default)]
    pub apply_electrical_csets: bool,
    #[serde(default = "default_true")]
    pub unlock_locked_csets: bool,
    #[serde(default = "default_neck_ratio")]
    pub neck_width_ratio: f64,
    #[serde(default = "default_dp_tol_mil")]
    pub dp_gap_tolerance_mil: f64,
}

fn default_neck_ratio() -> f64 {
    0.85
}

fn default_dp_tol_mil() -> f64 {
    0.5
}

impl Default for StackupApplyOptions {
    fn default() -> Self {
        Self {
            apply_stackup: true,
            include_solder_mask: true,
            apply_physical_csets: true,
            update_default_physical: true,
            apply_spacing_csets: true,
            create_net_classes: false,
            apply_electrical_csets: false,
            unlock_locked_csets: true,
            neck_width_ratio: default_neck_ratio(),
            dp_gap_tolerance_mil: default_dp_tol_mil(),
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[cfg_attr(feature = "ts-export", derive(ts_rs::TS))]
#[serde(rename_all = "camelCase")]
pub struct StackupApplyPayload {
    pub layers: Vec<StackupLayer>,
    pub rules: Vec<ImpedanceRuleConfig>,
    pub solved_cells: Vec<ImpedanceSolvedCell>,
    pub solver_options: SolverOptions,
    pub spacing: SpacingConfig,
    pub apply_options: StackupApplyOptions,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[cfg_attr(feature = "ts-export", derive(ts_rs::TS))]
#[serde(rename_all = "camelCase")]
pub struct StackupApplyResult {
    pub ok: bool,
    pub stackup_applied: bool,
    pub layers_created: usize,
    pub layers_updated: usize,
    pub layers_deleted: usize,
    pub pcs_created: usize,
    pub pcs_updated: usize,
    pub scs_created: usize,
    pub scs_updated: usize,
    pub net_classes_created: usize,
    pub ecs_updated: usize,
    pub has_undo: bool,
    pub warnings: Vec<String>,
    pub errors: Vec<String>,
    pub summary: String,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[cfg_attr(feature = "ts-export", derive(ts_rs::TS))]
#[serde(rename_all = "camelCase")]
pub struct StackupUndoResult {
    pub ok: bool,
    pub restored_layers: usize,
    pub restored_csets: usize,
    pub warnings: Vec<String>,
    pub message: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[cfg_attr(feature = "ts-export", derive(ts_rs::TS))]
#[serde(rename_all = "camelCase")]
pub struct StackupProfileExport {
    pub version: u32,
    pub name: String,
    pub layers: Vec<StackupLayer>,
    #[serde(default)]
    pub rules: Vec<ImpedanceRuleConfig>,
    #[serde(default)]
    pub solver_options: SolverOptions,
    #[serde(default)]
    pub spacing: SpacingConfig,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[cfg_attr(feature = "ts-export", derive(ts_rs::TS))]
#[serde(rename_all = "camelCase")]
pub struct StackupExportPayload {
    pub path: String,
    pub format: String, // "json" | "csv"
    pub profile: StackupProfileExport,
    #[serde(default)]
    pub solved_cells: Vec<ImpedanceSolvedCell>,
}

// =============================================================================
// Core Orchestration Functions
// =============================================================================

pub fn get_presets_bundle() -> StackupPresetsBundle {
    StackupPresetsBundle {
        presets: presets::get_builtin_presets(),
        default_rules: presets::default_impedance_rules(),
        default_spacing: presets::default_spacing_config(4.0),
    }
}

pub fn solve_matrix(payload: StackupSolveMatrixPayload) -> CommandResult<StackupSolveMatrixResult> {
    let t0 = std::time::Instant::now();
    let layers = &payload.layers;
    if layers.is_empty() {
        return Err(CommandError::new(
            "STACKUP_EMPTY",
            "Stackup has no layers to solve.",
            String::new(),
        ));
    }

    let mut copper_count = 0usize;
    let mut signal_count = 0usize;
    let mut plane_count = 0usize;
    let mut total_thickness_mm = 0.0;
    let mut signal_indices = Vec::new();
    let mut signal_layers = Vec::new();

    for (idx, l) in layers.iter().enumerate() {
        match l.role {
            StackupLayerRole::Signal => {
                copper_count += 1;
                signal_count += 1;
                total_thickness_mm += l.thickness_mm.max(0.0);
                signal_indices.push(idx);
                signal_layers.push(l.name.clone());
            }
            StackupLayerRole::Plane => {
                copper_count += 1;
                plane_count += 1;
                total_thickness_mm += l.thickness_mm.max(0.0);
            }
            StackupLayerRole::Prepreg | StackupLayerRole::Core | StackupLayerRole::Dielectric => {
                total_thickness_mm += l.thickness_mm.max(0.0);
            }
            StackupLayerRole::SolderMask => {}
        }
    }

    // Check stackup structural symmetry (ignoring solder mask)
    let core_layers: Vec<&StackupLayer> = layers
        .iter()
        .filter(|l| l.role != StackupLayerRole::SolderMask)
        .collect();
    let is_symmetric = if core_layers.len() >= 3 {
        let mut sym = true;
        let n = core_layers.len();
        for i in 0..(n / 2) {
            let a = core_layers[i];
            let b = core_layers[n - 1 - i];
            let a_cond = matches!(a.role, StackupLayerRole::Signal | StackupLayerRole::Plane);
            let b_cond = matches!(b.role, StackupLayerRole::Signal | StackupLayerRole::Plane);
            if a_cond != b_cond || (a.thickness_mm - b.thickness_mm).abs() > 0.015 {
                sym = false;
                break;
            }
        }
        sym
    } else {
        true
    };

    // Build override lookup map: (rule_id, layer_name) -> CellManualOverride
    let override_map: HashMap<(String, String), &CellManualOverride> = payload
        .overrides
        .iter()
        .map(|o| ((o.rule_id.clone(), o.layer_name.to_uppercase()), o))
        .collect();

    // Extract layer geometries for all signal layers
    let geoms: Vec<_> = signal_indices
        .iter()
        .filter_map(|&idx| extract_layer_geometry(layers, idx, &payload.options))
        .collect();

    // Build parallel job list: (enabled rule, layer geom)
    let enabled_rules: Vec<&ImpedanceRuleConfig> =
        payload.rules.iter().filter(|r| r.enabled).collect();

    let mut jobs: Vec<(&ImpedanceRuleConfig, &solver::LayerGeometry)> =
        Vec::with_capacity(enabled_rules.len() * geoms.len());
    for r in &enabled_rules {
        for g in &geoms {
            jobs.push((r, g));
        }
    }

    let cells: Vec<ImpedanceSolvedCell> = jobs
        .par_iter()
        .map(|(rule, geom)| {
            let ov = override_map.get(&(rule.id.clone(), geom.layer_name.to_uppercase()));
            let manual_w = ov.and_then(|o| o.width_mm);
            let manual_s = ov.and_then(|o| o.spacing_mm);
            synthesize_rule_for_layer(geom, rule, &payload.options, manual_w, manual_s)
        })
        .collect();

    Ok(StackupSolveMatrixResult {
        signal_layers,
        cells,
        total_thickness_mm,
        total_thickness_mil: total_thickness_mm * MIL_PER_MM,
        copper_layer_count: copper_count,
        signal_layer_count: signal_count,
        plane_layer_count: plane_count,
        is_symmetric,
        elapsed_ms: t0.elapsed().as_millis() as u64,
    })
}

pub fn solve_single(payload: StackupSolveSinglePayload) -> CommandResult<ImpedanceSolvedCell> {
    let idx = payload
        .layers
        .iter()
        .position(|l| l.name.eq_ignore_ascii_case(&payload.layer_name))
        .ok_or_else(|| {
            CommandError::new(
                "STACKUP_LAYER_NOT_FOUND",
                format!("Signal layer '{}' not found in stackup.", payload.layer_name),
                String::new(),
            )
        })?;
    let geom = extract_layer_geometry(&payload.layers, idx, &payload.options).ok_or_else(|| {
        CommandError::new(
            "STACKUP_GEOMETRY_INVALID",
            "Selected layer is not a valid signal layer with a reference plane.",
            payload.layer_name.clone(),
        )
    })?;

    let rule = ImpedanceRuleConfig {
        id: "sandbox".into(),
        name: "SANDBOX".into(),
        mode: payload.mode,
        target_ohm: payload.target_ohm,
        preferred_spacing_mm: if payload.mode == ImpedanceTargetMode::Differential {
            Some(payload.spacing_mm.max(0.025))
        } else {
            None
        },
        spacing_ratio: None,
        coplanar_gap_mm: payload.coplanar_gap_mm,
        topology_override: payload.topology_override,
        enabled: true,
        create_spacing_cset: false,
        spacing_multiplier: 3.0,
        description: String::new(),
    };

    if payload.solve_for_width {
        Ok(synthesize_rule_for_layer(
            &geom,
            &rule,
            &payload.options,
            None,
            if payload.mode == ImpedanceTargetMode::Differential {
                Some(payload.spacing_mm.max(0.025))
            } else {
                None
            },
        ))
    } else {
        let eff_topo = payload.topology_override.unwrap_or(geom.detected_topology);
        let m = solve_forward_2d(
            &geom,
            payload.mode,
            payload.width_mm.max(0.01),
            payload.spacing_mm.max(0.01),
            payload.coplanar_gap_mm,
            Some(eff_topo),
        );
        let achieved = if payload.mode == ImpedanceTargetMode::Differential {
            m.zdiff_ohm
        } else {
            m.z0_ohm
        };
        let err_pct = ((achieved - payload.target_ohm) / payload.target_ohm.max(1.0)) * 100.0;
        Ok(ImpedanceSolvedCell {
            rule_id: "sandbox".into(),
            rule_name: "SANDBOX".into(),
            layer_name: geom.layer_name,
            mode: payload.mode,
            topology: eff_topo,
            ref_plane_1: geom.ref_plane_1,
            ref_plane_2: geom.ref_plane_2,
            target_ohm: payload.target_ohm,
            width_mm: payload.width_mm,
            width_mil: payload.width_mm * MIL_PER_MM,
            spacing_mm: if payload.mode == ImpedanceTargetMode::Differential {
                payload.spacing_mm
            } else {
                0.0
            },
            spacing_mil: if payload.mode == ImpedanceTargetMode::Differential {
                payload.spacing_mm * MIL_PER_MM
            } else {
                0.0
            },
            coplanar_gap_mm: payload.coplanar_gap_mm,
            achieved_ohm: achieved,
            error_pct: err_pct,
            z0_ohm: m.z0_ohm,
            zodd_ohm: m.zodd_ohm,
            zeven_ohm: m.zeven_ohm,
            zcomm_ohm: m.zcomm_ohm,
            coupling_pct: m.coupling_pct,
            er_eff: if payload.mode == ImpedanceTargetMode::Differential {
                m.er_eff_odd
            } else {
                m.er_eff
            },
            delay_ps_per_mm: m.delay_ps_per_mm,
            delay_ps_per_in: m.delay_ps_per_in,
            l_nh_per_in: m.l_nh_per_in,
            c_pf_per_in: m.c_pf_per_in,
            is_manual_override: true,
            warning: None,
        })
    }
}

pub fn export_profile(payload: StackupExportPayload) -> CommandResult<String> {
    let path = PathBuf::from(payload.path.trim());
    if payload.format.eq_ignore_ascii_case("csv") {
        let mut csv = String::from("\u{FEFF}");
        csv.push_str("# Stackup Definition\n");
        csv.push_str("Index,Layer Name,Role,Material,Thickness (mm),Thickness (mil),Dk,Df,Copper (oz),Negative\n");
        for (i, l) in payload.profile.layers.iter().enumerate() {
            csv.push_str(&format!(
                "{},{},{:?},{},{:.4},{:.2},{:.3},{:.4},{},{}\n",
                i + 1,
                l.name,
                l.role,
                l.material,
                l.thickness_mm,
                l.thickness_mm * MIL_PER_MM,
                l.dk,
                l.df,
                l.copper_oz.map(|v| format!("{v:.2}")).unwrap_or_default(),
                if l.is_negative { "Yes" } else { "No" }
            ));
        }
        if !payload.solved_cells.is_empty() {
            csv.push_str("\n# Solved Impedance Matrix\n");
            csv.push_str("Rule,Layer,Mode,Topology,Ref1,Ref2,Target (Ohm),Width (mil),Width (mm),Gap (mil),Gap (mm),Achieved (Ohm),Error (%),Er_eff,Delay (ps/in)\n");
            for c in &payload.solved_cells {
                csv.push_str(&format!(
                    "{},{},{:?},{:?},{},{},{:.1},{:.2},{:.4},{:.2},{:.4},{:.2},{:+.2},{:.3},{:.1}\n",
                    c.rule_name,
                    c.layer_name,
                    c.mode,
                    c.topology,
                    c.ref_plane_1.as_deref().unwrap_or(""),
                    c.ref_plane_2.as_deref().unwrap_or(""),
                    c.target_ohm,
                    c.width_mil,
                    c.width_mm,
                    c.spacing_mil,
                    c.spacing_mm,
                    c.achieved_ohm,
                    c.error_pct,
                    c.er_eff,
                    c.delay_ps_per_in
                ));
            }
        }
        fs::write(&path, csv).map_err(|err| {
            CommandError::new(
                "STACKUP_EXPORT_FAILED",
                "Failed to write CSV stackup report.",
                err.to_string(),
            )
        })?;
    } else {
        let json = serde_json::to_string_pretty(&payload.profile).map_err(|err| {
            CommandError::new(
                "STACKUP_EXPORT_FAILED",
                "Failed to serialize stackup profile JSON.",
                err.to_string(),
            )
        })?;
        fs::write(&path, json).map_err(|err| {
            CommandError::new(
                "STACKUP_EXPORT_FAILED",
                "Failed to write JSON stackup profile.",
                err.to_string(),
            )
        })?;
    }
    Ok(path.to_string_lossy().to_string())
}

// =============================================================================
// Live Allegro Bridge Integration (SKILL tool: stackup_manager.il)
// =============================================================================

fn unique_temp_file(prefix: &str, ext: &str) -> PathBuf {
    let ts = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis())
        .unwrap_or(0);
    ascii_temp_dir().join(format!("{prefix}_{ts}_{}.{ext}", std::process::id()))
}

pub fn get_board_context(app: &AppHandle) -> CommandResult<StackupBoardContext> {
    let out_path = unique_temp_file("bf_sm_ctx", "json");
    let expr = format!(
        "boomflow_sm_get_context({})",
        bridge::to_skill_path_literal(&out_path.to_string_lossy())
    );
    let res = bridge::execute_allegro_expression(
        app,
        &expr,
        Some(SKILL_TOOL_NAME),
        Some("boomflow_sm_get_context"),
        false,
        30_000,
    )?;

    let _ = parse_skill_json_ok(
        &res,
        "STACKUP_CONTEXT_INVALID",
        "Invalid Allegro response while reading stackup context.",
        "STACKUP_CONTEXT_FAILED",
        "Failed to read Allegro board stackup context.",
    )?;

    let bytes = fs::read(&out_path).map_err(|err| {
        CommandError::new(
            "STACKUP_CONTEXT_READ_FAILED",
            "Failed to read Allegro stackup context output file.",
            err.to_string(),
        )
    })?;
    let _ = fs::remove_file(&out_path);

    let v: Value = parse_allegro_json_bytes(&bytes).map_err(|err| {
        CommandError::new(
            "STACKUP_CONTEXT_PARSE_FAILED",
            "Failed to parse Allegro stackup JSON.",
            err.to_string(),
        )
    })?;

    if v.get("ok").and_then(Value::as_bool) == Some(false) {
        return Err(CommandError::new(
            "STACKUP_CONTEXT_FAILED",
            v.get("error")
                .and_then(Value::as_str)
                .unwrap_or("Allegro failed to read stackup context."),
            String::new(),
        ));
    }

    let units = v
        .get("units")
        .and_then(Value::as_str)
        .unwrap_or("mils")
        .to_string();
    let accuracy = v.get("accuracy").and_then(Value::as_i64).unwrap_or(2) as i32;
    let mm_per_uu = v
        .get("mmPerUu")
        .and_then(Value::as_f64)
        .unwrap_or(MM_PER_MIL);
    let uu_per_mm = v
        .get("uuPerMm")
        .and_then(Value::as_f64)
        .unwrap_or(MIL_PER_MM);

    let mut layers = Vec::new();
    let mut imported_layers = Vec::new();
    let mut total_thickness_mm = 0.0;

    if let Some(arr) = v.get("layers").and_then(Value::as_array) {
        for (idx, item) in arr.iter().enumerate() {
            let ltype = item
                .get("layerType")
                .and_then(Value::as_str)
                .unwrap_or("")
                .to_string();
            let lfunc = item
                .get("layerFunction")
                .and_then(Value::as_str)
                .unwrap_or("");
            let mat = item
                .get("material")
                .and_then(Value::as_str)
                .unwrap_or("")
                .to_string();
            if ltype.eq_ignore_ascii_case("SURFACE")
                || lfunc.eq_ignore_ascii_case("SURFACE")
                || mat.eq_ignore_ascii_case("AIR")
            {
                continue;
            }
            let name = item
                .get("name")
                .and_then(Value::as_str)
                .unwrap_or("")
                .to_string();
            let thick_mm = item
                .get("thicknessMm")
                .and_then(Value::as_f64)
                .unwrap_or(0.0);
            let dk = item
                .get("dk")
                .and_then(Value::as_f64)
                .unwrap_or(4.2)
                .clamp(1.0, 20.0);
            let df = item
                .get("df")
                .and_then(Value::as_f64)
                .unwrap_or(0.02)
                .clamp(0.0, 0.2);
            let cond = item
                .get("conductivity")
                .and_then(Value::as_f64)
                .unwrap_or(0.0);
            let is_neg = item
                .get("negative")
                .and_then(Value::as_bool)
                .unwrap_or(false);
            let etch_cnt = item
                .get("etchCount")
                .and_then(Value::as_u64)
                .unwrap_or(0) as usize;
            let pos = item.get("position").and_then(Value::as_i64).unwrap_or(idx as i64) as i32;

            let role = if ltype.eq_ignore_ascii_case("MASK")
                || lfunc.to_ascii_uppercase().contains("SOLDER_MASK")
            {
                StackupLayerRole::SolderMask
            } else if ltype.eq_ignore_ascii_case("PLANE") {
                StackupLayerRole::Plane
            } else if ltype.eq_ignore_ascii_case("CONDUCTOR") {
                if name.eq_ignore_ascii_case("TOP") || name.eq_ignore_ascii_case("BOTTOM") {
                    StackupLayerRole::Signal
                } else {
                    importer::classify_layer_role(&name, &ltype, &mat)
                }
            } else if lfunc.to_ascii_uppercase().contains("PREPREG") {
                StackupLayerRole::Prepreg
            } else if lfunc.to_ascii_uppercase().contains("CORE") {
                StackupLayerRole::Core
            } else {
                StackupLayerRole::Dielectric
            };

            if role != StackupLayerRole::SolderMask {
                total_thickness_mm += thick_mm.max(0.0);
            }

            layers.push(StackupBoardLayerSummary {
                position: pos,
                name: name.clone(),
                role,
                layer_type: ltype,
                material: mat.clone(),
                thickness_mm: thick_mm,
                dk,
                df,
                conductivity: cond,
                is_negative: is_neg,
                etch_object_count: etch_cnt,
            });

            imported_layers.push(StackupLayer {
                id: format!("brd_{idx}"),
                name: if name.is_empty() {
                    importer::sanitize_layer_name("", role, idx)
                } else {
                    name
                },
                role,
                material: if mat.is_empty() { "FR-4".into() } else { mat },
                thickness_mm: thick_mm.max(0.005),
                dk,
                df,
                copper_oz: if matches!(role, StackupLayerRole::Signal | StackupLayerRole::Plane) {
                    Some((thick_mm / 0.035 * 10.0).round() / 10.0)
                } else {
                    None
                },
                is_negative: is_neg,
                conductivity: if cond > 0.0 {
                    cond
                } else if matches!(role, StackupLayerRole::Signal | StackupLayerRole::Plane) {
                    595_900.0
                } else {
                    0.0
                },
                etch_factor: item
                    .get("etchFactor")
                    .and_then(Value::as_f64)
                    .filter(|&e| e >= 55.0 && e <= 90.0)
                    .unwrap_or(80.0),
                notes: String::new(),
            });
        }
    }

    let physical_csets = v
        .get("physicalCsets")
        .and_then(Value::as_array)
        .map(|arr| {
            arr.iter()
                .map(|c| StackupBoardCsetSummary {
                    name: c
                        .get("name")
                        .and_then(Value::as_str)
                        .unwrap_or("")
                        .to_string(),
                    is_locked: c.get("locked").and_then(Value::as_bool).unwrap_or(false),
                    top_width_mil: c.get("topWidthMil").and_then(Value::as_f64),
                    top_dp_gap_mil: c.get("topDpGapMil").and_then(Value::as_f64),
                })
                .collect()
        })
        .unwrap_or_default();

    let extract_str_arr = |key: &str| -> Vec<String> {
        v.get(key)
            .and_then(Value::as_array)
            .map(|arr| {
                arr.iter()
                    .filter_map(|x| x.as_str().map(ToString::to_string))
                    .collect()
            })
            .unwrap_or_default()
    };

    Ok(StackupBoardContext {
        design_name: v
            .get("designName")
            .and_then(Value::as_str)
            .unwrap_or("")
            .to_string(),
        design_path: v
            .get("designPath")
            .and_then(Value::as_str)
            .unwrap_or("")
            .to_string(),
        allegro_version: v
            .get("allegroVersion")
            .and_then(Value::as_str)
            .unwrap_or("")
            .to_string(),
        units,
        accuracy,
        mm_per_uu,
        uu_per_mm,
        supports_modern_xsection: v
            .get("supportsModernXSection")
            .and_then(Value::as_bool)
            .unwrap_or(true),
        has_undo: v.get("hasUndo").and_then(Value::as_bool).unwrap_or(false),
        total_thickness_mm,
        layers,
        imported_layers,
        physical_csets,
        spacing_csets: extract_str_arr("spacingCsets"),
        electrical_csets: extract_str_arr("electricalCsets"),
        net_classes: extract_str_arr("netClasses"),
        diff_pair_count: v
            .get("diffPairCount")
            .and_then(Value::as_u64)
            .unwrap_or(0) as usize,
    })
}

/// Emits a pure-ASCII S-expression SKILL plan file describing the exact stackup and CM rule updates,
/// then invokes `boomflow_sm_apply_plan` in the live Allegro instance.
pub fn apply_to_allegro(
    app: &AppHandle,
    payload: StackupApplyPayload,
) -> CommandResult<StackupApplyResult> {
    // Validate stackup before sending to Allegro
    let norm_layers = importer::normalize_imported_layers(payload.layers.clone());
    let conductors: Vec<&StackupLayer> = norm_layers
        .iter()
        .filter(|l| matches!(l.role, StackupLayerRole::Signal | StackupLayerRole::Plane))
        .collect();
    if payload.apply_options.apply_stackup && conductors.len() < 2 {
        return Err(CommandError::new(
            "STACKUP_INVALID",
            "Stackup must have at least 2 conductive copper layers (TOP and BOTTOM).",
            String::new(),
        ));
    }

    // Build SKILL plan file (pure ASCII, immune to encoding/escaping bugs)
    let plan_path = unique_temp_file("bf_sm_plan", "il");
    let out_path = unique_temp_file("bf_sm_res", "json");
    let plan_src = build_skill_plan_file(&norm_layers, &payload);
    fs::write(&plan_path, &plan_src).map_err(|err| {
        CommandError::new(
            "STACKUP_PLAN_WRITE_FAILED",
            "Failed to write temporary Allegro stackup plan.",
            err.to_string(),
        )
    })?;

    let expr = format!(
        "boomflow_sm_apply_plan({} {})",
        bridge::to_skill_path_literal(&plan_path.to_string_lossy()),
        bridge::to_skill_path_literal(&out_path.to_string_lossy())
    );
    let res = bridge::execute_allegro_expression(
        app,
        &expr,
        Some(SKILL_TOOL_NAME),
        Some("boomflow_sm_apply_plan"),
        false,
        60_000,
    );

    let _ = fs::remove_file(&plan_path);
    let res = res?;
    let _ = parse_skill_json_ok(
        &res,
        "STACKUP_APPLY_INVALID",
        "Invalid Allegro response while applying stackup & rules.",
        "STACKUP_APPLY_FAILED",
        "Failed to apply stackup & rules in Allegro.",
    )?;

    let bytes = fs::read(&out_path).map_err(|err| {
        CommandError::new(
            "STACKUP_APPLY_READ_FAILED",
            "Failed to read Allegro apply result.",
            err.to_string(),
        )
    })?;
    let _ = fs::remove_file(&out_path);

    let v: Value = parse_allegro_json_bytes(&bytes).map_err(|err| {
        CommandError::new(
            "STACKUP_APPLY_PARSE_FAILED",
            "Failed to parse Allegro apply result JSON.",
            err.to_string(),
        )
    })?;

    let extract_strs = |key: &str| -> Vec<String> {
        v.get(key)
            .and_then(Value::as_array)
            .map(|arr| {
                arr.iter()
                    .filter_map(|x| x.as_str().map(ToString::to_string))
                    .collect()
            })
            .unwrap_or_default()
    };

    let ok = v.get("ok").and_then(Value::as_bool).unwrap_or(false);
    let errors = extract_strs("errors");
    if !ok && !errors.is_empty() {
        return Err(CommandError::new(
            "STACKUP_APPLY_FAILED",
            errors[0].clone(),
            errors.join("\n"),
        ));
    }

    Ok(StackupApplyResult {
        ok,
        stackup_applied: v
            .get("stackupApplied")
            .and_then(Value::as_bool)
            .unwrap_or(false),
        layers_created: v.get("layersCreated").and_then(Value::as_u64).unwrap_or(0) as usize,
        layers_updated: v.get("layersUpdated").and_then(Value::as_u64).unwrap_or(0) as usize,
        layers_deleted: v.get("layersDeleted").and_then(Value::as_u64).unwrap_or(0) as usize,
        pcs_created: v.get("pcsCreated").and_then(Value::as_u64).unwrap_or(0) as usize,
        pcs_updated: v.get("pcsUpdated").and_then(Value::as_u64).unwrap_or(0) as usize,
        scs_created: v.get("scsCreated").and_then(Value::as_u64).unwrap_or(0) as usize,
        scs_updated: v.get("scsUpdated").and_then(Value::as_u64).unwrap_or(0) as usize,
        net_classes_created: v
            .get("netClassesCreated")
            .and_then(Value::as_u64)
            .unwrap_or(0) as usize,
        ecs_updated: v.get("ecsUpdated").and_then(Value::as_u64).unwrap_or(0) as usize,
        has_undo: v.get("hasUndo").and_then(Value::as_bool).unwrap_or(false),
        warnings: extract_strs("warnings"),
        errors,
        summary: v
            .get("summary")
            .and_then(Value::as_str)
            .unwrap_or("")
            .to_string(),
    })
}

pub fn undo_last(app: &AppHandle) -> CommandResult<StackupUndoResult> {
    let out_path = unique_temp_file("bf_sm_undo", "json");
    let expr = format!(
        "boomflow_sm_undo({})",
        bridge::to_skill_path_literal(&out_path.to_string_lossy())
    );
    let res = bridge::execute_allegro_expression(
        app,
        &expr,
        Some(SKILL_TOOL_NAME),
        Some("boomflow_sm_undo"),
        false,
        45_000,
    )?;

    let _ = parse_skill_json_ok(
        &res,
        "STACKUP_UNDO_INVALID",
        "Invalid Allegro response while undoing stackup update.",
        "STACKUP_UNDO_FAILED",
        "Failed to undo last stackup/constraint update.",
    )?;

    let bytes = fs::read(&out_path).map_err(|err| {
        CommandError::new(
            "STACKUP_UNDO_READ_FAILED",
            "Failed to read undo output.",
            err.to_string(),
        )
    })?;
    let _ = fs::remove_file(&out_path);

    let v: Value = parse_allegro_json_bytes(&bytes).map_err(|err| {
        CommandError::new(
            "STACKUP_UNDO_PARSE_FAILED",
            "Failed to parse undo result.",
            err.to_string(),
        )
    })?;

    if v.get("ok").and_then(Value::as_bool) != Some(true) {
        return Err(CommandError::new(
            "STACKUP_UNDO_FAILED",
            v.get("error")
                .and_then(Value::as_str)
                .unwrap_or("No undo snapshot available."),
            String::new(),
        ));
    }

    Ok(StackupUndoResult {
        ok: true,
        restored_layers: v
            .get("restoredLayers")
            .and_then(Value::as_u64)
            .unwrap_or(0) as usize,
        restored_csets: v.get("restoredCsets").and_then(Value::as_u64).unwrap_or(0) as usize,
        warnings: v
            .get("warnings")
            .and_then(Value::as_array)
            .map(|a| {
                a.iter()
                    .filter_map(|x| x.as_str().map(ToString::to_string))
                    .collect()
            })
            .unwrap_or_default(),
        message: v
            .get("message")
            .and_then(Value::as_str)
            .unwrap_or("Restored previous stackup & Constraint Manager snapshot.")
            .to_string(),
    })
}

// =============================================================================
// SKILL S-Expression Plan Emitter (Pure ASCII, Exact Millimeter Quantities)
// =============================================================================

fn skill_str(s: &str) -> String {
    let mut out = String::with_capacity(s.len() + 2);
    out.push('"');
    for ch in s.chars() {
        if ch.is_ascii() && ch >= ' ' && ch <= '~' {
            match ch {
                '\\' => out.push_str("\\\\"),
                '"' => out.push_str("\\\""),
                _ => out.push(ch),
            }
        }
    }
    out.push('"');
    out
}

fn skill_bool(b: bool) -> &'static str {
    if b { "t" } else { "nil" }
}

fn build_skill_plan_file(norm_layers: &[StackupLayer], payload: &StackupApplyPayload) -> String {
    let opts = &payload.apply_options;
    let sp = &payload.spacing;

    let mut s = String::with_capacity(8192);
    s.push_str("; BoomFlow Stackup & Constraint Manager Execution Plan (auto-generated)\n");
    s.push_str("boomflow_sm_plan = nil\n");
    s.push_str("boomflow_sm_plan = list(\n");
    s.push_str(&format!("  list('applyStackup {})\n", skill_bool(opts.apply_stackup)));
    s.push_str(&format!(
        "  list('includeSolderMask {})\n",
        skill_bool(opts.include_solder_mask)
    ));
    s.push_str(&format!(
        "  list('applyPhysical {})\n",
        skill_bool(opts.apply_physical_csets)
    ));
    s.push_str(&format!(
        "  list('updateDefaultPhysical {})\n",
        skill_bool(opts.update_default_physical)
    ));
    s.push_str(&format!(
        "  list('applySpacing {})\n",
        skill_bool(opts.apply_spacing_csets)
    ));
    s.push_str(&format!(
        "  list('createNetClasses {})\n",
        skill_bool(opts.create_net_classes)
    ));
    s.push_str(&format!(
        "  list('applyElectrical {})\n",
        skill_bool(opts.apply_electrical_csets)
    ));
    s.push_str(&format!(
        "  list('unlockLocked {})\n",
        skill_bool(opts.unlock_locked_csets)
    ));
    s.push_str(&format!(
        "  list('defaultMinWidthMm {:.6})\n",
        payload.solver_options.min_trace_width_mm.max(0.025)
    ));
    s.push_str(&format!(
        "  list('defaultNeckWidthMm {:.6})\n",
        (payload.solver_options.min_trace_width_mm * opts.neck_width_ratio.clamp(0.5, 1.0))
            .max(0.025)
    ));

    // 1. Stackup layers (top to bottom)
    s.push_str("  list('layers list(\n");
    for l in norm_layers {
        let (ltype, lfunc) = match l.role {
            StackupLayerRole::SolderMask => ("MASK", "SOLDER_MASK"),
            StackupLayerRole::Signal => ("CONDUCTOR", "CONDUCTOR"),
            StackupLayerRole::Plane => ("PLANE", "PLANE"),
            StackupLayerRole::Prepreg => ("DIELECTRIC", "DIELECTRIC_PREPREG"),
            StackupLayerRole::Core => ("DIELECTRIC", "DIELECTRIC_CORE"),
            StackupLayerRole::Dielectric => ("DIELECTRIC", "DIELECTRIC"),
        };
        let mat = if l.material.trim().is_empty() {
            match l.role {
                StackupLayerRole::Signal | StackupLayerRole::Plane => "COPPER",
                StackupLayerRole::SolderMask => "SOLDERMASK",
                _ => "FR-4",
            }
        } else {
            l.material.trim()
        };
        s.push_str(&format!(
            "    list({} {} {} {} {:.6} {:.4} {:.5} {:.1} {} {:.1})\n",
            skill_str(&l.name),
            skill_str(ltype),
            skill_str(lfunc),
            skill_str(mat),
            l.thickness_mm.max(0.005),
            l.dk.clamp(1.0, 20.0),
            l.df.clamp(0.0, 0.2),
            l.conductivity.max(0.0),
            skill_bool(l.is_negative),
            l.etch_factor.clamp(55.0, 90.0),
        ));
    }
    s.push_str("  ))\n");

    // 2. Physical CSets grouped by rule name -> list of per-layer (layerName widthMm neckWidthMm dpGapMm dpMinGapMm dpNeckGapMm dpTolMm)
    let rule_by_id: HashMap<&str, &ImpedanceRuleConfig> =
        payload.rules.iter().map(|r| (r.id.as_str(), r)).collect();
    let mut cset_order: Vec<String> = Vec::new();
    let mut cset_cells: HashMap<String, Vec<&ImpedanceSolvedCell>> = HashMap::new();
    let mut seen_csets: HashSet<String> = HashSet::new();

    for cell in &payload.solved_cells {
        let cname = importer::sanitize_cset_name(&cell.rule_name);
        if cname.is_empty() {
            continue;
        }
        if seen_csets.insert(cname.clone()) {
            cset_order.push(cname.clone());
        }
        cset_cells.entry(cname).or_default().push(cell);
    }

    let neck_ratio = opts.neck_width_ratio.clamp(0.5, 1.0);
    let min_w_floor = payload.solver_options.min_trace_width_mm.max(0.025);
    let min_s_floor = payload.solver_options.min_trace_space_mm.max(0.025);
    let dp_tol_mm = opts.dp_gap_tolerance_mil.max(0.0) * MM_PER_MIL;

    s.push_str("  list('physicalCsets list(\n");
    for cname in &cset_order {
        let cells = &cset_cells[cname];
        let is_diff = cells
            .first()
            .map(|c| c.mode == ImpedanceTargetMode::Differential)
            .unwrap_or(false);
        let target_ohm = cells.first().map(|c| c.target_ohm).unwrap_or(50.0);
        let create_scs = cells
            .first()
            .and_then(|c| rule_by_id.get(c.rule_id.as_str()))
            .map(|r| r.create_spacing_cset)
            .unwrap_or(false);
        let scs_mult = cells
            .first()
            .and_then(|c| rule_by_id.get(c.rule_id.as_str()))
            .map(|r| r.spacing_multiplier.clamp(1.0, 6.0))
            .unwrap_or(3.0);

        s.push_str(&format!(
            "    list({} {} {:.2} {} {:.2} list(\n",
            skill_str(cname),
            skill_bool(is_diff),
            target_ohm,
            skill_bool(create_scs),
            scs_mult
        ));
        for cell in cells {
            let w_mm = cell.width_mm.max(0.01);
            let neck_w_mm = (w_mm * neck_ratio).max(min_w_floor).min(w_mm);
            let dp_gap_mm = if is_diff { cell.spacing_mm.max(0.01) } else { 0.0 };
            let dp_min_gap_mm = if is_diff {
                (dp_gap_mm - dp_tol_mm).max(min_s_floor).min(dp_gap_mm)
            } else {
                0.0
            };
            let dp_neck_gap_mm = if is_diff {
                (dp_gap_mm * neck_ratio).max(min_s_floor).min(dp_gap_mm)
            } else {
                0.0
            };
            let scs_line_line_mm = (w_mm * scs_mult).max(sp.line_line_mm);
            let scs_line_shape_mm = (w_mm * scs_mult).max(sp.line_shape_mm);

            s.push_str(&format!(
                "      list({} {:.6} {:.6} {:.6} {:.6} {:.6} {:.6} {:.6} {:.6})\n",
                skill_str(&cell.layer_name),
                w_mm,
                neck_w_mm,
                dp_gap_mm,
                dp_min_gap_mm,
                dp_neck_gap_mm,
                dp_tol_mm,
                scs_line_line_mm,
                scs_line_shape_mm
            ));
        }
        s.push_str("    ))\n");
    }
    s.push_str("  ))\n");

    // 3. Default Spacing CSet parameters
    s.push_str(&format!(
        "  list('defaultSpacing list({} {:.6} {:.6} {:.6} {:.6} {:.6} {:.6} {:.6} {:.6} {:.6} {:.6}))\n",
        skill_bool(sp.update_default_spacing),
        sp.line_line_mm.max(0.025),
        sp.line_shape_mm.max(0.025),
        sp.line_via_mm.max(0.025),
        sp.line_smd_mm.max(0.025),
        sp.line_thru_mm.max(0.025),
        sp.shape_shape_mm.max(0.025),
        sp.via_via_mm.max(0.025),
        sp.via_shape_mm.max(0.025),
        sp.hole_line_mm.max(0.025),
        sp.hole_shape_mm.max(0.025),
    ));

    s.push_str(")\n");
    s
}
