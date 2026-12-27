//! Canonical EDA Intermediate Representation (Board IR v1 & Schematic IR v1)
//! plus deterministic length/DB-unit conversion and `objectKey` safety validation.
//!
//! Design v6 §5.1 & §9.1:
//! - Immutable, permission-projected design snapshots with explicit `documentEpoch` and `designRevision`.
//! - Missing physical properties (such as `stackup[].thicknessMm`) are ALWAYS `Option<f64>` (`None`),
//!   NEVER silently coerced to `0.0`.
//! - Raw `dbid`, DBO pointers, hex addresses (`0x...`), and temporary handles MUST NEVER enter
//!   `objectKey`, IR snapshots, frozen plans, or logs.

use std::collections::BTreeMap;

use serde::{Deserialize, Serialize};

use crate::manifest::Diagnostic;

/// Canonical IR contract version.
pub const IR_VERSION: u32 = 1;

/// Maximum supported decimal accuracy exponent (`10^9` DB ticks per design unit).
pub const MAX_DB_ACCURACY: u32 = 9;

/// Maximum safe absolute database-unit coordinate kept well within IEEE-754 exact integer range.
pub const MAX_SAFE_DB_VALUE: f64 = 1e13;

/// Supported physical length units matching Cadence Allegro & OrCAD Capture designs.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum LengthUnit {
    Mil,
    Mm,
    Inch,
    Um,
    Cm,
}

impl LengthUnit {
    pub const ALL: &'static [LengthUnit] = &[
        Self::Mil,
        Self::Mm,
        Self::Inch,
        Self::Um,
        Self::Cm,
    ];

    pub fn as_str(self) -> &'static str {
        match self {
            Self::Mil => "mil",
            Self::Mm => "mm",
            Self::Inch => "inch",
            Self::Um => "um",
            Self::Cm => "cm",
        }
    }

    /// Millimeters per 1.0 unit of `self`.
    pub fn mm_factor(self) -> f64 {
        match self {
            Self::Mil => 0.0254,
            Self::Mm => 1.0,
            Self::Inch => 25.4,
            Self::Um => 0.001,
            Self::Cm => 10.0,
        }
    }

    /// Parse canonical or common EDA unit names (case-insensitive).
    pub fn from_str_loose(raw: &str) -> Result<Self, String> {
        match raw.trim().to_ascii_lowercase().as_str() {
            "mil" | "mils" => Ok(Self::Mil),
            "mm" | "millimeter" | "millimeters" => Ok(Self::Mm),
            "inch" | "inches" | "in" => Ok(Self::Inch),
            "um" | "micron" | "microns" | "micrometer" | "micrometers" => Ok(Self::Um),
            "cm" | "centimeter" | "centimeters" => Ok(Self::Cm),
            other => Err(format!(
                "unsupported length unit '{}'; expected one of: mil, mm, inch, um, cm",
                other
            )),
        }
    }
}

fn default_length_type() -> String {
    "length".to_string()
}

/// Unit-bearing physical length value (`{"type": "length", "value": 10, "unit": "mil"}`).
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct LengthValue {
    #[serde(rename = "type", default = "default_length_type")]
    pub r#type: String,
    pub value: f64,
    pub unit: LengthUnit,
}

impl LengthValue {
    pub fn new(value: f64, unit: LengthUnit) -> Self {
        Self {
            r#type: "length".to_string(),
            value,
            unit,
        }
    }

    pub fn validate(&self) -> Result<(), String> {
        if self.r#type != "length" {
            return Err(format!(
                "LengthValue.type must be 'length', got '{}'",
                self.r#type
            ));
        }
        if !self.value.is_finite() {
            return Err("LengthValue.value must be a finite number".to_string());
        }
        Ok(())
    }
}

/// Detailed result of converting a `LengthValue` to database units, preserving original unit and rounding error.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DbUnitConversion {
    pub db_value: f64,
    pub rounding_error_db: f64,
    pub rounding_error_mm: f64,
    pub design_unit: LengthUnit,
    pub accuracy: u32,
    pub original: LengthValue,
}

/// Convert a scalar length in `unit` to millimeters (`mm`), rejecting non-finite or overflow values.
pub fn length_to_mm(value: f64, unit: LengthUnit) -> Result<f64, String> {
    if !value.is_finite() {
        return Err("length value must be finite".to_string());
    }
    let mm = value * unit.mm_factor();
    if !mm.is_finite() {
        return Err(format!(
            "length conversion overflow for {} {}",
            value,
            unit.as_str()
        ));
    }
    Ok(normalize_zero(mm))
}

