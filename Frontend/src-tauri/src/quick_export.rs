//! BoomFlow Quick Export V2 — Staged Allegro CAM/NPI pipeline, log diagnostics,
//! fab-standard Gerber renaming (JLCPCB/HQPCB/Protel), SMT CPL/BOM normalization,
//! fabrication README generation, ZIP packaging, and post-export verification.

use std::{
    collections::{BTreeMap, HashMap, HashSet},
    fs::{self, File},
    io::{Read, Write},
    path::{Path, PathBuf},
    sync::atomic::{AtomicU64, Ordering},
    thread,
    time::{Duration, Instant, SystemTime, UNIX_EPOCH},
};

use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use tauri::{AppHandle, Emitter, Manager};
use zip::{write::SimpleFileOptions, CompressionMethod, ZipArchive, ZipWriter};

use crate::{
    bridge,
    error::{CommandError, CommandResult},
    pdf_mirror,
    util::{ascii_temp_dir, parse_allegro_json_bytes, parse_skill_json_ok, run_blocking_command},
};

const PROGRESS_EVENT_NAME: &str = "quick-export-progress";
const DRILL_SENTINEL_POLL_MS: u64 = 150;
const DRILL_SENTINEL_TIMEOUT_SECS: u64 = 90;
const MAX_LOG_READ_BYTES: usize = 128 * 1024;
const MAX_DIAGNOSTICS_PER_LOG: usize = 40;
/// Maximum allowed modified-time spread across Gerber & Drill files (EDA365 5-min anti-stale guard)
const CAM_TIMESTAMP_MAX_SPAN_SECS: u64 = 300;

