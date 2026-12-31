use serde::{Deserialize, Serialize};

#[derive(Debug, Clone, Serialize, Deserialize)]
#[cfg_attr(feature = "ts-export", derive(ts_rs::TS))]
#[serde(rename_all = "camelCase")]
pub struct LcscComponentIr {
    pub lcsc_code: String,
    pub mpn: String,
    pub manufacturer: String,
    pub description: String,
    pub package_raw: String,
    pub footprint_name: String,
    pub symbol_name: String,
    pub refdes_prefix: String,
    pub thumb_url: String,
    pub product_image_url: String,
    pub datasheet_url: String,
    pub product_url: String,
    pub price: Option<f64>,
    #[cfg_attr(feature = "ts-export", ts(type = "number | null"))]
    pub stock: Option<i64>,
    pub symbol: SymbolIr,
    pub footprint: FootprintIr,
    pub step_model: Option<StepModelIr>,
    pub repairs: Vec<RepairItem>,
    pub source_attribution: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[cfg_attr(feature = "ts-export", derive(ts_rs::TS))]
#[serde(rename_all = "camelCase")]
pub struct SymbolIr {
    pub is_heterogeneous: bool,
    pub units: Vec<SymbolUnitIr>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[cfg_attr(feature = "ts-export", derive(ts_rs::TS))]
#[serde(rename_all = "camelCase")]
pub struct SymbolUnitIr {
    pub unit_index: usize,
    pub unit_label: String,
    /// Bounding box in OrCAD 10-mil units: [x1, y1, x2, y2]
    pub bbox_mil10: [i32; 4],
    pub pins: Vec<SymbolPinIr>,
    pub graphics: Vec<SymbolGraphic>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[cfg_attr(feature = "ts-export", derive(ts_rs::TS))]
#[serde(rename_all = "camelCase")]
pub struct SymbolPinIr {
    pub number: String,
    pub name: String,
    /// Original pin number before repair (if modified)
    #[serde(skip_serializing_if = "Option::is_none")]
    #[cfg_attr(feature = "ts-export", ts(optional))]
    pub original_number: Option<String>,
    /// Connection hotspot in OrCAD 10-mil units
    pub hot_x: i32,
    pub hot_y: i32,
    /// Body-side attachment point in OrCAD 10-mil units
    pub start_x: i32,
    pub start_y: i32,
    /// "left" | "right" | "top" | "bottom" (side of body where pin attaches)
    pub side: String,
    /// OrCAD electrical type integer: 0=Input,1=BiDir,2=Output,3=OpenCollector,4=Passive,5=HiZ,6=OpenEmitter,7=Power
    pub electrical_type: i32,
    pub visible: bool,
    pub name_visible: bool,
    pub number_visible: bool,
    pub is_clock: bool,
    pub is_inverted: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[cfg_attr(feature = "ts-export", derive(ts_rs::TS))]
#[serde(tag = "kind", rename_all = "camelCase")]
pub enum SymbolGraphic {
    Rect {
        x1: i32,
        y1: i32,
        x2: i32,
        y2: i32,
        filled: bool,
    },
    Line {
        x1: i32,
        y1: i32,
        x2: i32,
        y2: i32,
    },
    Polyline {
        points: Vec<[i32; 2]>,
    },
    Polygon {
        points: Vec<[i32; 2]>,
        filled: bool,
    },
    Ellipse {
        x1: i32,
        y1: i32,
        x2: i32,
        y2: i32,
        filled: bool,
    },
    /// Counter-clockwise elliptical arc (OrCAD Y-down convention) inside bounding rect [x1, y1, x2, y2]
    #[serde(rename_all = "camelCase")]
    Arc {
        x1: i32,
        y1: i32,
        x2: i32,
        y2: i32,
        start_x: i32,
        start_y: i32,
        end_x: i32,
        end_y: i32,
    },
    Text {
        x: i32,
        y: i32,
        text: String,
    },
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[cfg_attr(feature = "ts-export", derive(ts_rs::TS))]
#[serde(rename_all = "camelCase")]
pub struct FootprintIr {
    pub origin_x_mm: f64,
    pub origin_y_mm: f64,
    pub pads: Vec<PadIr>,
    pub holes: Vec<HoleIr>,
    pub graphics: Vec<FootprintGraphic>,
    pub dimensions: FootprintDimensions,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[cfg_attr(feature = "ts-export", derive(ts_rs::TS))]
#[serde(rename_all = "camelCase")]
pub enum PadLayer {
    Top,
    Bottom,
    Multi,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[cfg_attr(feature = "ts-export", derive(ts_rs::TS))]
#[serde(tag = "kind", rename_all = "camelCase")]
pub enum PadShape {
    Rect,
    Circle,
    Oblong,
    Polygon {
        /// Vertices relative to pad center, in mm (Allegro Y-up)
        points: Vec<[f64; 2]>,
    },
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[cfg_attr(feature = "ts-export", derive(ts_rs::TS))]
#[serde(rename_all = "camelCase")]
pub enum DrillKind {
    Circle,
    OvalSlot,
    RectSlot,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[cfg_attr(feature = "ts-export", derive(ts_rs::TS))]
#[serde(rename_all = "camelCase")]
pub struct DrillIr {
    pub kind: DrillKind,
    pub diameter_mm: f64,
    pub slot_length_mm: f64,
    /// Slot orientation in pad-local frame (degrees, 0 = along X, 90 = along Y)
    pub slot_rotation_deg: f64,
    pub plated: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[cfg_attr(feature = "ts-export", derive(ts_rs::TS))]
#[serde(rename_all = "camelCase")]
pub struct PadIr {
    pub number: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[cfg_attr(feature = "ts-export", ts(optional))]
    pub original_number: Option<String>,
    pub layer: PadLayer,
    pub x_mm: f64,
    pub y_mm: f64,
    pub rotation_deg: f64,
    pub shape: PadShape,
    pub width_mm: f64,
    pub height_mm: f64,
    pub drill: Option<DrillIr>,
    pub soldermask_expansion_mm: f64,
    pub pastemask_expansion_mm: f64,
    pub padstack_name: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[cfg_attr(feature = "ts-export", ts(optional))]
    pub shape_symbol_name: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[cfg_attr(feature = "ts-export", ts(optional))]
    pub sm_shape_symbol_name: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[cfg_attr(feature = "ts-export", ts(optional))]
    pub pm_shape_symbol_name: Option<String>,
    #[serde(default)]
    pub is_thermal_pad: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[cfg_attr(feature = "ts-export", derive(ts_rs::TS))]
#[serde(rename_all = "camelCase")]
pub struct HoleIr {
    pub x_mm: f64,
    pub y_mm: f64,
    pub diameter_mm: f64,
    pub padstack_name: String,
}

#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
#[cfg_attr(feature = "ts-export", derive(ts_rs::TS))]
#[serde(rename_all = "camelCase")]
pub enum FootprintLayer {
    SilkTop,
    AssemblyTop,
    PlaceBoundTop,
    BoardOutline,
    Other,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[cfg_attr(feature = "ts-export", derive(ts_rs::TS))]
#[serde(tag = "kind", rename_all = "camelCase", rename_all_fields = "camelCase")]
pub enum FootprintGraphic {
    Polyline {
        layer: FootprintLayer,
        width_mm: f64,
        points: Vec<[f64; 2]>,
    },
    Circle {
        layer: FootprintLayer,
        cx_mm: f64,
        cy_mm: f64,
        radius_mm: f64,
        width_mm: f64,
    },
    Polygon {
        layer: FootprintLayer,
        points: Vec<[f64; 2]>,
        filled: bool,
    },
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[cfg_attr(feature = "ts-export", derive(ts_rs::TS))]
#[serde(rename_all = "camelCase")]
pub struct FootprintDimensions {
    pub total_width_mm: f64,
    pub total_height_mm: f64,
    pub silk_width_mm: f64,
    pub silk_height_mm: f64,
    pub typical_pitch_mm: Option<f64>,
    pub typical_pad_width_mm: Option<f64>,
    pub typical_pad_height_mm: Option<f64>,
    pub pad_count: usize,
    pub slot_pad_count: usize,
    pub polygon_pad_count: usize,
    pub npth_hole_count: usize,
    pub bbox_min_x_mm: f64,
    pub bbox_min_y_mm: f64,
    pub bbox_max_x_mm: f64,
    pub bbox_max_y_mm: f64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[cfg_attr(feature = "ts-export", derive(ts_rs::TS))]
#[serde(rename_all = "camelCase")]
pub struct StepModelIr {
    pub uuid: String,
    pub title: String,
    pub file_name: String,
    pub width_mm: f64,
    pub height_mm: f64,
    #[serde(default)]
    pub model_height_mm: Option<f64>,
    #[serde(default)]
    pub offset_calibrated: bool,
    pub offset_x_mm: f64,
    pub offset_y_mm: f64,
    pub offset_z_mm: f64,
    pub rotation_x_deg: f64,
    pub rotation_y_deg: f64,
    pub rotation_z_deg: f64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[cfg_attr(feature = "ts-export", derive(ts_rs::TS))]
#[serde(rename_all = "camelCase")]
pub struct RepairItem {
    /// "info" | "warning"
    pub severity: String,
    pub rule_code: String,
    pub message: String,
}

#[derive(Debug, Clone, Serialize)]
#[cfg_attr(feature = "ts-export", derive(ts_rs::TS))]
#[serde(rename_all = "camelCase")]
pub struct LcscFetchErrorItem {
    pub lcsc_code: String,
    pub code: String,
    pub message: String,
    pub detail: String,
}

#[derive(Debug, Clone, Serialize)]
#[cfg_attr(feature = "ts-export", derive(ts_rs::TS))]
#[serde(rename_all = "camelCase")]
pub struct LcscBatchFetchResult {
    pub items: Vec<LcscComponentIr>,
    pub errors: Vec<LcscFetchErrorItem>,
}

#[derive(Debug, Clone, Serialize)]
#[cfg_attr(feature = "ts-export", derive(ts_rs::TS))]
#[serde(rename_all = "camelCase")]
pub struct LcscOpenDatasheetResult {
    pub lcsc_code: String,
    pub local_path: String,
}

#[derive(Debug, Clone, Deserialize)]
#[cfg_attr(feature = "ts-export", derive(ts_rs::TS))]
#[serde(rename_all = "camelCase")]
pub struct LcscAppendPaths {
    #[serde(default)]
    pub olb_file: String,
    #[serde(default)]
    pub pcb_dir: String,
    #[serde(default)]
    pub step_dir: String,
    #[serde(default)]
    pub devices_dir: String,
}

#[derive(Debug, Clone, Default, Deserialize)]
#[cfg_attr(feature = "ts-export", derive(ts_rs::TS))]
#[serde(rename_all = "camelCase")]
pub struct LcscComponentNameOverride {
    #[serde(default)]
    #[cfg_attr(feature = "ts-export", ts(optional))]
    pub footprint_name: Option<String>,
    #[serde(default)]
    #[cfg_attr(feature = "ts-export", ts(optional))]
    pub symbol_name: Option<String>,
}

#[derive(Debug, Clone, Deserialize)]
#[cfg_attr(feature = "ts-export", derive(ts_rs::TS))]
#[serde(rename_all = "camelCase")]
pub struct LcscGenerateOptions {
    #[serde(default = "default_true")]
    pub generate_olb: bool,
    /// "merged" | "per_component"
    #[serde(default = "default_olb_mode_merged")]
    pub olb_mode: String,
    /// "standard" | "flat"
    #[serde(default = "default_output_layout_standard")]
    pub output_layout: String,
    #[serde(default = "default_true")]
    pub generate_allegro: bool,
    #[serde(default = "default_true")]
    pub download_step: bool,
    #[serde(default = "default_true")]
    pub bind_step_3d: bool,
    #[serde(default = "default_true")]
    pub strip_lceda_logo: bool,
    #[serde(default = "default_true")]
    pub thermal_paste_windowing: bool,
    #[serde(default)]
    pub download_datasheet: bool,
    #[serde(default)]
    pub generate_devices_txt: bool,
    #[serde(default)]
    pub name_compat_31: bool,
    #[serde(default)]
    pub encrypted_env_mode: bool,
    #[serde(default = "default_true")]
    pub force_passive_pins: bool,
    #[serde(default = "default_true")]
    pub deduplicate_pin_names: bool,
}

fn default_true() -> bool {
    true
}

fn default_olb_mode_merged() -> String {
    "merged".to_string()
}

fn default_output_layout_standard() -> String {
    "standard".to_string()
}

impl Default for LcscGenerateOptions {
    fn default() -> Self {
        Self {
            generate_olb: true,
            olb_mode: default_olb_mode_merged(),
            output_layout: default_output_layout_standard(),
            generate_allegro: true,
            download_step: true,
            bind_step_3d: true,
            strip_lceda_logo: true,
            thermal_paste_windowing: true,
            download_datasheet: false,
            generate_devices_txt: false,
            name_compat_31: false,
            encrypted_env_mode: false,
            force_passive_pins: true,
            deduplicate_pin_names: true,
        }
    }
}

#[derive(Debug, Clone, Deserialize)]
#[cfg_attr(feature = "ts-export", derive(ts_rs::TS))]
#[serde(rename_all = "camelCase")]
pub struct LcscGeneratePayload {
    pub lcsc_codes: Vec<String>,
    #[serde(default)]
    pub library_name: String,
    /// "new" | "append"
    #[serde(default = "default_mode_new")]
    pub mode: String,
    #[serde(default)]
    pub output_dir: String,
    #[serde(default)]
    #[cfg_attr(feature = "ts-export", ts(optional))]
    pub append_paths: Option<LcscAppendPaths>,
    /// "skip" | "overwrite"
    #[serde(default = "default_duplicate_skip")]
    pub duplicate_policy: String,
    #[serde(default)]
    #[cfg_attr(feature = "ts-export", ts(optional))]
    pub cadence_root: Option<String>,
    #[serde(default)]
    #[cfg_attr(feature = "ts-export", ts(optional))]
    pub name_overrides: Option<std::collections::BTreeMap<String, LcscComponentNameOverride>>,
    #[serde(default)]
    pub options: LcscGenerateOptions,
}

fn default_mode_new() -> String {
    "new".to_string()
}

fn default_duplicate_skip() -> String {
    "skip".to_string()
}

#[derive(Debug, Clone, Serialize)]
#[cfg_attr(feature = "ts-export", derive(ts_rs::TS))]
#[serde(rename_all = "camelCase")]
pub struct LcscComponentGenStatus {
    pub lcsc_code: String,
    pub mpn: String,
    #[serde(default)]
    pub package_raw: String,
    pub symbol_name: String,
    pub footprint_name: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[cfg_attr(feature = "ts-export", ts(optional))]
    pub name_note: Option<String>,
    pub olb_status: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[cfg_attr(feature = "ts-export", ts(optional))]
    pub olb_path: Option<String>,
    pub allegro_status: String,
    pub step_status: String,
    #[serde(default)]
    pub step_logo_removed: usize,
    pub datasheet_status: String,
    pub dra_path: Option<String>,
    pub psm_path: Option<String>,
    pub step_path: Option<String>,
    pub datasheet_path: Option<String>,
    pub repairs_count: usize,
    pub warnings: Vec<String>,
}

#[derive(Debug, Clone, Serialize)]
#[cfg_attr(feature = "ts-export", derive(ts_rs::TS))]
#[serde(rename_all = "camelCase")]
pub struct LcscGenerateResult {
    pub ok: bool,
    pub cadence_version: String,
    pub output_root: String,
    pub olb_path: Option<String>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub olb_paths: Vec<String>,
    pub olb_fallback_edf_paths: Vec<String>,
    pub pcb_dir: Option<String>,
    pub step_dir: Option<String>,
    pub datasheet_dir: Option<String>,
    pub devices_dir: Option<String>,
    pub summary_txt_path: Option<String>,
    pub manifest_path: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[cfg_attr(feature = "ts-export", ts(optional))]
    pub footprint_map_path: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[cfg_attr(feature = "ts-export", ts(optional))]
    pub allegro_script_path: Option<String>,
    #[cfg_attr(feature = "ts-export", ts(type = "number"))]
    pub elapsed_ms: u64,
    pub components: Vec<LcscComponentGenStatus>,
    pub warnings: Vec<String>,
}

#[derive(Debug, Clone, Serialize)]
#[cfg_attr(feature = "ts-export", derive(ts_rs::TS))]
#[serde(rename_all = "camelCase")]
pub struct LcscProgressEvent {
    pub stage: String,
    pub current: usize,
    pub total: usize,
    pub percent: u8,
    pub lcsc_code: String,
    pub message: String,
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn footprint_graphic_serializes_fields_in_camel_case() {
        let poly = FootprintGraphic::Polyline {
            layer: FootprintLayer::SilkTop,
            width_mm: 0.1,
            points: vec![[0.0, 0.0], [1.0, 0.0]],
        };
        let poly_json = serde_json::to_value(&poly).expect("serialize polyline");
        assert_eq!(poly_json["kind"], "polyline");
        assert_eq!(poly_json["widthMm"], 0.1);
        assert!(poly_json.get("width_mm").is_none());

        let circle = FootprintGraphic::Circle {
            layer: FootprintLayer::SilkTop,
            cx_mm: 1.2,
            cy_mm: -0.5,
            radius_mm: 0.1,
            width_mm: 0.1,
        };
        let c_json = serde_json::to_value(&circle).expect("serialize circle");
        assert_eq!(c_json["kind"], "circle");
        assert_eq!(c_json["cxMm"], 1.2);
        assert_eq!(c_json["cyMm"], -0.5);
        assert_eq!(c_json["radiusMm"], 0.1);
        assert_eq!(c_json["widthMm"], 0.1);
    }

    #[test]
    fn generate_options_defaults_pin_normalization_flags_to_true() {
        let from_empty: LcscGenerateOptions =
            serde_json::from_str("{}").expect("deserialize empty options");
        assert!(from_empty.force_passive_pins);
        assert!(from_empty.deduplicate_pin_names);

        let def = LcscGenerateOptions::default();
        assert!(def.force_passive_pins);
        assert!(def.deduplicate_pin_names);

        let disabled: LcscGenerateOptions = serde_json::from_str(
            r#"{"forcePassivePins":false,"deduplicatePinNames":false}"#,
        )
        .expect("deserialize disabled pin options");
        assert!(!disabled.force_passive_pins);
        assert!(!disabled.deduplicate_pin_names);
    }
}