/// Convert millimeters (`mm`) into `unit`, rejecting non-finite or overflow values.
pub fn mm_to_length(mm: f64, unit: LengthUnit) -> Result<f64, String> {
    if !mm.is_finite() {
        return Err("millimeter value must be finite".to_string());
    }
    let out = mm / unit.mm_factor();
    if !out.is_finite() {
        return Err(format!(
            "millimeter conversion overflow for {} mm -> {}",
            mm,
            unit.as_str()
        ));
    }
    Ok(normalize_zero(out))
}

/// Convert a unit-bearing `LengthValue` into rounded database units for `(design_unit, accuracy)`.
///
/// Validates:
/// - `val.r#type == "length"` and `val.value.is_finite()`
/// - `accuracy <= MAX_DB_ACCURACY` (9)
/// - Intermediate and final DB values are finite and within `[-MAX_SAFE_DB_VALUE, MAX_SAFE_DB_VALUE]`
pub fn to_db_units(
    val: &LengthValue,
    design_unit: LengthUnit,
    accuracy: u32,
) -> Result<f64, String> {
    let conv = to_db_units_checked(val, design_unit, accuracy, None)?;
    Ok(conv.db_value)
}

/// Convert a `LengthValue` into database units while recording rounding error and enforcing an optional
/// tolerance in millimeters (`max_error_mm`).
pub fn to_db_units_checked(
    val: &LengthValue,
    design_unit: LengthUnit,
    accuracy: u32,
    max_error_mm: Option<f64>,
) -> Result<DbUnitConversion, String> {
    val.validate()?;
    if accuracy > MAX_DB_ACCURACY {
        return Err(format!(
            "design accuracy {} exceeds maximum supported accuracy {}",
            accuracy, MAX_DB_ACCURACY
        ));
    }
    if let Some(tol) = max_error_mm {
        if !tol.is_finite() || tol < 0.0 {
            return Err("max_error_mm tolerance must be finite and non-negative".to_string());
        }
    }

    let mm = length_to_mm(val.value, val.unit)?;
    let in_design = mm_to_length(mm, design_unit)?;
    let scale = 10_f64.powi(accuracy as i32);
    let raw_db = in_design * scale;
    if !raw_db.is_finite() || raw_db.abs() > MAX_SAFE_DB_VALUE {
        return Err(format!(
            "database unit conversion overflow: {} {} at accuracy {} ({})",
            val.value,
            val.unit.as_str(),
            accuracy,
            design_unit.as_str()
        ));
    }

    let rounded_db = normalize_zero(raw_db.round());
    let err_db = (raw_db - rounded_db).abs();
    let err_design = err_db / scale;
    let err_mm = length_to_mm(err_design, design_unit)?;

    if let Some(tol) = max_error_mm {
        if err_mm > tol {
            return Err(format!(
                "rounding error {:.6} mm exceeds tolerance {:.6} mm when converting {} {} to {} (accuracy {})",
                err_mm,
                tol,
                val.value,
                val.unit.as_str(),
                design_unit.as_str(),
                accuracy
            ));
        }
    }

    Ok(DbUnitConversion {
        db_value: rounded_db,
        rounding_error_db: err_db,
        rounding_error_mm: err_mm,
        design_unit,
        accuracy,
        original: val.clone(),
    })
}

/// Convert a database-unit scalar back into a `LengthValue` in `target_unit`.
pub fn from_db_units(
    db_val: f64,
    design_unit: LengthUnit,
    accuracy: u32,
    target_unit: LengthUnit,
) -> Result<LengthValue, String> {
    if !db_val.is_finite() {
        return Err("database unit value must be finite".to_string());
    }
    if db_val.abs() > MAX_SAFE_DB_VALUE {
        return Err(format!(
            "database unit value {} exceeds safe range +/-{}",
            db_val, MAX_SAFE_DB_VALUE
        ));
    }
    if accuracy > MAX_DB_ACCURACY {
        return Err(format!(
            "design accuracy {} exceeds maximum supported accuracy {}",
            accuracy, MAX_DB_ACCURACY
        ));
    }

    let scale = 10_f64.powi(accuracy as i32);
    let in_design = db_val / scale;
    let mm = length_to_mm(in_design, design_unit)?;
    let in_target = mm_to_length(mm, target_unit)?;
    Ok(LengthValue::new(in_target, target_unit))
}