// =============================================================================
// Public Serde Models (camelCase — 1:1 with Frontend/src/features/boomflow/types.ts)
// =============================================================================

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[cfg_attr(feature = "ts-export", derive(ts_rs::TS))]
#[serde(rename_all = "camelCase")]
pub struct QuickExportOutlineDetection {
    #[serde(default)]
    pub has_outline: bool,
    #[serde(default)]
    pub outline_count: usize,
    #[serde(default)]
    pub has_design_outline: bool,
    #[serde(default)]
    pub design_outline_count: usize,
    #[serde(default)]
    pub has_cutout: bool,
    #[serde(default)]
    pub cutout_count: usize,
    #[serde(default = "default_outline")]
    #[cfg_attr(feature = "ts-export", ts(type = "\"OUTLINE\" | \"DESIGN_OUTLINE\""))]
    pub recommended: String,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[cfg_attr(feature = "ts-export", derive(ts_rs::TS))]
#[serde(rename_all = "camelCase")]
pub struct QuickExportCopperLayer {
    #[serde(default)]
    pub index: usize,
    #[serde(default)]
    pub name: String,
    #[serde(default)]
    pub is_negative: bool,
    #[serde(default)]
    pub subclass_type: String,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[cfg_attr(feature = "ts-export", derive(ts_rs::TS))]
#[serde(rename_all = "camelCase")]
pub struct QuickExportStackupEntry {
    #[serde(default)]
    pub name: String,
    #[serde(default)]
    pub layer_type: String,
    #[serde(default)]
    pub material: String,
    #[serde(default)]
    pub thickness_mm: f64,
    #[serde(default)]
    pub dk: f64,
    #[serde(default)]
    pub df: f64,
    #[serde(default)]
    pub is_negative: bool,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[cfg_attr(feature = "ts-export", derive(ts_rs::TS))]
#[serde(rename_all = "camelCase")]
pub struct QuickExportExistingFilm {
    #[serde(default)]
    pub name: String,
    #[serde(default)]
    pub is_negative: bool,
    #[serde(default)]
    pub layer_count: usize,
    #[serde(default)]
    pub layers: Vec<String>,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[cfg_attr(feature = "ts-export", derive(ts_rs::TS))]
#[serde(rename_all = "camelCase")]
pub struct QuickExportSubclasses {
    #[serde(default)]
    pub has_assembly_top: bool,
    #[serde(default)]
    pub has_assembly_bottom: bool,
    #[serde(default)]
    pub has_ref_des_assembly_top: bool,
    #[serde(default)]
    pub has_ref_des_assembly_bottom: bool,
    #[serde(default)]
    pub has_ref_des_silk_top: bool,
    #[serde(default)]
    pub has_ref_des_silk_bottom: bool,
    #[serde(default)]
    pub has_via_soldermask_top: bool,
    #[serde(default)]
    pub has_via_soldermask_bottom: bool,
    #[serde(default)]
    pub has_board_paste_top: bool,
    #[serde(default)]
    pub has_board_paste_bottom: bool,
    #[serde(default)]
    pub has_place_bound_top: bool,
    #[serde(default)]
    pub has_place_bound_bottom: bool,
    #[serde(default)]
    pub has_nc_route_path: bool,
    #[serde(default)]
    pub has_drill_legend: bool,
    #[serde(default)]
    pub has_fab_drawing: bool,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[cfg_attr(feature = "ts-export", derive(ts_rs::TS))]
#[serde(rename_all = "camelCase")]
pub struct QuickExportDrillSpan {
    #[serde(default)]
    pub start_layer: String,
    #[serde(default)]
    pub end_layer: String,
    #[serde(default)]
    pub start_index: usize,
    #[serde(default)]
    pub end_index: usize,
    #[serde(default)]
    pub count: usize,
    #[serde(default)]
    pub is_through: bool,
    #[serde(default)]
    pub is_laser: bool,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[cfg_attr(feature = "ts-export", derive(ts_rs::TS))]
#[serde(rename_all = "camelCase")]
pub struct QuickExportHoleGroup {
    #[serde(default)]
    pub diameter_mm: f64,
    #[serde(default)]
    pub plated: bool,
    #[serde(default)]
    pub hole_type: String,
    #[serde(default)]
    pub count: usize,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[cfg_attr(feature = "ts-export", derive(ts_rs::TS))]
#[serde(rename_all = "camelCase")]
pub struct QuickExportDrillStats {
    #[serde(default)]
    pub plated_count: usize,
    #[serde(default)]
    pub non_plated_count: usize,
    #[serde(default)]
    pub slot_count: usize,
    #[serde(default)]
    pub blind_buried_via_count: usize,
    #[serde(default)]
    pub unique_hole_sizes: usize,
    #[serde(default)]
    pub stacked_via_combo_count: usize,
    #[serde(default)]
    pub hole_groups: Vec<QuickExportHoleGroup>,
    #[serde(default)]
    pub drill_spans: Vec<QuickExportDrillSpan>,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[cfg_attr(feature = "ts-export", derive(ts_rs::TS))]
#[serde(rename_all = "camelCase")]
pub struct QuickExportPreflight {
    #[serde(default)]
    pub drc_count: usize,
    #[serde(default)]
    pub out_of_date_shapes: usize,
    #[serde(default)]
    pub unrouted_connections: usize,
    #[serde(default)]
    pub unplaced_components: usize,
    #[serde(default)]
    pub component_count: usize,
    #[serde(default)]
    pub smd_component_count: usize,
    #[serde(default)]
    pub th_component_count: usize,
    #[serde(default)]
    pub has_outline: bool,
    #[serde(default)]
    pub is_dirty: bool,
    #[serde(default)]
    pub artwork_device_type: String,
    #[serde(default)]
    pub artwork_format: String,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[cfg_attr(feature = "ts-export", derive(ts_rs::TS))]
#[serde(rename_all = "camelCase")]
pub struct QuickExportContext {
    #[serde(default)]
    pub allegro_version: String,
    #[serde(default)]
    pub design_name: String,
    #[serde(default)]
    pub design_path: String,
    #[serde(default)]
    pub design_dir: String,
    #[serde(default)]
    pub work_dir: String,
    #[serde(default)]
    pub pcb_env_path: String,
    #[serde(default)]
    pub default_output_dir: String,
    #[serde(default)]
    pub design_units: String,
    #[serde(default)]
    pub accuracy: i32,
    #[serde(default)]
    pub board_width_mm: f64,
    #[serde(default)]
    pub board_height_mm: f64,
    #[serde(default)]
    pub board_thickness_mm: f64,
    #[serde(default)]
    pub is_dirty: bool,
    #[serde(default)]
    pub outline_detection: QuickExportOutlineDetection,
    #[serde(default)]
    pub copper_layers: Vec<QuickExportCopperLayer>,
    #[serde(default)]
    pub stackup: Vec<QuickExportStackupEntry>,
    #[serde(default)]
    pub existing_films: Vec<QuickExportExistingFilm>,
    #[serde(default)]
    pub available_layers: Vec<String>,
    #[serde(default)]
    pub subclasses: QuickExportSubclasses,
    #[serde(default)]
    pub drill_stats: QuickExportDrillStats,
    #[serde(default)]
    pub preflight: QuickExportPreflight,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[cfg_attr(feature = "ts-export", derive(ts_rs::TS))]
#[serde(rename_all = "camelCase")]
pub struct QuickExportSteps {
    #[serde(default = "default_true")]
    pub drill: bool,
    #[serde(default = "default_true")]
    pub set_gerber: bool,
    #[serde(default = "default_true")]
    pub gerber: bool,
    #[serde(default = "default_true")]
    pub asm: bool,
    #[serde(default = "default_true")]
    pub smt: bool,
    #[serde(default = "default_true")]
    pub pdf: bool,
    #[serde(default)]
    pub dxf: bool,
    #[serde(default)]
    pub ipc: bool,
}

impl Default for QuickExportSteps {
    fn default() -> Self {
        Self {
            drill: true,
            set_gerber: true,
            gerber: true,
            asm: true,
            smt: true,
            pdf: true,
            dxf: false,
            ipc: false,
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[cfg_attr(feature = "ts-export", derive(ts_rs::TS))]
#[serde(rename_all = "camelCase")]
pub struct QuickExportFabDrawingOptions {
    #[serde(default)]
    pub enabled: bool,
    #[serde(default = "default_true")]
    pub include_cross_section_chart: bool,
    #[serde(default = "default_true")]
    pub include_stackup_table: bool,
    #[serde(default = "default_true")]
    pub arrange_hdi_drill_legends: bool,
    #[serde(default = "default_true")]
    pub include_fab_notes: bool,
    #[serde(default = "default_true")]
    pub include_dimensions: bool,
    #[serde(default = "default_true")]
    pub include_title_block: bool,
    #[serde(default = "default_true")]
    pub include_sheet_frame: bool,
    #[serde(default = "default_true")]
    pub include_film_block: bool,
    #[serde(default = "default_true")]
    pub include_tooling_corners: bool,
    #[serde(default = "default_ipc_class")]
    #[cfg_attr(feature = "ts-export", ts(type = "\"class2\" | \"class3\""))]
    pub ipc_class: String,
    #[serde(default = "default_surface_finish")]
    #[cfg_attr(
        feature = "ts-export",
        ts(type = "\"enig\" | \"hasl_lf\" | \"osp\" | \"immersion_silver\" | \"immersion_tin\"")
    )]
    pub surface_finish: String,
    #[serde(default = "default_sm_color")]
    #[cfg_attr(
        feature = "ts-export",
        ts(type = "\"green\" | \"black\" | \"matte_black\" | \"blue\" | \"red\" | \"white\" | \"yellow\"")
    )]
    pub soldermask_color: String,
    #[serde(default = "default_silk_color")]
    #[cfg_attr(feature = "ts-export", ts(type = "\"white\" | \"black\" | \"yellow\""))]
    pub silkscreen_color: String,
    #[serde(default = "default_true")]
    pub copper_fill_microvias: bool,
    #[serde(default = "default_true")]
    pub keep_non_functional_pads: bool,
}

impl Default for QuickExportFabDrawingOptions {
    fn default() -> Self {
        Self {
            enabled: false,
            include_cross_section_chart: true,
            include_stackup_table: true,
            arrange_hdi_drill_legends: true,
            include_fab_notes: true,
            include_dimensions: true,
            include_title_block: true,
            include_sheet_frame: true,
            include_film_block: true,
            include_tooling_corners: true,
            ipc_class: default_ipc_class(),
            surface_finish: default_surface_finish(),
            soldermask_color: default_sm_color(),
            silkscreen_color: default_silk_color(),
            copper_fill_microvias: true,
            keep_non_functional_pads: true,
        }
    }
}

impl QuickExportFabDrawingOptions {
    pub fn any_module_enabled(&self) -> bool {
        self.include_cross_section_chart
            || self.include_stackup_table
            || self.arrange_hdi_drill_legends
            || self.include_fab_notes
            || self.include_dimensions
            || self.include_title_block
            || self.include_sheet_frame
            || self.include_film_block
            || self.include_tooling_corners
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[cfg_attr(feature = "ts-export", derive(ts_rs::TS))]
#[serde(rename_all = "camelCase")]
pub struct QuickExportFabDrawingPayload {
    #[serde(default = "default_outline")]
    #[cfg_attr(feature = "ts-export", ts(type = "\"OUTLINE\" | \"DESIGN_OUTLINE\""))]
    pub outline_class: String,
    #[serde(default)]
    #[cfg_attr(feature = "ts-export", ts(optional))]
    pub revision: Option<String>,
    #[serde(default)]
    pub options: QuickExportFabDrawingOptions,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[cfg_attr(feature = "ts-export", derive(ts_rs::TS))]
#[serde(rename_all = "camelCase")]
pub struct QuickExportFabDrawingResult {
    #[serde(default)]
    pub ok: bool,
    #[serde(default)]
    pub created_objects: usize,
    #[serde(default)]
    pub arranged_drill_tables: usize,
    #[serde(default)]
    pub drill_span_count: usize,
    #[serde(default)]
    pub stacked_via_combos: usize,
    #[serde(default)]
    pub cleared_layers: usize,
    #[serde(default)]
    pub cleared_objects: usize,
    #[serde(default)]
    pub layers: Vec<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[cfg_attr(feature = "ts-export", derive(ts_rs::TS))]
#[serde(rename_all = "camelCase")]
pub struct QuickExportGerberFormatOptions {
    #[serde(default = "default_gerber_custom_units")]
    #[cfg_attr(feature = "ts-export", ts(type = "\"MILLIMETERS\" | \"INCHES\""))]
    pub custom_units: String,
    #[serde(default = "default_int_places")]
    pub custom_int_places: i32,
    #[serde(default = "default_dec_places")]
    pub custom_dec_places: i32,
    #[serde(default = "default_zero_suppression")]
    #[cfg_attr(feature = "ts-export", ts(type = "\"leading\" | \"trailing\" | \"none\""))]
    pub zero_suppression: String,
    #[serde(default = "default_true")]
    pub suppress_equal: bool,
    #[serde(default = "default_true")]
    pub drill_follow_gerber_format: bool,
    #[serde(default = "default_gerber_custom_units")]
    #[cfg_attr(feature = "ts-export", ts(type = "\"MILLIMETERS\" | \"INCHES\""))]
    pub drill_units: String,
    #[serde(default = "default_int_places")]
    pub drill_int_places: i32,
    #[serde(default = "default_dec_places")]
    pub drill_dec_places: i32,
    #[serde(default = "default_drill_zero_suppression")]
    #[cfg_attr(feature = "ts-export", ts(type = "\"none\" | \"leading\" | \"trailing\""))]
    pub drill_zero_suppression: String,
}

impl Default for QuickExportGerberFormatOptions {
    fn default() -> Self {
        Self {
            custom_units: default_gerber_custom_units(),
            custom_int_places: default_int_places(),
            custom_dec_places: default_dec_places(),
            zero_suppression: default_zero_suppression(),
            suppress_equal: true,
            drill_follow_gerber_format: true,
            drill_units: default_gerber_custom_units(),
            drill_int_places: default_int_places(),
            drill_dec_places: default_dec_places(),
            drill_zero_suppression: default_drill_zero_suppression(),
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[cfg_attr(feature = "ts-export", derive(ts_rs::TS))]
#[serde(rename_all = "camelCase")]
pub struct QuickExportNamingOptions {
    #[serde(default)]
    pub board_prefix_override: String,
    #[serde(default)]
    pub append_revision_to_files: bool,
    #[serde(default)]
    pub gerber_zip_template: String,
    #[serde(default = "default_top_copper_tpl")]
    pub top_copper: String,
    #[serde(default = "default_inner_signal_tpl")]
    pub inner_signal: String,
    #[serde(default = "default_inner_plane_tpl")]
    pub inner_plane: String,
    #[serde(default = "default_bottom_copper_tpl")]
    pub bottom_copper: String,
    #[serde(default = "default_outline_tpl")]
    pub outline: String,
    #[serde(default = "default_drill_drawing_tpl")]
    pub drill_drawing: String,
    #[serde(default = "default_silk_top_tpl")]
    pub silk_top: String,
    #[serde(default = "default_silk_bottom_tpl")]
    pub silk_bottom: String,
    #[serde(default = "default_soldermask_top_tpl")]
    pub soldermask_top: String,
    #[serde(default = "default_soldermask_bottom_tpl")]
    pub soldermask_bottom: String,
    #[serde(default = "default_pastemask_top_tpl")]
    pub pastemask_top: String,
    #[serde(default = "default_pastemask_bottom_tpl")]
    pub pastemask_bottom: String,
    #[serde(default = "default_nc_drill_tpl")]
    pub nc_drill: String,
    #[serde(default = "default_nc_route_tpl")]
    pub nc_route: String,
    #[serde(default = "default_other_film_tpl")]
    pub other_film: String,
}

impl Default for QuickExportNamingOptions {
    fn default() -> Self {
        Self {
            board_prefix_override: String::new(),
            append_revision_to_files: false,
            gerber_zip_template: String::new(),
            top_copper: default_top_copper_tpl(),
            inner_signal: default_inner_signal_tpl(),
            inner_plane: default_inner_plane_tpl(),
            bottom_copper: default_bottom_copper_tpl(),
            outline: default_outline_tpl(),
            drill_drawing: default_drill_drawing_tpl(),
            silk_top: default_silk_top_tpl(),
            silk_bottom: default_silk_bottom_tpl(),
            soldermask_top: default_soldermask_top_tpl(),
            soldermask_bottom: default_soldermask_bottom_tpl(),
            pastemask_top: default_pastemask_top_tpl(),
            pastemask_bottom: default_pastemask_bottom_tpl(),
            nc_drill: default_nc_drill_tpl(),
            nc_route: default_nc_route_tpl(),
            other_film: default_other_film_tpl(),
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[cfg_attr(feature = "ts-export", derive(ts_rs::TS))]
#[serde(rename_all = "camelCase")]
pub struct QuickExportPdfSheet {
    #[serde(default)]
    pub id: String,
    #[serde(default)]
    pub name: String,
    #[serde(default = "default_true")]
    pub enabled: bool,
    #[serde(default)]
    pub mirror: bool,
    #[serde(default = "default_pdf_sheet_source")]
    #[cfg_attr(feature = "ts-export", ts(type = "\"layers\" | \"film\""))]
    pub source: String,
    #[serde(default)]
    pub film_name: String,
    #[serde(default)]
    pub layers: Vec<String>,
}

impl Default for QuickExportPdfSheet {
    fn default() -> Self {
        Self {
            id: String::new(),
            name: String::new(),
            enabled: true,
            mirror: false,
            source: default_pdf_sheet_source(),
            film_name: String::new(),
            layers: Vec::new(),
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[cfg_attr(feature = "ts-export", derive(ts_rs::TS))]
#[serde(rename_all = "camelCase")]
pub struct QuickExportPdfOptions {
    #[serde(default = "default_true")]
    pub mirror_bottom: bool,
    #[serde(default = "default_true")]
    pub include_package_silkscreen: bool,
    #[serde(default)]
    pub black_and_white: bool,
    #[serde(default = "default_true")]
    pub filled_pads: bool,
    #[serde(default = "default_true")]
    pub filled_shapes: bool,
    #[serde(default = "default_true")]
    pub include_outlines: bool,
    #[serde(default)]
    pub hide_header_footer: bool,
    #[serde(default = "default_true")]
    pub merge_into_single_pdf: bool,
    #[serde(default = "default_pdf_orientation")]
    #[cfg_attr(feature = "ts-export", ts(type = "\"auto\" | \"landscape\" | \"portrait\""))]
    pub orientation: String,
    #[serde(default)]
    pub use_custom_sheets: bool,
    #[serde(default)]
    pub sheets: Vec<QuickExportPdfSheet>,
}

impl Default for QuickExportPdfOptions {
    fn default() -> Self {
        Self {
            mirror_bottom: true,
            include_package_silkscreen: true,
            black_and_white: false,
            filled_pads: true,
            filled_shapes: true,
            include_outlines: true,
            hide_header_footer: false,
            merge_into_single_pdf: true,
            orientation: default_pdf_orientation(),
            use_custom_sheets: false,
            sheets: Vec::new(),
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[cfg_attr(feature = "ts-export", derive(ts_rs::TS))]
#[serde(rename_all = "camelCase")]
pub struct QuickExportDxfOptions {
    #[serde(default = "default_dxf_mode")]
    #[cfg_attr(feature = "ts-export", ts(type = "\"both\" | \"top\" | \"bottom\" | \"merged\""))]
    pub mode: String,
    #[serde(default = "default_dxf_units")]
    #[cfg_attr(
        feature = "ts-export",
        ts(type = "\"MM\" | \"MILS\" | \"INCHES\" | \"CM\" | \"MICRONS\"")
    )]
    pub units: String,
    #[serde(default = "default_dxf_revision")]
    #[cfg_attr(feature = "ts-export", ts(type = "\"14\" | \"12\""))]
    pub revision: String,
    #[serde(default = "default_true")]
    pub include_drill_holes: bool,
    #[serde(default = "default_true")]
    pub fill_shapes: bool,
    #[serde(default = "default_true")]
    pub fill_pads: bool,
    #[serde(default)]
    pub use_custom_layers: bool,
    #[serde(default)]
    pub common_layers: Vec<String>,
    #[serde(default)]
    pub top_layers: Vec<String>,
    #[serde(default)]
    pub bottom_layers: Vec<String>,
}

impl Default for QuickExportDxfOptions {
    fn default() -> Self {
        Self {
            mode: default_dxf_mode(),
            units: default_dxf_units(),
            revision: default_dxf_revision(),
            include_drill_holes: true,
            fill_shapes: true,
            fill_pads: true,
            use_custom_layers: false,
            common_layers: Vec::new(),
            top_layers: Vec::new(),
            bottom_layers: Vec::new(),
        }
    }
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[cfg_attr(feature = "ts-export", derive(ts_rs::TS))]
#[serde(rename_all = "camelCase")]
pub struct QuickExportFilmLayerOverride {
    #[serde(default)]
    pub film_name: String,
    #[serde(default)]
    pub layers: Vec<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[cfg_attr(feature = "ts-export", derive(ts_rs::TS))]
#[serde(rename_all = "camelCase")]
pub struct QuickExportRunPayload {
    #[serde(default)]
    #[cfg_attr(feature = "ts-export", ts(optional))]
    pub run_id: Option<String>,
    #[serde(default = "default_outline")]
    #[cfg_attr(feature = "ts-export", ts(type = "\"OUTLINE\" | \"DESIGN_OUTLINE\""))]
    pub outline_class: String,
    #[serde(default = "default_line_width")]
    pub line_width: f64,
    #[serde(default)]
    pub steps: QuickExportSteps,
    #[serde(default)]
    #[cfg_attr(feature = "ts-export", ts(optional))]
    pub output_dir: Option<String>,
    #[serde(default)]
    #[cfg_attr(feature = "ts-export", ts(optional))]
    pub revision: Option<String>,
    #[serde(default)]
    pub use_timestamp_folder: bool,
    #[serde(default = "default_true")]
    pub backup_before_export: bool,
    #[serde(default)]
    pub update_shapes_before_export: bool,
    #[serde(default)]
    pub run_db_doctor: bool,
    #[serde(default = "default_film_mode")]
    #[cfg_attr(feature = "ts-export", ts(type = "\"rebuild\" | \"keep_existing\""))]
    pub film_mode: String,
    #[serde(default = "default_gerber_format")]
    #[cfg_attr(
        feature = "ts-export",
        ts(type = "\"auto\" | \"mm_4_4\" | \"mm_3_5\" | \"mm_4_5\" | \"inch_2_5\" | \"inch_2_4\" | \"legacy_5_5\" | \"custom\"")
    )]
    pub gerber_format: String,
    #[serde(default)]
    pub gerber_format_options: QuickExportGerberFormatOptions,
    #[serde(default = "default_true")]
    pub include_ref_des_in_silk: bool,
    #[serde(default = "default_true")]
    pub include_via_soldermask: bool,
    #[serde(default = "default_assembly_source")]
    #[cfg_attr(feature = "ts-export", ts(type = "\"assembly\" | \"silkscreen\" | \"both\""))]
    pub assembly_source: String,
    #[serde(default = "default_true")]
    pub include_outline_in_all_films: bool,
    #[serde(default = "default_true")]
    pub include_board_paste: bool,
    #[serde(default)]
    pub vector_based_pad: bool,
    #[serde(default)]
    pub separate_pth_npth: bool,
    #[serde(default)]
    pub disabled_films: Vec<String>,
    #[serde(default)]
    pub film_layer_overrides: Vec<QuickExportFilmLayerOverride>,
    #[serde(default = "default_pdf_mode")]
    #[cfg_attr(feature = "ts-export", ts(type = "\"both\" | \"top\" | \"bottom\" | \"all_films\""))]
    pub pdf_mode: String,
    #[serde(default)]
    pub pdf_options: QuickExportPdfOptions,
    #[serde(default = "default_true")]
    pub dxf_include_cutout: bool,
    #[serde(default)]
    pub dxf_include_place_bound: bool,
    #[serde(default)]
    pub dxf_options: QuickExportDxfOptions,
    #[serde(default = "default_smt_format")]
    #[cfg_attr(feature = "ts-export", ts(type = "\"native\" | \"jlcpcb\" | \"both\""))]
    pub smt_format: String,
    #[serde(default = "default_true")]
    pub smt_exclude_dnp: bool,
    #[serde(default = "default_smt_unit")]
    #[cfg_attr(feature = "ts-export", ts(type = "\"mm\" | \"mil\""))]
    pub smt_unit: String,
    #[serde(default = "default_fab_preset")]
    #[cfg_attr(
        feature = "ts-export",
        ts(type = "\"allegro_raw\" | \"allegro_clean\" | \"allegro_short\" | \"jlcpcb\" | \"hqpcb\" | \"protel\" | \"custom\"")
    )]
    pub fab_preset: String,
    #[serde(default)]
    pub naming_options: QuickExportNamingOptions,
    #[serde(default)]
    pub keep_raw_art_files: bool,
    #[serde(default = "default_true")]
    pub create_gerber_zip: bool,
    #[serde(default)]
    pub create_full_archive_zip: bool,
    #[serde(default = "default_true")]
    pub generate_readme: bool,
    #[serde(default)]
    pub fab_drawing: QuickExportFabDrawingOptions,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[cfg_attr(feature = "ts-export", derive(ts_rs::TS))]
#[serde(rename_all = "camelCase")]
pub struct QuickExportStepStatus {
    pub key: String,
    #[cfg_attr(
        feature = "ts-export",
        ts(type = "\"pending\" | \"running\" | \"done\" | \"warning\" | \"error\" | \"skipped\"")
    )]
    pub status: String,
    #[cfg_attr(feature = "ts-export", ts(type = "number"))]
    pub elapsed_ms: u64,
    pub message: String,
    pub warning_count: usize,
    pub error_count: usize,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[cfg_attr(feature = "ts-export", derive(ts_rs::TS))]
#[serde(rename_all = "camelCase")]
pub struct QuickExportProgressEvent {
    pub run_id: String,
    #[cfg_attr(
        feature = "ts-export",
        ts(type = "\"starting\" | \"running\" | \"finished\" | \"failed\"")
    )]
    pub phase: String,
    pub current_step_key: String,
    pub current_step_label: String,
    pub completed_steps: usize,
    pub total_steps: usize,
    pub percent: u8,
    pub message: String,
    pub step_states: Vec<QuickExportStepStatus>,
    #[serde(default)]
    pub diagnostics: Vec<QuickExportDiagnostic>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[cfg_attr(feature = "ts-export", derive(ts_rs::TS))]
#[serde(rename_all = "camelCase")]
pub struct QuickExportFileItem {
    pub name: String,
    pub relative_path: String,
    pub full_path: String,
    #[cfg_attr(
        feature = "ts-export",
        ts(type = "\"cam\" | \"drill\" | \"asm\" | \"smt\" | \"pdf\" | \"dxf\" | \"ipc\" | \"zip\" | \"doc\" | \"ibom\" | \"other\"")
    )]
    pub category: String,
    pub layer_role: String,
    #[cfg_attr(feature = "ts-export", ts(type = "number"))]
    pub size_bytes: u64,
    pub is_empty_warning: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[cfg_attr(feature = "ts-export", derive(ts_rs::TS))]
#[serde(rename_all = "camelCase")]
pub struct QuickExportDiagnostic {
    #[cfg_attr(feature = "ts-export", ts(type = "\"error\" | \"warning\" | \"info\""))]
    pub severity: String,
    pub source: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(feature = "ts-export", ts(optional))]
    pub step_key: Option<String>,
    pub message: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[cfg_attr(feature = "ts-export", ts(optional))]
    pub log_path: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[cfg_attr(feature = "ts-export", derive(ts_rs::TS))]
#[serde(rename_all = "camelCase")]
pub struct QuickExportRunStats {
    pub total_files: usize,
    #[cfg_attr(feature = "ts-export", ts(type = "number"))]
    pub total_bytes: u64,
    pub gerber_count: usize,
    pub drill_count: usize,
    pub warning_count: usize,
    pub error_count: usize,
    #[cfg_attr(feature = "ts-export", ts(type = "number"))]
    pub elapsed_ms: u64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[cfg_attr(feature = "ts-export", derive(ts_rs::TS))]
#[serde(rename_all = "camelCase")]
pub struct QuickExportRunResult {
    pub ok: bool,
    pub has_warnings: bool,
    pub design_name: String,
    pub output_root: String,
    pub cam_dir: String,
    pub asm_dir: String,
    pub smt_dir: String,
    pub pdf_dir: String,
    pub dxf_dir: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[cfg_attr(feature = "ts-export", ts(optional))]
    pub backup_path: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[cfg_attr(feature = "ts-export", ts(optional))]
    pub gerber_zip_path: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[cfg_attr(feature = "ts-export", ts(optional))]
    pub full_archive_zip_path: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[cfg_attr(feature = "ts-export", ts(optional))]
    pub readme_path: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[cfg_attr(feature = "ts-export", ts(optional))]
    pub fab_drawing_pdf_path: Option<String>,
    pub steps: Vec<QuickExportStepStatus>,
    pub files: Vec<QuickExportFileItem>,
    pub diagnostics: Vec<QuickExportDiagnostic>,
    pub stats: QuickExportRunStats,
}

#[derive(Debug, Clone, Deserialize)]
#[cfg_attr(feature = "ts-export", derive(ts_rs::TS))]
#[serde(rename_all = "camelCase")]
pub struct QuickExportPathPayload {
    pub path: String,
}

#[derive(Debug, Clone, Serialize)]
#[cfg_attr(feature = "ts-export", derive(ts_rs::TS))]
#[serde(rename_all = "camelCase")]
pub struct QuickExportLogResult {
    pub path: String,
    pub content: String,
    pub truncated: bool,
}

#[derive(Debug, Clone, Deserialize)]
#[cfg_attr(feature = "ts-export", derive(ts_rs::TS))]
#[serde(rename_all = "camelCase")]
pub struct QuickExportSaveIbomPayload {
    pub output_root: String,
    pub asm_dir: String,
    pub file_name: String,
    pub html: String,
    #[serde(default)]
    #[cfg_attr(feature = "ts-export", ts(optional))]
    pub full_zip_path: Option<String>,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
struct RawComponentRecord {
    #[serde(default)]
    refdes: String,
    #[serde(default)]
    value: String,
    #[serde(default)]
    footprint: String,
    #[serde(default)]
    side: String,
    #[serde(default)]
    x_mm: f64,
    #[serde(default)]
    y_mm: f64,
    #[serde(default)]
    body_center_x_mm: f64,
    #[serde(default)]
    body_center_y_mm: f64,
    #[serde(default)]
    rotation: f64,
    #[serde(default)]
    is_through: bool,
    #[serde(default)]
    dnp: bool,
    #[serde(default)]
    mpn: String,
    #[serde(default)]
    manufacturer: String,
    #[serde(default)]
    lcsc_part: String,
}

fn default_true() -> bool {
    true
}
fn default_outline() -> String {
    "OUTLINE".to_string()
}
fn default_line_width() -> f64 {
    6.0
}
fn default_film_mode() -> String {
    "rebuild".to_string()
}
fn default_gerber_format() -> String {
    "auto".to_string()
}
fn default_assembly_source() -> String {
    "assembly".to_string()
}
fn default_pdf_mode() -> String {
    "both".to_string()
}
fn default_smt_format() -> String {
    "jlcpcb".to_string()
}
fn default_smt_unit() -> String {
    "mm".to_string()
}
fn default_fab_preset() -> String {
    "jlcpcb".to_string()
}
fn default_ipc_class() -> String {
    "class2".to_string()
}
fn default_surface_finish() -> String {
    "enig".to_string()
}
fn default_sm_color() -> String {
    "green".to_string()
}
fn default_silk_color() -> String {
    "white".to_string()
}
fn default_gerber_custom_units() -> String {
    "MILLIMETERS".to_string()
}
fn default_int_places() -> i32 {
    4
}
fn default_dec_places() -> i32 {
    4
}
fn default_zero_suppression() -> String {
    "leading".to_string()
}
fn default_drill_zero_suppression() -> String {
    "none".to_string()
}
fn default_pdf_sheet_source() -> String {
    "layers".to_string()
}
fn default_pdf_orientation() -> String {
    "auto".to_string()
}
fn default_dxf_mode() -> String {
    "both".to_string()
}
fn default_dxf_units() -> String {
    "MM".to_string()
}
fn default_dxf_revision() -> String {
    "14".to_string()
}
fn default_top_copper_tpl() -> String {
    "{board}.GTL".to_string()
}
fn default_inner_signal_tpl() -> String {
    "{board}.G{index}L".to_string()
}
fn default_inner_plane_tpl() -> String {
    "{board}.G{index}L".to_string()
}
fn default_bottom_copper_tpl() -> String {
    "{board}.GBL".to_string()
}
fn default_outline_tpl() -> String {
    "{board}.GKO".to_string()
}
fn default_drill_drawing_tpl() -> String {
    "{board}.GDD".to_string()
}
fn default_silk_top_tpl() -> String {
    "{board}.GTO".to_string()
}
fn default_silk_bottom_tpl() -> String {
    "{board}.GBO".to_string()
}
fn default_soldermask_top_tpl() -> String {
    "{board}.GTS".to_string()
}
fn default_soldermask_bottom_tpl() -> String {
    "{board}.GBS".to_string()
}
fn default_pastemask_top_tpl() -> String {
    "{board}.GTP".to_string()
}
fn default_pastemask_bottom_tpl() -> String {
    "{board}.GBP".to_string()
}
fn default_nc_drill_tpl() -> String {
    "{drill}.DRL".to_string()
}
fn default_nc_route_tpl() -> String {
    "{drill}.ROU".to_string()
}
fn default_other_film_tpl() -> String {
    "{orig}".to_string()
}

// =============================================================================
// Tauri Commands
// =============================================================================

#[tauri::command]
pub async fn quick_export_get_context(app: AppHandle) -> CommandResult<QuickExportContext> {
    run_blocking_command(move || fetch_context(&app)).await
}

#[tauri::command]
pub async fn quick_export_place_fab_drawing(
    app: AppHandle,
    payload: QuickExportFabDrawingPayload,
) -> CommandResult<QuickExportFabDrawingResult> {
    run_blocking_command(move || place_fab_drawing(&app, payload)).await
}

#[tauri::command]
pub async fn quick_export_clear_fab_drawing(
    app: AppHandle,
) -> CommandResult<QuickExportFabDrawingResult> {
    run_blocking_command(move || clear_fab_drawing(&app)).await
}

#[tauri::command]
pub async fn quick_export_run(
    app: AppHandle,
    payload: QuickExportRunPayload,
) -> CommandResult<QuickExportRunResult> {
    run_blocking_command(move || run_pipeline(&app, payload)).await
}

#[tauri::command]
pub async fn quick_export_reveal_path(payload: QuickExportPathPayload) -> CommandResult<()> {
    run_blocking_command(move || {
        let target = payload.path.trim().to_string();
        let path = Path::new(&target);
        if target.is_empty() || !path.exists() {
            return Err(CommandError::new(
                "PATH_NOT_FOUND",
                "Target file or directory does not exist.",
                target,
            ));
        }
        #[cfg(windows)]
        {
            use std::process::Command;
            let mut cmd = Command::new("explorer.exe");
            if path.is_file() {
                cmd.arg(format!("/select,{}", target.replace('/', "\\")));
            } else {
                cmd.arg(target.replace('/', "\\"));
            }
            cmd.spawn().map_err(|error| {
                CommandError::new(
                    "REVEAL_PATH_FAILED",
                    "Failed to open path in Explorer.",
                    error.to_string(),
                )
            })?;
        }
        Ok(())
    })
    .await
}

#[tauri::command]
pub async fn quick_export_read_log(
    payload: QuickExportPathPayload,
) -> CommandResult<QuickExportLogResult> {
    run_blocking_command(move || {
        let target = payload.path.trim().to_string();
        let path = Path::new(&target);
        if target.is_empty() || !path.is_file() {
            return Err(CommandError::new(
                "LOG_FILE_NOT_FOUND",
                "Allegro log file does not exist.",
                target,
            ));
        }
        let mut file = File::open(path).map_err(|e| {
            CommandError::new(
                "LOG_READ_FAILED",
                "Failed to open Allegro log file.",
                e.to_string(),
            )
        })?;
        let mut buf = vec![0u8; MAX_LOG_READ_BYTES + 1];
        let n = file.read(&mut buf).map_err(|e| {
            CommandError::new(
                "LOG_READ_FAILED",
                "Failed to read Allegro log file.",
                e.to_string(),
            )
        })?;
        let truncated = n > MAX_LOG_READ_BYTES;
        let slice = if truncated {
            &buf[..MAX_LOG_READ_BYTES]
        } else {
            &buf[..n]
        };
        let content = String::from_utf8_lossy(slice).into_owned();
        Ok(QuickExportLogResult {
            path: target,
            content,
            truncated,
        })
    })
    .await
}

#[tauri::command]
pub async fn quick_export_save_ibom(
    payload: QuickExportSaveIbomPayload,
) -> CommandResult<QuickExportFileItem> {
    run_blocking_command(move || {
        let asm_dir = PathBuf::from(payload.asm_dir.trim());
        fs::create_dir_all(&asm_dir).map_err(|e| {
            CommandError::new(
                "IBOM_DIR_CREATE_FAILED",
                "Failed to create assembly output directory for iBOM.",
                e.to_string(),
            )
        })?;
        let file_name = sanitize_filename(&payload.file_name, "board_iBOM.html");
        let target = asm_dir.join(&file_name);
        fs::write(&target, payload.html.as_bytes()).map_err(|e| {
            CommandError::new(
                "IBOM_WRITE_FAILED",
                "Failed to write standalone iBOM HTML.",
                e.to_string(),
            )
        })?;

        if let Some(zip_str) = payload
            .full_zip_path
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
        {
            let zip_path = Path::new(zip_str);
            if zip_path.is_file() {
                let entry_name = format!("ASM/{file_name}");
                let _ = append_file_to_zip(zip_path, &entry_name, payload.html.as_bytes());
            }
        }

        let size_bytes = fs::metadata(&target).map(|m| m.len()).unwrap_or(0);
        let root_path = Path::new(payload.output_root.trim());
        let rel = target
            .strip_prefix(root_path)
            .map(|p| p.to_string_lossy().replace('\\', "/"))
            .unwrap_or_else(|_| file_name.clone());

        Ok(QuickExportFileItem {
            name: file_name,
            relative_path: rel,
            full_path: target.to_string_lossy().into_owned(),
            category: "ibom".to_string(),
            layer_role: "Interactive HTML BOM".to_string(),
            size_bytes,
            is_empty_warning: size_bytes == 0,
        })
    })
    .await
}

// =============================================================================
// Allegro Context Fetch & Pipeline Orchestrator
// =============================================================================

static QUICK_EXPORT_CTX_TEMP_SEQ: AtomicU64 = AtomicU64::new(0);

struct QuickExportTempFileGuard(PathBuf);

impl Drop for QuickExportTempFileGuard {
    fn drop(&mut self) {
        let _ = fs::remove_file(&self.0);
    }
}

fn quick_export_context_temp_file() -> QuickExportTempFileGuard {
    let stamp = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_nanos();
    let seq = QUICK_EXPORT_CTX_TEMP_SEQ.fetch_add(1, Ordering::Relaxed);
    QuickExportTempFileGuard(ascii_temp_dir().join(format!(
        "bf_qte_ctx_{}_{}_{}.json",
        std::process::id(),
        stamp,
        seq
    )))
}

fn fetch_context(app: &AppHandle) -> CommandResult<QuickExportContext> {
    let temp_guard = quick_export_context_temp_file();
    let out_path = temp_guard.0.to_string_lossy().replace('\\', "/");
    let result = bridge::execute_allegro_command(
        app,
        "boomflow_QTE_GetContextToFile",
        vec![Value::String(out_path)],
        Some("quick_export"),
        false,
        60_000,
    )?;
    let _ack = parse_skill_json_ok(
        &result,
        "QUICK_EXPORT_CONTEXT_INVALID",
        "Failed to parse board context from Allegro.",
        "QUICK_EXPORT_CONTEXT_FAILED",
        "Failed to inspect active board in Allegro.",
    )?;
    let raw_bytes = fs::read(&temp_guard.0).map_err(|e| {
        CommandError::new(
            "QUICK_EXPORT_CONTEXT_IO",
            "Failed to read board context file from Allegro.",
            e.to_string(),
        )
    })?;
    let val: Value = parse_allegro_json_bytes(&raw_bytes).map_err(|e| {
        CommandError::new(
            "QUICK_EXPORT_CONTEXT_INVALID",
            "Failed to parse board context from Allegro.",
            e.to_string(),
        )
    })?;
    if !val.get("ok").and_then(Value::as_bool).unwrap_or(false) {
        let err_msg = val
            .get("error")
            .and_then(Value::as_str)
            .unwrap_or("Failed to inspect active board in Allegro.")
            .to_string();
        return Err(CommandError::new(
            "QUICK_EXPORT_CONTEXT_FAILED",
            err_msg.clone(),
            err_msg,
        ));
    }
    let mut ctx: QuickExportContext = serde_json::from_value(val).map_err(|e| {
        CommandError::new(
            "QUICK_EXPORT_CONTEXT_DECODE",
            "Failed to decode Allegro board context.",
            e.to_string(),
        )
    })?;
    if ctx.default_output_dir.trim().is_empty() && !ctx.design_dir.trim().is_empty() {
        ctx.default_output_dir = PathBuf::from(&ctx.design_dir)
            .join("Output")
            .to_string_lossy()
            .into_owned();
    }
    Ok(ctx)
}

fn place_fab_drawing(
    app: &AppHandle,
    payload: QuickExportFabDrawingPayload,
) -> CommandResult<QuickExportFabDrawingResult> {
    let outline_class = if payload.outline_class.eq_ignore_ascii_case("DESIGN_OUTLINE") {
        "DESIGN_OUTLINE"
    } else {
        "OUTLINE"
    };
    let rev = payload.revision.as_deref().unwrap_or("").trim().to_string();
    let opts = &payload.options;
    let val = call_skill_json(
        app,
        "boomflow_QTE_PlaceFabDrawing",
        vec![
            Value::String(outline_class.to_string()),
            Value::String(rev),
            json!(opts.include_cross_section_chart),
            json!(opts.include_stackup_table),
            json!(opts.arrange_hdi_drill_legends),
            json!(opts.include_fab_notes),
            json!(opts.include_dimensions),
            json!(opts.include_title_block),
            json!(opts.include_film_block),
            json!(opts.include_tooling_corners),
            Value::String(opts.ipc_class.clone()),
            Value::String(opts.surface_finish.clone()),
            Value::String(opts.soldermask_color.clone()),
            Value::String(opts.silkscreen_color.clone()),
            json!(opts.copper_fill_microvias),
            json!(opts.keep_non_functional_pads),
            json!(opts.include_sheet_frame),
        ],
        120_000,
    )?;
    serde_json::from_value(val).map_err(|e| {
        CommandError::new(
            "QUICK_EXPORT_FAB_DECODE",
            "Failed to decode PCB Fab Drawing result from Allegro.",
            e.to_string(),
        )
    })
}

fn clear_fab_drawing(app: &AppHandle) -> CommandResult<QuickExportFabDrawingResult> {
    let val = call_skill_json(app, "boomflow_QTE_ClearFabDrawing", vec![], 60_000)?;
    serde_json::from_value(val).map_err(|e| {
        CommandError::new(
            "QUICK_EXPORT_FAB_CLEAR_DECODE",
            "Failed to decode clear Fab Drawing result from Allegro.",
            e.to_string(),
        )
    })
}

fn step_status_from_counts(warns: usize, errs: usize) -> &'static str {
    if errs > 0 {
        "error"
    } else if warns > 0 {
        "warning"
    } else {
        "done"
    }
}

fn tag_step_diagnostics(step_key: &str, diags: &mut [QuickExportDiagnostic]) {
    for d in diags {
        if d.step_key.is_none() {
            d.step_key = Some(step_key.to_string());
        }
    }
}

struct PipelineTracker<'a> {
    app: &'a AppHandle,
    run_id: String,
    steps: Vec<QuickExportStepStatus>,
    diagnostics: Vec<QuickExportDiagnostic>,
}

impl<'a> PipelineTracker<'a> {
    fn new(app: &'a AppHandle, run_id: String, step_keys: Vec<&str>) -> Self {
        let steps = step_keys
            .into_iter()
            .map(|key| QuickExportStepStatus {
                key: key.to_string(),
                status: "pending".to_string(),
                elapsed_ms: 0,
                message: String::new(),
                warning_count: 0,
                error_count: 0,
            })
            .collect();
        Self {
            app,
            run_id,
            steps,
            diagnostics: Vec::new(),
        }
    }

    fn push_diag(
        &mut self,
        step_key: &str,
        severity: &str,
        source: &str,
        message: String,
        log_path: Option<String>,
    ) {
        self.diagnostics.push(QuickExportDiagnostic {
            severity: severity.to_string(),
            source: source.to_string(),
            step_key: Some(step_key.to_string()),
            message,
            log_path,
        });
    }

    fn extend_diags(&mut self, step_key: &str, mut diags: Vec<QuickExportDiagnostic>) {
        tag_step_diagnostics(step_key, &mut diags);
        self.diagnostics.extend(diags);
    }

    fn emit(&self, phase: &str, active_key: &str, message: &str) {
        let total = self.steps.len().max(1);
        let completed = self
            .steps
            .iter()
            .filter(|s| matches!(s.status.as_str(), "done" | "warning" | "error" | "skipped"))
            .count();
        let percent = ((completed * 100) / total).min(100) as u8;
        let payload = QuickExportProgressEvent {
            run_id: self.run_id.clone(),
            phase: phase.to_string(),
            current_step_key: active_key.to_string(),
            current_step_label: active_key.to_string(),
            completed_steps: completed,
            total_steps: self.steps.len(),
            percent,
            message: message.to_string(),
            step_states: self.steps.clone(),
            diagnostics: self.diagnostics.clone(),
        };
        let _ = self.app.emit(PROGRESS_EVENT_NAME, &payload);
    }

    fn start_step(&mut self, key: &str, message: &str) -> Instant {
        if let Some(s) = self.steps.iter_mut().find(|s| s.key == key) {
            s.status = "running".to_string();
            s.message = message.to_string();
        }
        self.emit("running", key, message);
        Instant::now()
    }

    fn finish_step(
        &mut self,
        key: &str,
        started: Instant,
        status: &str,
        message: String,
        warning_count: usize,
        error_count: usize,
    ) {
        if let Some(s) = self.steps.iter_mut().find(|s| s.key == key) {
            s.status = status.to_string();
            s.elapsed_ms = started.elapsed().as_millis() as u64;
            s.message = message.clone();
            s.warning_count = warning_count;
            s.error_count = error_count;
        }
        self.emit("running", key, &message);
    }
}

fn run_pipeline(
    app: &AppHandle,
    payload: QuickExportRunPayload,
) -> CommandResult<QuickExportRunResult> {
    let total_start = Instant::now();

    if !payload.line_width.is_finite() || payload.line_width <= 0.0 {
        return Err(CommandError::new(
            "QUICK_EXPORT_VALUE_INVALID",
            "Line width must be greater than 0.",
            String::new(),
        ));
    }

    let steps = &payload.steps;
    let any_selected = steps.drill
        || steps.set_gerber
        || steps.gerber
        || steps.asm
        || steps.smt
        || steps.pdf
        || steps.dxf
        || steps.ipc
        || (payload.fab_drawing.enabled && payload.fab_drawing.any_module_enabled());
    if !any_selected {
        return Err(CommandError::new(
            "QUICK_EXPORT_NO_STEPS",
            "No export steps selected.",
            String::new(),
        ));
    }

    let outline_class = if payload.outline_class.eq_ignore_ascii_case("DESIGN_OUTLINE") {
        "DESIGN_OUTLINE"
    } else {
        "OUTLINE"
    };

    // Fetch authoritative live context from Allegro
    let context = fetch_context(app)?;
    let pcbname = context.design_name.clone();
    let rev_clean = sanitize_tag(payload.revision.as_deref().unwrap_or(""));
    let timestamp = format_utc_timestamp_compact();

    // Run managed plugin `before:gerber.export` hooks when Gerber/Drill steps are selected.
    if steps.gerber || steps.set_gerber || steps.drill {
        use crate::extension_runtime::{
            hooks::{list_hooks, trigger_hooks, TriggerHooksRequest},
            ExtensionRuntimeState,
        };
        let ext_state = app.state::<ExtensionRuntimeState>();
        if !ext_state.is_safe_mode() {
            if let Ok(hooks) = list_hooks(&ext_state, Some("before:gerber.export")) {
                if !hooks.is_empty() {
                    let hook_report = trigger_hooks(
                        &ext_state,
                        &TriggerHooksRequest {
                            event: "before:gerber.export".to_string(),
                            payload: Some(json!({
                                "designName": pcbname,
                                "designDir": context.design_dir,
                                "outlineClass": outline_class,
                                "steps": {
                                    "drill": steps.drill,
                                    "setGerber": steps.set_gerber,
                                    "gerber": steps.gerber,
                                    "asm": steps.asm,
                                    "smt": steps.smt,
                                    "pdf": steps.pdf,
                                    "dxf": steps.dxf,
                                    "ipc": steps.ipc,
                                }
                            })),
                            ir_override: None,
                            operation_id: None,
                        },
                    )?;
                    if hook_report.blocked {
                        let reason = hook_report
                            .block_reason
                            .filter(|s| !s.trim().is_empty())
                            .unwrap_or_else(|| {
                                "Gerber export was blocked by a plugin hook (before:gerber.export)."
                                    .to_string()
                            });
                        return Err(CommandError::new(
                            "PLUGIN_HOOK_BLOCKED",
                            reason,
                            "before:gerber.export",
                        ));
                    }
                }
            }
        }
    }

    let base_output = payload
        .output_dir
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(PathBuf::from)
        .unwrap_or_else(|| PathBuf::from(&context.design_dir).join("Output"));

    let output_root = if payload.use_timestamp_folder {
        let folder = if rev_clean.is_empty() {
            format!("{pcbname}_{timestamp}")
        } else {
            format!("{pcbname}_{rev_clean}_{timestamp}")
        };
        base_output.join(folder)
    } else {
        base_output
    };

    fs::create_dir_all(&output_root).map_err(|e| {
        CommandError::new(
            "QUICK_EXPORT_DIR_FAILED",
            "Failed to create output root directory.",
            format!("{}: {}", output_root.display(), e),
        )
    })?;

    let cam_dir = output_root.join(format!("{pcbname}_CAM"));
    let asm_dir = output_root.join(format!("{pcbname}_ASM"));
    let smt_dir = output_root.join(format!("{pcbname}_SMT"));
    let pdf_dir = output_root.join(format!("{pcbname}_PDF"));
    let dxf_dir = output_root.join(format!("{pcbname}_DXF"));

    // Strictly honor the user's explicit Fab Drawing checkbox (payload.fab_drawing.enabled).
    // Never silently draw Fab Drawing or export *_FAB_DRAWING.pdf when unchecked.
    let (run_fab_drawing, export_fab_pdf) = resolve_fab_drawing_plan(&payload.fab_drawing);

    let needs_post = steps.gerber
        || steps.smt
        || payload.create_gerber_zip
        || payload.create_full_archive_zip
        || payload.generate_readme;

    let mut planned_keys: Vec<&str> = Vec::new();
    if payload.backup_before_export {
        planned_keys.push("backup");
    }
    if payload.update_shapes_before_export {
        planned_keys.push("updateShapes");
    }
    if steps.drill {
        planned_keys.push("drill");
    }
    if run_fab_drawing {
        planned_keys.push("fabDrawing");
    }
    if steps.set_gerber {
        planned_keys.push("setGerber");
    }
    if steps.gerber {
        planned_keys.push("gerber");
    }
    if steps.asm {
        planned_keys.push("asm");
    }
    if steps.smt {
        planned_keys.push("smt");
    }
    if steps.pdf {
        planned_keys.push("pdf");
    }
    if export_fab_pdf {
        planned_keys.push("fabPdf");
    }
    if steps.dxf {
        planned_keys.push("dxf");
    }
    if steps.ipc {
        planned_keys.push("ipc");
    }
    if needs_post {
        planned_keys.push("postProcess");
    }
    planned_keys.push("verify");

    let run_id = payload
        .run_id
        .clone()
        .filter(|s| !s.trim().is_empty())
        .unwrap_or_else(|| format!("qe-{}", uuid::Uuid::new_v4().simple()));

    let mut tracker = PipelineTracker::new(app, run_id, planned_keys);
    tracker.emit("starting", "", "Initializing export pipeline...");

    // RAII guard: temporarily steers Allegro's pcbenv/env `ads_sdart` to each
    // step's exact target folder so external batch engines (artwork/nctape) never
    // inherit a stale `ads_sdart` from a previous board, and atomically restores
    // the user's original pcbenv/env on exit or error.
    let mut env_guard = PcbEnvAdsSdartGuard::new(&context.pcb_env_path);
    // RAII staging root: isolates Allegro external batch utilities (artwork/nctape/
    // ncroute/plctxt/report/pdf_out/a2dxf/ipc356_out) into a pure-ASCII, space-free
    // staging folder whenever the user's output path or board name contains Chinese /
    // non-ASCII characters, spaces, or shell metacharacters, then syncs outputs back
    // into the final Unicode output directory via native Win32 APIs.
    let mut stage_root = QuickExportStageRoot::new();
    let exec_pcbname = resolve_exec_pcbname(&pcbname);
    let pcbname_needs_remap = exec_pcbname != pcbname;

    let (gerber_units, int_places, dec_places) = resolve_gerber_format_with_options(
        &payload.gerber_format,
        &context.design_units,
        &payload.gerber_format_options,
    );
    let (drill_units, drill_int_places, drill_dec_places) = resolve_drill_format(
        gerber_units,
        int_places,
        dec_places,
        &payload.gerber_format_options,
    );
    let zero_suppression = normalize_zero_suppression(&payload.gerber_format_options.zero_suppression, "leading");
    let suppress_equal = payload.gerber_format_options.suppress_equal;
    let drill_zero_suppression = normalize_zero_suppression(&payload.gerber_format_options.drill_zero_suppression, "none");

    let mut overall_ok = true;
    let mut backup_path: Option<String> = None;
    let mut gerber_zip_path: Option<String> = None;
    let mut full_archive_zip_path: Option<String> = None;
    let mut readme_path: Option<String> = None;
    let mut fab_drawing_pdf_path: Option<String> = None;
    let mut renamed_roles_map: HashMap<String, (String, CanonicalCamRole)> = HashMap::new();

    // 1. Optional Backup .brd before any modification
    if payload.backup_before_export {
        let st = tracker.start_step("backup", "Backing up original .brd...");
        let src = PathBuf::from(&context.design_path);
        if src.is_file() {
            let bak_dir = PathBuf::from(&context.design_dir).join(".boomflow_backup");
            let bak_file = bak_dir.join(format!("{pcbname}_pre_export_{timestamp}.brd"));
            match fs::create_dir_all(&bak_dir).and_then(|_| fs::copy(&src, &bak_file)) {
                Ok(_) => {
                    let bak_str = bak_file.to_string_lossy().into_owned();
                    backup_path = Some(bak_str);
                    tracker.finish_step(
                        "backup",
                        st,
                        "done",
                        bak_file
                            .file_name()
                            .map(|s| s.to_string_lossy().into_owned())
                            .unwrap_or_default(),
                        0,
                        0,
                    );
                }
                Err(err) => {
                    tracker.push_diag("backup", "warning", "backup", format!("Backup skipped: {err}"), None);
                    tracker.finish_step("backup", st, "warning", format!("Backup failed: {err}"), 1, 0);
                }
            }
        } else {
            tracker.finish_step("backup", st, "skipped", "Source .brd not found on disk".to_string(), 0, 0);
        }
    }

    // 2. Optional Dynamic Shape Update
    if payload.update_shapes_before_export {
        let st = tracker.start_step("updateShapes", "Updating dynamic copper shapes...");
        match call_skill_json(app, "boomflow_QTE_Step_UpdateShapes", vec![], 120_000) {
            Ok(_) => tracker.finish_step("updateShapes", st, "done", "Dynamic shapes updated".to_string(), 0, 0),
            Err(err) => {
                let err_text = format_step_error(&err);
                tracker.push_diag("updateShapes", "warning", "updateShapes", err_text.clone(), None);
                tracker.finish_step("updateShapes", st, "warning", err_text, 1, 0);
            }
        }
    }

    // 3. Drill Legend Table (with deterministic sentinel wait!)
    if steps.drill {
        let st = tracker.start_step("drill", "Building drill symbols & legend table...");
        let total_holes = context.drill_stats.plated_count + context.drill_stats.non_plated_count;
        if total_holes == 0 {
            tracker.push_diag(
                "drill",
                "info",
                "drill",
                "No drill holes detected on board; skipped drill legend table.".to_string(),
                None,
            );
            tracker.finish_step("drill", st, "done", "No drill holes (skipped)".to_string(), 0, 0);
        } else {
            let tmp_dir = batch_safe_temp_root().join("boomflow_qte");
            let _ = fs::create_dir_all(&tmp_dir);
            // Guard pcbenv/env during drill param generation so Allegro never writes
            // nc_param.txt into a stale ads_sdart directory from pcbenv/env!
            env_guard.set_ads_sdart(&tmp_dir);
            let uid = uuid::Uuid::new_v4().simple().to_string();
            let scr_path = tmp_dir.join(format!("drill_{uid}.scr"));
            let sentinel_path = tmp_dir.join(format!("drill_{uid}.done"));
            let scr_str = to_forward_slash(&scr_path);
            let sent_str = to_forward_slash(&sentinel_path);

            match call_skill_json(
                app,
                "boomflow_QTE_Step_AddDrill",
                vec![
                    json!(drill_int_places),
                    json!(drill_dec_places),
                    json!(payload.separate_pth_npth),
                    Value::String(scr_str),
                    Value::String(sent_str),
                ],
                60_000,
            ) {
                Ok(_) => {
                    let completed = wait_for_sentinel(
                        &sentinel_path,
                        Duration::from_secs(DRILL_SENTINEL_TIMEOUT_SECS),
                    );
                    let _ = fs::remove_file(&scr_path);
                    let _ = fs::remove_file(&sentinel_path);
                    let _ = fs::remove_file(tmp_dir.join("nc_param.txt"));
                    if completed {
                        tracker.finish_step(
                            "drill",
                            st,
                            "done",
                            format!("Drill legend placed ({total_holes} holes)"),
                            0,
                            0,
                        );
                    } else {
                        let msg = "Drill legend replay timed out (check Allegro for a pending confirmation dialog).".to_string();
                        tracker.push_diag("drill", "warning", "drill", msg.clone(), None);
                        tracker.finish_step("drill", st, "warning", msg, 1, 0);
                    }
                }
                Err(err) => {
                    let _ = fs::remove_file(&scr_path);
                    let _ = fs::remove_file(&sentinel_path);
                    overall_ok = false;
                    let err_text = format_step_error(&err);
                    tracker.push_diag("drill", "error", "drill", err_text.clone(), None);
                    tracker.finish_step("drill", st, "error", err_text, 0, 1);
                }
            }
        }
    }

    // 3b. Optional PCB Fab Drawing Kit (Cross-section chart, Stackup table, HDI drill grid, Fab notes, Dims, Title block, Film blocks, Tooling)
    if run_fab_drawing {
        let st = tracker.start_step(
            "fabDrawing",
            "Placing PCB fabrication drawings & arranging drill legends...",
        );
        let fab_payload = QuickExportFabDrawingPayload {
            outline_class: outline_class.to_string(),
            revision: payload.revision.clone(),
            options: payload.fab_drawing.clone(),
        };
        match place_fab_drawing(app, fab_payload) {
            Ok(res) => {
                let mut summary = format!("{} objects placed", res.created_objects);
                if res.arranged_drill_tables > 0 {
                    summary.push_str(&format!(", {} drill tables aligned", res.arranged_drill_tables));
                }
                if res.stacked_via_combos > 0 {
                    summary.push_str(&format!(", {} stacked HDI combos", res.stacked_via_combos));
                }
                tracker.finish_step("fabDrawing", st, "done", summary, 0, 0);
            }
            Err(err) => {
                let err_text = format_step_error(&err);
                tracker.push_diag("fabDrawing", "warning", "fabDrawing", err_text.clone(), None);
                tracker.finish_step("fabDrawing", st, "warning", err_text, 1, 0);
            }
        }
    }

    // 4. Configure Gerber Films & RS-274X art_param.txt
    if steps.set_gerber {
        let st = tracker.start_step("setGerber", "Configuring RS-274X artwork films...");
        let film_ovr_path = write_film_overrides_spec(&payload.film_layer_overrides, outline_class);
        let film_ovr_arg = film_ovr_path
            .as_deref()
            .map(to_forward_slash)
            .unwrap_or_default();
        let set_res = call_skill_json(
            app,
            "boomflow_QTE_Step_SetGerber",
            vec![
                Value::String(outline_class.to_string()),
                json!(payload.line_width),
                Value::String(payload.film_mode.clone()),
                json!(payload.include_ref_des_in_silk),
                json!(payload.include_via_soldermask),
                Value::String(payload.assembly_source.clone()),
                json!(payload.include_outline_in_all_films),
                json!(payload.include_board_paste),
                json!(payload.vector_based_pad),
                Value::String(gerber_units.to_string()),
                json!(int_places),
                json!(dec_places),
                Value::String(zero_suppression.to_string()),
                json!(suppress_equal),
                Value::String(film_ovr_arg),
            ],
            60_000,
        );
        if let Some(p) = &film_ovr_path {
            let _ = fs::remove_file(p);
        }
        match set_res {
            Ok(val) => {
                let film_cnt = val
                    .get("films")
                    .and_then(Value::as_array)
                    .map(|a| a.len())
                    .unwrap_or(0);
                tracker.finish_step(
                    "setGerber",
                    st,
                    "done",
                    format!("{film_cnt} film(s) ready ({gerber_units} {int_places}:{dec_places})"),
                    0,
                    0,
                );
            }
            Err(err) => {
                overall_ok = false;
                let err_text = format_step_error(&err);
                tracker.push_diag("setGerber", "error", "setGerber", err_text.clone(), None);
                tracker.finish_step("setGerber", st, "error", err_text, 0, 1);
            }
        }
    }

    // 5. Export Gerber Artwork, NC Drill, NC Route (via Allegro TempDb; never auto-saves .brd)
    if steps.gerber {
        let st = tracker.start_step("gerber", "Exporting Gerber artwork & NC drill...");
        let (exec_cam_dir, is_staged) =
            stage_root.prepare_step_dir("cam", &cam_dir, pcbname_needs_remap);
        env_guard.set_ads_sdart(&exec_cam_dir);
        let disabled_csv = payload.disabled_films.join(",");
        match call_skill_json(
            app,
            "boomflow_QTE_Step_ExportGerber",
            vec![
                Value::String(to_forward_slash(&exec_cam_dir)),
                Value::String(exec_pcbname.clone()),
                json!(payload.run_db_doctor),
                Value::String(gerber_units.to_string()),
                json!(int_places),
                json!(dec_places),
                json!(payload.separate_pth_npth),
                Value::String(disabled_csv),
                Value::String(zero_suppression.to_string()),
                json!(suppress_equal),
                Value::String(drill_units.to_string()),
                json!(drill_int_places),
                json!(drill_dec_places),
                Value::String(drill_zero_suppression.to_string()),
            ],
            300_000,
        ) {
            Ok(val) => {
                let artwork_ok = val.get("artworkOk").and_then(Value::as_bool).unwrap_or(true);
                let nctape_ok = val.get("nctapeOk").and_then(Value::as_bool).unwrap_or(true);
                let ncroute_ok = val.get("ncrouteOk").and_then(Value::as_bool).unwrap_or(true);
                let ncroute_needed = val
                    .get("ncrouteNeeded")
                    .and_then(Value::as_bool)
                    .unwrap_or(false);
                let rou_created = val
                    .get("rouCreated")
                    .and_then(Value::as_bool)
                    .unwrap_or(false);
                let rendered_cnt = val
                    .get("renderedFilms")
                    .and_then(Value::as_array)
                    .map(|a| a.len())
                    .unwrap_or(0);

                let log_dir = val
                    .get("logDir")
                    .and_then(Value::as_str)
                    .unwrap_or("")
                    .to_string();
                let mut log_diags = Vec::new();
                for lf in ["photoplot.log", "ncdrill.log", "nctape.log", "ncroute.log", "dbdoctor.log"] {
                    log_diags.extend(parse_allegro_log_file_with_fallback(
                        &log_dir,
                        Some(&exec_cam_dir),
                        lf,
                    ));
                }
                // Once ncroute actually produced a .rou file, nctape's SPMHMF-365/366 notices
                // ("slot holes cannot be drilled; process by NC routing instead") are informational.
                if rou_created {
                    for d in &mut log_diags {
                        let up = d.message.to_ascii_uppercase();
                        if d.severity == "warning"
                            && (up.contains("SPMHMF-365") || up.contains("SPMHMF-366"))
                        {
                            d.severity = "info".to_string();
                        }
                    }
                }
                let mut sync_err: Option<String> = None;
                if is_staged {
                    if let Err(e) = sync_staged_outputs(
                        &exec_cam_dir,
                        &cam_dir,
                        true,
                        &exec_pcbname,
                        &pcbname,
                    ) {
                        sync_err = Some(e);
                    }
                }
                let warns = log_diags.iter().filter(|d| d.severity == "warning").count();
                let mut errs = log_diags.iter().filter(|d| d.severity == "error").count();
                tracker.extend_diags("gerber", log_diags);
                if let Some(e) = sync_err {
                    overall_ok = false;
                    errs += 1;
                    tracker.push_diag("gerber", "error", "gerber", e.clone(), None);
                    tracker.finish_step("gerber", st, "error", e, warns, errs);
                } else if !artwork_ok || !nctape_ok || (ncroute_needed && !ncroute_ok) {
                    overall_ok = false;
                    let summary = format!("artwork={artwork_ok}, nctape={nctape_ok}, ncroute={ncroute_ok}");
                    if errs == 0 {
                        tracker.push_diag("gerber", "error", "gerber", format!("Gerber/NC export failed ({summary})"), None);
                    }
                    tracker.finish_step("gerber", st, "error", summary, warns, errs.max(1));
                } else {
                    let status = step_status_from_counts(warns, errs);
                    let summary = if rou_created {
                        format!("{rendered_cnt} film(s) + NC drill + NC route exported")
                    } else {
                        format!("{rendered_cnt} film(s) + NC drill exported")
                    };
                    tracker.finish_step("gerber", st, status, summary, warns, errs);
                }
            }
            Err(err) => {
                overall_ok = false;
                let err_text = format_step_error(&err);
                tracker.push_diag("gerber", "error", "gerber", err_text.clone(), None);
                tracker.finish_step("gerber", st, "error", err_text, 0, 1);
            }
        }
    }

    // 7. Assembly Artwork (ADT / ADB)
    if steps.asm {
        let st = tracker.start_step("asm", "Exporting assembly Gerber (ADT/ADB)...");
        let (exec_asm_dir, is_staged) =
            stage_root.prepare_step_dir("asm", &asm_dir, pcbname_needs_remap);
        env_guard.set_ads_sdart(&exec_asm_dir);
        match call_skill_json(
            app,
            "boomflow_QTE_Step_ExportAsm",
            vec![
                Value::String(to_forward_slash(&exec_asm_dir)),
                Value::String(gerber_units.to_string()),
                json!(int_places),
                json!(dec_places),
                Value::String(zero_suppression.to_string()),
                json!(suppress_equal),
            ],
            120_000,
        ) {
            Ok(val) => {
                let log_dir = val.get("logDir").and_then(Value::as_str).unwrap_or("");
                let log_diags =
                    parse_allegro_log_file_with_fallback(log_dir, Some(&exec_asm_dir), "photoplot.log");
                let mut warns = log_diags.iter().filter(|d| d.severity == "warning").count();
                let errs = log_diags.iter().filter(|d| d.severity == "error").count();
                tracker.extend_diags("asm", log_diags);
                if is_staged {
                    if let Err(e) = sync_staged_outputs(
                        &exec_asm_dir,
                        &asm_dir,
                        true,
                        &exec_pcbname,
                        &pcbname,
                    ) {
                        warns += 1;
                        tracker.push_diag("asm", "warning", "asm", e, None);
                    }
                }
                let status = step_status_from_counts(warns, errs);
                tracker.finish_step("asm", st, status, "ADT & ADB exported".to_string(), warns, errs);
            }
            Err(err) => {
                let err_text = format_step_error(&err);
                tracker.push_diag("asm", "warning", "asm", err_text.clone(), None);
                tracker.finish_step("asm", st, "warning", err_text, 1, 0);
            }
        }
    }

    // 8. SMT Paste + Placement + BOM (Allegro Native / JLCPCB Standard / Both)
    if steps.smt {
        let smt_format = normalize_smt_format(&payload.smt_format);
        let st = tracker.start_step("smt", "Exporting SMT paste, placement & BOM...");
        let (exec_smt_dir, is_staged) =
            stage_root.prepare_step_dir("smt", &smt_dir, pcbname_needs_remap);
        env_guard.set_ads_sdart(&exec_smt_dir);
        match call_skill_json(
            app,
            "boomflow_QTE_Step_ExportSmt",
            vec![
                Value::String(to_forward_slash(&exec_smt_dir)),
                Value::String(exec_pcbname.clone()),
                Value::String(gerber_units.to_string()),
                json!(int_places),
                json!(dec_places),
                Value::String(zero_suppression.to_string()),
                json!(suppress_equal),
                Value::String(smt_format.to_string()),
            ],
            180_000,
        ) {
            Ok(val) => {
                let log_dir = val.get("logDir").and_then(Value::as_str).unwrap_or("");
                let mut log_diags = Vec::new();
                log_diags.extend(parse_allegro_log_file_with_fallback(
                    log_dir,
                    Some(&exec_smt_dir),
                    "photoplot.log",
                ));
                if smt_format != "jlcpcb" {
                    for lf in ["plctxt.log", "report.log"] {
                        log_diags.extend(parse_allegro_log_file_with_fallback(
                            log_dir,
                            Some(&exec_smt_dir),
                            lf,
                        ));
                    }
                }
                let mut warns = log_diags.iter().filter(|d| d.severity == "warning").count();
                let errs = log_diags.iter().filter(|d| d.severity == "error").count();
                tracker.extend_diags("smt", log_diags);

                if is_staged {
                    if let Err(e) = sync_staged_outputs(
                        &exec_smt_dir,
                        &smt_dir,
                        true,
                        &exec_pcbname,
                        &pcbname,
                    ) {
                        warns += 1;
                        tracker.push_diag("smt", "warning", "smt", e, None);
                    }
                }

                let comp_json_path = smt_dir.join("_boomflow_components.json");
                let mut csv_note = String::new();
                if smt_format != "native" && comp_json_path.is_file() {
                    match generate_smt_csv_files(
                        &comp_json_path,
                        &smt_dir,
                        &pcbname,
                        payload.smt_exclude_dnp,
                        &payload.smt_unit,
                    ) {
                        Ok((part_cnt, bom_rows)) => {
                            csv_note = if smt_format == "both" {
                                format!("Native + JLCPCB: {part_cnt} parts, {bom_rows} BOM groups")
                            } else {
                                format!("JLCPCB: {part_cnt} parts, {bom_rows} BOM groups")
                            };
                        }
                        Err(e) => {
                            warns += 1;
                            tracker.push_diag(
                                "smt",
                                "warning",
                                "smt",
                                format!("Standard SMT CSV generation warning: {e}"),
                                None,
                            );
                        }
                    }
                }
                if comp_json_path.is_file() {
                    let _ = fs::remove_file(&comp_json_path);
                }

                let status = step_status_from_counts(warns, errs);
                let step_msg = if !csv_note.is_empty() {
                    csv_note
                } else if smt_format == "native" {
                    "Allegro native SMT exported (place.txt & BOM)".to_string()
                } else {
                    "SMT files exported".to_string()
                };
                tracker.finish_step("smt", st, status, step_msg, warns, errs);
            }
            Err(err) => {
                let err_text = format_step_error(&err);
                tracker.push_diag("smt", "warning", "smt", err_text.clone(), None);
                tracker.finish_step("smt", st, "warning", err_text, 1, 0);
            }
        }
    }

    // 9. Assembly / Custom-Layer PDFs (with optional Bottom-Layer Horizontal Mirroring)
    if steps.pdf {
        let st = tracker.start_step("pdf", "Exporting assembly & custom PDFs...");
        let (exec_pdf_dir, is_staged) =
            stage_root.prepare_step_dir("pdf", &pdf_dir, pcbname_needs_remap);
        let pdf_spec_path = write_pdf_jobs_spec(
            &exec_pcbname,
            &payload.pdf_mode,
            &payload.pdf_options,
            &payload.assembly_source,
            outline_class,
            &payload.film_mode,
            &payload.film_layer_overrides,
            &context,
            steps.set_gerber,
        );
        let pdf_cfg_path = write_pdf_config_file(&payload.pdf_options);
        let pdf_flags = build_pdf_cli_flags(&payload.pdf_options);
        let pdf_res = call_skill_json(
            app,
            "boomflow_QTE_Step_ExportPdf",
            vec![
                Value::String(to_forward_slash(&exec_pdf_dir)),
                Value::String(exec_pcbname.clone()),
                Value::String(payload.pdf_mode.clone()),
                Value::String(
                    pdf_spec_path
                        .as_deref()
                        .map(to_forward_slash)
                        .unwrap_or_default(),
                ),
                Value::String(pdf_flags),
                json!(payload.pdf_options.merge_into_single_pdf),
                Value::String(
                    pdf_cfg_path
                        .as_deref()
                        .map(to_forward_slash)
                        .unwrap_or_default(),
                ),
            ],
            180_000,
        );
        if let Some(p) = &pdf_spec_path {
            let _ = fs::remove_file(p);
        }
        if let Some(p) = &pdf_cfg_path {
            let _ = fs::remove_file(p);
        }
        match pdf_res {
            Ok(val) => {
                let log_dir = val.get("logDir").and_then(Value::as_str).unwrap_or("");
                let log_diags =
                    parse_allegro_log_file_with_fallback(log_dir, Some(&exec_pdf_dir), "pdf_out.log");
                let mut warns = log_diags.iter().filter(|d| d.severity == "warning").count();
                let errs = log_diags.iter().filter(|d| d.severity == "error").count();
                tracker.extend_diags("pdf", log_diags);

                let staged_map = if is_staged {
                    match sync_staged_outputs(
                        &exec_pdf_dir,
                        &pdf_dir,
                        true,
                        &exec_pcbname,
                        &pcbname,
                    ) {
                        Ok(map) => map,
                        Err(e) => {
                            warns += 1;
                            tracker.push_diag("pdf", "warning", "pdf", e, None);
                            HashMap::new()
                        }
                    }
                } else {
                    HashMap::new()
                };
                let resolve_pdf_path = |raw: &str| -> PathBuf {
                    resolve_synced_output_path(
                        raw,
                        is_staged,
                        &staged_map,
                        &pdf_dir,
                        &exec_pcbname,
                        &pcbname,
                    )
                };

                // Post-process horizontal mirroring on designated Bottom/custom PDF pages
                let merged = val.get("merged").and_then(Value::as_bool).unwrap_or(false);
                let mut mirrored_total = 0usize;
                if merged {
                    let mirror_pages: Vec<usize> = val
                        .get("mirrorPages")
                        .and_then(Value::as_array)
                        .map(|arr| {
                            arr.iter()
                                .filter_map(|v| v.as_u64().map(|n| n as usize))
                                .collect()
                        })
                        .unwrap_or_default();
                    let first_file = val
                        .get("files")
                        .and_then(Value::as_array)
                        .and_then(|arr| arr.first())
                        .and_then(Value::as_str);
                    if !mirror_pages.is_empty() {
                        if let Some(file_str) = first_file {
                            let target_pdf = resolve_pdf_path(file_str);
                            match pdf_mirror::mirror_pdf_file_pages(&target_pdf, &mirror_pages) {
                                Ok(n) => mirrored_total += n,
                                Err(e) => {
                                    warns += 1;
                                    tracker.push_diag(
                                        "pdf",
                                        "warning",
                                        "pdf-mirror",
                                        format!("Failed to mirror bottom PDF page(s): {e}"),
                                        None,
                                    );
                                }
                            }
                        }
                    }
                } else {
                    let mirror_files: Vec<String> = val
                        .get("mirrorFiles")
                        .and_then(Value::as_array)
                        .map(|arr| {
                            arr.iter()
                                .filter_map(|v| v.as_str().map(String::from))
                                .collect()
                        })
                        .unwrap_or_default();
                    for mf in mirror_files {
                        let target_pdf = resolve_pdf_path(&mf);
                        match pdf_mirror::mirror_pdf_file_pages(&target_pdf, &[0]) {
                            Ok(n) => mirrored_total += n,
                            Err(e) => {
                                warns += 1;
                                tracker.push_diag(
                                    "pdf",
                                    "warning",
                                    "pdf-mirror",
                                    format!(
                                        "Failed to mirror PDF '{}': {e}",
                                        target_pdf.display()
                                    ),
                                    None,
                                );
                            }
                        }
                    }
                }

                if let Some(skipped) = val.get("skippedSheets").and_then(Value::as_array) {
                    if !skipped.is_empty() {
                        let names: Vec<&str> = skipped.iter().filter_map(Value::as_str).collect();
                        if !names.is_empty() {
                            warns += 1;
                            tracker.push_diag(
                                "pdf",
                                "warning",
                                "pdf",
                                format!(
                                    "Skipped PDF sheet(s) with no matching layers/films on board: {}",
                                    names.join(", ")
                                ),
                                None,
                            );
                        }
                    }
                }

                let cnt = val.get("exportedCount").and_then(Value::as_u64).unwrap_or(0);
                let status = step_status_from_counts(warns, errs);
                let summary = if mirrored_total > 0 {
                    format!("{cnt} PDF file(s) exported ({mirrored_total} mirrored)")
                } else {
                    format!("{cnt} PDF file(s) exported")
                };
                tracker.finish_step("pdf", st, status, summary, warns, errs);
            }
            Err(err) => {
                let err_text = format_step_error(&err);
                tracker.push_diag("pdf", "warning", "pdf", err_text.clone(), None);
                tracker.finish_step("pdf", st, "warning", err_text, 1, 0);
            }
        }
    }

    // 9b. Vector Fabrication Drawing Blueprint PDF (<pcbname>_FAB_DRAWING.pdf)
    if export_fab_pdf {
        let st = tracker.start_step("fabPdf", "Exporting vector Fabrication Drawing PDF...");
        let fab_pdf_dir = if steps.gerber {
            let _ = fs::create_dir_all(&cam_dir);
            cam_dir.clone()
        } else if steps.pdf {
            let _ = fs::create_dir_all(&pdf_dir);
            pdf_dir.clone()
        } else {
            output_root.clone()
        };
        let (exec_fab_pdf_dir, is_staged) =
            stage_root.prepare_step_dir("fab_pdf", &fab_pdf_dir, pcbname_needs_remap);
        match call_skill_json(
            app,
            "boomflow_QTE_Step_ExportFabPdf",
            vec![
                Value::String(to_forward_slash(&exec_fab_pdf_dir)),
                Value::String(exec_pcbname.clone()),
                Value::String(outline_class.to_string()),
            ],
            180_000,
        ) {
            Ok(val) => {
                let log_dir = val.get("logDir").and_then(Value::as_str).unwrap_or("");
                let log_diags = parse_allegro_log_file_with_fallback(
                    log_dir,
                    Some(&exec_fab_pdf_dir),
                    "pdf_out.log",
                );
                let mut warns = log_diags.iter().filter(|d| d.severity == "warning").count();
                let errs = log_diags.iter().filter(|d| d.severity == "error").count();
                tracker.extend_diags("fabPdf", log_diags);
                let staged_map = if is_staged {
                    match sync_staged_outputs(
                        &exec_fab_pdf_dir,
                        &fab_pdf_dir,
                        false,
                        &exec_pcbname,
                        &pcbname,
                    ) {
                        Ok(map) => map,
                        Err(e) => {
                            warns += 1;
                            tracker.push_diag("fabPdf", "warning", "fabPdf", e, None);
                            HashMap::new()
                        }
                    }
                } else {
                    HashMap::new()
                };
                let file_str = val.get("file").and_then(Value::as_str).unwrap_or("");
                let film = val.get("film").and_then(Value::as_str).unwrap_or("DRILL");
                let size_bytes = val.get("sizeBytes").and_then(Value::as_u64).unwrap_or(0);
                if !file_str.is_empty() {
                    let final_fab_pdf = resolve_synced_output_path(
                        file_str,
                        is_staged,
                        &staged_map,
                        &fab_pdf_dir,
                        &exec_pcbname,
                        &pcbname,
                    );
                    if final_fab_pdf.is_file() {
                        fab_drawing_pdf_path = Some(final_fab_pdf.to_string_lossy().into_owned());
                        // Also mirror into _PDF folder when both Gerber and Assembly PDF are enabled
                        if steps.gerber && steps.pdf && pdf_dir.is_dir() {
                            let pdf_copy = pdf_dir.join(format!("{pcbname}_FAB_DRAWING.pdf"));
                            let _ = fs::copy(&final_fab_pdf, &pdf_copy);
                        }
                    }
                }
                let kb = (size_bytes as f64) / 1024.0;
                let status = step_status_from_counts(warns, errs);
                tracker.finish_step(
                    "fabPdf",
                    st,
                    status,
                    format!("{pcbname}_FAB_DRAWING.pdf ({kb:.0} KB · {film})"),
                    warns,
                    errs,
                );
            }
            Err(err) => {
                let err_text = format_step_error(&err);
                tracker.push_diag("fabPdf", "warning", "fabPdf", err_text.clone(), None);
                tracker.finish_step("fabPdf", st, "warning", err_text, 1, 0);
            }
        }
    }

    // 10. Mechanical DXF (Custom layers, modes: both/top/bottom/merged, units, R14/R12, holes)
    if steps.dxf {
        let st = tracker.start_step("dxf", "Exporting Mechanical DXF...");
        let (exec_dxf_dir, is_staged) =
            stage_root.prepare_step_dir("dxf", &dxf_dir, pcbname_needs_remap);
        let dxf_spec_path = write_dxf_jobs_spec(
            &exec_pcbname,
            outline_class,
            payload.dxf_include_cutout,
            payload.dxf_include_place_bound,
            &payload.dxf_options,
        );
        let dxf_res = call_skill_json(
            app,
            "boomflow_QTE_Step_ExportDxf",
            vec![
                Value::String(to_forward_slash(&exec_dxf_dir)),
                Value::String(exec_pcbname.clone()),
                Value::String(outline_class.to_string()),
                json!(payload.dxf_include_cutout),
                json!(payload.dxf_include_place_bound),
                Value::String(
                    dxf_spec_path
                        .as_deref()
                        .map(to_forward_slash)
                        .unwrap_or_default(),
                ),
                Value::String(payload.dxf_options.units.clone()),
                Value::String(payload.dxf_options.revision.clone()),
                json!(payload.dxf_options.include_drill_holes),
                json!(payload.dxf_options.fill_shapes),
                json!(payload.dxf_options.fill_pads),
            ],
            240_000,
        );
        if let Some(p) = &dxf_spec_path {
            let _ = fs::remove_file(p);
        }
        match dxf_res {
            Ok(val) => {
                let log_dir = val.get("logDir").and_then(Value::as_str).unwrap_or("");
                let log_diags =
                    parse_allegro_log_file_with_fallback(log_dir, Some(&exec_dxf_dir), "a2dxf.log");
                let mut warns = log_diags.iter().filter(|d| d.severity == "warning").count();
                let errs = log_diags.iter().filter(|d| d.severity == "error").count();
                tracker.extend_diags("dxf", log_diags);
                if is_staged {
                    if let Err(e) = sync_staged_outputs(
                        &exec_dxf_dir,
                        &dxf_dir,
                        true,
                        &exec_pcbname,
                        &pcbname,
                    ) {
                        warns += 1;
                        tracker.push_diag("dxf", "warning", "dxf", e, None);
                    }
                }
                let holes = val.get("holeShapesDrawn").and_then(Value::as_u64).unwrap_or(0);
                let file_cnt = val
                    .get("files")
                    .and_then(Value::as_array)
                    .map(|a| a.len())
                    .unwrap_or(0);
                let status = step_status_from_counts(warns, errs);
                let summary = if payload.dxf_options.include_drill_holes {
                    format!("{file_cnt} DXF file(s) ({holes} hole outlines)")
                } else {
                    format!("{file_cnt} DXF file(s)")
                };
                tracker.finish_step("dxf", st, status, summary, warns, errs);
            }
            Err(err) => {
                let err_text = format_step_error(&err);
                tracker.push_diag("dxf", "warning", "dxf", err_text.clone(), None);
                tracker.finish_step("dxf", st, "warning", err_text, 1, 0);
            }
        }
    }

    // 11. IPC-356 Bare-Board Netlist
    if steps.ipc {
        let st = tracker.start_step("ipc", "Exporting IPC-356 netlist...");
        let (exec_ipc_dir, is_staged) =
            stage_root.prepare_step_dir("ipc", &cam_dir, pcbname_needs_remap);
        match call_skill_json(
            app,
            "boomflow_QTE_Step_ExportIpc",
            vec![
                Value::String(to_forward_slash(&exec_ipc_dir)),
                Value::String(exec_pcbname.clone()),
            ],
            120_000,
        ) {
            Ok(val) => {
                let log_dir = val.get("logDir").and_then(Value::as_str).unwrap_or("");
                let log_diags = parse_allegro_log_file_with_fallback(
                    log_dir,
                    Some(&exec_ipc_dir),
                    "ipc356_out.log",
                );
                let mut warns = log_diags.iter().filter(|d| d.severity == "warning").count();
                let errs = log_diags.iter().filter(|d| d.severity == "error").count();
                tracker.extend_diags("ipc", log_diags);
                if is_staged {
                    if let Err(e) = sync_staged_outputs(
                        &exec_ipc_dir,
                        &cam_dir,
                        false,
                        &exec_pcbname,
                        &pcbname,
                    ) {
                        warns += 1;
                        tracker.push_diag("ipc", "warning", "ipc", e, None);
                    }
                }
                let status = step_status_from_counts(warns, errs);
                tracker.finish_step("ipc", st, status, format!("{pcbname}.ipc exported"), warns, errs);
            }
            Err(err) => {
                let err_text = format_step_error(&err);
                tracker.push_diag("ipc", "warning", "ipc", err_text.clone(), None);
                tracker.finish_step("ipc", st, "warning", err_text, 1, 0);
            }
        }
    }

    // 12. Fab Post-Processing: Rename -> README -> ZIP Packaging
    if needs_post {
        let st = tracker.start_step("postProcess", "Renaming layers, writing README & ZIP...");
        let mut post_warns = 0usize;
        let mut mapped_table: Vec<(String, String)> = Vec::new();

        if steps.gerber && cam_dir.is_dir() {
            match apply_fab_gerber_renaming_with_options(
                &cam_dir,
                &pcbname,
                &rev_clean,
                &payload.fab_preset,
                &payload.naming_options,
                &context.copper_layers,
                payload.keep_raw_art_files,
            ) {
                Ok((mappings, roles_map)) => {
                    mapped_table = mappings;
                    renamed_roles_map = roles_map;
                }
                Err(e) => {
                    post_warns += 1;
                    tracker.push_diag("postProcess", "warning", "postProcess", format!("Gerber rename warning: {e}"), None);
                }
            }
        }

        if payload.generate_readme {
            let readme_dir = if cam_dir.is_dir() {
                cam_dir.clone()
            } else {
                output_root.clone()
            };
            let target_readme = readme_dir.join("README_Fabrication.txt");
            let content = build_fabrication_readme(
                &context,
                &payload,
                gerber_units,
                int_places,
                dec_places,
                &mapped_table,
            );
            match fs::write(&target_readme, content.as_bytes()) {
                Ok(_) => {
                    readme_path = Some(target_readme.to_string_lossy().into_owned());
                }
                Err(e) => {
                    post_warns += 1;
                    tracker.push_diag(
                        "postProcess",
                        "warning",
                        "postProcess",
                        format!("Failed to write README_Fabrication.txt: {e}"),
                        None,
                    );
                }
            }
        }

        let rev_part = if rev_clean.is_empty() {
            String::new()
        } else {
            format!("_{rev_clean}")
        };

        if payload.create_gerber_zip && steps.gerber && cam_dir.is_dir() {
            let zip_name = resolve_gerber_zip_name(
                &pcbname,
                &rev_clean,
                &payload.fab_preset,
                &payload.naming_options,
            );
            let target_zip = output_root.join(&zip_name);
            match create_gerber_zip_from_cam(&cam_dir, &target_zip) {
                Ok(_) => {
                    gerber_zip_path = Some(target_zip.to_string_lossy().into_owned());
                }
                Err(e) => {
                    post_warns += 1;
                    tracker.push_diag(
                        "postProcess",
                        "warning",
                        "postProcess",
                        format!("Failed to create Gerber ZIP: {e}"),
                        None,
                    );
                }
            }
        }

        if payload.create_full_archive_zip {
            let zip_name = format!("{pcbname}{rev_part}_Delivery_Full.zip");
            let target_zip = output_root.join(&zip_name);
            let dirs = [
                ("CAM", cam_dir.as_path()),
                ("ASM", asm_dir.as_path()),
                ("SMT", smt_dir.as_path()),
                ("PDF", pdf_dir.as_path()),
                ("DXF", dxf_dir.as_path()),
            ];
            match create_full_delivery_zip(&dirs, &target_zip) {
                Ok(_) => {
                    full_archive_zip_path = Some(target_zip.to_string_lossy().into_owned());
                }
                Err(e) => {
                    post_warns += 1;
                    tracker.push_diag(
                        "postProcess",
                        "warning",
                        "postProcess",
                        format!("Failed to create full delivery ZIP: {e}"),
                        None,
                    );
                }
            }
        }

        let mut summary_parts = Vec::new();
        if !mapped_table.is_empty() {
            summary_parts.push(format!("{} CAM files", mapped_table.len()));
        }
        if gerber_zip_path.is_some() {
            summary_parts.push("Gerber ZIP".to_string());
        }
        if full_archive_zip_path.is_some() {
            summary_parts.push("Full ZIP".to_string());
        }
        if readme_path.is_some() {
            summary_parts.push("README".to_string());
        }
        let status = if post_warns > 0 { "warning" } else { "done" };
        tracker.finish_step(
            "postProcess",
            st,
            status,
            summary_parts.join(" · "),
            post_warns,
            0,
        );
    }

    // 13. Post-Export Verification & Manifest Audit (scoped strictly to THIS board's outputs!)
    let st = tracker.start_step("verify", "Auditing output integrity...");
    let scoped_dirs: Vec<&Path> = vec![
        cam_dir.as_path(),
        asm_dir.as_path(),
        smt_dir.as_path(),
        pdf_dir.as_path(),
        dxf_dir.as_path(),
    ];
    let scoped_root_files: Vec<PathBuf> = [
        gerber_zip_path.as_deref(),
        full_archive_zip_path.as_deref(),
        readme_path.as_deref(),
        fab_drawing_pdf_path.as_deref(),
    ]
    .into_iter()
    .flatten()
    .map(PathBuf::from)
    .collect();
    let (files, verify_diags) = verify_outputs_scoped_with_roles(
        &output_root,
        &scoped_dirs,
        &scoped_root_files,
        &context,
        steps,
        &renamed_roles_map,
    );
    let verify_warns = verify_diags.iter().filter(|d| d.severity == "warning").count();
    let verify_errs = verify_diags.iter().filter(|d| d.severity == "error").count();
    tracker.extend_diags("verify", verify_diags);
    tracker.finish_step(
        "verify",
        st,
        step_status_from_counts(verify_warns, verify_errs),
        format!("Verified {} output file(s)", files.len()),
        verify_warns,
        verify_errs,
    );

    let warning_count = tracker.diagnostics.iter().filter(|d| d.severity == "warning").count();
    let error_count = tracker.diagnostics.iter().filter(|d| d.severity == "error").count();
    let total_files = files.len();
    let gerber_count = files.iter().filter(|f| f.category == "cam").count();
    let drill_count = files.iter().filter(|f| f.category == "drill").count();
    let total_bytes: u64 = files.iter().map(|f| f.size_bytes).sum();
    let elapsed_ms = total_start.elapsed().as_millis() as u64;

    let final_ok = overall_ok && error_count == 0;
    tracker.emit(
        if final_ok { "finished" } else { "failed" },
        "verify",
        if final_ok {
            "Export complete"
        } else {
            "Export finished with errors"
        },
    );

    Ok(QuickExportRunResult {
        ok: final_ok,
        has_warnings: warning_count > 0,
        design_name: pcbname,
        output_root: output_root.to_string_lossy().into_owned(),
        cam_dir: cam_dir.to_string_lossy().into_owned(),
        asm_dir: asm_dir.to_string_lossy().into_owned(),
        smt_dir: smt_dir.to_string_lossy().into_owned(),
        pdf_dir: pdf_dir.to_string_lossy().into_owned(),
        dxf_dir: dxf_dir.to_string_lossy().into_owned(),
        backup_path,
        gerber_zip_path,
        full_archive_zip_path,
        readme_path,
        fab_drawing_pdf_path,
        steps: tracker.steps,
        files,
        diagnostics: tracker.diagnostics,
        stats: QuickExportRunStats {
            total_files,
            total_bytes,
            gerber_count,
            drill_count,
            warning_count,
            error_count,
            elapsed_ms,
        },
    })
}

fn resolve_fab_drawing_plan(fab_drawing: &QuickExportFabDrawingOptions) -> (bool, bool) {
    let run_fab_drawing = fab_drawing.enabled && fab_drawing.any_module_enabled();
    let export_fab_pdf = run_fab_drawing;
    (run_fab_drawing, export_fab_pdf)
}

fn format_step_error(err: &CommandError) -> String {
    let msg = err.message.trim();
    let detail = err.detail.trim();
    if detail.is_empty() || detail == msg || msg.contains(detail) {
        msg.to_string()
    } else if msg.is_empty() {
        detail.to_string()
    } else {
        format!("{msg} ({detail})")
    }
}

fn is_allegro_batch_safe_token(text: &str) -> bool {
    !text.is_empty()
        && text.is_ascii()
        && text.bytes().all(|b| {
            b > 0x20
                && !matches!(
                    b,
                    b'&' | b'(' | b')' | b';' | b'%' | b'!' | b'^' | b'$' | b'`' | b'\'' | b',' | b'"'
                )
        })
}

fn needs_ascii_staging(path: &Path) -> bool {
    let s = path.to_string_lossy();
    !is_allegro_batch_safe_token(&s)
}

fn resolve_exec_pcbname(pcbname: &str) -> String {
    if is_allegro_batch_safe_token(pcbname) {
        pcbname.to_string()
    } else {
        "bf_board".to_string()
    }
}

fn batch_safe_temp_root() -> PathBuf {
    let primary = ascii_temp_dir();
    if is_allegro_batch_safe_token(&primary.to_string_lossy()) {
        primary
    } else {
        let fallback = crate::util::public_temp_dir();
        let _ = fs::create_dir_all(&fallback);
        fallback
    }
}

struct QuickExportStageRoot {
    root: Option<PathBuf>,
}

impl QuickExportStageRoot {
    fn new() -> Self {
        Self { root: None }
    }

    fn prepare_step_dir(
        &mut self,
        tag: &str,
        final_dir: &Path,
        pcbname_needs_remap: bool,
    ) -> (PathBuf, bool) {
        let _ = fs::create_dir_all(final_dir);
        if !pcbname_needs_remap && !needs_ascii_staging(final_dir) {
            return (final_dir.to_path_buf(), false);
        }
        let root = self.root.get_or_insert_with(|| {
            let uid = uuid::Uuid::new_v4().simple();
            batch_safe_temp_root()
                .join("boomflow_qte_stage")
                .join(format!("run_{uid}"))
        });
        let stage_dir = root.join(tag);
        if stage_dir.is_dir() {
            let _ = fs::remove_dir_all(&stage_dir);
        }
        if fs::create_dir_all(&stage_dir).is_ok() {
            (stage_dir, true)
        } else {
            (final_dir.to_path_buf(), false)
        }
    }
}

impl Drop for QuickExportStageRoot {
    fn drop(&mut self) {
        if let Some(root) = &self.root {
            let _ = fs::remove_dir_all(root);
        }
    }
}

fn clean_dir_files_only(dir: &Path) {
    if let Ok(entries) = fs::read_dir(dir) {
        for entry in entries.flatten() {
            let p = entry.path();
            if p.is_file() {
                let _ = fs::remove_file(&p);
            }
        }
    }
}

fn remap_staged_filename(name: &str, exec_pcbname: &str, final_pcbname: &str) -> String {
    if exec_pcbname == final_pcbname {
        return name.to_string();
    }
    let exec_len = exec_pcbname.len();
    if name.len() >= exec_len
        && name.is_char_boundary(exec_len)
        && name[..exec_len].eq_ignore_ascii_case(exec_pcbname)
    {
        let rest = &name[exec_len..];
        if rest.is_empty()
            || rest.starts_with('.')
            || rest.starts_with('_')
            || rest.starts_with('-')
        {
            return format!("{final_pcbname}{rest}");
        }
    }
    name.to_string()
}

fn sync_staged_outputs(
    stage_dir: &Path,
    final_dir: &Path,
    clean_dest_first: bool,
    exec_pcbname: &str,
    final_pcbname: &str,
) -> Result<HashMap<String, PathBuf>, String> {
    fs::create_dir_all(final_dir)
        .map_err(|e| format!("Failed to create output directory {}: {e}", final_dir.display()))?;
    if clean_dest_first {
        clean_dir_files_only(final_dir);
    }
    let mut remapped = HashMap::new();
    let entries = fs::read_dir(stage_dir)
        .map_err(|e| format!("Failed to read staged directory {}: {e}", stage_dir.display()))?;
    for entry in entries.flatten() {
        let src = entry.path();
        if !src.is_file() {
            continue;
        }
        let orig_name = entry.file_name().to_string_lossy().into_owned();
        let final_name = remap_staged_filename(&orig_name, exec_pcbname, final_pcbname);
        let dst = final_dir.join(&final_name);
        if dst.is_file() {
            let _ = fs::remove_file(&dst);
        }
        fs::copy(&src, &dst).map_err(|e| {
            format!(
                "Failed to copy staged file '{}' to '{}': {e}",
                src.display(),
                dst.display()
            )
        })?;
        let key = to_forward_slash(&src).to_ascii_lowercase();
        remapped.insert(key, dst);
    }
    Ok(remapped)
}

fn resolve_synced_output_path(
    raw_path: &str,
    is_staged: bool,
    staged_map: &HashMap<String, PathBuf>,
    final_dir: &Path,
    exec_pcbname: &str,
    final_pcbname: &str,
) -> PathBuf {
    let raw_p = PathBuf::from(raw_path);
    if !is_staged {
        return raw_p;
    }
    let key = to_forward_slash(&raw_p).to_ascii_lowercase();
    if let Some(mapped) = staged_map.get(&key) {
        return mapped.clone();
    }
    if let Some(file_name) = raw_p.file_name().and_then(|s| s.to_str()) {
        return final_dir.join(remap_staged_filename(file_name, exec_pcbname, final_pcbname));
    }
    raw_p
}

fn call_skill_json(
    app: &AppHandle,
    func_name: &str,
    params: Vec<Value>,
    timeout_ms: u64,
) -> CommandResult<Value> {
    let result = bridge::execute_allegro_command(
        app,
        func_name,
        params,
        Some("quick_export"),
        false,
        timeout_ms,
    )?;
    parse_skill_json_ok(
        &result,
        "QUICK_EXPORT_SKILL_INVALID",
        &format!("{func_name} returned an invalid response."),
        "QUICK_EXPORT_SKILL_FAILED",
        &format!("{func_name} failed in Allegro."),
    )
}

fn wait_for_sentinel(sentinel_path: &Path, timeout: Duration) -> bool {
    let deadline = Instant::now() + timeout;
    while Instant::now() < deadline {
        if sentinel_path.is_file() {
            // Give Allegro a tiny grace window to finish closing the file handle
            thread::sleep(Duration::from_millis(120));
            return true;
        }
        thread::sleep(Duration::from_millis(DRILL_SENTINEL_POLL_MS));
    }
    sentinel_path.is_file()
}

/// RAII guard for Allegro's user `pcbenv/env` `ads_sdart` variable.
///
/// External batch programs (`artwork.exe`, `nctape.exe`) spawned by Allegro
/// reload `pcbenv/env` on startup, overriding in-session `axlSetVariable`.
/// This guard temporarily pins `set ads_sdart = <step_dir>` during manufacturing
/// batch steps and restores the exact original file contents on `Drop`.
struct PcbEnvAdsSdartGuard {
    env_path: Option<PathBuf>,
    original_bytes: Option<Vec<u8>>,
    modified: bool,
}

impl PcbEnvAdsSdartGuard {
    fn new(allegro_env_path: &str) -> Self {
        let candidate = Self::resolve_env_path(allegro_env_path);
        let original_bytes = candidate.as_ref().and_then(|p| fs::read(p).ok());
        Self {
            env_path: candidate,
            original_bytes,
            modified: false,
        }
    }

    fn resolve_env_path(allegro_env_path: &str) -> Option<PathBuf> {
        let trimmed = allegro_env_path.trim();
        if !trimmed.is_empty() {
            let lower = trimmed.to_ascii_lowercase().replace('\\', "/");
            let p = PathBuf::from(trimmed);
            // Ignore Cadence installation system env (share/pcb/text/env); prefer user pcbenv/env
            if p.is_file() && !lower.contains("/share/pcb/text/env") {
                return Some(p);
            }
        }
        for var in ["HOME", "USERPROFILE"] {
            if let Ok(base) = std::env::var(var) {
                let p = PathBuf::from(base).join("pcbenv").join("env");
                if p.is_file() {
                    return Some(p);
                }
            }
        }
        None
    }

    fn set_ads_sdart(&mut self, target_dir: &Path) {
        let (Some(env_path), Some(orig_bytes)) = (&self.env_path, &self.original_bytes) else {
            return;
        };
        let target_str = to_forward_slash(target_dir);
        let decoded_orig = crate::util::decode_allegro_text_bytes(orig_bytes);
        let updated = rewrite_env_ads_sdart(&decoded_orig, &target_str);
        let encoded = crate::util::encode_allegro_text(&updated);
        if fs::write(env_path, encoded).is_ok() {
            self.modified = true;
        }
    }
}

impl Drop for PcbEnvAdsSdartGuard {
    fn drop(&mut self) {
        if self.modified {
            if let (Some(env_path), Some(orig_bytes)) = (&self.env_path, &self.original_bytes) {
                let _ = fs::write(env_path, orig_bytes);
            }
        }
    }
}

pub fn rewrite_env_ads_sdart(content: &str, target_dir: &str) -> String {
    let line_ending = if content.contains("\r\n") { "\r\n" } else { "\n" };
    let formatted_target = if target_dir.chars().any(char::is_whitespace) {
        format!("\"{}\"", target_dir.replace('"', ""))
    } else {
        target_dir.to_string()
    };
    let new_line = format!("set ads_sdart = {formatted_target}");
    let mut replaced = false;
    let mut lines: Vec<String> = Vec::new();

    for raw in content.lines() {
        let trimmed = raw.trim();
        let low = trimmed.to_ascii_lowercase();
        let is_ads_sdart = !trimmed.starts_with('#')
            && (low.starts_with("set ads_sdart ")
                || low.starts_with("set ads_sdart=")
                || low.starts_with("set ads_sdart\t")
                || low == "set ads_sdart");
        if is_ads_sdart {
            if !replaced {
                lines.push(new_line.clone());
                replaced = true;
            }
            // Drop any duplicate ads_sdart lines while overridden
        } else {
            lines.push(raw.to_string());
        }
    }

    if !replaced {
        lines.push(new_line);
    }

    let mut out = lines.join(line_ending);
    if content.ends_with('\n') || !replaced {
        out.push_str(line_ending);
    }
    out
}

// =============================================================================
// Gerber Format & Fab Naming Mapper
// =============================================================================

fn is_imperial_design_units(design_units: &str) -> bool {
    let low = design_units.trim().to_ascii_lowercase();
    if low.contains("milli")
        || low == "mm"
        || low.contains("centi")
        || low == "cm"
        || low.contains("micro")
    {
        return false;
    }
    low == "mil" || low == "mils" || low.contains("inch") || low == "in"
}

#[allow(dead_code)]
pub fn resolve_gerber_format(format_id: &str, design_units: &str) -> (&'static str, i32, i32) {
    resolve_gerber_format_with_options(
        format_id,
        design_units,
        &QuickExportGerberFormatOptions::default(),
    )
}

pub fn resolve_gerber_format_with_options(
    format_id: &str,
    design_units: &str,
    opts: &QuickExportGerberFormatOptions,
) -> (&'static str, i32, i32) {
    let is_imperial = is_imperial_design_units(design_units);
    match format_id {
        "auto" => {
            if is_imperial {
                ("INCHES", 2, 5)
            } else {
                ("MILLIMETERS", 4, 4)
            }
        }
        "inch_2_5" => ("INCHES", 2, 5),
        "inch_2_4" => ("INCHES", 2, 4),
        "mm_4_4" => ("MILLIMETERS", 4, 4),
        "mm_3_5" => ("MILLIMETERS", 3, 5),
        "mm_4_5" => ("MILLIMETERS", 4, 5),
        "legacy_5_5" => {
            if is_imperial {
                ("INCHES", 5, 5)
            } else {
                ("MILLIMETERS", 5, 5)
            }
        }
        "custom" => {
            let units = if opts.custom_units.eq_ignore_ascii_case("INCHES") {
                "INCHES"
            } else {
                "MILLIMETERS"
            };
            (
                units,
                opts.custom_int_places.clamp(2, 5),
                opts.custom_dec_places.clamp(2, 5),
            )
        }
        _ => {
            if is_imperial {
                ("INCHES", 2, 5)
            } else {
                ("MILLIMETERS", 4, 4)
            }
        }
    }
}

pub fn resolve_drill_format(
    gerber_units: &'static str,
    gerber_int: i32,
    gerber_dec: i32,
    opts: &QuickExportGerberFormatOptions,
) -> (&'static str, i32, i32) {
    if opts.drill_follow_gerber_format {
        return (gerber_units, gerber_int, gerber_dec);
    }
    let units = if opts.drill_units.eq_ignore_ascii_case("INCHES") {
        "INCHES"
    } else {
        "MILLIMETERS"
    };
    (
        units,
        opts.drill_int_places.clamp(2, 5),
        opts.drill_dec_places.clamp(2, 5),
    )
}

fn normalize_zero_suppression<'a>(raw: &str, fallback: &'a str) -> &'a str {
    match raw.trim().to_ascii_lowercase().as_str() {
        "leading" => "leading",
        "trailing" => "trailing",
        "none" => "none",
        _ => fallback,
    }
}

fn expand_outline_placeholder(layer: &str, outline_class: &str) -> String {
    let trimmed = layer.trim();
    if trimmed.eq_ignore_ascii_case("{OUTLINE}") {
        format!("BOARD GEOMETRY/{outline_class}")
    } else {
        trimmed
            .replace("{OUTLINE}", outline_class)
            .replace("{outline}", outline_class)
    }
}

fn write_temp_spec_file(prefix: &str, content: &str) -> Option<PathBuf> {
    if content.trim().is_empty() {
        return None;
    }
    let tmp_dir = batch_safe_temp_root().join("boomflow_qte");
    let _ = fs::create_dir_all(&tmp_dir);
    let uid = uuid::Uuid::new_v4().simple();
    let path = tmp_dir.join(format!("{prefix}_{uid}.txt"));
    let encoded = crate::util::encode_allegro_text(content);
    fs::write(&path, encoded).ok()?;
    Some(path)
}

fn write_film_overrides_spec(
    overrides: &[QuickExportFilmLayerOverride],
    outline_class: &str,
) -> Option<PathBuf> {
    let mut lines = Vec::new();
    for ovr in overrides {
        let fname = ovr.film_name.trim();
        if fname.is_empty() || ovr.layers.is_empty() {
            continue;
        }
        let resolved: Vec<String> = ovr
            .layers
            .iter()
            .map(|l| expand_outline_placeholder(l, outline_class))
            .filter(|l| !l.is_empty())
            .collect();
        if !resolved.is_empty() {
            lines.push(format!("{fname}\t{}", resolved.join("|")));
        }
    }
    if lines.is_empty() {
        None
    } else {
        write_temp_spec_file("film_ovr", &lines.join("\n"))
    }
}

fn build_pdf_cli_flags(opts: &QuickExportPdfOptions) -> String {
    let mut flags = Vec::new();
    if opts.include_outlines {
        flags.push("-r");
    }
    if opts.filled_pads {
        flags.push("-p");
    }
    if !opts.filled_shapes {
        flags.push("-U");
    }
    if opts.black_and_white {
        flags.push("-B");
    }
    if opts.hide_header_footer {
        flags.push("-a");
    }
    flags.join(" ")
}

fn write_pdf_config_file(opts: &QuickExportPdfOptions) -> Option<PathBuf> {
    let orient = opts.orientation.trim().to_ascii_lowercase();
    if orient != "landscape" && orient != "portrait" {
        return None;
    }
    let body = format!("page_setup/orientation={orient}\npage_setup/scale_factor=fit_page\n");
    write_temp_spec_file("pdf_cfg", &body)
}

fn default_assembly_side_layers(
    side: &str,
    assembly_source: &str,
    outline_class: &str,
    context: &QuickExportContext,
) -> Vec<String> {
    let mut layers = vec![
        format!("BOARD GEOMETRY/{outline_class}"),
        "BOARD GEOMETRY/CUTOUT".to_string(),
        format!("PIN/{side}"),
    ];
    let has_asm = if side == "TOP" {
        context.subclasses.has_assembly_top
    } else {
        context.subclasses.has_assembly_bottom
    };
    let has_ref_asm = if side == "TOP" {
        context.subclasses.has_ref_des_assembly_top
    } else {
        context.subclasses.has_ref_des_assembly_bottom
    };
    match assembly_source {
        "silkscreen" => {
            layers.push(format!("PACKAGE GEOMETRY/SILKSCREEN_{side}"));
            layers.push(format!("REF DES/SILKSCREEN_{side}"));
            layers.push(format!("BOARD GEOMETRY/SILKSCREEN_{side}"));
        }
        "both" => {
            layers.push(format!("PACKAGE GEOMETRY/ASSEMBLY_{side}"));
            layers.push(format!("REF DES/ASSEMBLY_{side}"));
            layers.push(format!("BOARD GEOMETRY/ASSEMBLY_{side}"));
            layers.push(format!("PACKAGE GEOMETRY/SILKSCREEN_{side}"));
            layers.push(format!("REF DES/SILKSCREEN_{side}"));
        }
        _ => {
            if has_asm {
                layers.push(format!("PACKAGE GEOMETRY/ASSEMBLY_{side}"));
                if has_ref_asm {
                    layers.push(format!("REF DES/ASSEMBLY_{side}"));
                } else {
                    layers.push(format!("REF DES/SILKSCREEN_{side}"));
                }
                layers.push(format!("BOARD GEOMETRY/ASSEMBLY_{side}"));
            } else {
                layers.push(format!("PACKAGE GEOMETRY/SILKSCREEN_{side}"));
                layers.push(format!("REF DES/SILKSCREEN_{side}"));
                layers.push(format!("BOARD GEOMETRY/SILKSCREEN_{side}"));
            }
        }
    }
    layers
}

fn resolve_pdf_base_assembly_layers(
    side: &str,
    film_name: &str,
    film_mode: &str,
    film_overrides: &[QuickExportFilmLayerOverride],
    assembly_source: &str,
    outline_class: &str,
    context: &QuickExportContext,
) -> Vec<String> {
    if let Some(ovr) = film_overrides
        .iter()
        .find(|o| o.film_name.eq_ignore_ascii_case(film_name) && !o.layers.is_empty())
    {
        return dedup_layers(
            ovr.layers
                .iter()
                .map(|l| expand_outline_placeholder(l, outline_class))
                .collect(),
        );
    }
    if film_mode.eq_ignore_ascii_case("keep_existing") {
        if let Some(film) = context
            .existing_films
            .iter()
            .find(|f| f.name.eq_ignore_ascii_case(film_name) && !f.layers.is_empty())
        {
            return dedup_layers(film.layers.clone());
        }
    }
    default_assembly_side_layers(side, assembly_source, outline_class, context)
}

#[allow(clippy::too_many_arguments)]
fn build_pdf_job_lines(
    pcbname: &str,
    pdf_mode: &str,
    opts: &QuickExportPdfOptions,
    assembly_source: &str,
    outline_class: &str,
    film_mode: &str,
    film_overrides: &[QuickExportFilmLayerOverride],
    context: &QuickExportContext,
    set_gerber_enabled: bool,
) -> Vec<String> {
    let mut lines: Vec<String> = Vec::new();
    let has_film = |suffix: &str| -> bool {
        set_gerber_enabled
            || context.existing_films.iter().any(|f| {
                let u = f.name.to_ascii_uppercase();
                u == suffix || u.ends_with(&format!("_{suffix}"))
            })
    };

    if opts.use_custom_sheets && !opts.sheets.is_empty() {
        for (idx, sheet) in opts.sheets.iter().enumerate() {
            if !sheet.enabled {
                continue;
            }
            let raw_name = sheet.name.trim();
            let fallback_name = format!("SHEET_{}", idx + 1);
            let suffix = sanitize_tag(if raw_name.is_empty() {
                &fallback_name
            } else {
                raw_name
            });
            let stem = format!("{pcbname}_{suffix}");
            let mir = if sheet.mirror { "1" } else { "0" };
            if sheet.source.eq_ignore_ascii_case("film") {
                let fname = sheet.film_name.trim();
                if !fname.is_empty() {
                    lines.push(format!("{stem}\tFILM\t{fname}\t{mir}"));
                }
            } else {
                let layers: Vec<String> = sheet
                    .layers
                    .iter()
                    .map(|l| expand_outline_placeholder(l, outline_class))
                    .filter(|l| !l.is_empty())
                    .collect();
                if !layers.is_empty() {
                    lines.push(format!("{stem}\tLAYERS\t{}\t{mir}", layers.join("|")));
                }
            }
        }
    } else {
        let mode = pdf_mode.trim().to_ascii_lowercase();
        let mir_bot = if opts.mirror_bottom { "1" } else { "0" };
        let include_top = mode != "bottom";
        let include_bot = mode != "top";
        let include_all = mode == "all_films";

        if include_top {
            if opts.include_package_silkscreen {
                let mut layers = resolve_pdf_base_assembly_layers(
                    "TOP",
                    "ADT",
                    film_mode,
                    film_overrides,
                    assembly_source,
                    outline_class,
                    context,
                );
                layers.push("PACKAGE GEOMETRY/SILKSCREEN_TOP".to_string());
                let layers = dedup_layers(layers);
                lines.push(format!(
                    "{pcbname}_ASM_TOP\tLAYERS\t{}\t0",
                    layers.join("|")
                ));
            } else if has_film("ADT") {
                lines.push(format!("{pcbname}_ASM_TOP\tFILM\tADT\t0"));
            } else {
                let layers = resolve_pdf_base_assembly_layers(
                    "TOP",
                    "ADT",
                    film_mode,
                    film_overrides,
                    assembly_source,
                    outline_class,
                    context,
                );
                lines.push(format!(
                    "{pcbname}_ASM_TOP\tLAYERS\t{}\t0",
                    layers.join("|")
                ));
            }
        }
        if include_bot {
            if opts.include_package_silkscreen {
                let mut layers = resolve_pdf_base_assembly_layers(
                    "BOTTOM",
                    "ADB",
                    film_mode,
                    film_overrides,
                    assembly_source,
                    outline_class,
                    context,
                );
                layers.push("PACKAGE GEOMETRY/SILKSCREEN_BOTTOM".to_string());
                let layers = dedup_layers(layers);
                lines.push(format!(
                    "{pcbname}_ASM_BOTTOM\tLAYERS\t{}\t{mir_bot}",
                    layers.join("|")
                ));
            } else if has_film("ADB") {
                lines.push(format!("{pcbname}_ASM_BOTTOM\tFILM\tADB\t{mir_bot}"));
            } else {
                let layers = resolve_pdf_base_assembly_layers(
                    "BOTTOM",
                    "ADB",
                    film_mode,
                    film_overrides,
                    assembly_source,
                    outline_class,
                    context,
                );
                lines.push(format!(
                    "{pcbname}_ASM_BOTTOM\tLAYERS\t{}\t{mir_bot}",
                    layers.join("|")
                ));
            }
        }
        if include_all {
            if has_film("ALL") {
                lines.push(format!("{pcbname}_ALL\tFILM\tALL\t0"));
            } else {
                let layers = vec![
                    format!("BOARD GEOMETRY/{outline_class}"),
                    "BOARD GEOMETRY/CUTOUT".to_string(),
                    "BOARD GEOMETRY/SILKSCREEN_TOP".to_string(),
                    "BOARD GEOMETRY/SILKSCREEN_BOTTOM".to_string(),
                    "PACKAGE GEOMETRY/SILKSCREEN_TOP".to_string(),
                    "PACKAGE GEOMETRY/SILKSCREEN_BOTTOM".to_string(),
                    "PIN/TOP".to_string(),
                    "PIN/BOTTOM".to_string(),
                ];
                lines.push(format!("{pcbname}_ALL\tLAYERS\t{}\t0", layers.join("|")));
            }
        }
    }

    lines
}

#[allow(clippy::too_many_arguments)]
fn write_pdf_jobs_spec(
    pcbname: &str,
    pdf_mode: &str,
    opts: &QuickExportPdfOptions,
    assembly_source: &str,
    outline_class: &str,
    film_mode: &str,
    film_overrides: &[QuickExportFilmLayerOverride],
    context: &QuickExportContext,
    set_gerber_enabled: bool,
) -> Option<PathBuf> {
    let lines = build_pdf_job_lines(
        pcbname,
        pdf_mode,
        opts,
        assembly_source,
        outline_class,
        film_mode,
        film_overrides,
        context,
        set_gerber_enabled,
    );
    if lines.is_empty() {
        None
    } else {
        write_temp_spec_file("pdf_jobs", &lines.join("\n"))
    }
}

fn dedup_layers(layers: Vec<String>) -> Vec<String> {
    let mut seen = HashSet::new();
    let mut out = Vec::new();
    for ly in layers {
        let trimmed = ly.trim().to_string();
        if trimmed.is_empty() {
            continue;
        }
        if seen.insert(trimmed.to_ascii_uppercase()) {
            out.push(trimmed);
        }
    }
    out
}

fn write_dxf_jobs_spec(
    pcbname: &str,
    outline_class: &str,
    legacy_cutout: bool,
    legacy_place_bound: bool,
    opts: &QuickExportDxfOptions,
) -> Option<PathBuf> {
    let (common, top, bottom) = if opts.use_custom_layers {
        let c: Vec<String> = opts
            .common_layers
            .iter()
            .map(|l| expand_outline_placeholder(l, outline_class))
            .collect();
        let t: Vec<String> = opts
            .top_layers
            .iter()
            .map(|l| expand_outline_placeholder(l, outline_class))
            .collect();
        let b: Vec<String> = opts
            .bottom_layers
            .iter()
            .map(|l| expand_outline_placeholder(l, outline_class))
            .collect();
        (c, t, b)
    } else {
        let mut c = vec![format!("BOARD GEOMETRY/{outline_class}")];
        if legacy_cutout {
            c.push("BOARD GEOMETRY/CUTOUT".to_string());
        }
        let build_side = |side: &str| {
            let mut s = vec![
                format!("BOARD GEOMETRY/SILKSCREEN_{side}"),
                format!("PACKAGE GEOMETRY/SILKSCREEN_{side}"),
                format!("REF DES/SILKSCREEN_{side}"),
                format!("PIN/{side}"),
            ];
            if legacy_place_bound {
                s.push(format!("PACKAGE GEOMETRY/PLACE_BOUND_{side}"));
            }
            s
        };
        (c, build_side("TOP"), build_side("BOTTOM"))
    };

    let mode = opts.mode.trim().to_ascii_lowercase();
    let mut lines = Vec::new();
    match mode.as_str() {
        "top" => {
            let layers = dedup_layers(common.into_iter().chain(top).collect());
            if !layers.is_empty() {
                lines.push(format!("{pcbname}_TOP\t{}", layers.join("|")));
            }
        }
        "bottom" => {
            let layers = dedup_layers(common.into_iter().chain(bottom).collect());
            if !layers.is_empty() {
                lines.push(format!("{pcbname}_BOTTOM\t{}", layers.join("|")));
            }
        }
        "merged" => {
            let layers = dedup_layers(
                common
                    .into_iter()
                    .chain(top)
                    .chain(bottom)
                    .collect(),
            );
            if !layers.is_empty() {
                lines.push(format!("{pcbname}\t{}", layers.join("|")));
            }
        }
        _ => {
            let top_all = dedup_layers(common.iter().cloned().chain(top).collect());
            let bot_all = dedup_layers(common.into_iter().chain(bottom).collect());
            if !top_all.is_empty() {
                lines.push(format!("{pcbname}_TOP\t{}", top_all.join("|")));
            }
            if !bot_all.is_empty() {
                lines.push(format!("{pcbname}_BOTTOM\t{}", bot_all.join("|")));
            }
        }
    }

    if lines.is_empty() {
        None
    } else {
        write_temp_spec_file("dxf_jobs", &lines.join("\n"))
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum CanonicalCamRole {
    TopCopper,
    InnerSignal,
    InnerPlane,
    BottomCopper,
    Outline,
    DrillDrawing,
    SilkTop,
    SilkBottom,
    SoldermaskTop,
    SoldermaskBottom,
    PastemaskTop,
    PastemaskBottom,
    NcDrill,
    NcRoute,
    Ipc,
    Pdf,
    OtherFilm,
}

impl CanonicalCamRole {
    pub fn category(self) -> &'static str {
        match self {
            Self::NcDrill | Self::NcRoute => "drill",
            Self::Ipc => "ipc",
            Self::Pdf => "pdf",
            _ => "cam",
        }
    }
}

pub fn preset_naming_options(fab_preset: &str) -> QuickExportNamingOptions {
    match fab_preset {
        "allegro_clean" => QuickExportNamingOptions {
            top_copper: "{layer}.art".into(),
            inner_signal: "{layer}.art".into(),
            inner_plane: "{layer}.art".into(),
            bottom_copper: "{layer}.art".into(),
            outline: "OUTLINE.art".into(),
            drill_drawing: "DRILL.art".into(),
            silk_top: "SILK_TOP.art".into(),
            silk_bottom: "SILK_BOTTOM.art".into(),
            soldermask_top: "SOLD_TOP.art".into(),
            soldermask_bottom: "SOLD_BOTTOM.art".into(),
            pastemask_top: "PAST_TOP.art".into(),
            pastemask_bottom: "PAST_BOTTOM.art".into(),
            nc_drill: "{drill}.drl".into(),
            nc_route: "{drill}.rou".into(),
            other_film: "{layer}.art".into(),
            ..Default::default()
        },
        "allegro_short" => QuickExportNamingOptions {
            top_copper: "{layer}.art".into(),
            inner_signal: "{layer}.art".into(),
            inner_plane: "{layer}.art".into(),
            bottom_copper: "{layer}.art".into(),
            outline: "OUTLINE.art".into(),
            drill_drawing: "DRILL.art".into(),
            silk_top: "SST.art".into(),
            silk_bottom: "SSB.art".into(),
            soldermask_top: "SMT.art".into(),
            soldermask_bottom: "SMB.art".into(),
            pastemask_top: "PMT.art".into(),
            pastemask_bottom: "PMB.art".into(),
            nc_drill: "{drill}.drl".into(),
            nc_route: "{drill}.rou".into(),
            other_film: "{layer}.art".into(),
            ..Default::default()
        },
        "allegro_raw" => QuickExportNamingOptions {
            top_copper: "{orig}".into(),
            inner_signal: "{orig}".into(),
            inner_plane: "{orig}".into(),
            bottom_copper: "{orig}".into(),
            outline: "{orig}".into(),
            drill_drawing: "{orig}".into(),
            silk_top: "{orig}".into(),
            silk_bottom: "{orig}".into(),
            soldermask_top: "{orig}".into(),
            soldermask_bottom: "{orig}".into(),
            pastemask_top: "{orig}".into(),
            pastemask_bottom: "{orig}".into(),
            nc_drill: "{orig}".into(),
            nc_route: "{orig}".into(),
            other_film: "{orig}".into(),
            ..Default::default()
        },
        _ => QuickExportNamingOptions::default(),
    }
}

pub fn effective_naming_options(
    fab_preset: &str,
    user_opts: &QuickExportNamingOptions,
) -> QuickExportNamingOptions {
    if fab_preset == "custom" {
        return user_opts.clone();
    }
    let mut base = preset_naming_options(fab_preset);
    base.board_prefix_override = user_opts.board_prefix_override.clone();
    base.append_revision_to_files = user_opts.append_revision_to_files;
    base.gerber_zip_template = user_opts.gerber_zip_template.clone();
    base
}

fn clean_rendered_filename(raw: &str, fallback: &str) -> String {
    let mut s = raw.trim().to_string();
    while s.contains("__") {
        s = s.replace("__", "_");
    }
    while s.contains("--") {
        s = s.replace("--", "-");
    }
    s = s.replace("_.", ".").replace("-.", ".");
    let s = s.trim_start_matches(['_', '-']).to_string();
    sanitize_filename(&s, fallback)
}

#[allow(clippy::too_many_arguments)]
fn render_naming_template(
    template: &str,
    board: &str,
    rev: &str,
    layer: &str,
    seq: &str,
    index: usize,
    inner: usize,
    signal: usize,
    plane: usize,
    drill: &str,
    orig: &str,
) -> String {
    let tpl = template.trim();
    if tpl.is_empty() {
        return orig.to_string();
    }
    let rendered = tpl
        .replace("{board}", board)
        .replace("{rev}", rev)
        .replace("{layer}", layer)
        .replace("{seq}", seq)
        .replace("{index}", &index.to_string())
        .replace("{inner}", &inner.to_string())
        .replace("{signal}", &signal.to_string())
        .replace("{plane}", &plane.to_string())
        .replace("{drill}", drill)
        .replace("{orig}", orig);
    clean_rendered_filename(&rendered, orig)
}

pub fn resolve_gerber_zip_name(
    pcbname: &str,
    rev_clean: &str,
    fab_preset: &str,
    naming_opts: &QuickExportNamingOptions,
) -> String {
    let base_board = if !naming_opts.board_prefix_override.trim().is_empty() {
        sanitize_tag(&naming_opts.board_prefix_override)
    } else {
        pcbname.to_string()
    };
    let rev_part = if rev_clean.is_empty() {
        String::new()
    } else {
        format!("_{rev_clean}")
    };
    let fallback = format!(
        "{base_board}{rev_part}_Gerber_{}.zip",
        fab_preset.to_ascii_uppercase()
    );
    let tpl = naming_opts.gerber_zip_template.trim();
    if tpl.is_empty() {
        return fallback;
    }
    let rendered = tpl
        .replace("{board}", &base_board)
        .replace("{rev}", rev_clean)
        .replace("{preset}", &fab_preset.to_ascii_uppercase());
    let mut name = clean_rendered_filename(&rendered, &fallback);
    if !name.to_ascii_lowercase().ends_with(".zip") {
        name.push_str(".zip");
    }
    name
}

/// Maps an Allegro CAM filename (e.g. `01_TOP.art`, `02_GND.art`, `07_SILK_TOP.art`, `board.drl`)
/// into the target fab-standard filename + human-readable layer role.
#[allow(dead_code)]
pub fn map_gerber_filename(
    file_name: &str,
    pcbname: &str,
    fab_preset: &str,
    copper_layers: &[QuickExportCopperLayer],
) -> (String, String) {
    let (mapped, role, _) = map_gerber_filename_with_options(
        file_name,
        pcbname,
        "",
        fab_preset,
        &QuickExportNamingOptions::default(),
        copper_layers,
    );
    (mapped, role)
}

pub fn map_gerber_filename_with_options(
    file_name: &str,
    pcbname: &str,
    rev_clean: &str,
    fab_preset: &str,
    user_naming_opts: &QuickExportNamingOptions,
    copper_layers: &[QuickExportCopperLayer],
) -> (String, String, CanonicalCamRole) {
    let opts = effective_naming_options(fab_preset, user_naming_opts);
    let lower = file_name.to_ascii_lowercase();
    let stem = Path::new(file_name)
        .file_stem()
        .and_then(|s| s.to_str())
        .unwrap_or(file_name);
    let upper_stem = stem.to_ascii_uppercase();

    // Extract optional NN_ numeric prefix while preserving original case of layer name
    let (seq, raw_layer) = if stem.len() > 3
        && stem.as_bytes()[0].is_ascii_digit()
        && stem.as_bytes()[1].is_ascii_digit()
        && stem.as_bytes()[2] == b'_'
    {
        (&stem[..2], &stem[3..])
    } else {
        ("", stem)
    };
    let stripped = raw_layer.to_ascii_uppercase();

    let base_board = if !opts.board_prefix_override.trim().is_empty() {
        sanitize_tag(&opts.board_prefix_override)
    } else {
        pcbname.to_string()
    };
    let effective_board = if opts.append_revision_to_files && !rev_clean.is_empty() {
        format!("{base_board}_{rev_clean}")
    } else {
        base_board.clone()
    };

    // Preserve HDI / PTH-NPTH suffixes on drill/route stem (e.g. `Main-1-4-np` -> `Prefix_V1-1-4-np`)
    let drill_stem = if !pcbname.is_empty()
        && stem
            .to_ascii_lowercase()
            .starts_with(&pcbname.to_ascii_lowercase())
        && (effective_board != pcbname)
    {
        format!("{effective_board}{}", &stem[pcbname.len()..])
    } else {
        stem.to_string()
    };

    // NC Drill & Route files
    if lower.ends_with(".drl") {
        let role = if upper_stem.contains("NPTH") || upper_stem.ends_with("-NP") {
            "NC Drill (NPTH)".to_string()
        } else if upper_stem.contains("PTH") {
            "NC Drill (PTH)".to_string()
        } else {
            "NC Drill (Excellon)".to_string()
        };
        let mapped = render_naming_template(
            &opts.nc_drill,
            &effective_board,
            rev_clean,
            raw_layer,
            seq,
            0,
            0,
            0,
            0,
            &drill_stem,
            file_name,
        );
        return (mapped, role, CanonicalCamRole::NcDrill);
    }
    if lower.ends_with(".rou") {
        let role = if upper_stem.contains("PLATED") {
            "NC Route / Slots (Plated)"
        } else {
            "NC Route / Milling & Slots"
        };
        let mapped = render_naming_template(
            &opts.nc_route,
            &effective_board,
            rev_clean,
            raw_layer,
            seq,
            0,
            0,
            0,
            0,
            &drill_stem,
            file_name,
        );
        return (mapped, role.to_string(), CanonicalCamRole::NcRoute);
    }
    if lower.ends_with(".ipc") {
        return (
            file_name.to_string(),
            "IPC-356 Netlist".to_string(),
            CanonicalCamRole::Ipc,
        );
    }
    if lower.ends_with(".pdf") {
        let role = if lower.contains("fab_drawing") {
            "Fabrication Drawing Blueprint (PDF)"
        } else {
            "Reference Drawing (PDF)"
        };
        return (file_name.to_string(), role.to_string(), CanonicalCamRole::Pdf);
    }

    if !lower.ends_with(".art") {
        return (
            file_name.to_string(),
            classify_generic_role(file_name),
            CanonicalCamRole::OtherFilm,
        );
    }

    // Standard non-copper CAM films
    let fixed_map: Option<(&str, &str, CanonicalCamRole)> = match stripped.as_str() {
        "OUTLINE" | "BOARD_OUTLINE" | "DESIGN_OUTLINE" => {
            Some((&opts.outline, "Board Outline (GKO)", CanonicalCamRole::Outline))
        }
        "DRILL" | "NC_DRILL" | "DRILL_DRAWING" | "FAB_DRAWING" => Some((
            &opts.drill_drawing,
            "Drill & Fabrication Drawing (GDD)",
            CanonicalCamRole::DrillDrawing,
        )),
        "SILK_TOP" | "SILKSCREEN_TOP" | "SST" => Some((
            &opts.silk_top,
            "Top Silkscreen (GTO)",
            CanonicalCamRole::SilkTop,
        )),
        "SILK_BOTTOM" | "SILKSCREEN_BOTTOM" | "SSB" => Some((
            &opts.silk_bottom,
            "Bottom Silkscreen (GBO)",
            CanonicalCamRole::SilkBottom,
        )),
        "SOLD_TOP" | "SOLDERMASK_TOP" | "SMT" => Some((
            &opts.soldermask_top,
            "Top Soldermask (GTS)",
            CanonicalCamRole::SoldermaskTop,
        )),
        "SOLD_BOTTOM" | "SOLDERMASK_BOTTOM" | "SMB" => Some((
            &opts.soldermask_bottom,
            "Bottom Soldermask (GBS)",
            CanonicalCamRole::SoldermaskBottom,
        )),
        "PAST_TOP" | "PASTEMASK_TOP" | "PMT" => Some((
            &opts.pastemask_top,
            "Top Paste / Stencil (GTP)",
            CanonicalCamRole::PastemaskTop,
        )),
        "PAST_BOTTOM" | "PASTEMASK_BOTTOM" | "PMB" => Some((
            &opts.pastemask_bottom,
            "Bottom Paste / Stencil (GBP)",
            CanonicalCamRole::PastemaskBottom,
        )),
        _ => None,
    };

    if let Some((tpl, role, canonical)) = fixed_map {
        let mapped = render_naming_template(
            tpl,
            &effective_board,
            rev_clean,
            raw_layer,
            seq,
            0,
            0,
            0,
            0,
            &drill_stem,
            file_name,
        );
        return (mapped, role.to_string(), canonical);
    }

    // Copper layer matching against stackup order (computing inner/signal/plane ordinal indices)
    let total_copper = copper_layers.len();
    let mut inner_sig_count = 0usize;
    let mut inner_pln_count = 0usize;
    for (pos, ly) in copper_layers.iter().enumerate() {
        let layer_num = pos + 1;
        let is_top = layer_num == 1;
        let is_bottom = layer_num == total_copper && total_copper >= 2;
        let is_plane = ly.is_negative || ly.subclass_type.eq_ignore_ascii_case("PLANE");
        if !is_top && !is_bottom {
            if is_plane {
                inner_pln_count += 1;
            } else {
                inner_sig_count += 1;
            }
        }
        if ly.name.eq_ignore_ascii_case(&stripped) {
            let inner_idx = if is_top || is_bottom { 0 } else { pos };
            let (tpl, role, canonical) = if is_top {
                (
                    opts.top_copper.as_str(),
                    format!("Top Copper · {} (GTL)", ly.name),
                    CanonicalCamRole::TopCopper,
                )
            } else if is_bottom {
                (
                    opts.bottom_copper.as_str(),
                    format!("Bottom Copper · {} (GBL)", ly.name),
                    CanonicalCamRole::BottomCopper,
                )
            } else if is_plane {
                let pol = if ly.is_negative { "Neg" } else { "Pos" };
                (
                    opts.inner_plane.as_str(),
                    format!("Inner L{layer_num} · {} (G{layer_num}L, {pol})", ly.name),
                    CanonicalCamRole::InnerPlane,
                )
            } else {
                (
                    opts.inner_signal.as_str(),
                    format!("Inner L{layer_num} · {} (G{layer_num}L, Pos)", ly.name),
                    CanonicalCamRole::InnerSignal,
                )
            };
            let mapped = render_naming_template(
                tpl,
                &effective_board,
                rev_clean,
                &ly.name,
                seq,
                layer_num,
                inner_idx,
                inner_sig_count,
                inner_pln_count,
                &drill_stem,
                file_name,
            );
            return (mapped, role, canonical);
        }
    }

    // Fallback for TOP / BOTTOM without stackup list
    if stripped == "TOP" {
        let mapped = render_naming_template(
            &opts.top_copper,
            &effective_board,
            rev_clean,
            raw_layer,
            seq,
            1,
            0,
            0,
            0,
            &drill_stem,
            file_name,
        );
        return (mapped, "Top Copper (GTL)".to_string(), CanonicalCamRole::TopCopper);
    }
    if stripped == "BOTTOM" {
        let mapped = render_naming_template(
            &opts.bottom_copper,
            &effective_board,
            rev_clean,
            raw_layer,
            seq,
            total_copper.max(2),
            0,
            0,
            0,
            &drill_stem,
            file_name,
        );
        return (
            mapped,
            "Bottom Copper (GBL)".to_string(),
            CanonicalCamRole::BottomCopper,
        );
    }

    let mapped = render_naming_template(
        &opts.other_film,
        &effective_board,
        rev_clean,
        raw_layer,
        seq,
        0,
        0,
        0,
        0,
        &drill_stem,
        file_name,
    );
    (mapped, format!("Gerber Film ({stem})"), CanonicalCamRole::OtherFilm)
}

#[allow(dead_code)]
pub fn apply_fab_gerber_renaming(
    cam_dir: &Path,
    pcbname: &str,
    fab_preset: &str,
    copper_layers: &[QuickExportCopperLayer],
    keep_raw_art: bool,
) -> Result<Vec<(String, String)>, String> {
    let (mapped, _) = apply_fab_gerber_renaming_with_options(
        cam_dir,
        pcbname,
        "",
        fab_preset,
        &QuickExportNamingOptions::default(),
        copper_layers,
        keep_raw_art,
    )?;
    Ok(mapped)
}

pub fn apply_fab_gerber_renaming_with_options(
    cam_dir: &Path,
    pcbname: &str,
    rev_clean: &str,
    fab_preset: &str,
    naming_opts: &QuickExportNamingOptions,
    copper_layers: &[QuickExportCopperLayer],
    keep_raw_art: bool,
) -> Result<(Vec<(String, String)>, HashMap<String, (String, CanonicalCamRole)>), String> {
    let mut entries: Vec<PathBuf> = fs::read_dir(cam_dir)
        .map_err(|e| e.to_string())?
        .filter_map(Result::ok)
        .map(|e| e.path())
        .filter(|p| p.is_file())
        .collect();
    entries.sort();

    let raw_backup_dir = cam_dir.join("Raw_ART");
    let mut raw_backup_created = false;

    let mut mapped_list: Vec<(String, String)> = Vec::new();
    let mut roles_map: HashMap<String, (String, CanonicalCamRole)> = HashMap::new();
    let mut used_targets: HashSet<String> = HashSet::new();

    for path in entries {
        let Some(orig_name) = path.file_name().and_then(|s| s.to_str()).map(str::to_string) else {
            continue;
        };
        if orig_name.eq_ignore_ascii_case("README_Fabrication.txt")
            || orig_name.eq_ignore_ascii_case("art_param.txt")
            || orig_name.eq_ignore_ascii_case("nc_param.txt")
            || orig_name.eq_ignore_ascii_case("nc_tools_auto.txt")
            || orig_name.eq_ignore_ascii_case("ncroutebits_auto.txt")
            || is_allegro_backup_file(&orig_name)
        {
            continue;
        }
        let (mut target_name, role, canonical) = map_gerber_filename_with_options(
            &orig_name,
            pcbname,
            rev_clean,
            fab_preset,
            naming_opts,
            copper_layers,
        );

        // Guard against duplicate destination filenames
        if !used_targets.insert(target_name.to_ascii_lowercase()) {
            target_name = orig_name.clone();
            used_targets.insert(target_name.to_ascii_lowercase());
        }

        if orig_name != target_name {
            if keep_raw_art && orig_name.to_ascii_lowercase().ends_with(".art") {
                if !raw_backup_created {
                    fs::create_dir_all(&raw_backup_dir).map_err(|e| e.to_string())?;
                    raw_backup_created = true;
                }
                let _ = fs::copy(&path, raw_backup_dir.join(&orig_name));
            }
            let dest = cam_dir.join(&target_name);
            // CRITICAL on Windows (case-insensitive NTFS): never remove_file when
            // orig_name and target_name only differ in letter case (e.g. .drl -> .DRL),
            // otherwise remove_file deletes the source file itself!
            let same_file_ci = orig_name.eq_ignore_ascii_case(&target_name);
            if !same_file_ci && dest.exists() && dest != path {
                let _ = fs::remove_file(&dest);
            }
            fs::rename(&path, &dest).map_err(|e| format!("{orig_name} -> {target_name}: {e}"))?;
        }

        roles_map.insert(target_name.to_ascii_lowercase(), (role.clone(), canonical));
        mapped_list.push((target_name, role));
    }

    Ok((mapped_list, roles_map))
}

// =============================================================================
// Allegro Log Parser
// =============================================================================

fn parse_log_summary_count_line(upper: &str) -> Option<(&'static str, u64)> {
    let (kind, rest) = if let Some(r) = upper.strip_prefix("ERRORS:") {
        ("error", r)
    } else if let Some(r) = upper.strip_prefix("TOTAL ERRORS:") {
        ("error", r)
    } else if let Some(r) = upper.strip_prefix("WARNINGS:") {
        ("warning", r)
    } else if let Some(r) = upper.strip_prefix("TOTAL WARNINGS:") {
        ("warning", r)
    } else {
        return None;
    };
    let trimmed = rest.trim();
    if trimmed.is_empty() || !trimmed.chars().all(|c| c.is_ascii_digit()) {
        return None;
    }
    trimmed.parse::<u64>().ok().map(|n| (kind, n))
}

fn extract_ipc_record_length_warning(line: &str, upper: &str) -> Option<(String, bool)> {
    if !upper.contains("EXCEEDS RECORD LENGTH") {
        return None;
    }
    if !(upper.starts_with("WARNING") || upper.contains("WARNING:")) {
        return None;
    }
    let is_refdes_col = upper.contains("AT COLUMN 20");
    let token = if let Some(start_idx) = upper.find("STRING ") {
        let tok_start = start_idx + "STRING ".len();
        let tail_upper = &upper[tok_start..];
        let tok_end = tail_upper
            .find(" EXCEEDS RECORD LENGTH")
            .map(|rel| tok_start + rel)
            .unwrap_or(line.len());
        line[tok_start..tok_end].trim().to_string()
    } else {
        String::new()
    };
    Some((token, is_refdes_col))
}

fn format_sample_tokens(items: &[String], max_samples: usize) -> String {
    let shown: Vec<&str> = items.iter().take(max_samples).map(|s| s.as_str()).collect();
    if items.len() > max_samples {
        format!("{} (+{} more)", shown.join(", "), items.len() - max_samples)
    } else {
        shown.join(", ")
    }
}

pub fn parse_allegro_log_text(
    source: &str,
    content: &str,
    log_path: Option<String>,
) -> Vec<QuickExportDiagnostic> {
    let mut out = Vec::new();
    let mut seen: HashSet<String> = HashSet::new();

    let mut ipc_trunc_total: usize = 0;
    let mut ipc_trunc_refdes: Vec<String> = Vec::new();
    let mut ipc_trunc_refdes_seen: HashSet<String> = HashSet::new();
    let mut ipc_trunc_other: Vec<String> = Vec::new();
    let mut ipc_trunc_other_seen: HashSet<String> = HashSet::new();
    let mut deferred_nonzero_error_summary: Option<String> = None;

    for raw_line in content.lines() {
        let line = raw_line.trim();
        if line.is_empty() || line.starts_with("---") || line.starts_with("===") {
            continue;
        }
        let upper = line.to_ascii_uppercase();

        // Ignore summary count lines like "Errors: 0" or "Warnings: 220" (details are parsed above)
        if let Some((kind, count)) = parse_log_summary_count_line(&upper) {
            if kind == "error" && count > 0 {
                deferred_nonzero_error_summary = Some(line.to_string());
            }
            continue;
        }

        // Ignore summary lines reporting zero errors/warnings
        if upper.contains("0 ERRORS")
            || upper.contains("0 WARNINGS")
            || upper.contains("NO ERRORS")
            || upper.contains("NO WARNINGS")
            || upper.starts_with("ABORT-ON-ERROR")
        {
            continue;
        }

        // Collapse repeated IPC-356 fixed-width field truncation warnings into one summary entry
        if let Some((token, is_refdes_col)) = extract_ipc_record_length_warning(line, &upper) {
            ipc_trunc_total += 1;
            if !token.is_empty() {
                if is_refdes_col {
                    if ipc_trunc_refdes_seen.insert(token.clone()) {
                        ipc_trunc_refdes.push(token);
                    }
                } else if ipc_trunc_other_seen.insert(token.clone()) {
                    ipc_trunc_other.push(token);
                }
            }
            continue;
        }

        // Downgrade benign Allegro informational notices to "info"
        let is_benign_info = upper.contains("SPMHMF-358")
            || upper.contains("SPMHMF-359")
            || upper.contains("SPMHMF-368")
            || upper.contains("SPMHMF-369")
            || upper.contains("SPMHMF-363")
            || upper.contains("SPMHMF-326")
            || upper.contains("SPMHMF-327")
            || upper.contains("SPMHMF-296")
            || upper.contains("AUTO-GENERATE TOOL FILE")
            || upper.contains("AUTO-GENERATE BIT TOOL FILE")
            || upper.contains("GENERATING METRIC OUTPUT DATA FROM AN ENGLISH DATABASE")
            || upper.contains("GENERATING ENGLISH OUTPUT DATA FROM A METRIC DATABASE");

        let severity = if is_benign_info {
            Some("info")
        } else if upper.starts_with("ERROR")
            || upper.starts_with("E-")
            || upper.contains(" ERROR:")
            || upper.contains("ERROR(")
            || upper.contains("FATAL")
            || upper.contains("ABORTED")
        {
            Some("error")
        } else if upper.starts_with("WARNING")
            || upper.starts_with("W-")
            || upper.contains(" WARNING:")
            || upper.contains("WARNING(")
            || upper.contains("ZERO-WIDTH")
            || upper.contains("OUT OF DATE")
        {
            Some("warning")
        } else {
            None
        };

        if let Some(sev) = severity {
            let key = format!("{sev}:{line}");
            if out.len() < MAX_DIAGNOSTICS_PER_LOG && seen.insert(key) {
                out.push(QuickExportDiagnostic {
                    severity: sev.to_string(),
                    source: source.to_string(),
                    step_key: None,
                    message: line.to_string(),
                    log_path: log_path.clone(),
                });
            }
        }
    }

    if ipc_trunc_total > 0 {
        let mut details: Vec<String> = Vec::new();
        if !ipc_trunc_refdes.is_empty() {
            details.push(format!(
                "RefDes >6 chars: {}",
                format_sample_tokens(&ipc_trunc_refdes, 5)
            ));
        }
        if !ipc_trunc_other.is_empty() {
            details.push(format!(
                "{} long pad/net name(s): {}",
                ipc_trunc_other.len(),
                format_sample_tokens(&ipc_trunc_other, 3)
            ));
        }
        let message = if details.is_empty() {
            format!("IPC-356 field truncation: {ipc_trunc_total} occurrence(s)")
        } else {
            format!(
                "IPC-356 field truncation: {ipc_trunc_total} occurrence(s) ({})",
                details.join("; ")
            )
        };
        out.push(QuickExportDiagnostic {
            severity: "warning".to_string(),
            source: source.to_string(),
            step_key: None,
            message,
            log_path: log_path.clone(),
        });
    }

    if let Some(summary_err) = deferred_nonzero_error_summary {
        if !out.iter().any(|d| d.severity == "error") {
            out.push(QuickExportDiagnostic {
                severity: "error".to_string(),
                source: source.to_string(),
                step_key: None,
                message: summary_err,
                log_path,
            });
        }
    }

    out
}

fn parse_allegro_log_file_with_fallback(
    log_dir: &str,
    fallback_dir: Option<&Path>,
    file_name: &str,
) -> Vec<QuickExportDiagnostic> {
    let mut candidate: Option<PathBuf> = None;
    if !log_dir.trim().is_empty() {
        let p = PathBuf::from(log_dir).join(file_name);
        if p.is_file() {
            candidate = Some(p);
        }
    }
    if candidate.is_none() {
        if let Some(fb) = fallback_dir {
            let p = fb.join(file_name);
            if p.is_file() {
                candidate = Some(p);
            }
        }
    }
    let Some(path) = candidate else {
        return Vec::new();
    };
    let Ok(bytes) = fs::read(&path) else {
        return Vec::new();
    };
    let text = crate::util::decode_allegro_text_bytes(&bytes);
    parse_allegro_log_text(file_name, &text, Some(path.to_string_lossy().into_owned()))
}

// =============================================================================
// SMT Standardized CPL & BOM CSV Generators (Allegro Native / JLCPCB / Both)
// =============================================================================

fn normalize_smt_format(raw: &str) -> &'static str {
    match raw.trim().to_ascii_lowercase().as_str() {
        "native" => "native",
        "both" => "both",
        _ => "jlcpcb",
    }
}

fn generate_smt_csv_files(
    json_path: &Path,
    smt_dir: &Path,
    pcbname: &str,
    exclude_dnp: bool,
    unit: &str,
) -> Result<(usize, usize), String> {
    let raw = fs::read(json_path).map_err(|e| e.to_string())?;
    let comps: Vec<RawComponentRecord> =
        crate::util::parse_allegro_json_bytes(&raw).map_err(|e| e.to_string())?;
    let (cpl_jlc, bom_jlc, pnp_std, part_cnt, bom_rows) =
        build_smt_csv_contents(&comps, exclude_dnp, unit);

    // JLCPCB CPL CSV is pure ASCII ("Designator,Mid X,Mid Y,Layer,Rotation"):
    // write clean UTF-8 WITHOUT BOM so strict fab CSV parsers always match "Designator".
    fs::write(
        smt_dir.join(format!("{pcbname}_CPL_JLCPCB.csv")),
        &cpl_jlc,
    )
    .map_err(|e| e.to_string())?;
    // UTF-8 BOM prefix on BOM & PickAndPlace so Chinese Excel opens CJK values cleanly.
    let bom_prefix = "\u{FEFF}";
    fs::write(
        smt_dir.join(format!("{pcbname}_BOM_JLCPCB.csv")),
        format!("{bom_prefix}{bom_jlc}"),
    )
    .map_err(|e| e.to_string())?;
    fs::write(
        smt_dir.join(format!("{pcbname}_PickAndPlace.csv")),
        format!("{bom_prefix}{pnp_std}"),
    )
    .map_err(|e| e.to_string())?;

    Ok((part_cnt, bom_rows))
}

fn build_smt_csv_contents(
    components: &[RawComponentRecord],
    exclude_dnp: bool,
    unit: &str,
) -> (String, String, String, usize, usize) {
    let use_mil = unit.eq_ignore_ascii_case("mil");
    let factor = if use_mil { 1.0 / 0.0254 } else { 1.0 };
    let suffix = if use_mil { "mil" } else { "mm" };

    let mut filtered: Vec<&RawComponentRecord> = components
        .iter()
        .filter(|c| !c.refdes.trim().is_empty())
        .filter(|c| !(exclude_dnp && c.dnp))
        .collect();
    filtered.sort_by(|a, b| natural_cmp(&a.refdes, &b.refdes));

    // 1. JLCPCB CPL CSV
    let mut cpl = String::from("Designator,Mid X,Mid Y,Layer,Rotation\r\n");
    // 2. General Pick & Place CSV
    let mut pnp = format!(
        "Designator,Value,Footprint,Layer,Mount,Mid X ({suffix}),Mid Y ({suffix}),Origin X ({suffix}),Origin Y ({suffix}),Rotation,DNP\r\n"
    );

    // 3. Grouped BOM map
    #[derive(Default)]
    struct BomGroup {
        value: String,
        footprint: String,
        mpn: String,
        manufacturer: String,
        lcsc_part: String,
        refs: Vec<String>,
    }
    let mut groups: BTreeMap<(String, String, String, String), BomGroup> = BTreeMap::new();

    for comp in &filtered {
        let layer = if comp.side.eq_ignore_ascii_case("BOTTOM") {
            "Bottom"
        } else {
            "Top"
        };
        let rot = normalize_rotation(comp.rotation);
        // JLCPCB CPL official spec (jlc-smt.com & jlcpcb.com):
        // always pure numeric millimeters (no "mm"/"mil" suffix glued to values).
        let jlc_x = clean_coord_zero(comp.body_center_x_mm);
        let jlc_y = clean_coord_zero(comp.body_center_y_mm);
        let cx = clean_coord_zero(comp.body_center_x_mm * factor);
        let cy = clean_coord_zero(comp.body_center_y_mm * factor);
        let ox = clean_coord_zero(comp.x_mm * factor);
        let oy = clean_coord_zero(comp.y_mm * factor);

        cpl.push_str(&format!(
            "{},{:.3},{:.3},{},{}\r\n",
            csv_escape(&comp.refdes),
            jlc_x,
            jlc_y,
            layer,
            format_rot(rot)
        ));

        pnp.push_str(&format!(
            "{},{},{},{},{},{:.3},{:.3},{:.3},{:.3},{},{}\r\n",
            csv_escape(&comp.refdes),
            csv_escape(&comp.value),
            csv_escape(&comp.footprint),
            layer,
            if comp.is_through { "TH" } else { "SMD" },
            cx,
            cy,
            ox,
            oy,
            format_rot(rot),
            if comp.dnp { "YES" } else { "NO" }
        ));

        let key = (
            comp.value.trim().to_ascii_uppercase(),
            comp.footprint.trim().to_ascii_uppercase(),
            comp.mpn.trim().to_ascii_uppercase(),
            comp.lcsc_part.trim().to_ascii_uppercase(),
        );
        let entry = groups.entry(key).or_insert_with(|| BomGroup {
            value: comp.value.trim().to_string(),
            footprint: comp.footprint.trim().to_string(),
            mpn: comp.mpn.trim().to_string(),
            manufacturer: comp.manufacturer.trim().to_string(),
            lcsc_part: comp.lcsc_part.trim().to_string(),
            refs: Vec::new(),
        });
        entry.refs.push(comp.refdes.trim().to_string());
    }

    let mut bom_list: Vec<BomGroup> = groups
        .into_values()
        .map(|mut g| {
            g.refs.sort_by(|a, b| natural_cmp(a, b));
            g
        })
        .collect();
    bom_list.sort_by(|a, b| {
        let ra = a.refs.first().map(String::as_str).unwrap_or("");
        let rb = b.refs.first().map(String::as_str).unwrap_or("");
        natural_cmp(ra, rb)
    });

    let mut bom = String::from("Comment,Designator,Footprint,Quantity,MPN,Manufacturer,LCSC Part #\r\n");
    for g in &bom_list {
        let refs_joined = g.refs.join(", ");
        bom.push_str(&format!(
            "{},{},{},{},{},{},{}\r\n",
            csv_escape(&g.value),
            csv_escape(&refs_joined),
            csv_escape(&g.footprint),
            g.refs.len(),
            csv_escape(&g.mpn),
            csv_escape(&g.manufacturer),
            csv_escape(&g.lcsc_part)
        ));
    }

    (cpl, bom, pnp, filtered.len(), bom_list.len())
}

fn csv_escape(s: &str) -> String {
    if s.contains(',') || s.contains('"') || s.contains('\n') || s.contains('\r') {
        format!("\"{}\"", s.replace('"', "\"\""))
    } else {
        s.to_string()
    }
}

fn clean_coord_zero(val: f64) -> f64 {
    if !val.is_finite() || val.abs() < 5e-4 {
        0.0
    } else {
        val
    }
}

fn normalize_rotation(rot: f64) -> f64 {
    if !rot.is_finite() {
        return 0.0;
    }
    let mut r = rot % 360.0;
    if r < 0.0 {
        r += 360.0;
    }
    if (r - 360.0).abs() < 1e-4 || r.abs() < 1e-4 {
        0.0
    } else {
        r
    }
}

fn format_rot(rot: f64) -> String {
    if (rot - rot.round()).abs() < 1e-3 {
        format!("{}", rot.round() as i32)
    } else {
        format!("{rot:.2}")
    }
}

pub fn natural_cmp(a: &str, b: &str) -> std::cmp::Ordering {
    let split = |s: &str| -> (String, u64, String) {
        let prefix: String = s.chars().take_while(|c| !c.is_ascii_digit()).collect();
        let rest = &s[prefix.len()..];
        let digits: String = rest.chars().take_while(|c| c.is_ascii_digit()).collect();
        let tail = &rest[digits.len()..];
        let num = digits.parse::<u64>().unwrap_or(0);
        (prefix.to_ascii_uppercase(), num, tail.to_ascii_uppercase())
    };
    split(a).cmp(&split(b))
}

// =============================================================================
// Fabrication README Generator
// =============================================================================

pub fn build_fabrication_readme(
    context: &QuickExportContext,
    payload: &QuickExportRunPayload,
    gerber_units: &str,
    int_places: i32,
    dec_places: i32,
    mapped_files: &[(String, String)],
) -> String {
    let mut out = String::new();
    let rev = payload
        .revision
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or("N/A");

    out.push_str("========================================================================\r\n");
    out.push_str("  PCB FABRICATION & CAM SPECIFICATION (Generated by BoomFlow)\r\n");
    out.push_str("========================================================================\r\n\r\n");

    out.push_str(&format!("Board Name        : {}\r\n", context.design_name));
    out.push_str(&format!("Revision          : {rev}\r\n"));
    out.push_str(&format!("Export Timestamp  : {} UTC\r\n", format_utc_timestamp_pretty()));
    out.push_str(&format!("EDA Tool          : Cadence Allegro SPB {}\r\n", context.allegro_version));
    out.push_str(&format!(
        "Board Dimensions  : {:.2} mm x {:.2} mm\r\n",
        context.board_width_mm, context.board_height_mm
    ));
    out.push_str(&format!("Copper Layers     : {}\r\n", context.copper_layers.len()));
    if context.board_thickness_mm > 0.0 {
        out.push_str(&format!("Board Thickness   : {:.2} mm\r\n", context.board_thickness_mm));
    }
    let zero_supp_label = match payload
        .gerber_format_options
        .zero_suppression
        .trim()
        .to_ascii_lowercase()
        .as_str()
    {
        "trailing" => "Trailing Zero Suppression",
        "none" => "No Zero Suppression",
        _ => "Leading Zero Suppression",
    };
    let (d_units, d_int, d_dec) = resolve_drill_format(
        if gerber_units == "INCHES" {
            "INCHES"
        } else {
            "MILLIMETERS"
        },
        int_places,
        dec_places,
        &payload.gerber_format_options,
    );
    let drill_zero_label = match payload
        .gerber_format_options
        .drill_zero_suppression
        .trim()
        .to_ascii_lowercase()
        .as_str()
    {
        "leading" => "Leading Zero Suppression",
        "trailing" => "Trailing Zero Suppression",
        _ => "No Zero Suppression",
    };
    out.push_str(&format!(
        "Gerber Format     : RS-274X, {}, Format {}:{}, {}\r\n",
        gerber_units, int_places, dec_places, zero_supp_label
    ));
    out.push_str(&format!(
        "NC Drill Format   : Enhanced Excellon, {}, Format {}:{}, {}\r\n",
        if d_units == "INCHES" { "ENGLISH" } else { "METRIC" },
        d_int,
        d_dec,
        drill_zero_label
    ));
    out.push_str(&format!(
        "Naming Standard   : {}\r\n",
        payload.fab_preset.to_ascii_uppercase()
    ));
    out.push_str(&format!(
        "Via Soldermask    : {}\r\n",
        if payload.include_via_soldermask {
            "Per Padstack Definition (Untented where defined)"
        } else {
            "All Vias Tented (Covered with Soldermask)"
        }
    ));
    out.push_str(&format!(
        "Silkscreen RefDes : {}\r\n\r\n",
        if payload.include_ref_des_in_silk {
            "Included (REF DES/SILKSCREEN_TOP & BOTTOM)"
        } else {
            "Excluded (Package & Board Silkscreen Only)"
        }
    ));

    out.push_str("------------------------------------------------------------------------\r\n");
    out.push_str("  1. COPPER STACKUP ORDER (TOP -> BOTTOM)\r\n");
    out.push_str("------------------------------------------------------------------------\r\n");
    for ly in &context.copper_layers {
        let pol = if ly.is_negative { "NEGATIVE" } else { "POSITIVE" };
        out.push_str(&format!(
            "  L{:<2}  {:<22}  {:<10}  {}\r\n",
            ly.index, ly.name, ly.subclass_type, pol
        ));
    }
    out.push_str("\r\n");

    let ds = &context.drill_stats;
    out.push_str("------------------------------------------------------------------------\r\n");
    out.push_str("  2. DRILL SUMMARY\r\n");
    out.push_str("------------------------------------------------------------------------\r\n");
    out.push_str(&format!(
        "  Plated Holes (PTH)     : {}\r\n  Non-Plated Holes (NPTH): {}\r\n  Slot Holes             : {}\r\n  Blind/Buried Vias      : {}\r\n  Unique Hole Sizes      : {}\r\n",
        ds.plated_count, ds.non_plated_count, ds.slot_count, ds.blind_buried_via_count, ds.unique_hole_sizes
    ));
    if !ds.drill_spans.is_empty() {
        out.push_str("\r\n  Drill Spans (HDI / Layer Pairs):\r\n");
        out.push_str("  Span       Layers                     Method        Count\r\n");
        for sp in &ds.drill_spans {
            let method = if sp.is_laser {
                "LASER"
            } else if sp.is_through {
                "MECH PTH"
            } else {
                "MECH BURIED"
            };
            out.push_str(&format!(
                "  {:<9}  {:<25}  {:<12}  {}\r\n",
                format!("{}-{}", sp.start_index, sp.end_index),
                format!("{} -> {}", sp.start_layer, sp.end_layer),
                method,
                sp.count
            ));
        }
        if ds.stacked_via_combo_count > 0 {
            out.push_str(&format!(
                "  Stacked Microvia Combinations Detected: {}\r\n",
                ds.stacked_via_combo_count
            ));
        }
    }
    if !ds.hole_groups.is_empty() {
        out.push_str("\r\n  Diameter(mm)   Plating   Type        Count\r\n");
        for g in &ds.hole_groups {
            out.push_str(&format!(
                "  {:<13.2}  {:<8}  {:<10}  {}\r\n",
                g.diameter_mm,
                if g.plated { "PTH" } else { "NPTH" },
                g.hole_type,
                g.count
            ));
        }
    }
    out.push_str("\r\n");

    if payload.fab_drawing.enabled && payload.fab_drawing.any_module_enabled() {
        let fd = &payload.fab_drawing;
        out.push_str("------------------------------------------------------------------------\r\n");
        out.push_str("  3. FABRICATION DRAWING & PROCESS SPECIFICATIONS\r\n");
        out.push_str("------------------------------------------------------------------------\r\n");
        out.push_str(&format!(
            "  IPC Standard      : {}\r\n",
            if fd.ipc_class.eq_ignore_ascii_case("class3") {
                "IPC-6012 Class 3"
            } else {
                "IPC-6012 Class 2"
            }
        ));
        out.push_str(&format!(
            "  Surface Finish    : {}\r\n",
            fd.surface_finish.to_ascii_uppercase()
        ));
        out.push_str(&format!(
            "  Soldermask Color  : {}\r\n",
            fd.soldermask_color.to_ascii_uppercase()
        ));
        out.push_str(&format!(
            "  Silkscreen Color  : {}\r\n",
            fd.silkscreen_color.to_ascii_uppercase()
        ));
        if context.drill_stats.blind_buried_via_count > 0 || context.drill_stats.drill_spans.len() > 1
        {
            out.push_str(&format!(
                "  HDI Microvia Fill : {}\r\n",
                if fd.copper_fill_microvias {
                    "Copper-Filled & Planarized (IPC-4761 Type VII)"
                } else {
                    "Standard"
                }
            ));
            out.push_str(&format!(
                "  Non-Func Pads NFP : {}\r\n",
                if fd.keep_non_functional_pads {
                    "Do NOT Delete Without Written Approval"
                } else {
                    "Fab Standard"
                }
            ));
        }
        out.push_str(&format!(
            "  Drawing Outputs   : {}_FAB_DRAWING.pdf & *_DRILL / .GDD\r\n\r\n",
            context.design_name
        ));
    }

    if !mapped_files.is_empty() {
        out.push_str("------------------------------------------------------------------------\r\n");
        out.push_str("  GERBER & DRILL FILE MAPPING\r\n");
        out.push_str("------------------------------------------------------------------------\r\n");
        for (fname, role) in mapped_files {
            out.push_str(&format!("  {:<36}  ->  {}\r\n", fname, role));
        }
        out.push_str("\r\n");
    }

    out
}

// =============================================================================
// ZIP Packaging
// =============================================================================

fn zip_file_options() -> SimpleFileOptions {
    SimpleFileOptions::default().compression_method(CompressionMethod::Deflated)
}

pub fn create_gerber_zip_from_cam(cam_dir: &Path, zip_path: &Path) -> Result<usize, String> {
    let file = File::create(zip_path).map_err(|e| e.to_string())?;
    let mut writer = ZipWriter::new(file);
    let opts = zip_file_options();

    let mut entries: Vec<PathBuf> = fs::read_dir(cam_dir)
        .map_err(|e| e.to_string())?
        .filter_map(Result::ok)
        .map(|e| e.path())
        .filter(|p| p.is_file())
        .collect();
    entries.sort();

    let mut count = 0usize;
    for path in entries {
        let Some(name) = path.file_name().and_then(|s| s.to_str()) else {
            continue;
        };
        let bytes = fs::read(&path).map_err(|e| e.to_string())?;
        writer.start_file(name, opts).map_err(|e| e.to_string())?;
        writer.write_all(&bytes).map_err(|e| e.to_string())?;
        count += 1;
    }

    writer.finish().map_err(|e| e.to_string())?;
    Ok(count)
}

pub fn create_full_delivery_zip(dirs: &[(&str, &Path)], zip_path: &Path) -> Result<usize, String> {
    let file = File::create(zip_path).map_err(|e| e.to_string())?;
    let mut writer = ZipWriter::new(file);
    let opts = zip_file_options();
    let mut count = 0usize;

    for (prefix, dir) in dirs {
        if !dir.is_dir() {
            continue;
        }
        let mut files = Vec::new();
        collect_files_recursive(dir, &mut files);
        files.sort();
        for fpath in files {
            let rel = fpath
                .strip_prefix(dir)
                .map(|p| p.to_string_lossy().replace('\\', "/"))
                .unwrap_or_default();
            if rel.is_empty() || rel.starts_with("Raw_ART/") {
                continue;
            }
            let archive_name = format!("{prefix}/{rel}");
            let bytes = fs::read(&fpath).map_err(|e| e.to_string())?;
            writer
                .start_file(&archive_name, opts)
                .map_err(|e| e.to_string())?;
            writer.write_all(&bytes).map_err(|e| e.to_string())?;
            count += 1;
        }
    }

    writer.finish().map_err(|e| e.to_string())?;
    Ok(count)
}

pub fn append_file_to_zip(zip_path: &Path, entry_name: &str, data: &[u8]) -> Result<(), String> {
    let existing_bytes = fs::read(zip_path).map_err(|e| e.to_string())?;
    let cursor = std::io::Cursor::new(existing_bytes);
    let mut archive = ZipArchive::new(cursor).map_err(|e| e.to_string())?;

    let tmp_path = zip_path.with_extension("zip.tmp");
    {
        let out_file = File::create(&tmp_path).map_err(|e| e.to_string())?;
        let mut writer = ZipWriter::new(out_file);
        let opts = zip_file_options();

        for i in 0..archive.len() {
            let mut item = archive.by_index(i).map_err(|e| e.to_string())?;
            let name = item.name().to_string();
            if name.eq_ignore_ascii_case(entry_name) {
                continue;
            }
            let mut buf = Vec::new();
            item.read_to_end(&mut buf).map_err(|e| e.to_string())?;
            writer.start_file(&name, opts).map_err(|e| e.to_string())?;
            writer.write_all(&buf).map_err(|e| e.to_string())?;
        }

        writer
            .start_file(entry_name, opts)
            .map_err(|e| e.to_string())?;
        writer.write_all(data).map_err(|e| e.to_string())?;
        writer.finish().map_err(|e| e.to_string())?;
    }

    fs::rename(&tmp_path, zip_path).map_err(|e| e.to_string())?;
    Ok(())
}

// =============================================================================
// Post-Export Verification & Manifest Audit
// =============================================================================

#[cfg(test)]
pub fn verify_outputs(
    output_root: &Path,
    context: &QuickExportContext,
    steps: &QuickExportSteps,
) -> (Vec<QuickExportFileItem>, Vec<QuickExportDiagnostic>) {
    let mut raw_files = Vec::new();
    collect_files_recursive(output_root, &mut raw_files);
    verify_file_list(output_root, raw_files, context, steps, &HashMap::new())
}

pub fn verify_outputs_scoped_with_roles(
    output_root: &Path,
    scoped_dirs: &[&Path],
    scoped_root_files: &[PathBuf],
    context: &QuickExportContext,
    steps: &QuickExportSteps,
    renamed_roles: &HashMap<String, (String, CanonicalCamRole)>,
) -> (Vec<QuickExportFileItem>, Vec<QuickExportDiagnostic>) {
    let mut raw_files = Vec::new();
    let mut seen: HashSet<String> = HashSet::new();
    for dir in scoped_dirs {
        if dir.is_dir() {
            let mut sub = Vec::new();
            collect_files_recursive(dir, &mut sub);
            for p in sub {
                let k = p.to_string_lossy().to_ascii_lowercase();
                if seen.insert(k) {
                    raw_files.push(p);
                }
            }
        }
    }
    for f in scoped_root_files {
        if f.is_file() {
            let k = f.to_string_lossy().to_ascii_lowercase();
            if seen.insert(k) {
                raw_files.push(f.clone());
            }
        }
    }
    verify_file_list(output_root, raw_files, context, steps, renamed_roles)
}

fn verify_file_list(
    output_root: &Path,
    mut raw_files: Vec<PathBuf>,
    context: &QuickExportContext,
    steps: &QuickExportSteps,
    renamed_roles: &HashMap<String, (String, CanonicalCamRole)>,
) -> (Vec<QuickExportFileItem>, Vec<QuickExportDiagnostic>) {
    raw_files.sort();

    let mut items = Vec::new();
    let mut diags = Vec::new();

    let mut has_top_copper = false;
    let mut has_bottom_copper = false;
    let mut has_outline = false;
    let mut has_soldermask = false;
    let mut has_drill = false;
    let mut has_route = false;
    let mut cam_mtimes: Vec<(u64, String)> = Vec::new();

    for path in raw_files {
        let Some(name) = path.file_name().and_then(|s| s.to_str()).map(str::to_string) else {
            continue;
        };
        if name.starts_with("_boomflow_")
            || name.eq_ignore_ascii_case("art_param.txt")
            || name.eq_ignore_ascii_case("nc_param.txt")
            || name.eq_ignore_ascii_case("nc_tools_auto.txt")
            || name.eq_ignore_ascii_case("ncroutebits_auto.txt")
            || is_allegro_backup_file(&name)
        {
            continue;
        }
        let rel = path
            .strip_prefix(output_root)
            .map(|p| p.to_string_lossy().replace('\\', "/"))
            .unwrap_or_else(|_| name.clone());
        let meta = fs::metadata(&path).ok();
        let size_bytes = meta.as_ref().map(|m| m.len()).unwrap_or(0);
        let mtime_secs = meta
            .as_ref()
            .and_then(|m| m.modified().ok())
            .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
            .map(|d| d.as_secs());

        let low = name.to_ascii_lowercase();
        let in_raw_art = rel.to_ascii_lowercase().contains("/raw_art/");
        let mapped_role = if !in_raw_art {
            renamed_roles.get(&low)
        } else {
            None
        };
        let (category, layer_role) = if let Some((role_label, canonical)) = mapped_role {
            (canonical.category().to_string(), role_label.clone())
        } else {
            classify_output_file(&name, &rel)
        };

        let is_empty_warning = size_bytes == 0
            || (matches!(category.as_str(), "cam" | "drill") && size_bytes < 64);

        if is_empty_warning {
            diags.push(QuickExportDiagnostic {
                severity: "warning".to_string(),
                source: "verifier".to_string(),
                step_key: Some("verify".to_string()),
                message: format!("Output file '{name}' is empty or suspiciously small ({size_bytes} B)."),
                log_path: None,
            });
        }

        if !in_raw_art {
            if matches!(category.as_str(), "cam" | "drill") {
                if let Some(secs) = mtime_secs {
                    cam_mtimes.push((secs, name.clone()));
                }
            }
            if let Some((_, canonical)) = mapped_role {
                match canonical {
                    CanonicalCamRole::TopCopper => has_top_copper = true,
                    CanonicalCamRole::BottomCopper => has_bottom_copper = true,
                    CanonicalCamRole::Outline => has_outline = true,
                    CanonicalCamRole::SoldermaskTop | CanonicalCamRole::SoldermaskBottom => {
                        has_soldermask = true;
                    }
                    CanonicalCamRole::NcDrill => has_drill = true,
                    CanonicalCamRole::NcRoute => has_route = true,
                    _ => {}
                }
            }
            let first_copper = context
                .copper_layers
                .first()
                .map(|l| format!("_{}.art", l.name.to_ascii_lowercase()));
            let last_copper = context
                .copper_layers
                .last()
                .map(|l| format!("_{}.art", l.name.to_ascii_lowercase()));
            if low.ends_with(".gtl")
                || low.contains("_top.art")
                || low == "top.art"
                || first_copper
                    .as_deref()
                    .map(|suf| low.ends_with(suf))
                    .unwrap_or(false)
            {
                has_top_copper = true;
            }
            if low.ends_with(".gbl")
                || low.contains("_bottom.art")
                || low == "bottom.art"
                || last_copper
                    .as_deref()
                    .map(|suf| low.ends_with(suf))
                    .unwrap_or(false)
            {
                has_bottom_copper = true;
            }
            if low.ends_with(".gko")
                || low.ends_with(".gm1")
                || low.contains("_outline.art")
                || low == "outline.art"
            {
                has_outline = true;
            }
            if low.ends_with(".gts")
                || low.ends_with(".gbs")
                || low.contains("_sold_top.art")
                || low.contains("_sold_bottom.art")
                || low == "sold_top.art"
                || low == "sold_bottom.art"
                || low == "smt.art"
                || low == "smb.art"
            {
                has_soldermask = true;
            }
            if low.ends_with(".drl") {
                has_drill = true;
            }
            if low.ends_with(".rou") {
                has_route = true;
            }
        }

        items.push(QuickExportFileItem {
            name,
            relative_path: rel,
            full_path: path.to_string_lossy().into_owned(),
            category,
            layer_role,
            size_bytes,
            is_empty_warning,
        });
    }

    // Critical layer completeness audit when Gerber export was enabled
    if steps.gerber {
        if !has_top_copper {
            diags.push(QuickExportDiagnostic {
                severity: "warning".to_string(),
                source: "verifier".to_string(),
                step_key: Some("verify".to_string()),
                message: "Missing Top Copper Gerber layer (GTL / TOP.art).".to_string(),
                log_path: None,
            });
        }
        if context.copper_layers.len() >= 2 && !has_bottom_copper {
            diags.push(QuickExportDiagnostic {
                severity: "warning".to_string(),
                source: "verifier".to_string(),
                step_key: Some("verify".to_string()),
                message: "Missing Bottom Copper Gerber layer (GBL / BOTTOM.art).".to_string(),
                log_path: None,
            });
        }
        if !has_outline {
            diags.push(QuickExportDiagnostic {
                severity: "warning".to_string(),
                source: "verifier".to_string(),
                step_key: Some("verify".to_string()),
                message: "Missing Board Outline Gerber layer (GKO / OUTLINE.art).".to_string(),
                log_path: None,
            });
        }
        if !has_soldermask {
            diags.push(QuickExportDiagnostic {
                severity: "warning".to_string(),
                source: "verifier".to_string(),
                step_key: Some("verify".to_string()),
                message: "Missing Soldermask Gerber layer (GTS / GBS).".to_string(),
                log_path: None,
            });
        }
        let total_holes = context.drill_stats.plated_count + context.drill_stats.non_plated_count;
        let round_holes = total_holes.saturating_sub(context.drill_stats.slot_count);
        if round_holes > 0 && !has_drill {
            diags.push(QuickExportDiagnostic {
                severity: "warning".to_string(),
                source: "verifier".to_string(),
                step_key: Some("verify".to_string()),
                message: format!(
                    "Board has {round_holes} drill hole(s), but no .DRL file was found in output."
                ),
                log_path: None,
            });
        }
        if (context.drill_stats.slot_count > 0 || context.subclasses.has_nc_route_path)
            && !has_route
        {
            let msg = if context.drill_stats.slot_count > 0 {
                format!(
                    "Board has {} slot hole(s), but no .ROU NC route file was found in output.",
                    context.drill_stats.slot_count
                )
            } else {
                "Board has NC route path geometry, but no .ROU file was found in output."
                    .to_string()
            };
            diags.push(QuickExportDiagnostic {
                severity: "warning".to_string(),
                source: "verifier".to_string(),
                step_key: Some("verify".to_string()),
                message: msg,
                log_path: None,
            });
        }
        if let Some(ts_diag) = check_cam_timestamp_span(&cam_mtimes) {
            diags.push(ts_diag);
        }
    }

    (items, diags)
}

fn check_cam_timestamp_span(cam_mtimes: &[(u64, String)]) -> Option<QuickExportDiagnostic> {
    if cam_mtimes.len() < 2 {
        return None;
    }
    let (min_ts, oldest_name) = cam_mtimes.iter().min_by_key(|(ts, _)| *ts)?;
    let (max_ts, newest_name) = cam_mtimes.iter().max_by_key(|(ts, _)| *ts)?;
    let span = max_ts.saturating_sub(*min_ts);
    if span > CAM_TIMESTAMP_MAX_SPAN_SECS {
        return Some(QuickExportDiagnostic {
            severity: "warning".to_string(),
            source: "verifier".to_string(),
            step_key: Some("verify".to_string()),
            message: format!(
                "Gerber/Drill output timestamps span {span}s (> {CAM_TIMESTAMP_MAX_SPAN_SECS}s / 5 min): oldest '{oldest_name}' vs newest '{newest_name}'. Check for stale leftover files from an earlier export."
            ),
            log_path: None,
        });
    }
    None
}

fn classify_output_file(name: &str, rel_path: &str) -> (String, String) {
    let low = name.to_ascii_lowercase();
    let rel_low = rel_path.to_ascii_lowercase();

    if low.ends_with(".zip") {
        let role = if low.contains("gerber") {
            "Fab Gerber Package (ZIP)"
        } else {
            "Full Delivery Archive (ZIP)"
        };
        return ("zip".to_string(), role.to_string());
    }
    if low.ends_with(".drl") {
        return ("drill".to_string(), "NC Drill (Excellon)".to_string());
    }
    if low.ends_with(".rou") {
        let role = if low.contains("plated") {
            "NC Route / Slots (Plated)"
        } else {
            "NC Route / Milling & Slots"
        };
        return ("drill".to_string(), role.to_string());
    }
    if low.ends_with(".ipc") {
        return ("ipc".to_string(), "IPC-356 Netlist".to_string());
    }
    if low.ends_with(".pdf") {
        let role = if low.contains("fab_drawing") {
            "Fabrication Drawing Blueprint (PDF)"
        } else if low.contains("asm_top") {
            "Top Assembly PDF"
        } else if low.contains("asm_bottom") {
            "Bottom Assembly PDF"
        } else {
            "Assembly PDF"
        };
        return ("pdf".to_string(), role.to_string());
    }
    if low.ends_with(".dxf") {
        let role = if low.contains("_top.dxf") {
            "Top Mechanical DXF"
        } else if low.contains("_bottom.dxf") {
            "Bottom Mechanical DXF"
        } else {
            "Mechanical DXF"
        };
        return ("dxf".to_string(), role.to_string());
    }
    if low.contains("ibom") && low.ends_with(".html") {
        return ("ibom".to_string(), "Interactive HTML BOM".to_string());
    }
    if low.eq_ignore_ascii_case("readme_fabrication.txt") {
        return ("doc".to_string(), "Fabrication Spec README".to_string());
    }
    if rel_low.contains("_smt/") {
        let role = if low.contains("cpl_jlcpcb") {
            "SMT CPL (JLCPCB CSV)"
        } else if low.contains("bom_jlcpcb") {
            "SMT BOM (JLCPCB CSV)"
        } else if low.contains("pickandplace") {
            "Pick & Place CSV"
        } else if low.ends_with(".art") {
            "SMT Paste Gerber"
        } else if low.ends_with(".html") {
            "Allegro Condensed BOM (HTML)"
        } else if low.ends_with(".csv") {
            "Allegro Raw BOM (CSV)"
        } else {
            "Allegro Placement Text"
        };
        return ("smt".to_string(), role.to_string());
    }
    if rel_low.contains("_asm/") {
        let role = if low.starts_with("adt") {
            "Top Assembly Gerber (ADT)"
        } else if low.starts_with("adb") {
            "Bottom Assembly Gerber (ADB)"
        } else {
            "Assembly Output"
        };
        return ("asm".to_string(), role.to_string());
    }

    // Standard Protel / Gerber extensions
    if let Some(ext) = Path::new(name).extension().and_then(|s| s.to_str()) {
        let ext_up = ext.to_ascii_uppercase();
        let role = match ext_up.as_str() {
            "GTL" => Some("Top Copper (GTL)"),
            "GBL" => Some("Bottom Copper (GBL)"),
            "GKO" | "GM1" => Some("Board Outline (GKO)"),
            "GTO" => Some("Top Silkscreen (GTO)"),
            "GBO" => Some("Bottom Silkscreen (GBO)"),
            "GTS" => Some("Top Soldermask (GTS)"),
            "GBS" => Some("Bottom Soldermask (GBS)"),
            "GTP" => Some("Top Paste / Stencil (GTP)"),
            "GBP" => Some("Bottom Paste / Stencil (GBP)"),
            "GDD" => Some("Drill Drawing (GDD)"),
            "ART" | "GBR" | "GER" | "PHO" => Some("Gerber Artwork"),
            _ if ext_up.starts_with('G')
                && ext_up.ends_with('L')
                && ext_up.len() >= 3
                && ext_up[1..ext_up.len() - 1].chars().all(|c| c.is_ascii_digit()) =>
            {
                return ("cam".to_string(), format!("Inner Copper ({ext_up})"));
            }
            _ => None,
        };
        if let Some(r) = role {
            return ("cam".to_string(), r.to_string());
        }
    }

    ("other".to_string(), classify_generic_role(name))
}

fn classify_generic_role(name: &str) -> String {
    Path::new(name)
        .extension()
        .and_then(|s| s.to_str())
        .map(|e| format!("{} File", e.to_ascii_uppercase()))
        .unwrap_or_else(|| "Output File".to_string())
}

// =============================================================================
// General Helpers (No extra datetime crate required)
// =============================================================================

fn collect_files_recursive(dir: &Path, out: &mut Vec<PathBuf>) {
    let Ok(entries) = fs::read_dir(dir) else {
        return;
    };
    for entry in entries.filter_map(Result::ok) {
        let path = entry.path();
        if path.is_dir() {
            collect_files_recursive(&path, out);
        } else if path.is_file() {
            out.push(path);
        }
    }
}

fn is_allegro_backup_file(name: &str) -> bool {
    if let Some((_, tail)) = name.rsplit_once(',') {
        !tail.is_empty() && tail.chars().all(|c| c.is_ascii_digit())
    } else {
        false
    }
}

fn to_forward_slash(path: &Path) -> String {
    path.to_string_lossy().replace('\\', "/")
}

fn sanitize_tag(raw: &str) -> String {
    raw.trim()
        .chars()
        .map(|c| {
            if c.is_ascii_alphanumeric() || c == '-' || c == '_' || c == '.' {
                c
            } else {
                '_'
            }
        })
        .collect::<String>()
        .trim_matches('_')
        .to_string()
}

fn sanitize_filename(raw: &str, fallback: &str) -> String {
    let cleaned: String = raw
        .trim()
        .chars()
        .filter(|c| !matches!(c, '\\' | '/' | ':' | '*' | '?' | '"' | '<' | '>' | '|'))
        .collect();
    if cleaned.is_empty() {
        fallback.to_string()
    } else {
        cleaned
    }
}

fn utc_ymdhms() -> (i32, u32, u32, u32, u32, u32) {
    let secs = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_secs() as i64;
    let days = secs.div_euclid(86_400);
    let rem = secs.rem_euclid(86_400) as u32;
    let hour = rem / 3600;
    let min = (rem % 3600) / 60;
    let sec = rem % 60;

    // Howard Hinnant's civil_from_days algorithm (exact proleptic Gregorian)
    let z = days + 719_468;
    let era = if z >= 0 { z } else { z - 146_096 } / 146_097;
    let doe = (z - era * 146_097) as u32;
    let yoe = (doe - doe / 1460 + doe / 36_524 - doe / 146_096) / 365;
    let y = (yoe as i64) + era * 400;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let d = doy - (153 * mp + 2) / 5 + 1;
    let m = if mp < 10 { mp + 3 } else { mp - 9 };
    let year = (y + if m <= 2 { 1 } else { 0 }) as i32;
    (year, m, d, hour, min, sec)
}

fn format_utc_timestamp_compact() -> String {
    let (y, m, d, h, min, s) = utc_ymdhms();
    format!("{y:04}{m:02}{d:02}_{h:02}{min:02}{s:02}")
}

fn format_utc_timestamp_pretty() -> String {
    let (y, m, d, h, min, s) = utc_ymdhms();
    format!("{y:04}-{m:02}-{d:02} {h:02}:{min:02}:{s:02}")
}

// =============================================================================
// Unit Tests
// =============================================================================

#[cfg(test)]
mod tests {
    use super::*;

    fn sample_4layer_copper() -> Vec<QuickExportCopperLayer> {
        vec![
            QuickExportCopperLayer {
                index: 1,
                name: "TOP".into(),
                is_negative: false,
                subclass_type: "CONDUCTOR".into(),
            },
            QuickExportCopperLayer {
                index: 2,
                name: "GND02".into(),
                is_negative: true,
                subclass_type: "PLANE".into(),
            },
            QuickExportCopperLayer {
                index: 3,
                name: "PWR03".into(),
                is_negative: true,
                subclass_type: "PLANE".into(),
            },
            QuickExportCopperLayer {
                index: 4,
                name: "BOTTOM".into(),
                is_negative: false,
                subclass_type: "CONDUCTOR".into(),
            },
        ]
    }

    #[test]
    fn test_gerber_mapping_4layer_jlcpcb_and_raw() {
        let layers = sample_4layer_copper();
        assert_eq!(
            map_gerber_filename("01_TOP.art", "Main", "jlcpcb", &layers).0,
            "Main.GTL"
        );
        assert_eq!(
            map_gerber_filename("02_GND02.art", "Main", "jlcpcb", &layers).0,
            "Main.G2L"
        );
        assert_eq!(
            map_gerber_filename("03_PWR03.art", "Main", "hqpcb", &layers).0,
            "Main.G3L"
        );
        assert_eq!(
            map_gerber_filename("04_BOTTOM.art", "Main", "protel", &layers).0,
            "Main.GBL"
        );
        assert_eq!(
            map_gerber_filename("05_OUTLINE.art", "Main", "jlcpcb", &layers).0,
            "Main.GKO"
        );
        assert_eq!(
            map_gerber_filename("07_SILK_TOP.art", "Main", "jlcpcb", &layers).0,
            "Main.GTO"
        );
        assert_eq!(
            map_gerber_filename("09_SOLD_TOP.art", "Main", "jlcpcb", &layers).0,
            "Main.GTS"
        );
        assert_eq!(
            map_gerber_filename("11_PAST_TOP.art", "Main", "jlcpcb", &layers).0,
            "Main.GTP"
        );
        assert_eq!(
            map_gerber_filename("Main.drl", "Main", "jlcpcb", &layers).0,
            "Main.DRL"
        );
        assert_eq!(
            map_gerber_filename("01_TOP.art", "Main", "allegro_raw", &layers).0,
            "01_TOP.art"
        );
    }

    #[test]
    fn test_allegro_log_parser() {
        let log = r#"
------------------------------------------------------------
  Photoplot Summary
  ABORT-ON-ERROR NO
  0 warnings, 0 errors
  WARNING: Zero-width line found on SILK_TOP at (10, 20)
  ERROR: Aperture missing for padstack SMD_0402
  WARNING: Zero-width line found on SILK_TOP at (10, 20)
  E- Cannot write film output
"#;
        let diags = parse_allegro_log_text("photoplot.log", log, Some("LogFile/photoplot.log".into()));
        assert_eq!(diags.len(), 3);
        assert_eq!(diags[0].severity, "warning");
        assert_eq!(diags[1].severity, "error");
        assert_eq!(diags[2].severity, "error");
    }

    #[test]
    fn test_smt_csv_generation_and_natural_sort() {
        let comps = vec![
            RawComponentRecord {
                refdes: "R10".into(),
                value: "10k,1%".into(),
                footprint: "R0603".into(),
                side: "TOP".into(),
                x_mm: 10.0,
                y_mm: 20.0,
                body_center_x_mm: 10.5,
                body_center_y_mm: 20.25,
                rotation: -90.0,
                is_through: false,
                dnp: false,
                mpn: "RC0603FR-0710KL".into(),
                manufacturer: "YAGEO".into(),
                lcsc_part: "C25804".into(),
            },
            RawComponentRecord {
                refdes: "R2".into(),
                value: "10k,1%".into(),
                footprint: "R0603".into(),
                side: "BOTTOM".into(),
                x_mm: 5.0,
                y_mm: 8.0,
                body_center_x_mm: 5.0,
                body_center_y_mm: 8.0,
                rotation: 180.0,
                is_through: false,
                dnp: false,
                mpn: "RC0603FR-0710KL".into(),
                manufacturer: "YAGEO".into(),
                lcsc_part: "C25804".into(),
            },
            RawComponentRecord {
                refdes: "R99".into(),
                value: "DNP".into(),
                footprint: "R0603".into(),
                side: "TOP".into(),
                x_mm: 1.0,
                y_mm: 1.0,
                body_center_x_mm: 1.0,
                body_center_y_mm: 1.0,
                rotation: 0.0,
                is_through: false,
                dnp: true,
                mpn: "".into(),
                manufacturer: "".into(),
                lcsc_part: "".into(),
            },
        ];

        let (cpl, bom, pnp, cnt, groups) = build_smt_csv_contents(&comps, true, "mm");
        assert_eq!(cnt, 2);
        assert_eq!(groups, 1);
        assert!(cpl.starts_with("Designator,Mid X,Mid Y,Layer,Rotation\r\n"));
        assert!(cpl.contains("R2,5.000,8.000,Bottom,180\r\n"));
        assert!(cpl.contains("R10,10.500,20.250,Top,270\r\n"));
        assert!(!cpl.contains("mm"));
        assert!(!cpl.contains("R99"));
        assert!(pnp.contains("Mid X (mm),Mid Y (mm)"));
        assert!(bom.contains("\"10k,1%\",\"R2, R10\",R0603,2,RC0603FR-0710KL,YAGEO,C25804"));

        // Even when user selects "mil" for PickAndPlace, JLCPCB CPL stays pure numeric mm.
        let (cpl_mil, _bom2, pnp_mil, _, _) = build_smt_csv_contents(&comps, true, "mil");
        assert!(cpl_mil.contains("R10,10.500,20.250,Top,270\r\n"));
        assert!(!cpl_mil.contains("mil"));
        assert!(pnp_mil.contains("Mid X (mil),Mid Y (mil)"));

        assert_eq!(normalize_smt_format("native"), "native");
        assert_eq!(normalize_smt_format("JLCPCB"), "jlcpcb");
        assert_eq!(normalize_smt_format("both"), "both");
        assert_eq!(normalize_smt_format("unknown"), "jlcpcb");

        // Verify generate_smt_csv_files writes _CPL_JLCPCB.csv without UTF-8 BOM.
        let tmp = std::env::temp_dir().join(format!("bf_cpl_test_{}", uuid::Uuid::new_v4().simple()));
        fs::create_dir_all(&tmp).unwrap();
        let json_path = tmp.join("_boomflow_components.json");
        fs::write(
            &json_path,
            r#"[{"refdes":"R1","value":"10k","footprint":"R0402","side":"TOP","xMm":-0.0001,"yMm":12.345,"bodyCenterXMm":-0.0001,"bodyCenterYMm":12.345,"rotation":0,"isThrough":false,"dnp":false,"mpn":"","manufacturer":"","lcscPart":""}]"#,
        )
        .unwrap();
        generate_smt_csv_files(&json_path, &tmp, "Demo", true, "mil").unwrap();
        let cpl_bytes = fs::read(tmp.join("Demo_CPL_JLCPCB.csv")).unwrap();
        assert!(!cpl_bytes.starts_with(&[0xEF, 0xBB, 0xBF]), "JLCPCB CPL must not have UTF-8 BOM");
        let cpl_text = String::from_utf8(cpl_bytes).unwrap();
        assert!(cpl_text.starts_with("Designator,Mid X,Mid Y,Layer,Rotation\r\n"));
        assert!(cpl_text.contains("R1,0.000,12.345,Top,0\r\n"));
        let _ = fs::remove_dir_all(&tmp);
    }

    #[test]
    fn test_zip_pack_append_and_verifier() {
        let tmp = std::env::temp_dir().join(format!("bf_qe_test_{}", uuid::Uuid::new_v4().simple()));
        let cam = tmp.join("Board_CAM");
        fs::create_dir_all(&cam).unwrap();
        fs::write(cam.join("Board.GTL"), vec![b'X'; 200]).unwrap();
        fs::write(cam.join("Board.GBL"), vec![b'Y'; 200]).unwrap();
        fs::write(cam.join("Board.GKO"), vec![b'Z'; 200]).unwrap();
        fs::write(cam.join("Board.GTS"), vec![b'S'; 200]).unwrap();
        fs::write(cam.join("Board.DRL"), Vec::<u8>::new()).unwrap(); // 0-byte empty file!

        let zip_path = tmp.join("Board_Gerber_JLCPCB.zip");
        let n = create_gerber_zip_from_cam(&cam, &zip_path).unwrap();
        assert_eq!(n, 5);

        append_file_to_zip(&zip_path, "ASM/Board_iBOM.html", b"<html>ok</html>").unwrap();
        let f = File::open(&zip_path).unwrap();
        let arc = ZipArchive::new(f).unwrap();
        assert_eq!(arc.len(), 6);

        let ctx = QuickExportContext {
            design_name: "Board".into(),
            copper_layers: sample_4layer_copper(),
            drill_stats: QuickExportDrillStats {
                plated_count: 10,
                ..Default::default()
            },
            ..Default::default()
        };
        let steps = QuickExportSteps {
            gerber: true,
            ..Default::default()
        };
        let (items, diags) = verify_outputs(&tmp, &ctx, &steps);
        assert!(items.iter().any(|i| i.name == "Board.DRL" && i.is_empty_warning));
        assert!(diags.iter().any(|d| d.source == "verifier" && d.message.contains("Board.DRL")));

        let _ = fs::remove_dir_all(&tmp);
    }

    #[test]
    fn test_readme_contains_stackup_and_mapping() {
        let ctx = QuickExportContext {
            allegro_version: "17.4".into(),
            design_name: "DemoPCB".into(),
            board_width_mm: 80.0,
            board_height_mm: 50.0,
            board_thickness_mm: 1.6,
            copper_layers: sample_4layer_copper(),
            drill_stats: QuickExportDrillStats {
                plated_count: 55,
                non_plated_count: 4,
                unique_hole_sizes: 2,
                hole_groups: vec![QuickExportHoleGroup {
                    diameter_mm: 0.3,
                    plated: true,
                    hole_type: "CIRCLE".into(),
                    count: 55,
                }],
                ..Default::default()
            },
            ..Default::default()
        };
        let payload = QuickExportRunPayload {
            run_id: None,
            outline_class: "DESIGN_OUTLINE".into(),
            line_width: 6.0,
            steps: QuickExportSteps::default(),
            output_dir: None,
            revision: Some("V2.1".into()),
            use_timestamp_folder: false,
            backup_before_export: true,
            update_shapes_before_export: false,
            run_db_doctor: false,
            film_mode: "rebuild".into(),
            gerber_format: "mm_4_4".into(),
            gerber_format_options: QuickExportGerberFormatOptions::default(),
            include_ref_des_in_silk: true,
            include_via_soldermask: true,
            assembly_source: "assembly".into(),
            include_outline_in_all_films: true,
            include_board_paste: true,
            vector_based_pad: false,
            separate_pth_npth: false,
            disabled_films: vec![],
            film_layer_overrides: vec![],
            pdf_mode: "both".into(),
            pdf_options: QuickExportPdfOptions::default(),
            dxf_include_cutout: true,
            dxf_include_place_bound: false,
            dxf_options: QuickExportDxfOptions::default(),
            smt_format: "jlcpcb".into(),
            smt_exclude_dnp: true,
            smt_unit: "mm".into(),
            fab_preset: "jlcpcb".into(),
            naming_options: QuickExportNamingOptions::default(),
            keep_raw_art_files: false,
            create_gerber_zip: true,
            create_full_archive_zip: false,
            generate_readme: true,
            fab_drawing: QuickExportFabDrawingOptions::default(),
        };
        let mapping = vec![
            ("DemoPCB.GTL".to_string(), "Top Copper (GTL)".to_string()),
            ("DemoPCB.GKO".to_string(), "Board Outline (GKO)".to_string()),
        ];
        let txt = build_fabrication_readme(&ctx, &payload, "MILLIMETERS", 4, 4, &mapping);
        assert!(txt.contains("DemoPCB"));
        assert!(txt.contains("V2.1"));
        assert!(txt.contains("GND02"));
        assert!(txt.contains("DemoPCB.GTL"));
        assert!(txt.contains("0.30"));
    }

    #[test]
    fn test_pcb_env_guard_overrides_and_restores() {
        let tmp = std::env::temp_dir().join(format!("bf_env_guard_{}", uuid::Uuid::new_v4().simple()));
        fs::create_dir_all(&tmp).unwrap();
        let env_file = tmp.join("env");
        let original = "source $telenv\r\nset ads_sdart = Output/OLD_STALE_SMT\r\nset ads_sdlog = LogFile\r\n";
        fs::write(&env_file, original).unwrap();

        {
            let mut guard = PcbEnvAdsSdartGuard::new(&env_file.to_string_lossy());
            guard.set_ads_sdart(Path::new("D:\\Proj\\Output\\Board_CAM"));
            let mid = fs::read_to_string(&env_file).unwrap();
            assert!(mid.contains("set ads_sdart = D:/Proj/Output/Board_CAM"));
            assert!(!mid.contains("OLD_STALE_SMT"));
            assert!(mid.contains("set ads_sdlog = LogFile"));
        }

        // After Drop, exact original content must be restored
        let restored = fs::read_to_string(&env_file).unwrap();
        assert_eq!(restored, original);
        assert!(is_allegro_backup_file("01_TOP.art,1"));
        assert!(!is_allegro_backup_file("01_TOP.art"));

        let _ = fs::remove_dir_all(&tmp);
    }

    #[test]
    fn test_case_only_rename_preserves_drl_file() {
        let tmp = std::env::temp_dir().join(format!("bf_drl_case_{}", uuid::Uuid::new_v4().simple()));
        fs::create_dir_all(&tmp).unwrap();
        let drl = tmp.join("Board-1-6.drl");
        fs::write(&drl, b"M48\nMETRIC\nT01C0.300\n%\nM30\n").unwrap();

        let layers = sample_4layer_copper();
        let mapped = apply_fab_gerber_renaming(&tmp, "Board", "jlcpcb", &layers, false).unwrap();
        assert_eq!(mapped.len(), 1);
        assert_eq!(mapped[0].0, "Board-1-6.DRL");

        // The renamed .DRL file MUST still exist with its exact contents!
        let renamed = tmp.join("Board-1-6.DRL");
        assert!(renamed.is_file());
        assert_eq!(fs::read(&renamed).unwrap(), b"M48\nMETRIC\nT01C0.300\n%\nM30\n");

        let _ = fs::remove_dir_all(&tmp);
    }

    #[test]
    fn test_ipc_and_ncdrill_log_parser_polish() {
        let ipc_log = r#"
Warning: String VIA_0MM5_0MM5_NO_SOLDER exceeds record length on line 42 at column 0
Warning: String S_R120T180M120_180P120_180 exceeds record length on line 43 at column 0
Warning: String S_R60T155M60_155P60_155 exceeds record length on line 44 at column 0
Warning: String SMD_ROUNDRECTANGLE_140_170_NOPAST exceeds record length on line 53 at column 0
Warning: String BTB9901 exceeds record length on line 975 at column 20
Warning: String BTB9901 exceeds record length on line 977 at column 20
Warning: String BTB9900 exceeds record length on line 1006 at column 20
------------------------------------------
SUMMARY:
  Errors:       0
  Warnings:     7
"#;
        let ipc_diags = parse_allegro_log_text("ipc356_out.log", ipc_log, None);
        assert_eq!(ipc_diags.len(), 1);
        assert_eq!(ipc_diags[0].severity, "warning");
        assert!(ipc_diags[0].message.contains("7 occurrence(s)"));
        assert!(ipc_diags[0].message.contains("RefDes >6 chars: BTB9901, BTB9900"));
        assert!(ipc_diags[0].message.contains("4 long pad/net name(s): VIA_0MM5_0MM5_NO_SOLDER"));
        assert!(ipc_diags[0].message.contains("(+1 more)"));

        let drill_log = r#"
 WARNING(SPMHMF-358): Design precision is the same as that of the drill output file data.
 WARNING(SPMHMF-359): Data rounding errors may still be possible.
 WARNING(SPMHMF-368): Cannot find NC Drill tool file 'nc_tools.txt'
 WARNING(SPMHMF-369): ... will auto-generate tool file 'nc_tools_auto.txt'.
"#;
        let drill_diags = parse_allegro_log_text("ncdrill.log", drill_log, None);
        assert_eq!(drill_diags.len(), 4);
        assert!(drill_diags.iter().all(|d| d.severity == "info"));
    }

    #[test]
    fn test_resolve_gerber_format_auto_and_explicit() {
        assert_eq!(resolve_gerber_format("auto", "mils"), ("INCHES", 2, 5));
        assert_eq!(resolve_gerber_format("auto", "Inches"), ("INCHES", 2, 5));
        assert_eq!(resolve_gerber_format("auto", "millimeters"), ("MILLIMETERS", 4, 4));
        assert_eq!(resolve_gerber_format("auto", "mm"), ("MILLIMETERS", 4, 4));
        assert_eq!(resolve_gerber_format("mm_4_4", "mils"), ("MILLIMETERS", 4, 4));
        assert_eq!(resolve_gerber_format("inch_2_5", "mm"), ("INCHES", 2, 5));
        assert_eq!(resolve_gerber_format("legacy_5_5", "mils"), ("INCHES", 5, 5));
        assert_eq!(resolve_gerber_format("legacy_5_5", "mm"), ("MILLIMETERS", 5, 5));
    }

    #[test]
    fn test_fab_drawing_options_defaults_and_hdi_readme() {
        let opts = QuickExportFabDrawingOptions::default();
        assert!(!opts.enabled);
        assert!(opts.include_cross_section_chart);
        assert!(opts.include_stackup_table);
        assert!(opts.arrange_hdi_drill_legends);
        assert!(opts.include_fab_notes);
        assert!(opts.include_dimensions);
        assert!(opts.include_title_block);
        assert!(opts.include_film_block);
        assert!(opts.include_tooling_corners);
        assert!(opts.any_module_enabled());

        let ctx = QuickExportContext {
            design_name: "HdiBoard".into(),
            copper_layers: sample_4layer_copper(),
            drill_stats: QuickExportDrillStats {
                plated_count: 500,
                blind_buried_via_count: 450,
                stacked_via_combo_count: 4,
                drill_spans: vec![
                    QuickExportDrillSpan {
                        start_layer: "TOP".into(),
                        end_layer: "L2".into(),
                        start_index: 1,
                        end_index: 2,
                        count: 450,
                        is_through: false,
                        is_laser: true,
                    },
                ],
                ..Default::default()
            },
            ..Default::default()
        };
        let payload = QuickExportRunPayload {
            run_id: None,
            outline_class: "OUTLINE".into(),
            line_width: 6.0,
            steps: QuickExportSteps::default(),
            output_dir: None,
            revision: Some("A05".into()),
            use_timestamp_folder: false,
            backup_before_export: false,
            update_shapes_before_export: false,
            run_db_doctor: false,
            film_mode: "rebuild".into(),
            gerber_format: "auto".into(),
            gerber_format_options: QuickExportGerberFormatOptions::default(),
            include_ref_des_in_silk: true,
            include_via_soldermask: true,
            assembly_source: "assembly".into(),
            include_outline_in_all_films: true,
            include_board_paste: true,
            vector_based_pad: false,
            separate_pth_npth: false,
            disabled_films: vec![],
            film_layer_overrides: vec![],
            pdf_mode: "both".into(),
            pdf_options: QuickExportPdfOptions::default(),
            dxf_include_cutout: true,
            dxf_include_place_bound: false,
            dxf_options: QuickExportDxfOptions::default(),
            smt_format: "jlcpcb".into(),
            smt_exclude_dnp: true,
            smt_unit: "mm".into(),
            fab_preset: "jlcpcb".into(),
            naming_options: QuickExportNamingOptions::default(),
            keep_raw_art_files: false,
            create_gerber_zip: true,
            create_full_archive_zip: false,
            generate_readme: true,
            fab_drawing: opts,
        };
        let txt = build_fabrication_readme(&ctx, &payload, "MILLIMETERS", 4, 4, &[]);
        assert!(txt.contains("Drill Spans (HDI / Layer Pairs)"));
        assert!(txt.contains("TOP -> L2"));
        assert!(txt.contains("LASER"));
        assert!(txt.contains("Stacked Microvia Combinations Detected: 4"));
        assert!(txt.contains("Silkscreen RefDes : Included (REF DES/SILKSCREEN_TOP & BOTTOM)"));

        let mut payload_no_refdes = payload;
        payload_no_refdes.include_ref_des_in_silk = false;
        let txt_no_refdes =
            build_fabrication_readme(&ctx, &payload_no_refdes, "MILLIMETERS", 4, 4, &[]);
        assert!(
            txt_no_refdes.contains("Silkscreen RefDes : Excluded (Package & Board Silkscreen Only)")
        );
    }

    #[test]
    fn test_fab_drawing_gating_respects_unchecked_flag() {
        let disabled_opts = QuickExportFabDrawingOptions::default();
        assert!(!disabled_opts.enabled);
        assert!(disabled_opts.any_module_enabled());
        assert_eq!(resolve_fab_drawing_plan(&disabled_opts), (false, false));

        let mut enabled_opts = disabled_opts.clone();
        enabled_opts.enabled = true;
        assert_eq!(resolve_fab_drawing_plan(&enabled_opts), (true, true));

        let enabled_no_modules = QuickExportFabDrawingOptions {
            enabled: true,
            include_cross_section_chart: false,
            include_stackup_table: false,
            arrange_hdi_drill_legends: false,
            include_fab_notes: false,
            include_dimensions: false,
            include_title_block: false,
            include_sheet_frame: false,
            include_film_block: false,
            include_tooling_corners: false,
            ..Default::default()
        };
        assert_eq!(resolve_fab_drawing_plan(&enabled_no_modules), (false, false));

        // Even when context reports has_fab_drawing = true, README must not claim
        // FAB_DRAWING outputs when payload.fab_drawing.enabled is false.
        let mut ctx = QuickExportContext {
            design_name: "Demo".into(),
            copper_layers: sample_4layer_copper(),
            ..Default::default()
        };
        ctx.subclasses.has_fab_drawing = true;
        let payload = QuickExportRunPayload {
            run_id: None,
            outline_class: "OUTLINE".into(),
            line_width: 6.0,
            steps: QuickExportSteps::default(),
            output_dir: None,
            revision: None,
            use_timestamp_folder: false,
            backup_before_export: false,
            update_shapes_before_export: false,
            run_db_doctor: false,
            film_mode: "rebuild".into(),
            gerber_format: "auto".into(),
            gerber_format_options: QuickExportGerberFormatOptions::default(),
            include_ref_des_in_silk: true,
            include_via_soldermask: true,
            assembly_source: "assembly".into(),
            include_outline_in_all_films: true,
            include_board_paste: true,
            vector_based_pad: false,
            separate_pth_npth: false,
            disabled_films: vec![],
            film_layer_overrides: vec![],
            pdf_mode: "both".into(),
            pdf_options: QuickExportPdfOptions::default(),
            dxf_include_cutout: true,
            dxf_include_place_bound: false,
            dxf_options: QuickExportDxfOptions::default(),
            smt_format: "jlcpcb".into(),
            smt_exclude_dnp: true,
            smt_unit: "mm".into(),
            fab_preset: "allegro_raw".into(),
            naming_options: QuickExportNamingOptions::default(),
            keep_raw_art_files: false,
            create_gerber_zip: false,
            create_full_archive_zip: false,
            generate_readme: true,
            fab_drawing: disabled_opts,
        };
        let readme = build_fabrication_readme(&ctx, &payload, "MILLIMETERS", 5, 5, &[]);
        assert!(!readme.contains("FABRICATION DRAWING & PROCESS SPECIFICATIONS"));
        assert!(!readme.contains("_FAB_DRAWING.pdf"));
    }

    #[test]
    fn test_ncroute_slots_verifier_and_log_parser() {
        let layers = sample_4layer_copper();
        assert_eq!(
            map_gerber_filename("Board_1-2.rou", "Board", "jlcpcb", &layers),
            ("Board_1-2.ROU".to_string(), "NC Route / Milling & Slots".to_string())
        );
        assert_eq!(
            map_gerber_filename("Board_1-2_plated.rou", "Board", "allegro_raw", &layers),
            ("Board_1-2_plated.rou".to_string(), "NC Route / Slots (Plated)".to_string())
        );

        let route_log = r#"
 WARNING(SPMHMF-326): Cannot find NC Route bit tool file 'ncroutebits.txt'
 WARNING(SPMHMF-327): ... will auto-generate bit tool file 'ncroutebits_auto.txt'.
 WARNING(SPMHMF-296): No route path data was found for processing.
"#;
        let diags = parse_allegro_log_text("ncroute.log", route_log, None);
        assert_eq!(diags.len(), 3);
        assert!(diags.iter().all(|d| d.severity == "info"));

        let tmp = std::env::temp_dir().join(format!("bf_rou_test_{}", uuid::Uuid::new_v4().simple()));
        let cam = tmp.join("Board_CAM");
        fs::create_dir_all(&cam).unwrap();
        fs::write(cam.join("Board.GTL"), vec![b'X'; 200]).unwrap();
        fs::write(cam.join("Board.GBL"), vec![b'Y'; 200]).unwrap();
        fs::write(cam.join("Board.GKO"), vec![b'Z'; 200]).unwrap();
        fs::write(cam.join("Board.GTS"), vec![b'S'; 200]).unwrap();
        fs::write(cam.join("Board.DRL"), vec![b'D'; 200]).unwrap();
        fs::write(cam.join("ncroutebits_auto.txt"), b"0.8000 T01\n").unwrap();

        let ctx = QuickExportContext {
            design_name: "Board".into(),
            copper_layers: sample_4layer_copper(),
            drill_stats: QuickExportDrillStats {
                plated_count: 20,
                slot_count: 4,
                ..Default::default()
            },
            ..Default::default()
        };
        let steps = QuickExportSteps {
            gerber: true,
            ..Default::default()
        };

        // Missing .ROU when board has 4 slot holes must warn, and ncroutebits_auto.txt must be ignored.
        let (items_missing, diags_missing) = verify_outputs(&tmp, &ctx, &steps);
        assert!(!items_missing.iter().any(|i| i.name == "ncroutebits_auto.txt"));
        assert!(diags_missing
            .iter()
            .any(|d| d.source == "verifier" && d.message.contains("4 slot hole(s)")));

        // Once .ROU exists, the slot warning clears cleanly.
        fs::write(cam.join("Board_1-4.ROU"), vec![b'R'; 200]).unwrap();
        let (items_ok, diags_ok) = verify_outputs(&tmp, &ctx, &steps);
        assert!(items_ok.iter().any(|i| i.name == "Board_1-4.ROU" && i.category == "drill"));
        assert!(!diags_ok
            .iter()
            .any(|d| d.source == "verifier" && d.message.contains(".ROU")));

        let _ = fs::remove_dir_all(&tmp);
    }

    #[test]
    fn test_diagnostic_step_tagging_and_status_precedence() {
        let mut diags = parse_allegro_log_text(
            "photoplot.log",
            "WARNING: Zero-width line\nERROR: Artwork aborted\n",
            Some("C:/out/photoplot.log".to_string()),
        );
        assert!(diags.iter().all(|d| d.step_key.is_none()));
        tag_step_diagnostics("asm", &mut diags);
        assert!(diags.iter().all(|d| d.step_key.as_deref() == Some("asm")));
        let serialized = serde_json::to_value(&diags[0]).unwrap();
        assert_eq!(serialized.get("stepKey").and_then(Value::as_str), Some("asm"));

        assert_eq!(step_status_from_counts(0, 0), "done");
        assert_eq!(step_status_from_counts(3, 0), "warning");
        assert_eq!(step_status_from_counts(1, 4), "error");
        assert_eq!(step_status_from_counts(0, 1), "error");
    }

    #[test]
    fn test_cam_timestamp_consistency_guard() {
        let ok_batch = vec![
            (1_700_000_000, "Board.GTL".to_string()),
            (1_700_000_045, "Board.GBL".to_string()),
            (1_700_000_299, "Board.DRL".to_string()),
        ];
        assert!(check_cam_timestamp_span(&ok_batch).is_none());

        let stale_batch = vec![
            (1_700_000_000, "Board.GTL".to_string()),
            (1_700_000_420, "Board.DRL".to_string()),
        ];
        let diag = check_cam_timestamp_span(&stale_batch).expect("stale timestamp warning");
        assert_eq!(diag.severity, "warning");
        assert_eq!(diag.source, "verifier");
        assert_eq!(diag.step_key.as_deref(), Some("verify"));
        assert!(diag.message.contains("420s"));
        assert!(diag.message.contains("Board.GTL"));
        assert!(diag.message.contains("Board.DRL"));
    }

    #[test]
    fn test_custom_gerber_formats_and_independent_drill_format() {
        let mut opts = QuickExportGerberFormatOptions::default();
        assert_eq!(
            resolve_gerber_format_with_options("mm_3_5", "mils", &opts),
            ("MILLIMETERS", 3, 5)
        );
        assert_eq!(
            resolve_gerber_format_with_options("mm_4_5", "mm", &opts),
            ("MILLIMETERS", 4, 5)
        );
        assert_eq!(
            resolve_gerber_format_with_options("inch_2_4", "mm", &opts),
            ("INCHES", 2, 4)
        );

        opts.custom_units = "INCHES".into();
        opts.custom_int_places = 3;
        opts.custom_dec_places = 5;
        assert_eq!(
            resolve_gerber_format_with_options("custom", "mm", &opts),
            ("INCHES", 3, 5)
        );

        assert_eq!(
            resolve_drill_format("MILLIMETERS", 4, 4, &opts),
            ("MILLIMETERS", 4, 4)
        );
        opts.drill_follow_gerber_format = false;
        opts.drill_units = "INCHES".into();
        opts.drill_int_places = 2;
        opts.drill_dec_places = 5;
        assert_eq!(
            resolve_drill_format("MILLIMETERS", 4, 4, &opts),
            ("INCHES", 2, 5)
        );
    }

    #[test]
    fn test_naming_presets_and_custom_templates_with_verifier() {
        let layers = vec![
            QuickExportCopperLayer {
                index: 1,
                name: "TOP".into(),
                is_negative: false,
                subclass_type: "CONDUCTOR".into(),
            },
            QuickExportCopperLayer {
                index: 2,
                name: "GND02".into(),
                is_negative: true,
                subclass_type: "PLANE".into(),
            },
            QuickExportCopperLayer {
                index: 3,
                name: "SIG03".into(),
                is_negative: false,
                subclass_type: "CONDUCTOR".into(),
            },
            QuickExportCopperLayer {
                index: 4,
                name: "PWR04".into(),
                is_negative: true,
                subclass_type: "PLANE".into(),
            },
            QuickExportCopperLayer {
                index: 5,
                name: "BOTTOM".into(),
                is_negative: false,
                subclass_type: "CONDUCTOR".into(),
            },
        ];

        // Allegro Clean & Allegro Short .art presets
        assert_eq!(
            map_gerber_filename("01_TOP.art", "Main", "allegro_clean", &layers).0,
            "TOP.art"
        );
        assert_eq!(
            map_gerber_filename("02_GND02.art", "Main", "allegro_clean", &layers).0,
            "GND02.art"
        );
        assert_eq!(
            map_gerber_filename("08_SILK_TOP.art", "Main", "allegro_clean", &layers).0,
            "SILK_TOP.art"
        );
        assert_eq!(
            map_gerber_filename("08_SILK_TOP.art", "Main", "allegro_short", &layers).0,
            "SST.art"
        );
        assert_eq!(
            map_gerber_filename("10_SOLD_TOP.art", "Main", "allegro_short", &layers).0,
            "SMT.art"
        );
        assert_eq!(
            map_gerber_filename("12_PAST_TOP.art", "Main", "allegro_short", &layers).0,
            "PMT.art"
        );

        // Custom company .art naming + prefix override + revision + verifier role tracking
        let custom_opts = QuickExportNamingOptions {
            board_prefix_override: "BOARD_MB".into(),
            append_revision_to_files: true,
            gerber_zip_template: "{board}_{rev}_CAM_PKG.zip".into(),
            top_copper: "{board}_L{index}_{layer}.art".into(),
            inner_signal: "{board}_L{index}_S{signal}.art".into(),
            inner_plane: "{board}_L{index}_P{plane}.art".into(),
            bottom_copper: "{board}_L{index}_{layer}.art".into(),
            outline: "{board}_BOARD_OUTLINE.art".into(),
            soldermask_top: "{board}_SM_TOP.art".into(),
            nc_drill: "{drill}_DRILL.drl".into(),
            ..Default::default()
        };

        assert_eq!(
            resolve_gerber_zip_name("Main", "V2", "custom", &custom_opts),
            "BOARD_MB_V2_CAM_PKG.zip"
        );

        let tmp = std::env::temp_dir().join(format!(
            "bf_custom_naming_{}",
            uuid::Uuid::new_v4().simple()
        ));
        let cam = tmp.join("Main_CAM");
        fs::create_dir_all(&cam).unwrap();
        fs::write(cam.join("01_TOP.art"), vec![b'A'; 128]).unwrap();
        fs::write(cam.join("02_GND02.art"), vec![b'G'; 128]).unwrap();
        fs::write(cam.join("03_SIG03.art"), vec![b'I'; 128]).unwrap();
        fs::write(cam.join("05_BOTTOM.art"), vec![b'B'; 128]).unwrap();
        fs::write(cam.join("06_OUTLINE.art"), vec![b'O'; 128]).unwrap();
        fs::write(cam.join("10_SOLD_TOP.art"), vec![b'S'; 128]).unwrap();
        fs::write(cam.join("Main-1-5.drl"), vec![b'D'; 128]).unwrap();

        let (mapped, roles_map) = apply_fab_gerber_renaming_with_options(
            &cam,
            "Main",
            "V2",
            "custom",
            &custom_opts,
            &layers,
            false,
        )
        .unwrap();
        assert!(mapped.iter().any(|(f, _)| f == "BOARD_MB_V2_L1_TOP.art"));
        assert!(mapped.iter().any(|(f, _)| f == "BOARD_MB_V2_L2_P1.art"));
        assert!(mapped.iter().any(|(f, _)| f == "BOARD_MB_V2_L3_S1.art"));
        assert!(mapped.iter().any(|(f, _)| f == "BOARD_MB_V2_L5_BOTTOM.art"));
        assert!(mapped.iter().any(|(f, _)| f == "BOARD_MB_V2_BOARD_OUTLINE.art"));
        assert!(mapped.iter().any(|(f, _)| f == "BOARD_MB_V2-1-5_DRILL.drl"));

        let ctx = QuickExportContext {
            design_name: "Main".into(),
            copper_layers: layers,
            drill_stats: QuickExportDrillStats {
                plated_count: 10,
                ..Default::default()
            },
            ..Default::default()
        };
        let steps = QuickExportSteps {
            gerber: true,
            ..Default::default()
        };
        let (items, diags) = verify_outputs_scoped_with_roles(
            &tmp,
            &[cam.as_path()],
            &[],
            &ctx,
            &steps,
            &roles_map,
        );
        assert!(
            diags.is_empty(),
            "Custom-named .art & drill files must pass verifier with 0 false warnings, got: {diags:?}"
        );
        assert!(items
            .iter()
            .any(|i| i.name == "BOARD_MB_V2-1-5_DRILL.drl" && i.category == "drill"));
        assert!(items
            .iter()
            .any(|i| i.name == "BOARD_MB_V2_L1_TOP.art" && i.category == "cam"));

        let _ = fs::remove_dir_all(&tmp);
    }

    #[test]
    fn test_pdf_jobs_include_package_silkscreen_toggle() {
        let mut ctx = QuickExportContext::default();
        ctx.subclasses.has_assembly_top = true;
        ctx.subclasses.has_assembly_bottom = true;
        ctx.subclasses.has_ref_des_assembly_top = true;
        ctx.subclasses.has_ref_des_assembly_bottom = true;

        let default_opts = QuickExportPdfOptions::default();
        assert!(default_opts.mirror_bottom);
        assert!(default_opts.merge_into_single_pdf);
        assert!(default_opts.include_package_silkscreen);

        let lines_on = build_pdf_job_lines(
            "Main",
            "both",
            &default_opts,
            "assembly",
            "OUTLINE",
            "rebuild",
            &[],
            &ctx,
            true,
        );
        assert_eq!(lines_on.len(), 2);
        assert!(lines_on[0].starts_with("Main_ASM_TOP\tLAYERS\t"));
        assert!(lines_on[0].contains("PACKAGE GEOMETRY/ASSEMBLY_TOP"));
        assert!(lines_on[0].contains("PACKAGE GEOMETRY/SILKSCREEN_TOP"));
        assert!(lines_on[0].ends_with("\t0"));
        assert!(lines_on[1].starts_with("Main_ASM_BOTTOM\tLAYERS\t"));
        assert!(lines_on[1].contains("PACKAGE GEOMETRY/ASSEMBLY_BOTTOM"));
        assert!(lines_on[1].contains("PACKAGE GEOMETRY/SILKSCREEN_BOTTOM"));
        assert!(lines_on[1].ends_with("\t1"));

        let mut opts_off = default_opts.clone();
        opts_off.include_package_silkscreen = false;
        let lines_off = build_pdf_job_lines(
            "Main",
            "both",
            &opts_off,
            "assembly",
            "OUTLINE",
            "rebuild",
            &[],
            &ctx,
            true,
        );
        assert_eq!(lines_off[0], "Main_ASM_TOP\tFILM\tADT\t0");
        assert_eq!(lines_off[1], "Main_ASM_BOTTOM\tFILM\tADB\t1");

        // Respect custom ADT override while still appending PACKAGE GEOMETRY/SILKSCREEN_TOP
        let overrides = vec![QuickExportFilmLayerOverride {
            film_name: "ADT".into(),
            layers: vec![
                "BOARD GEOMETRY/{OUTLINE}".into(),
                "PIN/TOP".into(),
                "REF DES/ASSEMBLY_TOP".into(),
            ],
        }];
        let lines_ovr = build_pdf_job_lines(
            "Main",
            "top",
            &default_opts,
            "assembly",
            "DESIGN_OUTLINE",
            "rebuild",
            &overrides,
            &ctx,
            true,
        );
        assert_eq!(
            lines_ovr[0],
            "Main_ASM_TOP\tLAYERS\tBOARD GEOMETRY/DESIGN_OUTLINE|PIN/TOP|REF DES/ASSEMBLY_TOP|PACKAGE GEOMETRY/SILKSCREEN_TOP\t0"
        );
    }

    #[test]
    fn test_ascii_staging_detection_and_pcbname_resolution() {
        assert!(!needs_ascii_staging(Path::new(r"D:\Proj\Output\Demo_V01_CAM")));
        assert!(needs_ascii_staging(Path::new(
            r"D:\My Projects\Sample_Dir\测试工程\Demo_Board_V01\Output\Demo_Board_V01_CAM"
        )));
        assert!(needs_ascii_staging(Path::new(r"D:\My Board\Output\CAM")));
        assert!(needs_ascii_staging(Path::new(r"D:\Proj(1)\Output\CAM")));

        assert_eq!(resolve_exec_pcbname("Demo_V01"), "Demo_V01");
        assert_eq!(resolve_exec_pcbname("电源主板 V1"), "bf_board");
    }

    #[test]
    fn test_stage_root_sync_remaps_unicode_paths_and_cleans_up_on_drop() {
        let base = std::env::temp_dir().join(format!(
            "bf_stage_test_{}",
            uuid::Uuid::new_v4().simple()
        ));
        let final_cam = base.join("My Projects").join("测试工程").join("电源主板_CAM");
        fs::create_dir_all(&final_cam).unwrap();
        fs::write(final_cam.join("stale_old.art"), b"OLD").unwrap();

        let stage_dir_copy: PathBuf;
        {
            let mut stage = QuickExportStageRoot::new();
            let (exec_dir, is_staged) = stage.prepare_step_dir("cam", &final_cam, true);
            assert!(is_staged);
            assert!(
                is_allegro_batch_safe_token(&exec_dir.to_string_lossy()),
                "stage dir must be pure ASCII and space-free: {}",
                exec_dir.display()
            );
            stage_dir_copy = exec_dir.clone();

            fs::write(exec_dir.join("01_TOP.art"), b"GERBER").unwrap();
            fs::write(exec_dir.join("bf_board.drl"), b"DRILL").unwrap();
            fs::write(exec_dir.join("bf_board-1-4.drl"), b"DRILL_SPAN").unwrap();

            let map = sync_staged_outputs(&exec_dir, &final_cam, true, "bf_board", "电源主板")
                .expect("sync staged outputs");
            assert!(!final_cam.join("stale_old.art").exists());
            assert_eq!(fs::read(final_cam.join("01_TOP.art")).unwrap(), b"GERBER");
            assert_eq!(fs::read(final_cam.join("电源主板.drl")).unwrap(), b"DRILL");
            assert_eq!(fs::read(final_cam.join("电源主板-1-4.drl")).unwrap(), b"DRILL_SPAN");

            // Additive sync (like fabPdf / ipc into cam_dir) must preserve prior files
            let (exec_ipc, ipc_staged) = stage.prepare_step_dir("ipc", &final_cam, true);
            assert!(ipc_staged);
            let staged_ipc = exec_ipc.join("bf_board.ipc");
            fs::write(&staged_ipc, b"IPC356").unwrap();
            let ipc_map = sync_staged_outputs(&exec_ipc, &final_cam, false, "bf_board", "电源主板")
                .expect("sync additive ipc");
            assert!(final_cam.join("01_TOP.art").is_file());
            let resolved_ipc = resolve_synced_output_path(
                &to_forward_slash(&staged_ipc),
                true,
                &ipc_map,
                &final_cam,
                "bf_board",
                "电源主板",
            );
            assert_eq!(resolved_ipc, final_cam.join("电源主板.ipc"));
            assert_eq!(fs::read(&resolved_ipc).unwrap(), b"IPC356");
            assert!(map.values().any(|p| p == &final_cam.join("电源主板.drl")));
        }

        // Stage root must be automatically removed on Drop
        assert!(!stage_dir_copy.exists());
        let _ = fs::remove_dir_all(&base);
    }

    #[test]
    fn test_pcb_env_guard_quotes_spaces_and_preserves_gbk_bytes() {
        let tmp = std::env::temp_dir().join(format!(
            "bf_env_gbk_{}",
            uuid::Uuid::new_v4().simple()
        ));
        fs::create_dir_all(&tmp).unwrap();
        let env_file = tmp.join("env");
        let orig_text = "# 用户配置\r\nset ads_sdart = old_dir\r\nset ads_sdlog = LogFile\r\n";
        let orig_gbk = crate::util::encode_allegro_text(orig_text);
        fs::write(&env_file, &orig_gbk).unwrap();

        {
            let mut guard = PcbEnvAdsSdartGuard::new(&env_file.to_string_lossy());
            guard.set_ads_sdart(Path::new(r"D:\My Projects\测试工程\CAM"));
            let mid_bytes = fs::read(&env_file).unwrap();
            let mid_decoded = crate::util::decode_allegro_text_bytes(&mid_bytes);
            assert!(mid_decoded.contains("# 用户配置"));
            assert!(mid_decoded.contains("set ads_sdart = \"D:/My Projects/测试工程/CAM\""));
            assert!(mid_decoded.contains("set ads_sdlog = LogFile"));
        }

        assert_eq!(fs::read(&env_file).unwrap(), orig_gbk);
        let _ = fs::remove_dir_all(&tmp);
    }

    #[test]
    fn test_format_step_error_includes_detail() {
        let e1 = CommandError::new(
            "QUICK_EXPORT_SKILL_INVALID",
            "boomflow_QTE_Step_ExportGerber returned an invalid response.",
            "Allegro SKILL error: EVAL_FAILED:syntax error",
        );
        assert_eq!(
            format_step_error(&e1),
            "boomflow_QTE_Step_ExportGerber returned an invalid response. (Allegro SKILL error: EVAL_FAILED:syntax error)"
        );

        let e2 = CommandError::new("QUICK_EXPORT_SKILL_FAILED", "No design is open.", "No design is open.");
        assert_eq!(format_step_error(&e2), "No design is open.");
    }
}
