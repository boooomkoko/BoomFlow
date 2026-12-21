//! Serializable Schematic IR & Diff DTOs (1:1 TypeScript contracts via `ts-rs`).

use std::collections::BTreeMap;

use serde::{Deserialize, Serialize};

// =============================================================================
// Schematic Geometry & Electrical IR
// =============================================================================

/// A 2D drawing primitive in Capture page units (1/100 inch = 10 mil, Y down).
#[derive(Debug, Clone, Serialize, Deserialize)]
#[cfg_attr(feature = "ts-export", derive(ts_rs::TS))]
#[serde(tag = "kind", rename_all = "camelCase")]
pub enum SchPrimitive {
    Line {
        x1: f32,
        y1: f32,
        x2: f32,
        y2: f32,
    },
    Rect {
        x1: f32,
        y1: f32,
        x2: f32,
        y2: f32,
        filled: bool,
    },
    Ellipse {
        x1: f32,
        y1: f32,
        x2: f32,
        y2: f32,
        filled: bool,
    },
    Arc {
        x1: f32,
        y1: f32,
        x2: f32,
        y2: f32,
        #[serde(rename = "startX")]
        start_x: f32,
        #[serde(rename = "startY")]
        start_y: f32,
        #[serde(rename = "endX")]
        end_x: f32,
        #[serde(rename = "endY")]
        end_y: f32,
    },
    Polygon {
        points: Vec<[f32; 2]>,
        filled: bool,
    },
    Polyline {
        points: Vec<[f32; 2]>,
    },
    Bezier {
        points: Vec<[f32; 2]>,
    },
    Text {
        x: f32,
        y: f32,
        text: String,
        #[serde(rename = "fontSize")]
        font_size: f32,
        rotation: u8,
    },
}

/// Displayed text label on a schematic page (RefDes, Value, net alias, title field, etc.).
#[derive(Debug, Clone, Serialize, Deserialize)]
#[cfg_attr(feature = "ts-export", derive(ts_rs::TS))]
#[serde(rename_all = "camelCase")]
pub struct SchTextLabel {
    pub x: f32,
    pub y: f32,
    pub text: String,
    pub font_size: f32,
    /// Quarter turns counterclockwise (0..3).
    pub rotation: u8,
    /// Optional alignment hint: "start" | "center" | "end".
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub align: String,
}

/// Deduplicated symbol geometry definition in symbol-local coordinates (1/100 inch, Y down).
#[derive(Debug, Clone, Serialize, Deserialize)]
#[cfg_attr(feature = "ts-export", derive(ts_rs::TS))]
#[serde(rename_all = "camelCase")]
pub struct SchSymbolDef {
    pub key: String,
    pub name: String,
    pub box_coords: [f32; 4],
    pub primitives: Vec<SchPrimitive>,
}

/// One placed pin on a schematic page (already transformed into absolute page coordinates).
#[derive(Debug, Clone, Serialize, Deserialize)]
#[cfg_attr(feature = "ts-export", derive(ts_rs::TS))]
#[serde(rename_all = "camelCase")]
pub struct SchPlacedPin {
    pub slot: u32,
    pub number: String,
    pub name: String,
    pub net: String,
    /// Connection point (hot point) in page units.
    pub hot_x: f32,
    pub hot_y: f32,
    /// Inner body end of pin leg in page units.
    pub start_x: f32,
    pub start_y: f32,
    pub hidden: bool,
    pub no_connect: bool,
    /// Pin shape bitfield (0x04 = dot/bubble, 0x02 = clock wedge, 0x20 = visible).
    pub shape: u16,
}

/// One placed component instance (unit/section) on a schematic page.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[cfg_attr(feature = "ts-export", derive(ts_rs::TS))]
#[serde(rename_all = "camelCase")]
pub struct SchPagePart {
    pub db_id: u32,
    pub occurrence_id: u32,
    pub refdes: String,
    pub value: String,
    pub footprint: String,
    pub part_name: String,
    pub source_package: String,
    pub unit_index: u16,
    pub is_dnp: bool,
    pub symbol_key: String,
    pub loc_x: f32,
    pub loc_y: f32,
    /// Quarter turns counterclockwise (0..3).
    pub rotation: u8,
    pub mirrored: bool,
    /// Transformed bounding box `[minX, minY, maxX, maxY]` in page units.
    pub bbox: [f32; 4],
    pub show_pin_names: bool,
    pub show_pin_numbers: bool,
    pub pins: Vec<SchPlacedPin>,
    pub displays: Vec<SchTextLabel>,
}