#[inline]
pub(crate) fn normalize_zero(v: f64) -> f64 {
    if v == 0.0 {
        0.0
    } else {
        v
    }
}

/// Validate a typed logical `objectKey` used across IR snapshots and `MutationOps`.
///
/// Rejects:
/// - empty keys or keys > 256 bytes
/// - control characters or whitespace
/// - backslashes (`\`) or empty path segments (`//`, leading/trailing `/`)
/// - path traversal (`..` or `.` segments)
/// - raw EDA/native memory handles (`dbid:`, `ptr:`, `0x...`) anywhere in the key or segment
pub fn validate_object_key(key: &str) -> Result<(), String> {
    if key.is_empty() {
        return Err("objectKey must not be empty".to_string());
    }
    if key.len() > 256 {
        return Err(format!(
            "objectKey exceeds 256 bytes (got {})",
            key.len()
        ));
    }
    if key.chars().any(|c| c.is_control() || c.is_whitespace()) {
        return Err("objectKey must not contain control characters or whitespace".to_string());
    }
    if key.contains('\\') {
        return Err("objectKey must not contain backslashes".to_string());
    }
    if key.contains("..") {
        return Err("objectKey must not contain path traversal '..'".to_string());
    }
    if key.starts_with('/') || key.ends_with('/') {
        return Err("objectKey must not start or end with '/'".to_string());
    }

    let lower_whole = key.to_ascii_lowercase();
    if is_raw_handle_token(&lower_whole) {
        return Err(format!(
            "objectKey '{}' looks like a raw dbid/pointer handle; use a logical typed key",
            key
        ));
    }

    for seg in key.split('/') {
        if seg.is_empty() {
            return Err("objectKey contains empty '/' segment".to_string());
        }
        if seg == "." || seg == ".." {
            return Err("objectKey contains forbidden traversal segment".to_string());
        }
        let lower_seg = seg.to_ascii_lowercase();
        if is_raw_handle_token(&lower_seg) {
            return Err(format!(
                "objectKey segment '{}' looks like a raw dbid/pointer handle",
                seg
            ));
        }
        // Also check colon- or hash-delimited sub-tokens for raw hex pointers (`part:0x7ff...`)
        for sub in lower_seg.split(|c| c == ':' || c == '#') {
            if sub.starts_with("0x") {
                return Err(format!(
                    "objectKey '{}' contains raw hex pointer token '{}'",
                    key, sub
                ));
            }
        }
    }

    Ok(())
}

fn is_raw_handle_token(lower: &str) -> bool {
    lower.starts_with("dbid:") || lower.starts_with("ptr:") || lower.starts_with("0x")
}

/// Source of `designRevision` counter on an IR snapshot.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum RevisionSource {
    Host,
    Observed,
}

impl Default for RevisionSource {
    fn default() -> Self {
        Self::Observed
    }
}

/// Allegro PCB board metadata slice (`designMeta`).
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BoardDesignMeta {
    pub board_name: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub board_path: Option<String>,
    #[serde(default)]
    pub origin_db: [f64; 2],
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub outline_bbox_db: Option<[f64; 4]>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub spb_version: Option<String>,
}

/// Ordered PCB stackup layer entry.
/// `thickness_mm` MUST remain `None` when unknown — NEVER fake `0.0`.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct StackupLayer {
    pub index: u32,
    pub name: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub subclass: Option<String>,
    pub layer_type: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub material: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub is_positive: Option<bool>,
    #[serde(default)]
    pub thickness_mm: Option<f64>,
}

/// PCB net summary entry.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BoardNet {
    pub object_key: String,
    pub name: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub pin_count: Option<u32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub is_power: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub diff_pair: Option<String>,
}

/// Component silkscreen / assembly refdes text entity.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RefdesTextInfo {
    pub object_key: String,
    pub x_db: f64,
    pub y_db: f64,
    pub rotation: f64,
    pub layer: String,
    pub locked: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub text_block: Option<String>,
}

/// PCB placed component entry.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BoardComponent {
    pub object_key: String,
    pub refdes: String,
    #[serde(alias = "package")]
    pub footprint: String,
    pub x_db: f64,
    pub y_db: f64,
    pub rotation: f64,
    pub layer: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub mirrored: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub refdes_text: Option<RefdesTextInfo>,
}

/// PCB via entry.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BoardVia {
    pub object_key: String,
    pub net: String,
    pub x_db: f64,
    pub y_db: f64,
    pub start_layer: String,
    pub end_layer: String,
    pub padstack: String,
}

/// PCB routing segment kind.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum TrackKind {
    Line,
    Arc,
}

/// PCB etch track segment (line or arc).
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BoardTrack {
    pub object_key: String,
    pub net: String,
    pub layer: String,
    pub kind: TrackKind,
    pub x1_db: f64,
    pub y1_db: f64,
    pub x2_db: f64,
    pub y2_db: f64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub cx_db: Option<f64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub cy_db: Option<f64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub sweep_deg: Option<f64>,
    pub width_db: f64,
}

/// PCB differential pair definition.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BoardDiffPair {
    pub object_key: String,
    pub name: String,
    pub pos_net: String,
    pub neg_net: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub constraint_set: Option<String>,
}

/// Canonical Allegro PCB Board IR v1 snapshot.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BoardIrSnapshot {
    pub ir_version: u32,
    pub snapshot_id: String,
    pub session_id: String,
    pub design_identity: String,
    pub document_epoch: u64,
    pub design_revision: u64,
    pub revision_source: RevisionSource,
    pub units: LengthUnit,
    pub accuracy: u32,
    pub design_meta: BoardDesignMeta,
    #[serde(default)]
    pub stackup: Vec<StackupLayer>,
    #[serde(default)]
    pub nets: Vec<BoardNet>,
    #[serde(default)]
    pub components: Vec<BoardComponent>,
    #[serde(default)]
    pub vias: Vec<BoardVia>,
    #[serde(default)]
    pub tracks: Vec<BoardTrack>,
    #[serde(default)]
    pub diff_pairs: Vec<BoardDiffPair>,
    #[serde(default)]
    pub selection: Vec<String>,
    #[serde(default)]
    pub supported_fields: Vec<String>,
    pub complete: bool,
}