/// One wire or bus segment on a schematic page.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[cfg_attr(feature = "ts-export", derive(ts_rs::TS))]
#[serde(rename_all = "camelCase")]
pub struct SchWire {
    pub x1: f32,
    pub y1: f32,
    pub x2: f32,
    pub y2: f32,
    pub bus: bool,
    pub net: String,
}

/// A power/ground global symbol, hierarchical port, or off-page connector on a page.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[cfg_attr(feature = "ts-export", derive(ts_rs::TS))]
#[serde(rename_all = "camelCase")]
pub struct SchConnector {
    /// "global" | "port" | "offpage"
    pub kind: String,
    pub name: String,
    pub net: String,
    pub symbol_key: String,
    pub loc_x: f32,
    pub loc_y: f32,
    pub rotation: u8,
    pub mirrored: bool,
    pub bbox: [f32; 4],
    pub displays: Vec<SchTextLabel>,
}

/// A hierarchical block rectangle drawn on a parent page.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[cfg_attr(feature = "ts-export", derive(ts_rs::TS))]
#[serde(rename_all = "camelCase")]
pub struct SchBlock {
    pub db_id: u32,
    pub refdes: String,
    pub schematic: String,
    pub file: String,
    pub bbox: [f32; 4],
    pub pins: Vec<SchBlockPin>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[cfg_attr(feature = "ts-export", derive(ts_rs::TS))]
#[serde(rename_all = "camelCase")]
pub struct SchBlockPin {
    pub name: String,
    pub x: f32,
    pub y: f32,
    pub net: String,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[cfg_attr(feature = "ts-export", derive(ts_rs::TS))]
#[serde(rename_all = "camelCase")]
pub struct SchTitleBlock {
    pub title: String,
    pub rev: String,
    pub date: String,
    pub org: String,
    pub doc: String,
    pub page_number: u32,
    pub page_count: u32,
}

/// Complete visual + connectivity representation of a single schematic page.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[cfg_attr(feature = "ts-export", derive(ts_rs::TS))]
#[serde(rename_all = "camelCase")]
pub struct SchPage {
    pub id: String,
    pub schematic: String,
    pub name: String,
    pub page_index: u32,
    pub size_name: String,
    /// Page width & height in Capture 10-mil units (1/100 inch).
    pub width: f32,
    pub height: f32,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[cfg_attr(feature = "ts-export", ts(optional))]
    pub title_block: Option<SchTitleBlock>,
    pub parts: Vec<SchPagePart>,
    pub wires: Vec<SchWire>,
    pub bus_entries: Vec<[f32; 4]>,
    pub junctions: Vec<[f32; 2]>,
    pub no_connects: Vec<[f32; 2]>,
    pub aliases: Vec<SchTextLabel>,
    pub connectors: Vec<SchConnector>,
    pub blocks: Vec<SchBlock>,
    pub graphics: Vec<SchPrimitive>,
}

/// Flattened electrical component (merging multi-unit sections by RefDes).
#[derive(Debug, Clone, Serialize, Deserialize)]
#[cfg_attr(feature = "ts-export", derive(ts_rs::TS))]
#[serde(rename_all = "camelCase")]
pub struct SchComponent {
    pub refdes: String,
    pub value: String,
    pub footprint: String,
    pub part_name: String,
    pub source_package: String,
    pub is_dnp: bool,
    pub dnp_reason: String,
    pub primary_page_id: String,
    pub page_ids: Vec<String>,
    pub primary_bbox: [f32; 4],
    pub unit_count: u32,
    pub properties: BTreeMap<String, String>,
    pub pins: Vec<SchCompPin>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[cfg_attr(feature = "ts-export", derive(ts_rs::TS))]
#[serde(rename_all = "camelCase")]
pub struct SchCompPin {
    pub pin: String,
    pub name: String,
    pub net: String,
    pub page_id: String,
    pub x: f32,
    pub y: f32,
    pub no_connect: bool,
}

/// Flattened electrical net.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[cfg_attr(feature = "ts-export", derive(ts_rs::TS))]
#[serde(rename_all = "camelCase")]
pub struct SchNet {
    pub name: String,
    pub is_global: bool,
    pub is_generated: bool,
    pub page_ids: Vec<String>,
    pub pins: Vec<SchNetPin>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[cfg_attr(feature = "ts-export", derive(ts_rs::TS))]
#[serde(rename_all = "camelCase")]
pub struct SchNetPin {
    pub refdes: String,
    pub pin: String,
    pub pin_name: String,
    pub page_id: String,
    pub x: f32,
    pub y: f32,
}

/// Full parsed OrCAD Capture schematic design.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[cfg_attr(feature = "ts-export", derive(ts_rs::TS))]
#[serde(rename_all = "camelCase")]
pub struct SchDesignDocument {
    pub design_name: String,
    pub source_path: String,
    pub format_version: String,
    pub root_schematic: String,
    pub variants: Vec<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[cfg_attr(feature = "ts-export", ts(optional))]
    pub selected_variant: Option<String>,
    pub page_count: u32,
    pub component_count: u32,
    pub net_count: u32,
    pub parse_warnings: Vec<String>,
    pub elapsed_ms: f64,
    pub symbols: BTreeMap<String, SchSymbolDef>,
    pub pages: Vec<SchPage>,
    pub components: Vec<SchComponent>,
    pub nets: Vec<SchNet>,
}

// =============================================================================
// Schematic Diff Result Models
// =============================================================================

#[derive(Debug, Clone, Serialize, Deserialize)]
#[cfg_attr(feature = "ts-export", derive(ts_rs::TS))]
#[serde(rename_all = "camelCase")]
pub struct SchFieldDelta {
    pub field: String,
    pub old_val: String,
    pub new_val: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[cfg_attr(feature = "ts-export", derive(ts_rs::TS))]
#[serde(rename_all = "camelCase")]
pub struct SchPinNetDelta {
    pub pin: String,
    pub pin_name: String,
    pub net_a: String,
    pub net_b: String,
    /// True if the two nets were paired as an exact rename / N-number drift with identical connectivity.
    pub is_renamed_only: bool,
    /// True if both nets are auto-generated `Nxxxxx` names paired by identical connectivity.
    pub is_n_drift: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[cfg_attr(feature = "ts-export", derive(ts_rs::TS))]
#[serde(rename_all = "camelCase")]
pub struct SchComponentDiff {
    pub refdes: String,
    /// "added" | "removed" | "modified" | "cosmetic" | "unchanged"
    pub status: String,
    /// E.g. "value", "footprint", "partName", "dnp", "pins", "property", "page", "moved", "rotated", "mirrored"
    pub change_kinds: Vec<String>,
    pub has_electrical_change: bool,
    pub value_a: String,
    pub value_b: String,
    pub footprint_a: String,
    pub footprint_b: String,
    pub part_name_a: String,
    pub part_name_b: String,
    pub is_dnp_a: bool,
    pub is_dnp_b: bool,
    pub pages_a: Vec<String>,
    pub pages_b: Vec<String>,
    pub primary_page_key: String,
    pub pos_a: Option<[f32; 2]>,
    pub pos_b: Option<[f32; 2]>,
    pub move_dist_mil: f32,
    pub focus_bbox: [f32; 4],
    pub property_changes: Vec<SchFieldDelta>,
    pub pin_net_changes: Vec<SchPinNetDelta>,
}

/// Evidence explaining why two nets were paired as a near-match rename (`agni` calibrated thresholds).
#[derive(Debug, Clone, Serialize, Deserialize)]
#[cfg_attr(feature = "ts-export", derive(ts_rs::TS))]
#[serde(rename_all = "camelCase")]
pub struct SchRenameEvidence {
    pub old_coverage: f64,
    pub old_coverage_significant: f64,
    pub new_coverage_significant: f64,
    pub overlap: u32,
    pub overlap_significant: u32,
    pub old_endpoints: u32,
    pub new_endpoints: u32,
    pub old_significant: u32,
    pub new_significant: u32,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[cfg_attr(feature = "ts-export", derive(ts_rs::TS))]
#[serde(rename_all = "camelCase")]
pub struct SchNetDiff {
    pub name: String,
    /// Set for "renamed" | "n-drift" | "renamed-approx"
    pub old_name: String,
    /// "added" | "removed" | "modified" | "renamed" | "n-drift" | "renamed-approx" | "unchanged"
    pub status: String,
    pub is_global: bool,
    pub pin_count_a: u32,
    pub pin_count_b: u32,
    pub added_pins: Vec<String>,
    pub removed_pins: Vec<String>,
    pub page_keys: Vec<String>,
    pub primary_page_key: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[cfg_attr(feature = "ts-export", ts(optional))]
    pub focus_bbox: Option<[f32; 4]>,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[cfg_attr(feature = "ts-export", ts(optional))]
    pub rename_evidence: Option<SchRenameEvidence>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[cfg_attr(feature = "ts-export", derive(ts_rs::TS))]
#[serde(rename_all = "camelCase")]
pub struct SchPageDiff {
    /// Unified stable key for this page pair.
    pub key: String,
    pub label: String,
    pub short_label: String,
    /// "added" | "removed" | "modified" | "cosmetic" | "unchanged"
    pub status: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[cfg_attr(feature = "ts-export", ts(optional))]
    pub page_id_a: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[cfg_attr(feature = "ts-export", ts(optional))]
    pub page_id_b: Option<String>,
    pub comp_added: u32,
    pub comp_removed: u32,
    pub comp_modified: u32,
    pub comp_cosmetic: u32,
    pub wire_added: u32,
    pub wire_removed: u32,
    pub graphic_added: u32,
    pub graphic_removed: u32,
    pub electrical_changes: u32,
    pub cosmetic_changes: u32,
    /// Highlight regions `[minX, minY, maxX, maxY]` of electrical changes on this page.
    pub electrical_bboxes: Vec<[f32; 4]>,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[cfg_attr(feature = "ts-export", derive(ts_rs::TS))]
#[serde(rename_all = "camelCase")]
pub struct SchDiffCounts {
    pub pages_total: u32,
    pub pages_changed_electrical: u32,
    pub pages_changed_cosmetic: u32,
    pub pages_added: u32,
    pub pages_removed: u32,
    pub comp_added: u32,
    pub comp_removed: u32,
    pub comp_modified: u32,
    pub comp_cosmetic: u32,
    pub comp_unchanged: u32,
    pub net_added: u32,
    pub net_removed: u32,
    pub net_modified: u32,
    pub net_renamed: u32,
    pub net_n_drift: u32,
    pub net_renamed_approx: u32,
    pub net_unchanged: u32,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[cfg_attr(feature = "ts-export", derive(ts_rs::TS))]
#[serde(rename_all = "camelCase")]
pub struct SchDiffResult {
    pub design_a: SchDesignDocument,
    pub design_b: SchDesignDocument,
    pub pages: Vec<SchPageDiff>,
    pub components: Vec<SchComponentDiff>,
    pub nets: Vec<SchNetDiff>,
    pub counts: SchDiffCounts,
    pub elapsed_ms: f64,
}

// =============================================================================
// Command Payloads & Workspace Discovery DTOs
// =============================================================================

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[cfg_attr(feature = "ts-export", derive(ts_rs::TS))]
#[serde(rename_all = "camelCase")]
pub struct SchDiffFileItem {
    pub id: String,
    pub name: String,
    pub path: String,
    pub dir: String,
    pub size_bytes: f64,
    pub modified_ms: f64,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[cfg_attr(feature = "ts-export", derive(ts_rs::TS))]
#[serde(rename_all = "camelCase")]
pub struct SchDiffScanDirsPayload {
    pub dirs: Vec<String>,
    #[serde(default = "default_true")]
    pub include_subdirs: bool,
}

fn default_true() -> bool {
    true
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[cfg_attr(feature = "ts-export", derive(ts_rs::TS))]
#[serde(rename_all = "camelCase")]
pub struct SchDiffScanDirsResult {
    pub items: Vec<SchDiffFileItem>,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[cfg_attr(feature = "ts-export", derive(ts_rs::TS))]
#[serde(rename_all = "camelCase")]
pub struct SchDiffLoadPayload {
    pub path: String,
    #[serde(default)]
    #[cfg_attr(feature = "ts-export", ts(optional))]
    pub password: Option<String>,
    #[serde(default)]
    #[cfg_attr(feature = "ts-export", ts(optional))]
    pub variant: Option<String>,
    #[serde(default)]
    pub force: bool,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[cfg_attr(feature = "ts-export", derive(ts_rs::TS))]
#[serde(rename_all = "camelCase")]
pub struct SchDiffComparePayload {
    pub path_a: String,
    pub path_b: String,
    #[serde(default)]
    #[cfg_attr(feature = "ts-export", ts(optional))]
    pub password_a: Option<String>,
    #[serde(default)]
    #[cfg_attr(feature = "ts-export", ts(optional))]
    pub password_b: Option<String>,
    #[serde(default)]
    #[cfg_attr(feature = "ts-export", ts(optional))]
    pub variant_a: Option<String>,
    #[serde(default)]
    #[cfg_attr(feature = "ts-export", ts(optional))]
    pub variant_b: Option<String>,
    #[serde(default = "default_true")]
    pub enable_near_rename: bool,
    #[serde(default)]
    pub force: bool,
}