impl BoardIrSnapshot {
    /// Validate structural invariants (IR version, accuracy, objectKeys, finite geometry).
    pub fn validate(&self) -> Vec<Diagnostic> {
        let mut diags = Vec::new();
        if self.ir_version != IR_VERSION {
            diags.push(Diagnostic::error(
                "IR_VERSION_UNSUPPORTED",
                None,
                None,
                format!("Expected irVersion={}, got {}", IR_VERSION, self.ir_version),
                Some("Regenerate snapshot with Canonical IR v1.".to_string()),
                Some("ir#version".to_string()),
            ));
        }
        if self.accuracy > MAX_DB_ACCURACY {
            diags.push(Diagnostic::error(
                "IR_ACCURACY_OUT_OF_RANGE",
                None,
                None,
                format!(
                    "Board accuracy {} exceeds maximum supported {}",
                    self.accuracy, MAX_DB_ACCURACY
                ),
                None,
                Some("ir#units".to_string()),
            ));
        }
        for (i, layer) in self.stackup.iter().enumerate() {
            if let Some(thk) = layer.thickness_mm {
                if !thk.is_finite() || thk < 0.0 {
                    diags.push(Diagnostic::error(
                        "IR_STACKUP_INVALID_THICKNESS",
                        None,
                        None,
                        format!(
                            "stackup[{}] ('{}') has invalid thicknessMm={}",
                            i, layer.name, thk
                        ),
                        Some("Use null/None when layer thickness is unavailable; never fake 0 or negative values.".to_string()),
                        Some("ir#stackup".to_string()),
                    ));
                }
            }
        }
        for net in &self.nets {
            if let Err(e) = validate_object_key(&net.object_key) {
                diags.push(Diagnostic::error(
                    "IR_INVALID_OBJECT_KEY",
                    None,
                    None,
                    format!("net '{}' objectKey invalid: {}", net.name, e),
                    None,
                    Some("ir#objectKey".to_string()),
                ));
            }
        }
        for comp in &self.components {
            if let Err(e) = validate_object_key(&comp.object_key) {
                diags.push(Diagnostic::error(
                    "IR_INVALID_OBJECT_KEY",
                    None,
                    None,
                    format!("component '{}' objectKey invalid: {}", comp.refdes, e),
                    None,
                    Some("ir#objectKey".to_string()),
                ));
            }
            if !comp.x_db.is_finite() || !comp.y_db.is_finite() || !comp.rotation.is_finite() {
                diags.push(Diagnostic::error(
                    "IR_NON_FINITE_NUMBER",
                    None,
                    None,
                    format!("component '{}' has non-finite coordinates or rotation", comp.refdes),
                    None,
                    Some("ir#components".to_string()),
                ));
            }
            if let Some(ref rt) = comp.refdes_text {
                if let Err(e) = validate_object_key(&rt.object_key) {
                    diags.push(Diagnostic::error(
                        "IR_INVALID_OBJECT_KEY",
                        None,
                        None,
                        format!("component '{}' refdesText.objectKey invalid: {}", comp.refdes, e),
                        None,
                        Some("ir#objectKey".to_string()),
                    ));
                }
                if !rt.x_db.is_finite() || !rt.y_db.is_finite() || !rt.rotation.is_finite() {
                    diags.push(Diagnostic::error(
                        "IR_NON_FINITE_NUMBER",
                        None,
                        None,
                        format!("component '{}' refdesText has non-finite coordinates", comp.refdes),
                        None,
                        Some("ir#components".to_string()),
                    ));
                }
            }
        }
        for via in &self.vias {
            if let Err(e) = validate_object_key(&via.object_key) {
                diags.push(Diagnostic::error(
                    "IR_INVALID_OBJECT_KEY",
                    None,
                    None,
                    format!("via objectKey invalid: {}", e),
                    None,
                    Some("ir#objectKey".to_string()),
                ));
            }
            if !via.x_db.is_finite() || !via.y_db.is_finite() {
                diags.push(Diagnostic::error(
                    "IR_NON_FINITE_NUMBER",
                    None,
                    None,
                    format!("via '{}' has non-finite coordinates", via.object_key),
                    None,
                    Some("ir#vias".to_string()),
                ));
            }
        }
        for trk in &self.tracks {
            if let Err(e) = validate_object_key(&trk.object_key) {
                diags.push(Diagnostic::error(
                    "IR_INVALID_OBJECT_KEY",
                    None,
                    None,
                    format!("track objectKey invalid: {}", e),
                    None,
                    Some("ir#objectKey".to_string()),
                ));
            }
            let base_ok = trk.x1_db.is_finite()
                && trk.y1_db.is_finite()
                && trk.x2_db.is_finite()
                && trk.y2_db.is_finite()
                && trk.width_db.is_finite()
                && trk.width_db >= 0.0;
            if !base_ok {
                diags.push(Diagnostic::error(
                    "IR_NON_FINITE_NUMBER",
                    None,
                    None,
                    format!("track '{}' has non-finite or negative geometry", trk.object_key),
                    None,
                    Some("ir#tracks".to_string()),
                ));
            }
            if trk.kind == TrackKind::Arc {
                let arc_ok = trk.cx_db.map_or(false, f64::is_finite)
                    && trk.cy_db.map_or(false, f64::is_finite)
                    && trk.sweep_deg.map_or(false, f64::is_finite);
                if !arc_ok {
                    diags.push(Diagnostic::error(
                        "IR_ARC_MISSING_GEOMETRY",
                        None,
                        None,
                        format!(
                            "arc track '{}' must include finite cxDb, cyDb, and sweepDeg",
                            trk.object_key
                        ),
                        None,
                        Some("ir#tracks".to_string()),
                    ));
                }
            }
        }
        for dp in &self.diff_pairs {
            if let Err(e) = validate_object_key(&dp.object_key) {
                diags.push(Diagnostic::error(
                    "IR_INVALID_OBJECT_KEY",
                    None,
                    None,
                    format!("diffPair '{}' objectKey invalid: {}", dp.name, e),
                    None,
                    Some("ir#objectKey".to_string()),
                ));
            }
        }
        for key in &self.selection {
            if let Err(e) = validate_object_key(key) {
                diags.push(Diagnostic::error(
                    "IR_INVALID_OBJECT_KEY",
                    None,
                    None,
                    format!("selection objectKey '{}' invalid: {}", key, e),
                    None,
                    Some("ir#objectKey".to_string()),
                ));
            }
        }
        diags
    }
}

/// OrCAD Capture project metadata slice (`projectMeta`).
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SchematicProjectMeta {
    pub project_name: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub project_path: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub grid_mil: Option<f64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub spb_version: Option<String>,
}

/// Schematic page entry.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SchematicPage {
    pub object_key: String,
    pub schematic_name: String,
    pub page_name: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub page_number: Option<u32>,
}

/// Origin of an effective part property value in a hierarchical OrCAD Capture design.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum PropSource {
    Instance,
    Occurrence,
    Library,
    Inherited,
}

/// Hierarchical OrCAD Capture part instance / occurrence entry.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SchematicPart {
    pub object_key: String,
    pub object_id: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub occ_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub sch_occ_id: Option<String>,
    pub hier_path: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub page_name: Option<String>,
    pub refdes: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub value: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub footprint: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub mpn: Option<String>,
    #[serde(default)]
    pub instance_props: BTreeMap<String, String>,
    #[serde(default)]
    pub occ_overrides: BTreeMap<String, String>,
    #[serde(default)]
    pub effective_props: BTreeMap<String, String>,
    #[serde(default)]
    pub prop_sources: BTreeMap<String, PropSource>,
}

/// Canonical OrCAD Capture Schematic IR v1 snapshot.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SchematicIrSnapshot {
    pub ir_version: u32,
    pub snapshot_id: String,
    pub session_id: String,
    pub design_identity: String,
    pub document_epoch: u64,
    pub design_revision: u64,
    #[serde(default)]
    pub revision_source: RevisionSource,
    pub project_meta: SchematicProjectMeta,
    pub dsn_path: String,
    pub root_schematic: String,
    #[serde(default)]
    pub pages: Vec<SchematicPage>,
    #[serde(default)]
    pub parts: Vec<SchematicPart>,
    #[serde(default)]
    pub selection: Vec<String>,
    #[serde(default)]
    pub supported_fields: Vec<String>,
    pub complete: bool,
}

impl SchematicIrSnapshot {
    /// Validate structural invariants for a Schematic IR v1 snapshot.
    pub fn validate(&self) -> Vec<Diagnostic> {
        let mut diags = Vec::new();
        if self.ir_version != IR_VERSION {
            diags.push(Diagnostic::error(
                "IR_VERSION_UNSUPPORTED",
                None,
                None,
                format!("Expected irVersion={}, got {}", IR_VERSION, self.ir_version),
                Some("Regenerate snapshot with Canonical IR v1.".to_string()),
                Some("ir#version".to_string()),
            ));
        }
        for page in &self.pages {
            if let Err(e) = validate_object_key(&page.object_key) {
                diags.push(Diagnostic::error(
                    "IR_INVALID_OBJECT_KEY",
                    None,
                    None,
                    format!("page '{}' objectKey invalid: {}", page.page_name, e),
                    None,
                    Some("ir#objectKey".to_string()),
                ));
            }
        }
        for part in &self.parts {
            if let Err(e) = validate_object_key(&part.object_key) {
                diags.push(Diagnostic::error(
                    "IR_INVALID_OBJECT_KEY",
                    None,
                    None,
                    format!("part '{}' objectKey invalid: {}", part.refdes, e),
                    None,
                    Some("ir#objectKey".to_string()),
                ));
            }
        }
        for key in &self.selection {
            if let Err(e) = validate_object_key(key) {
                diags.push(Diagnostic::error(
                    "IR_INVALID_OBJECT_KEY",
                    None,
                    None,
                    format!("selection objectKey '{}' invalid: {}", key, e),
                    None,
                    Some("ir#objectKey".to_string()),
                ));
            }
        }
        diags
    }
}

/// Unified Canonical IR v1 snapshot enum covering both Allegro Board IR and Capture Schematic IR.
///
/// Uses `#[serde(untagged)]` because `BoardIrSnapshot` (`designMeta` + `units`) and
/// `SchematicIrSnapshot` (`projectMeta` + `dsnPath` + `rootSchematic`) are structurally disjoint.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(untagged)]
pub enum CanonicalIrSnapshot {
    Board(BoardIrSnapshot),
    Schematic(SchematicIrSnapshot),
}

impl CanonicalIrSnapshot {
    pub fn ir_version(&self) -> u32 {
        match self {
            Self::Board(b) => b.ir_version,
            Self::Schematic(s) => s.ir_version,
        }
    }

    pub fn snapshot_id(&self) -> &str {
        match self {
            Self::Board(b) => &b.snapshot_id,
            Self::Schematic(s) => &s.snapshot_id,
        }
    }

    pub fn session_id(&self) -> &str {
        match self {
            Self::Board(b) => &b.session_id,
            Self::Schematic(s) => &s.session_id,
        }
    }

    pub fn design_identity(&self) -> &str {
        match self {
            Self::Board(b) => &b.design_identity,
            Self::Schematic(s) => &s.design_identity,
        }
    }

    pub fn document_epoch(&self) -> u64 {
        match self {
            Self::Board(b) => b.document_epoch,
            Self::Schematic(s) => s.document_epoch,
        }
    }

    pub fn validate(&self) -> Vec<Diagnostic> {
        match self {
            Self::Board(b) => b.validate(),
            Self::Schematic(s) => s.validate(),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn length_conversions_roundtrip_and_reject_invalid_values() {
        assert!((length_to_mm(1000.0, LengthUnit::Mil).unwrap() - 25.4).abs() < 1e-12);
        assert!((length_to_mm(1.0, LengthUnit::Inch).unwrap() - 25.4).abs() < 1e-12);
        assert!((length_to_mm(1000.0, LengthUnit::Um).unwrap() - 1.0).abs() < 1e-12);
        assert!((length_to_mm(2.5, LengthUnit::Cm).unwrap() - 25.0).abs() < 1e-12);
        assert!((mm_to_length(25.4, LengthUnit::Mil).unwrap() - 1000.0).abs() < 1e-9);

        // Exact DB unit roundtrip: 10 mil at mil/accuracy=2 => 1000 db units
        let val = LengthValue::new(10.0, LengthUnit::Mil);
        let db = to_db_units(&val, LengthUnit::Mil, 2).unwrap();
        assert_eq!(db, 1000.0);
        let back = from_db_units(db, LengthUnit::Mil, 2, LengthUnit::Mm).unwrap();
        assert_eq!(back.unit, LengthUnit::Mm);
        assert!((back.value - 0.254).abs() < 1e-12);

        // Tolerance enforcement catches coarse quantization loss
        let fine = LengthValue::new(10.0, LengthUnit::Mil); // 0.254 mm
        let err = to_db_units_checked(&fine, LengthUnit::Mm, 0, Some(0.01)).unwrap_err();
        assert!(err.contains("exceeds tolerance"));

        // Non-finite, overflow, wrong type, and excessive accuracy rejected
        assert!(length_to_mm(f64::NAN, LengthUnit::Mm).is_err());
        assert!(length_to_mm(f64::INFINITY, LengthUnit::Mm).is_err());
        assert!(to_db_units(&LengthValue::new(1e12, LengthUnit::Inch), LengthUnit::Um, 4).is_err());
        assert!(to_db_units(&LengthValue::new(1.0, LengthUnit::Mm), LengthUnit::Mm, 12).is_err());
        let bad_type = LengthValue {
            r#type: "area".to_string(),
            value: 10.0,
            unit: LengthUnit::Mil,
        };
        assert!(to_db_units(&bad_type, LengthUnit::Mil, 2).is_err());
    }

    #[test]
    fn object_key_validator_enforces_security_invariants() {
        for good in [
            "component_201/refdes_text_1",
            "net:GND",
            "via_42",
            "part/U1#occ_3",
            "page/SCHEMATIC1/PAGE1",
        ] {
            assert!(
                validate_object_key(good).is_ok(),
                "expected '{}' to be valid",
                good
            );
        }

        for bad in [
            "",
            "dbid:12345",
            "DBID:999",
            "component_1/dbid:42",
            "ptr:00412000",
            "0x7ff81234",
            "part/0x12ab",
            "part:0xdeadbeef",
            "../secret",
            "comp/../other",
            "has space",
            "has\ttab",
            "has\nnewline",
            "back\\slash",
            "/leading",
            "trailing/",
            "empty//seg",
        ] {
            assert!(
                validate_object_key(bad).is_err(),
                "expected '{}' to be rejected",
                bad
            );
        }
    }

    #[test]
    fn canonical_ir_roundtrips_board_and_schematic_without_faking_thickness() {
        let board = BoardIrSnapshot {
            ir_version: IR_VERSION,
            snapshot_id: "snap_1".to_string(),
            session_id: "allegro_7".to_string(),
            design_identity: "board_42".to_string(),
            document_epoch: 3,
            design_revision: 97,
            revision_source: RevisionSource::Observed,
            units: LengthUnit::Mil,
            accuracy: 2,
            design_meta: BoardDesignMeta {
                board_name: "mainboard.brd".to_string(),
                board_path: None,
                origin_db: [0.0, 0.0],
                outline_bbox_db: Some([0.0, 0.0, 100000.0, 80000.0]),
                spb_version: Some("17.4".to_string()),
            },
            stackup: vec![
                StackupLayer {
                    index: 0,
                    name: "TOP".to_string(),
                    subclass: Some("ETCH/TOP".to_string()),
                    layer_type: "conductor".to_string(),
                    material: Some("Copper".to_string()),
                    is_positive: Some(true),
                    thickness_mm: Some(0.035),
                },
                StackupLayer {
                    index: 1,
                    name: "DIELECTRIC_1".to_string(),
                    subclass: None,
                    layer_type: "dielectric".to_string(),
                    material: Some("FR-4".to_string()),
                    is_positive: None,
                    thickness_mm: None, // Explicitly unknown!
                },
            ],
            nets: vec![BoardNet {
                object_key: "net/USB_DP".to_string(),
                name: "USB_DP".to_string(),
                pin_count: Some(2),
                is_power: Some(false),
                diff_pair: Some("USB_DP_PAIR".to_string()),
            }],
            components: vec![BoardComponent {
                object_key: "component_201".to_string(),
                refdes: "R1".to_string(),
                footprint: "R0603".to_string(),
                x_db: 1000.0,
                y_db: 1200.0,
                rotation: 0.0,
                layer: "TOP".to_string(),
                mirrored: Some(false),
                refdes_text: Some(RefdesTextInfo {
                    object_key: "component_201/refdes_text_1".to_string(),
                    x_db: 1000.0,
                    y_db: 1250.0,
                    rotation: 0.0,
                    layer: "PACKAGE GEOMETRY/SILKSCREEN_TOP".to_string(),
                    locked: false,
                    text_block: Some("2".to_string()),
                }),
            }],
            vias: vec![],
            tracks: vec![],
            diff_pairs: vec![],
            selection: vec!["component_201".to_string()],
            supported_fields: vec!["designMeta".to_string(), "stackup".to_string(), "components".to_string()],
            complete: true,
        };

        let json_str = serde_json::to_string(&board).unwrap();
        let parsed: CanonicalIrSnapshot = serde_json::from_str(&json_str).unwrap();
        match parsed {
            CanonicalIrSnapshot::Board(b) => {
                assert_eq!(b.stackup[1].thickness_mm, None);
                assert!(b.validate().is_empty());
            }
            _ => panic!("expected Board variant"),
        }

        let sch = SchematicIrSnapshot {
            ir_version: IR_VERSION,
            snapshot_id: "snap_sch_1".to_string(),
            session_id: "capture_2".to_string(),
            design_identity: "dsn_9".to_string(),
            document_epoch: 1,
            design_revision: 5,
            revision_source: RevisionSource::Observed,
            project_meta: SchematicProjectMeta {
                project_name: "demo.opj".to_string(),
                project_path: None,
                grid_mil: Some(100.0),
                spb_version: Some("17.4".to_string()),
            },
            dsn_path: "demo.dsn".to_string(),
            root_schematic: "SCHEMATIC1".to_string(),
            pages: vec![SchematicPage {
                object_key: "page/SCHEMATIC1/PAGE1".to_string(),
                schematic_name: "SCHEMATIC1".to_string(),
                page_name: "PAGE1".to_string(),
                page_number: Some(1),
            }],
            parts: vec![SchematicPart {
                object_key: "part/U1#occ_1".to_string(),
                object_id: "inst_101".to_string(),
                occ_id: Some("occ_1".to_string()),
                sch_occ_id: Some("sch_occ_1".to_string()),
                hier_path: "/SCHEMATIC1/CH1".to_string(),
                page_name: Some("PAGE1".to_string()),
                refdes: "U1".to_string(),
                value: Some("STM32F405".to_string()),
                footprint: Some("LQFP64".to_string()),
                mpn: Some("STM32F405RGT6".to_string()),
                instance_props: BTreeMap::from([("Value".to_string(), "STM32F405".to_string())]),
                occ_overrides: BTreeMap::from([("Part Reference".to_string(), "U1".to_string())]),
                effective_props: BTreeMap::from([
                    ("Value".to_string(), "STM32F405".to_string()),
                    ("Part Reference".to_string(), "U1".to_string()),
                ]),
                prop_sources: BTreeMap::from([
                    ("Value".to_string(), PropSource::Instance),
                    ("Part Reference".to_string(), PropSource::Occurrence),
                ]),
            }],
            selection: vec![],
            supported_fields: vec!["projectMeta".to_string(), "pages".to_string(), "parts".to_string()],
            complete: true,
        };
        let sch_json = serde_json::to_string(&sch).unwrap();
        let parsed_sch: CanonicalIrSnapshot = serde_json::from_str(&sch_json).unwrap();
        match parsed_sch {
            CanonicalIrSnapshot::Schematic(s) => {
                assert_eq!(s.parts[0].prop_sources["Part Reference"], PropSource::Occurrence);
                assert!(s.validate().is_empty());
            }
            _ => panic!("expected Schematic variant"),
        }
    }
}
