//! Pure-Rust OrCAD Capture `.DSN` parser synthesizing:
//! - `OpenOrCadParser` (MIT) structure specifications
//! - `universal-netlist` (Apache-2.0) 660-file-verified parsing (5-table Cache + scan fallback,
//!   Packages/ streams, 4-layout Hierarchy occurrence tree, CIS VariantStore DNI/stuffing,
//!   exact mirror/rotation/snap placement transform, SymbolVector, page graphics, bus entries)
//! - `agni` (Apache-2.0) flattened connectivity & schematic geometry builder.

use std::{
    collections::{BTreeMap, HashMap, HashSet},
    path::Path,
    time::Instant,
};

use super::{
    model::*,
    reader::{
        auto_read_prefixes, decode_capture_str, read_preamble, skip_structure, BinReader,
        DsnContainer, FutureDataList, PREAMBLE_MAGIC,
    },
};

// Structure Type IDs
const TYPE_STH_IN_PAGES_0: u8 = 2;
const TYPE_PAGE: u8 = 10;
const TYPE_DRAWN_INSTANCE: u8 = 12;
const TYPE_PLACED_INSTANCE: u8 = 13;
const TYPE_PIN_SCALAR: u8 = 16;
const TYPE_PIN_DRAWN: u8 = 17;
const TYPE_WIRE_SCALAR: u8 = 20;
const TYPE_WIRE_BUS: u8 = 21;
const TYPE_PORT: u8 = 23;
const TYPE_LIBRARY_PART: u8 = 24;
const TYPE_SYM_PIN_SCALAR: u8 = 26;
const TYPE_SYM_PIN_BUS: u8 = 27;
const TYPE_BUS_ENTRY: u8 = 29;
const TYPE_PACKAGE: u8 = 31;
const TYPE_DEVICE: u8 = 32;
const TYPE_GLOBAL_SYMBOL: u8 = 33;
const TYPE_PORT_SYMBOL: u8 = 34;
const TYPE_OFFPAGE_SYMBOL: u8 = 35;
const TYPE_GLOBAL: u8 = 37;
const TYPE_OFFPAGE: u8 = 38;
const TYPE_SYMBOL_DISPLAY_PROP: u8 = 39;
const TYPE_ALIAS: u8 = 49;
const TYPE_TITLE_BLOCK_SYMBOL: u8 = 64;
const TYPE_TITLE_BLOCK: u8 = 65;
const TYPE_OCCURRENCE: u8 = 66;
const TYPE_OCCURRENCE_NET: u8 = 67;
const TYPE_ERC_OBJECT: u8 = 77;

const LOGFONT_SIZE: usize = 60;
const PAGE_SETTINGS_SIZE: usize = 156;
const MAX_HIERARCHY_DEPTH: usize = 64;

// =============================================================================
// Internal Parsed Structures
// =============================================================================

#[derive(Debug, Clone)]
struct LibraryInfo {
    major: u16,
    minor: u16,
    strs: Vec<String>,
    root_schematic: String,
    font_heights: Vec<i32>,
}

impl LibraryInfo {
    fn str(&self, idx: u32) -> &str {
        self.strs.get(idx as usize).map(String::as_str).unwrap_or("")
    }

    fn props(&self, pairs: &[(u32, u32)]) -> BTreeMap<String, String> {
        let mut map = BTreeMap::new();
        for &(k, v) in pairs {
            let key = self.str(k);
            if !key.is_empty() {
                map.insert(key.to_string(), self.str(v).to_string());
            }
        }
        map
    }

    /// Font size in Capture 10-mil units.
    fn font_size(&self, font_idx: usize) -> f32 {
        if self.font_heights.is_empty() {
            return 9.0;
        }
        let idx = if font_idx >= 1 && font_idx <= self.font_heights.len() {
            font_idx - 1
        } else {
            0
        };
        let h = self.font_heights[idx].abs() as f32;
        if (4.0..=60.0).contains(&h) {
            h * 0.85
        } else {
            9.0
        }
    }
}

#[derive(Debug, Clone)]
struct RawSymPin {
    slot: usize,
    name: String,
    start_x: i32,
    start_y: i32,
    #[allow(dead_code)]
    hot_x: i32,
    #[allow(dead_code)]
    hot_y: i32,
    shape: u16,
}

#[derive(Debug, Clone)]
struct RawSymbolDef {
    key: String,
    name: String,
    primitives: Vec<SchPrimitive>,
    box_coords: [i16; 4], // x1, y1, x2, y2
    pins: Vec<RawSymPin>,
    props: BTreeMap<String, String>,
    show_names: bool,
    show_numbers: bool,
}

#[derive(Debug, Clone)]
struct RawDevice {
    #[allow(dead_code)]
    unit_ref: String,
    pin_map: Vec<Option<String>>,
    pin_ignore: Vec<bool>,
}

#[derive(Debug, Clone)]
struct RawPackage {
    name: String,
    footprint: String,
    devices: Vec<RawDevice>,
}

#[derive(Default)]
struct CacheData {
    /// Keyed by both `"{lib}\0{name}"` and plain `"{name}"` (and stripped `_N` alias).
    symbols: HashMap<String, RawSymbolDef>,
    /// Packages keyed by `"{lib}\0{name}"` and plain `"{name}"` (and stripped `_N`).
    packages: HashMap<String, RawPackage>,
}

impl CacheData {
    fn find_symbol(&self, lib: &str, name: &str) -> Option<&RawSymbolDef> {
        if !lib.is_empty() {
            if let Some(s) = self.symbols.get(&format!("{lib}\0{name}")) {
                return Some(s);
            }
        }
        if let Some(s) = self.symbols.get(name) {
            return Some(s);
        }
        let stripped = strip_numeric_suffix_before_dot(name);
        if stripped != name {
            if !lib.is_empty() {
                if let Some(s) = self.symbols.get(&format!("{lib}\0{stripped}")) {
                    return Some(s);
                }
            }
            if let Some(s) = self.symbols.get(&stripped) {
                return Some(s);
            }
        }
        None
    }

    fn find_package(&self, lib: &str, name: &str) -> Option<&RawPackage> {
        if !lib.is_empty() {
            if let Some(p) = self.packages.get(&format!("{lib}\0{name}")) {
                return Some(p);
            }
        }
        if let Some(p) = self.packages.get(name) {
            return Some(p);
        }
        let stripped = strip_trailing_underscore_digits(name);
        if stripped != name {
            if !lib.is_empty() {
                if let Some(p) = self.packages.get(&format!("{lib}\0{stripped}")) {
                    return Some(p);
                }
            }
            if let Some(p) = self.packages.get(stripped) {
                return Some(p);
            }
        }
        None
    }
}

#[derive(Debug, Clone)]
struct RawDisplayProp {
    name_idx: u32,
    x: i16,
    y: i16,
    font_idx: u16,
    rotation: u8,
    display_mode: u16,
}

#[derive(Debug, Clone)]
struct RawAlias {
    x: i32,
    y: i32,
    rotation: u8,
    font_idx: usize,
    name: String,
}

#[derive(Debug, Clone)]
struct RawWire {
    segment_id: u32,
    net_id: u32,
    bus: bool,
    junctions: u8,
    x1: i32,
    y1: i32,
    x2: i32,
    y2: i32,
    aliases: Vec<RawAlias>,
}

#[derive(Debug, Clone)]
struct RawPlacedPin {
    /// Positive 1-based slot; negative means explicitly flagged No-Connect in Capture.
    raw_index: i16,
    x: i32,
    y: i32,
    wire_id: u32,
    net_id: u32,
}

#[derive(Debug, Clone)]
struct RawPlacedPart {
    db_id: u32,
    library_idx: u32,
    pkg_name: String,
    source_package: String,
    section_index: u16,
    reference: String,
    value_idx: u32,
    prefix_props: Vec<(u32, u32)>,
    box_coords: [i16; 4],
    loc_x: i16,
    loc_y: i16,
    rotation: u8,
    mirrored: bool,
    displays: Vec<RawDisplayProp>,
    pins: Vec<RawPlacedPin>,
}

#[derive(Debug, Clone)]
struct RawDrawnBlock {
    db_id: u32,
    reference: String,
    folder: String,
    file: String,
    box_coords: [i16; 4],
    #[allow(dead_code)]
    loc_x: i16,
    #[allow(dead_code)]
    loc_y: i16,
    port_names: Vec<String>,
    pins: Vec<RawPlacedPin>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum RawConnectorKind {
    Global,
    Port,
    OffPage,
}

#[derive(Debug, Clone)]
struct RawConnector {
    kind: RawConnectorKind,
    symbol_name: String,
    pairing_id: u32,
    box_coords: [i16; 4],
    loc_x: i16,
    loc_y: i16,
    rotation: u8,
    mirrored: bool,
    displays: Vec<RawDisplayProp>,
    wire_id: u32,
}

#[derive(Debug, Clone)]
struct RawTitleBlock {
    symbol_name: String,
    loc_x: i16,
    loc_y: i16,
    rotation: u8,
    mirrored: bool,
    displays: Vec<RawDisplayProp>,
    props: Vec<(u32, u32)>,
    page_number: u32,
    page_count: u32,
}

#[derive(Debug, Clone)]
struct RawPage {
    name: String,
    size_name: String,
    width: f32,
    height: f32,
    title_block: Option<RawTitleBlock>,
    net_table: HashMap<u32, Vec<String>>,
    wires: Vec<RawWire>,
    parts: Vec<RawPlacedPart>,
    blocks: Vec<RawDrawnBlock>,
    connectors: Vec<RawConnector>,
    bus_entries: Vec<[f32; 4]>,
    graphics: Vec<SchPrimitive>,
}

#[derive(Debug, Clone, Default)]
struct OccScope {
    parts: HashMap<u32, PartOcc>,
    blocks: HashMap<u32, BlockOcc>,
}

#[derive(Debug, Clone)]
struct PartOcc {
    occurrence_id: u32,
    #[allow(dead_code)]
    db_id: u32,
    reference: String,
    /// Per-pin ordinal (0-based) override of pin number from occurrence's `Number` property.
    pin_number_overrides: HashMap<usize, String>,
    /// Occurrence-level property overrides (from short prefix of type-66).
    props: Vec<(u32, u32)>,
}

#[derive(Debug, Clone)]
struct BlockOcc {
    #[allow(dead_code)]
    occurrence_id: u32,
    #[allow(dead_code)]
    db_id: u32,
    schematic: String,
    reference: String,
    nested: OccScope,
}

// =============================================================================
// String & Geometry Helpers
// =============================================================================

fn strip_numeric_suffix_before_dot(name: &str) -> String {
    if let Some(dot) = name.find('.') {
        let prefix = &name[..dot];
        let suffix = &name[dot..];
        let trimmed = strip_trailing_underscore_digits(prefix);
        format!("{trimmed}{suffix}")
    } else {
        strip_trailing_underscore_digits(name).to_string()
    }
}

fn strip_trailing_underscore_digits(name: &str) -> &str {
    if let Some(idx) = name.rfind('_') {
        let tail = &name[idx + 1..];
        if !tail.is_empty() && tail.bytes().all(|b| b.is_ascii_digit()) {
            return &name[..idx];
        }
    }
    name
}

fn decode_transform_word(word: u16) -> (u8, bool) {
    let rotation = ((word >> 8) & 3) as u8;
    let mirrored = (word & 0x400) != 0;
    (rotation, mirrored)
}

/// Snap upward to a multiple of 10 (Capture placement box alignment rule, verified across 660+ DSNs).
fn snap10(v: f32) -> f32 {
    (v / 10.0).ceil() * 10.0
}

fn axis_extent(lo: f32, hi: f32) -> (f32, f32) {
    if lo >= 0.0 {
        (0.0, snap10(lo + hi))
    } else {
        (lo, lo + snap10(hi - lo))
    }
}

/// Mirror negates x, then each quarter turn counterclockwise (Y down) maps (x, y) -> (y, -x).
fn orient_pt(p: [f32; 2], rotation: u8, mirrored: bool) -> [f32; 2] {
    let x = if mirrored { -p[0] } else { p[0] };
    let y = p[1];
    match rotation & 3 {
        1 => [y, -x],
        2 => [-x, -y],
        3 => [-y, x],
        _ => [x, y],
    }
}

#[derive(Debug, Clone, Copy)]
struct PlacementXform {
    ox: f32,
    oy: f32,
    rotation: u8,
    mirrored: bool,
}

impl PlacementXform {
    fn from_box(box_coords: [i16; 4], loc_x: f32, loc_y: f32, rotation: u8, mirrored: bool) -> Self {
        let x1 = box_coords[0].min(box_coords[2]) as f32;
        let x2 = box_coords[0].max(box_coords[2]) as f32;
        let y1 = box_coords[1].min(box_coords[3]) as f32;
        let y2 = box_coords[1].max(box_coords[3]) as f32;
        let (x_lo, x_hi) = axis_extent(x1, x2);
        let (y_lo, y_hi) = axis_extent(y1, y2);
        let corners = [
            orient_pt([x_lo, y_lo], rotation, mirrored),
            orient_pt([x_hi, y_lo], rotation, mirrored),
            orient_pt([x_lo, y_hi], rotation, mirrored),
            orient_pt([x_hi, y_hi], rotation, mirrored),
        ];
        let min_x = corners.iter().map(|c| c[0]).fold(f32::INFINITY, f32::min);
        let min_y = corners.iter().map(|c| c[1]).fold(f32::INFINITY, f32::min);
        Self {
            ox: loc_x - min_x,
            oy: loc_y - min_y,
            rotation,
            mirrored,
        }
    }

    fn apply(&self, p: [f32; 2]) -> [f32; 2] {
        let [x, y] = orient_pt(p, self.rotation, self.mirrored);
        [x + self.ox, y + self.oy]
    }
}

fn translate_prim(p: SchPrimitive, dx: f32, dy: f32) -> SchPrimitive {
    match p {
        SchPrimitive::Line { x1, y1, x2, y2 } => SchPrimitive::Line {
            x1: x1 + dx,
            y1: y1 + dy,
            x2: x2 + dx,
            y2: y2 + dy,
        },
        SchPrimitive::Rect { x1, y1, x2, y2, filled } => SchPrimitive::Rect {
            x1: x1 + dx,
            y1: y1 + dy,
            x2: x2 + dx,
            y2: y2 + dy,
            filled,
        },
        SchPrimitive::Ellipse { x1, y1, x2, y2, filled } => SchPrimitive::Ellipse {
            x1: x1 + dx,
            y1: y1 + dy,
            x2: x2 + dx,
            y2: y2 + dy,
            filled,
        },
        SchPrimitive::Arc {
            x1,
            y1,
            x2,
            y2,
            start_x,
            start_y,
            end_x,
            end_y,
        } => SchPrimitive::Arc {
            x1: x1 + dx,
            y1: y1 + dy,
            x2: x2 + dx,
            y2: y2 + dy,
            start_x: start_x + dx,
            start_y: start_y + dy,
            end_x: end_x + dx,
            end_y: end_y + dy,
        },
        SchPrimitive::Polygon { points, filled } => SchPrimitive::Polygon {
            points: points.into_iter().map(|[x, y]| [x + dx, y + dy]).collect(),
            filled,
        },
        SchPrimitive::Polyline { points } => SchPrimitive::Polyline {
            points: points.into_iter().map(|[x, y]| [x + dx, y + dy]).collect(),
        },
        SchPrimitive::Bezier { points } => SchPrimitive::Bezier {
            points: points.into_iter().map(|[x, y]| [x + dx, y + dy]).collect(),
        },
        SchPrimitive::Text {
            x,
            y,
            text,
            font_size,
            rotation,
        } => SchPrimitive::Text {
            x: x + dx,
            y: y + dy,
            text,
            font_size,
            rotation,
        },
    }
}

fn transform_prim(p: &SchPrimitive, xf: PlacementXform) -> SchPrimitive {
    match p {
        SchPrimitive::Line { x1, y1, x2, y2 } => {
            let [a, b] = xf.apply([*x1, *y1]);
            let [c, d] = xf.apply([*x2, *y2]);
            SchPrimitive::Line {
                x1: a,
                y1: b,
                x2: c,
                y2: d,
            }
        }
        SchPrimitive::Rect { x1, y1, x2, y2, filled } => {
            let pts = vec![
                xf.apply([*x1, *y1]),
                xf.apply([*x2, *y1]),
                xf.apply([*x2, *y2]),
                xf.apply([*x1, *y2]),
            ];
            SchPrimitive::Polygon {
                points: pts,
                filled: *filled,
            }
        }
        SchPrimitive::Ellipse { x1, y1, x2, y2, filled } => {
            let [a, b] = xf.apply([*x1, *y1]);
            let [c, d] = xf.apply([*x2, *y2]);
            SchPrimitive::Ellipse {
                x1: a.min(c),
                y1: b.min(d),
                x2: a.max(c),
                y2: b.max(d),
                filled: *filled,
            }
        }
        SchPrimitive::Arc {
            x1,
            y1,
            x2,
            y2,
            start_x,
            start_y,
            end_x,
            end_y,
        } => {
            let [a, b] = xf.apply([*x1, *y1]);
            let [c, d] = xf.apply([*x2, *y2]);
            let [sx, sy] = xf.apply([*start_x, *start_y]);
            let [ex, ey] = xf.apply([*end_x, *end_y]);
            SchPrimitive::Arc {
                x1: a.min(c),
                y1: b.min(d),
                x2: a.max(c),
                y2: b.max(d),
                start_x: sx,
                start_y: sy,
                end_x: ex,
                end_y: ey,
            }
        }
        SchPrimitive::Polygon { points, filled } => SchPrimitive::Polygon {
            points: points.iter().map(|&pt| xf.apply(pt)).collect(),
            filled: *filled,
        },
        SchPrimitive::Polyline { points } => SchPrimitive::Polyline {
            points: points.iter().map(|&pt| xf.apply(pt)).collect(),
        },
        SchPrimitive::Bezier { points } => SchPrimitive::Bezier {
            points: points.iter().map(|&pt| xf.apply(pt)).collect(),
        },
        SchPrimitive::Text {
            x,
            y,
            text,
            font_size,
            rotation,
        } => {
            let [nx, ny] = xf.apply([*x, *y]);
            SchPrimitive::Text {
                x: nx,
                y: ny,
                text: text.clone(),
                font_size: *font_size,
                rotation: (*rotation + xf.rotation) & 3,
            }
        }
    }
}

fn on_segment(px: i32, py: i32, ax: i32, ay: i32, bx: i32, by: i32) -> bool {
    let cross = (px as i64 - ax as i64) * (by as i64 - ay as i64)
        - (py as i64 - ay as i64) * (bx as i64 - ax as i64);
    if cross != 0 {
        return false;
    }
    ax.min(bx) <= px && px <= ax.max(bx) && ay.min(by) <= py && py <= ay.max(by)
}

fn box_covers_non_corner(b: [i16; 4], px: i32, py: i32) -> bool {
    let min_x = b[0].min(b[2]) as i32;
    let max_x = b[0].max(b[2]) as i32;
    let min_y = b[1].min(b[3]) as i32;
    let max_y = b[1].max(b[3]) as i32;
    if px < min_x || px > max_x || py < min_y || py > max_y {
        return false;
    }
    let is_corner = (px == min_x || px == max_x) && (py == min_y || py == max_y);
    !is_corner
}

fn parse_pack_shorts(v: &str) -> Vec<Vec<String>> {
    let mut out = Vec::new();
    for group in v.split(')') {
        let g = group.trim().trim_start_matches('(').trim();
        if g.is_empty() {
            continue;
        }
        let names: Vec<String> = g
            .split(',')
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(String::from)
            .collect();
        if names.len() > 1 {
            out.push(names);
        }
    }
    out
}

/// Natural numeric sort comparator (e.g. `R2 < R10`, `PAGE2 < PAGE10`).
pub fn natural_cmp(a: &str, b: &str) -> std::cmp::Ordering {
    let ab = a.as_bytes();
    let bb = b.as_bytes();
    let (mut i, mut j) = (0usize, 0usize);
    while i < ab.len() && j < bb.len() {
        if ab[i].is_ascii_digit() && bb[j].is_ascii_digit() {
            let i0 = i;
            while i < ab.len() && ab[i].is_ascii_digit() {
                i += 1;
            }
            let j0 = j;
            while j < bb.len() && bb[j].is_ascii_digit() {
                j += 1;
            }
            let sa = a[i0..i].trim_start_matches('0');
            let sb = b[j0..j].trim_start_matches('0');
            match sa.len().cmp(&sb.len()).then_with(|| sa.cmp(sb)) {
                std::cmp::Ordering::Equal => {
                    // Tie-break by original digit length
                    if (i - i0) != (j - j0) {
                        return (i - i0).cmp(&(j - j0));
                    }
                }
                ord => return ord,
            }
        } else {
            let ca = ab[i].to_ascii_uppercase();
            let cb = bb[j].to_ascii_uppercase();
            if ca != cb {
                return ca.cmp(&cb);
            }
            i += 1;
            j += 1;
        }
    }
    ab.len().cmp(&bb.len()).then_with(|| a.cmp(b))
}

// =============================================================================
// Library Stream Parser
// =============================================================================

fn parse_library_stream(buf: &[u8]) -> Result<LibraryInfo, String> {
    let mut r = BinReader::new(buf);
    if r.len() < 50 {
        return Err(format!("Library 流过短 ({} bytes)", r.len()));
    }
    let intro_raw = r.read_bytes(32)?;
    let intro_end = intro_raw.iter().position(|&b| b == 0).unwrap_or(32);
    let intro = decode_capture_str(&intro_raw[..intro_end]);
    if !intro.starts_with("OrCAD Windows Design") {
        return Err(format!("非 OrCAD Capture 设计文件 (Library 头: {intro:?})"));
    }

    let major = r.read_u16()?;
    let minor = r.read_u16()?;
    if major < 3 {
        return Err(format!(
            "该 .DSN 为旧版 Capture 格式 (v{major}.{minor})，仅支持 v3.x 及以上格式。请在较新版 OrCAD Capture 中另存后再对比。"
        ));
    }
    r.skip(12)?; // create_date, modify_date, 4 zero bytes

    let font_count = r.read_u16()? as usize;
    let mut font_heights = Vec::new();
    if font_count > 1 {
        for _ in 0..(font_count - 1) {
            let start = r.tell();
            let lf_height = r.read_i32()?;
            font_heights.push(lf_height);
            r.seek(start + LOGFONT_SIZE)?;
        }
    }

    let some_len = r.read_u16()? as usize;
    r.skip(some_len * 2)?;
    r.skip(8)?;

    for _ in 0..8 {
        let _ = r.read_lzt()?;
    }
    r.skip(PAGE_SETTINGS_SIZE)?;

    let str_count = r.read_u32()? as usize;
    if str_count > buf.len() {
        return Err(format!("字符串表条目异常 ({str_count})"));
    }
    let mut strs = Vec::with_capacity(str_count);
    for _ in 0..str_count {
        strs.push(r.read_lzt()?);
    }

    let mut root_schematic = String::new();
    if let Ok(alias_count) = r.read_u16() {
        let mut ok = true;
        for _ in 0..alias_count {
            if r.read_lzt().is_err() || r.read_lzt().is_err() {
                ok = false;
                break;
            }
        }
        if ok && r.skip(8).is_ok() {
            if let Ok(root) = r.read_lzt() {
                root_schematic = root;
            }
        }
    }

    Ok(LibraryInfo {
        major,
        minor,
        strs,
        root_schematic,
        font_heights,
    })
}

// =============================================================================
// Primitive & Symbol Graphic Parsers
// =============================================================================

fn read_points_yx(r: &mut BinReader<'_>) -> Result<Vec<[f32; 2]>, String> {
    let n = r.read_u16()? as usize;
    let mut pts = Vec::with_capacity(n);
    for _ in 0..n {
        let y = r.read_i16()? as f32;
        let x = r.read_i16()? as f32;
        pts.push([x, y]);
    }
    Ok(pts)
}

fn read_prim_body(r: &mut BinReader<'_>, kind: u8, lib: &LibraryInfo) -> Result<Option<SchPrimitive>, String> {
    match kind {
        40 | 43 => {
            let x1 = r.read_i32()? as f32;
            let y1 = r.read_i32()? as f32;
            let x2 = r.read_i32()? as f32;
            let y2 = r.read_i32()? as f32;
            r.skip(8)?; // line style, line width
            let fill = r.read_u32()?;
            let filled = fill == 0;
            if kind == 40 {
                Ok(Some(SchPrimitive::Rect { x1, y1, x2, y2, filled }))
            } else {
                Ok(Some(SchPrimitive::Ellipse { x1, y1, x2, y2, filled }))
            }
        }
        41 => {
            let x1 = r.read_i32()? as f32;
            let y1 = r.read_i32()? as f32;
            let x2 = r.read_i32()? as f32;
            let y2 = r.read_i32()? as f32;
            Ok(Some(SchPrimitive::Line { x1, y1, x2, y2 }))
        }
        42 => {
            let x1 = r.read_i32()? as f32;
            let y1 = r.read_i32()? as f32;
            let x2 = r.read_i32()? as f32;
            let y2 = r.read_i32()? as f32;
            let start_x = r.read_i32()? as f32;
            let start_y = r.read_i32()? as f32;
            let end_x = r.read_i32()? as f32;
            let end_y = r.read_i32()? as f32;
            Ok(Some(SchPrimitive::Arc {
                x1,
                y1,
                x2,
                y2,
                start_x,
                start_y,
                end_x,
                end_y,
            }))
        }
        44 => {
            r.skip(8)?; // line style, line width
            let fill = r.read_u32()?;
            r.skip(4)?; // hatch
            let points = read_points_yx(r)?;
            Ok(Some(SchPrimitive::Polygon {
                points,
                filled: fill == 0,
            }))
        }
        45 | 87 => {
            r.skip(8)?;
            let points = read_points_yx(r)?;
            if kind == 45 {
                Ok(Some(SchPrimitive::Polyline { points }))
            } else {
                Ok(Some(SchPrimitive::Bezier { points }))
            }
        }
        46 => {
            r.skip(16)?; // text box
            let x = r.read_i32()? as f32;
            let y = r.read_i32()? as f32;
            let font_word = r.read_u32()?;
            let font_idx = (font_word & 0xFFFF) as usize;
            let text = r.read_lzt()?;
            Ok(Some(SchPrimitive::Text {
                x,
                y,
                text,
                font_size: lib.font_size(font_idx),
                rotation: 0,
            }))
        }
        _ => Ok(None),
    }
}

fn read_symbol_vector(r: &mut BinReader<'_>, lib: &LibraryInfo, out: &mut Vec<SchPrimitive>) -> Result<(), String> {
    r.skip(1)?; // selector byte 48
    let _ = auto_read_prefixes(r, None)?;
    read_preamble(r);
    let dx = r.read_i16()? as f32;
    let dy = r.read_i16()? as f32;
    let children = r.read_u16()? as usize;
    for _ in 0..children {
        let start = r.tell();
        let kind = r.read_u16()? as u8;
        r.skip(1)?;
        let length = r.read_u32()? as usize;
        r.skip(4)?;
        if let Ok(Some(prim)) = read_prim_body(r, kind, lib) {
            out.push(translate_prim(prim, dx, dy));
        }
        let next = start + 1 + 2 + length + 8;
        r.seek(next)?;
    }
    let _ = r.read_lzt()?; // vector name
    Ok(())
}

fn read_primitive_list(r: &mut BinReader<'_>, lib: &LibraryInfo) -> Result<Vec<SchPrimitive>, String> {
    let count = r.read_u16()? as usize;
    let mut out = Vec::new();
    for _ in 0..count {
        let start = r.tell();
        let kind = r.peek_u8()?;
        if kind == 48 {
            read_symbol_vector(r, lib, &mut out)?;
            continue;
        }
        r.skip(2)?; // kind + repeat
        let length = r.read_u32()? as usize;
        r.skip(4)?; // reserved
        if let Ok(Some(prim)) = read_prim_body(r, kind, lib) {
            out.push(prim);
        }
        let next = start + 2 + length + 8;
        r.seek(next)?;
    }
    Ok(out)
}

fn read_box_yx(r: &mut BinReader<'_>) -> Result<[i16; 4], String> {
    let y1 = r.read_i16()?;
    let x1 = r.read_i16()?;
    let y2 = r.read_i16()?;
    let x2 = r.read_i16()?;
    Ok([x1, y1, x2, y2])
}

fn parse_display_prop(r: &mut BinReader<'_>) -> Result<RawDisplayProp, String> {
    let mut pr = auto_read_prefixes(r, Some(TYPE_SYMBOL_DISPLAY_PROP))?;
    read_preamble(r);
    pr.future.checkpoint(r.tell());
    let name_idx = r.read_u32()?;
    let x = r.read_i16()?;
    let y = r.read_i16()?;
    let rf = r.read_u16()?;
    let font_idx = rf & 0x3FFF;
    let rotation = (rf >> 14) as u8;
    let _color = r.read_u8()?;
    let _opaque = r.read_u8()?;
    let display_mode = r.read_u16()?;
    pr.future.checkpoint(r.tell());
    pr.future.read_rest_of_structure(r)?;
    Ok(RawDisplayProp {
        name_idx,
        x,
        y,
        font_idx,
        rotation,
        display_mode,
    })
}

fn parse_symbol_pin(r: &mut BinReader<'_>, slot: usize) -> Result<RawSymPin, String> {
    let mut pr = auto_read_prefixes(r, None)?;
    if pr.struct_type != TYPE_SYM_PIN_SCALAR && pr.struct_type != TYPE_SYM_PIN_BUS {
        return Err(format!("expected symbol pin, got type {}", pr.struct_type));
    }
    read_preamble(r);
    pr.future.checkpoint(r.tell());
    let name = r.read_lzt()?;
    let start_x = r.read_i32()?;
    let start_y = r.read_i32()?;
    let hot_x = r.read_i32()?;
    let hot_y = r.read_i32()?;
    let shape = r.read_u16()?;
    r.skip(2)?; // opaque word
    let _pin_type = r.read_u32()?;
    r.skip(4)?; // type tag + opaque
    let len_sdps = r.read_u16()? as usize;
    for _ in 0..len_sdps {
        let _ = parse_display_prop(r)?;
    }
    pr.future.read_rest_of_structure(r)?;
    Ok(RawSymPin {
        slot,
        name,
        start_x,
        start_y,
        hot_x,
        hot_y,
        shape,
    })
}

/// Parse any symbol-shaped record (types 24, 33, 34, 35, 64, 75) with both primitives and pins.
fn parse_symbol_record(buf: &[u8], lib: &LibraryInfo, key: String) -> Result<RawSymbolDef, String> {
    let mut r = BinReader::new(buf);
    let mut pr = auto_read_prefixes(&mut r, None)?;
    let props = lib.props(&pr.properties);
    read_preamble(&mut r);
    let body_start = r.tell();
    pr.future.checkpoint(body_start);

    let name = r.read_lzt()?;
    let _src_lib = r.read_lzt()?;
    pr.future.checkpoint(r.tell());
    let _color = r.read_u32()?;

    let prim_pos = r.tell();
    let mut primitives = Vec::new();
    let mut box_coords = [0i16; 4];

    // Primary path: read primitive list directly (handles SymbolVector & exact framing)
    let mut pins_pos_known = false;
    if let Ok(prims) = read_primitive_list(&mut r, lib) {
        if let (Ok(x1), Ok(y1), Ok(x2), Ok(y2)) = (r.read_i16(), r.read_i16(), r.read_i16(), r.read_i16()) {
            primitives = prims;
            box_coords = [x1, y1, x2, y2];
            pins_pos_known = true;
        }
    }

    // Fallback path: jump via FutureData checkpoint boundary if an unknown primitive appeared
    if !pins_pos_known {
        let _ = r.seek(prim_pos);
        let _ = r.read_u16(); // count
        let _ = pr.future.skip_to_next_boundary(&mut r);
        let boundary = r.tell();
        if boundary >= body_start + 8 {
            let mut bx = BinReader::new(&buf[boundary - 8..boundary]);
            if let (Ok(x1), Ok(y1), Ok(x2), Ok(y2)) = (bx.read_i16(), bx.read_i16(), bx.read_i16(), bx.read_i16()) {
                box_coords = [x1, y1, x2, y2];
            }
        }
    }

    let mut pins = Vec::new();
    if let Ok(slots) = r.read_u16() {
        for slot in 0..(slots as usize) {
            match r.peek_u8() {
                Ok(0x00) => {
                    let _ = r.skip(1);
                }
                Ok(TYPE_SYM_PIN_SCALAR) | Ok(TYPE_SYM_PIN_BUS) => {
                    if let Ok(sp) = parse_symbol_pin(&mut r, slot) {
                        pins.push(sp);
                    } else {
                        break;
                    }
                }
                Ok(_) => {
                    if skip_structure(&mut r).is_err() {
                        break;
                    }
                }
                Err(_) => break,
            }
        }
    }

    // Read pin-name / pin-number visibility flags at tail of LibraryPart (type 24)
    let mut show_names = true;
    let mut show_numbers = true;
    let end = pr.future.max_stop(buf.len()).min(buf.len());
    if pr.struct_type == TYPE_LIBRARY_PART && end >= body_start + 2 {
        let flags = u16::from_le_bytes([buf[end - 2], buf[end - 1]]);
        show_names = (flags & 1) != 0;
        show_numbers = (flags & 4) == 0;
    }

    Ok(RawSymbolDef {
        key,
        name,
        primitives,
        box_coords,
        pins,
        props,
        show_names,
        show_numbers,
    })
}

fn parse_device(r: &mut BinReader<'_>) -> Result<RawDevice, String> {
    let mut pr = auto_read_prefixes(r, Some(TYPE_DEVICE))?;
    read_preamble(r);
    pr.future.checkpoint(r.tell());
    let unit_ref = r.read_lzt()?;
    let _cell_name = r.read_lzt()?;
    let pin_count = r.read_u16()? as usize;
    let mut pin_map = Vec::with_capacity(pin_count);
    let mut pin_ignore = Vec::with_capacity(pin_count);
    for _ in 0..pin_count {
        let pos = r.tell();
        let raw_len = r.read_i16()?;
        if raw_len == -1 {
            pin_map.push(None);
            pin_ignore.push(false);
            continue;
        }
        r.seek(pos)?;
        let pin_num = r.read_lzt()?;
        let cfg = r.read_u8()?;
        pin_map.push(Some(pin_num));
        pin_ignore.push((cfg & 0x80) != 0);
    }
    pr.future.read_rest_of_structure(r)?;
    Ok(RawDevice {
        unit_ref,
        pin_map,
        pin_ignore,
    })
}

fn parse_package(r: &mut BinReader<'_>) -> Result<RawPackage, String> {
    let mut pr = auto_read_prefixes(r, Some(TYPE_PACKAGE))?;
    read_preamble(r);
    pr.future.checkpoint(r.tell());
    let name = r.read_lzt()?;
    let _src_lib = r.read_lzt()?;
    pr.future.checkpoint(r.tell());
    let _ref_prefix = r.read_lzt()?;
    let _unknown = r.read_lzt()?;
    let footprint = r.read_lzt()?;
    let dev_count = r.read_u16()? as usize;
    let mut devices = Vec::with_capacity(dev_count);
    for _ in 0..dev_count {
        devices.push(parse_device(r)?);
    }
    pr.future.read_rest_of_structure(r)?;
    Ok(RawPackage {
        name,
        footprint,
        devices,
    })
}

fn index_package(cache: &mut CacheData, lib_path: &str, pkg: RawPackage) {
    if pkg.name.is_empty() {
        return;
    }
    let name = pkg.name.clone();
    let stripped = strip_trailing_underscore_digits(&name).to_string();
    if !lib_path.is_empty() {
        cache
            .packages
            .entry(format!("{lib_path}\0{name}"))
            .or_insert_with(|| pkg.clone());
        if stripped != name {
            cache
                .packages
                .entry(format!("{lib_path}\0{stripped}"))
                .or_insert_with(|| pkg.clone());
        }
    }
    cache.packages.entry(name.clone()).or_insert_with(|| pkg.clone());
    if stripped != name {
        cache.packages.entry(stripped).or_insert(pkg);
    }
}

fn index_symbol(cache: &mut CacheData, lib_path: &str, group_name: &str, sym: RawSymbolDef) {
    let name = if !group_name.is_empty() {
        group_name.to_string()
    } else {
        sym.name.clone()
    };
    let stripped = strip_numeric_suffix_before_dot(&name);
    if !lib_path.is_empty() {
        cache
            .symbols
            .entry(format!("{lib_path}\0{name}"))
            .or_insert_with(|| sym.clone());
        if stripped != name {
            cache
                .symbols
                .entry(format!("{lib_path}\0{stripped}"))
                .or_insert_with(|| sym.clone());
        }
    }
    cache.symbols.entry(name.clone()).or_insert_with(|| sym.clone());
    if stripped != name {
        cache.symbols.entry(stripped).or_insert(sym);
    }
}

fn parse_cache_stream(buf: &[u8], lib: &LibraryInfo) -> CacheData {
    let mut cache = CacheData::default();
    if buf.len() <= 10 {
        return cache;
    }

    // Walk the 5 Cache directory tables (docs/cadence-dsn-format.md §5.1)
    let walk_res = (|| -> Result<(), String> {
        let mut r = BinReader::new(buf);
        for _table in 0..5 {
            if r.is_eof() {
                break;
            }
            let groups = r.read_u16()? as usize;
            for _ in 0..groups {
                let name = r.read_lzt()?;
                let variants = r.read_u16()? as usize;
                for v_idx in 0..variants {
                    let src_lib = r.read_lzt()?;
                    r.skip(8)?; // timestamps/ids
                    let rec_type = r.read_u16()? as u8;
                    let start = r.tell();
                    if start + 5 > buf.len() {
                        return Err("cache record header truncated".to_string());
                    }
                    let rec_len = u32::from_le_bytes([
                        buf[start + 1],
                        buf[start + 2],
                        buf[start + 3],
                        buf[start + 4],
                    ]) as usize;
                    let end = start + 9 + rec_len;
                    if end > buf.len() {
                        return Err(format!("cache record at 0x{start:X} exceeds stream"));
                    }
                    let slice = &buf[start..end];
                    match rec_type {
                        TYPE_PACKAGE => {
                            let mut pr = BinReader::new(slice);
                            if let Ok(pkg) = parse_package(&mut pr) {
                                index_package(&mut cache, &src_lib, pkg);
                            }
                        }
                        TYPE_LIBRARY_PART
                        | TYPE_GLOBAL_SYMBOL
                        | TYPE_PORT_SYMBOL
                        | TYPE_OFFPAGE_SYMBOL
                        | TYPE_TITLE_BLOCK_SYMBOL
                        | 75 => {
                            let sym_key = if v_idx == 0 {
                                name.clone()
                            } else {
                                format!("{name}#{v_idx}")
                            };
                            if let Ok(sym) = parse_symbol_record(slice, lib, sym_key) {
                                index_symbol(&mut cache, &src_lib, &name, sym);
                            }
                        }
                        _ => {}
                    }
                    r.seek(end)?;
                }
            }
        }
        Ok(())
    })();

    // Brute-force fallback scan on preamble magic if sequential table walk stopped early
    if walk_res.is_err() {
        scan_cache_fallback(buf, lib, &mut cache);
    }

    cache
}

fn scan_cache_fallback(buf: &[u8], lib: &LibraryInfo, cache: &mut CacheData) {
    let mut pos = 0usize;
    while pos + 10 < buf.len() {
        let Some(rel) = buf[pos..].windows(4).position(|w| w == PREAMBLE_MAGIC) else {
            break;
        };
        let magic_idx = pos + rel;
        let mut advanced = false;
        for pairs in 0..=64usize {
            let need = 3 + 8 * pairs;
            if magic_idx < need {
                break;
            }
            let short_at = magic_idx - need;
            let t = buf[short_at];
            if t != TYPE_PACKAGE
                && t != TYPE_LIBRARY_PART
                && t != TYPE_GLOBAL_SYMBOL
                && t != TYPE_PORT_SYMBOL
                && t != TYPE_OFFPAGE_SYMBOL
                && t != TYPE_TITLE_BLOCK_SYMBOL
            {
                continue;
            }
            let p_cnt = i16::from_le_bytes([buf[short_at + 1], buf[short_at + 2]]);
            if p_cnt as usize != pairs {
                continue;
            }
            for long_n in 0..=10usize {
                if short_at < 9 * long_n {
                    break;
                }
                let start = short_at - 9 * long_n;
                if long_n > 0 && buf[start] != t {
                    break;
                }
                let slice = &buf[start..];
                if t == TYPE_PACKAGE {
                    let mut r = BinReader::new(slice);
                    if let Ok(pkg) = parse_package(&mut r) {
                        pos = start + r.tell();
                        index_package(cache, "", pkg);
                        advanced = true;
                        break;
                    }
                } else if let Ok(sym) = parse_symbol_record(slice, lib, format!("sym_{start}")) {
                    let nm = sym.name.clone();
                    index_symbol(cache, "", &nm, sym);
                    pos = magic_idx + 4;
                    advanced = true;
                    break;
                }
            }
            if advanced {
                break;
            }
        }
        if !advanced {
            pos = magic_idx + 1;
        }
    }
}

/// Also parse `Packages/*` streams as secondary pin-map & symbol source (just like `universal-netlist`).
fn merge_packages_streams(container: &DsnContainer, lib: &LibraryInfo, cache: &mut CacheData) {
    for (path, data) in &container.streams {
        if !path.starts_with("Packages/") {
            continue;
        }
        let mut r = BinReader::new(data);
        let Ok(len_cells) = r.read_u16() else {
            continue;
        };
        for _ in 0..len_cells {
            if skip_structure(&mut r).is_err() {
                break;
            }
            let Ok(len_lps) = r.read_u16() else {
                break;
            };
            for _ in 0..len_lps {
                let start = r.tell();
                if let Ok(sym) = parse_symbol_record(&data[start..], lib, format!("pkg_{start}")) {
                    let nm = sym.name.clone();
                    index_symbol(cache, "", &nm, sym);
                }
                let _ = r.seek(start);
                if skip_structure(&mut r).is_err() {
                    break;
                }
            }
        }
        if let Ok(pkg) = parse_package(&mut r) {
            index_package(cache, "", pkg);
        }
    }
}

// =============================================================================
// Page Stream Parser
// =============================================================================

fn skip_t0x34(r: &mut BinReader<'_>) -> Result<(), String> {
    r.skip(9)?;
    r.skip(4)?; // id
    let _ = r.read_lzt()?;
    r.skip(16)?;
    Ok(())
}

fn skip_t0x35(r: &mut BinReader<'_>) -> Result<(), String> {
    skip_t0x34(r)?;
    let n = r.read_u16()? as usize;
    r.skip(n * 4)?;
    Ok(())
}

fn parse_alias(r: &mut BinReader<'_>) -> Result<RawAlias, String> {
    let mut pr = auto_read_prefixes(r, Some(TYPE_ALIAS))?;
    read_preamble(r);
    pr.future.checkpoint(r.tell());
    let x = r.read_i32()?;
    let y = r.read_i32()?;
    let _color = r.read_u32()?;
    let rotation = (r.read_u32()? & 3) as u8;
    let font_idx = r.read_u32()? as usize;
    let name = r.read_lzt()?;
    pr.future.read_rest_of_structure(r)?;
    Ok(RawAlias {
        x,
        y,
        rotation,
        font_idx,
        name,
    })
}

fn parse_wire(r: &mut BinReader<'_>) -> Result<RawWire, String> {
    let mut pr = auto_read_prefixes(r, None)?;
    if pr.struct_type != TYPE_WIRE_SCALAR && pr.struct_type != TYPE_WIRE_BUS {
        return Err(format!("expected wire, got type {}", pr.struct_type));
    }
    read_preamble(r);
    pr.future.checkpoint(r.tell());
    let segment_id = r.read_u32()?;
    let net_id = r.read_u32()?;
    let _color = r.read_u32()?;
    let x1 = r.read_i32()?;
    let y1 = r.read_i32()?;
    let x2 = r.read_i32()?;
    let y2 = r.read_i32()?;
    let junctions = r.read_u8()?;
    let len_aliases = r.read_u16()? as usize;
    let mut aliases = Vec::with_capacity(len_aliases);
    for _ in 0..len_aliases {
        aliases.push(parse_alias(r)?);
    }
    let len_sdps = r.read_u16()? as usize;
    for _ in 0..len_sdps {
        let _ = parse_display_prop(r)?;
    }
    r.skip(8)?; // lineWidth, lineStyle
    pr.future.read_rest_of_structure(r)?;
    Ok(RawWire {
        segment_id,
        net_id,
        bus: pr.struct_type == TYPE_WIRE_BUS,
        junctions,
        x1,
        y1,
        x2,
        y2,
        aliases,
    })
}

fn parse_placed_pin(r: &mut BinReader<'_>) -> Result<RawPlacedPin, String> {
    let mut pr = auto_read_prefixes(r, None)?;
    if pr.struct_type != TYPE_PIN_SCALAR && pr.struct_type != TYPE_PIN_DRAWN {
        return Err(format!("expected pin T0x10/T0x11, got {}", pr.struct_type));
    }
    read_preamble(r);
    pr.future.checkpoint(r.tell());
    let raw_index = r.read_i16()?;
    let x = r.read_i16()? as i32;
    let y = r.read_i16()? as i32;
    let wire_id = r.read_u32()?;
    let net_id = r.read_u32()?;
    let len_sdps = r.read_u16()? as usize;
    for _ in 0..len_sdps {
        let _ = parse_display_prop(r)?;
    }
    pr.future.read_rest_of_structure(r)?;
    Ok(RawPlacedPin {
        raw_index,
        x,
        y,
        wire_id,
        net_id,
    })
}

fn parse_placed_part(r: &mut BinReader<'_>) -> Result<RawPlacedPart, String> {
    let mut pr = auto_read_prefixes(r, Some(TYPE_PLACED_INSTANCE))?;
    read_preamble(r);
    pr.future.checkpoint(r.tell());
    let _inst_name_idx = r.read_u32()?;
    let library_idx = r.read_u32()?;
    let pkg_name = r.read_lzt()?;
    let db_id = r.read_u32()?;
    let box_coords = read_box_yx(r)?;
    let loc_x = r.read_i16()?;
    let loc_y = r.read_i16()?;
    let (rotation, mirrored) = decode_transform_word(r.read_u16()?);
    r.skip(2)?; // type echo + reserved
    let len_sdps = r.read_u16()? as usize;
    let mut displays = Vec::with_capacity(len_sdps);
    for _ in 0..len_sdps {
        displays.push(parse_display_prop(r)?);
    }
    r.skip(1)?;
    pr.future.checkpoint(r.tell());
    let reference = r.read_lzt()?;
    let value_idx = r.read_u32()?;
    r.skip(10)?;
    let len_pins = r.read_u16()? as usize;
    let mut pins = Vec::with_capacity(len_pins);
    for _ in 0..len_pins {
        pins.push(parse_placed_pin(r)?);
    }
    pr.future.checkpoint(r.tell());
    let source_package = r.read_lzt()?;
    let section_index = r.read_u16()?;
    pr.future.read_rest_of_structure(r)?;

    Ok(RawPlacedPart {
        db_id,
        library_idx,
        pkg_name,
        source_package,
        section_index,
        reference,
        value_idx,
        prefix_props: pr.properties,
        box_coords,
        loc_x,
        loc_y,
        rotation,
        mirrored,
        displays,
        pins,
    })
}

fn parse_drawn_block(r: &mut BinReader<'_>, lib: &LibraryInfo) -> Result<RawDrawnBlock, String> {
    let mut pr = auto_read_prefixes(r, Some(TYPE_DRAWN_INSTANCE))?;
    read_preamble(r);
    pr.future.checkpoint(r.tell());
    r.skip(8)?;
    let _pkg = r.read_lzt()?;
    let db_id = r.read_u32()?;
    let box_coords = read_box_yx(r)?;
    let loc_x = r.read_i16()?;
    let loc_y = r.read_i16()?;
    r.skip(4)?;
    let len_sdps = r.read_u16()? as usize;
    for _ in 0..len_sdps {
        let _ = parse_display_prop(r)?;
    }
    pr.future.checkpoint(r.tell());

    let mut port_names = Vec::new();
    if r.read_u8()? == 0x18 {
        let iface_start = r.tell();
        if let Ok(sym) = parse_symbol_record(&r.slice()[iface_start..], lib, format!("blk_{db_id}")) {
            port_names = sym.pins.into_iter().map(|p| p.name).collect();
        }
        let _ = r.seek(iface_start);
        skip_structure(r)?;
    }

    // Jump to second-to-last stop if needed (some files carry trailing interface metadata)
    let stops = pr.future.sorted_stops();
    let reference = r.read_lzt().unwrap_or_default();
    let folder = lib.str(r.read_u32().unwrap_or(0)).to_string();
    let file = lib.str(r.read_u32().unwrap_or(0)).to_string();
    let mut pins = Vec::new();
    if r.skip(6).is_ok() {
        if let Ok(len_pins) = r.read_u16() {
            for _ in 0..len_pins {
                if let Ok(p) = parse_placed_pin(r) {
                    pins.push(p);
                } else {
                    break;
                }
            }
        }
    }
    let _ = stops;
    pr.future.read_rest_of_structure(r)?;

    Ok(RawDrawnBlock {
        db_id,
        reference,
        folder,
        file,
        box_coords,
        loc_x,
        loc_y,
        port_names,
        pins,
    })
}

fn parse_graphic_inst_base(
    r: &mut BinReader<'_>,
    future: &mut FutureDataList,
) -> Result<(u32, String, [i16; 4], i16, i16, u8, bool, Vec<RawDisplayProp>), String> {
    read_preamble(r);
    future.checkpoint(r.tell());
    let pairing_id = r.read_u32()?;
    let _lib_idx = r.read_u32()?;
    let symbol_name = r.read_lzt()?;
    let _db_id = r.read_u32()?;
    let box_coords = read_box_yx(r)?;
    let loc_x = r.read_i16()?;
    let loc_y = r.read_i16()?;
    let (rotation, mirrored) = decode_transform_word(r.read_u16()?);
    r.skip(2)?;
    let len_sdps = r.read_u16()? as usize;
    let mut displays = Vec::with_capacity(len_sdps);
    for _ in 0..len_sdps {
        displays.push(parse_display_prop(r)?);
    }
    let flag = r.read_u8()?;
    if flag == TYPE_STH_IN_PAGES_0 {
        skip_structure(r)?;
    }
    future.checkpoint(r.tell());
    Ok((
        pairing_id,
        symbol_name,
        box_coords,
        loc_x,
        loc_y,
        rotation,
        mirrored,
        displays,
    ))
}

fn parse_title_block(r: &mut BinReader<'_>) -> Result<RawTitleBlock, String> {
    let mut pr = auto_read_prefixes(r, Some(TYPE_TITLE_BLOCK))?;
    let (
        _pairing_id,
        symbol_name,
        _box_coords,
        loc_x,
        loc_y,
        rotation,
        mirrored,
        displays,
    ) = parse_graphic_inst_base(r, &mut pr.future)?;
    r.skip(4)?;
    let page_count = r.read_u32()?;
    let page_number = r.read_u32()?;
    pr.future.read_rest_of_structure(r)?;
    Ok(RawTitleBlock {
        symbol_name,
        loc_x,
        loc_y,
        rotation,
        mirrored,
        displays,
        props: pr.properties,
        page_number,
        page_count,
    })
}

fn parse_connector(r: &mut BinReader<'_>, kind: RawConnectorKind) -> Result<RawConnector, String> {
    let expected = match kind {
        RawConnectorKind::Port => TYPE_PORT,
        RawConnectorKind::Global => TYPE_GLOBAL,
        RawConnectorKind::OffPage => TYPE_OFFPAGE,
    };
    let mut pr = auto_read_prefixes(r, Some(expected))?;
    let (pairing_id, symbol_name, box_coords, loc_x, loc_y, rotation, mirrored, displays) =
        parse_graphic_inst_base(r, &mut pr.future)?;
    let wire_id = match kind {
        RawConnectorKind::Port => {
            let wid = r.read_u32()?;
            r.skip(1)?; // flag
            let _port_type = r.read_u32()?;
            pr.future.read_rest_of_structure(r)?;
            wid
        }
        RawConnectorKind::Global | RawConnectorKind::OffPage => {
            pr.future.read_rest_of_structure(r)?;
            let wid = r.read_u32()?;
            r.skip(1)?; // trailer flag
            wid
        }
    };
    Ok(RawConnector {
        kind,
        symbol_name,
        pairing_id,
        box_coords,
        loc_x,
        loc_y,
        rotation,
        mirrored,
        displays,
        wire_id,
    })
}

fn parse_erc_object(r: &mut BinReader<'_>) -> Result<(), String> {
    let mut pr = auto_read_prefixes(r, Some(TYPE_ERC_OBJECT))?;
    let _ = parse_graphic_inst_base(r, &mut pr.future)?;
    let _ = r.read_lzt()?;
    let _ = r.read_lzt()?;
    let _ = r.read_lzt()?;
    pr.future.read_rest_of_structure(r)
}

fn parse_bus_entry(r: &mut BinReader<'_>) -> Result<[f32; 4], String> {
    let mut pr = auto_read_prefixes(r, Some(TYPE_BUS_ENTRY))?;
    read_preamble(r);
    pr.future.checkpoint(r.tell());
    r.skip(4)?; // header word (48)
    let x1 = r.read_i32()? as f32;
    let y1 = r.read_i32()? as f32;
    let x2 = r.read_i32()? as f32;
    let y2 = r.read_i32()? as f32;
    r.skip(8)?;
    pr.future.read_rest_of_structure(r)?;
    Ok([x1, y1, x2, y2])
}

fn parse_page_graphic(r: &mut BinReader<'_>, lib: &LibraryInfo) -> Result<Option<SchPrimitive>, String> {
    let pr = auto_read_prefixes(r, None)?;
    read_preamble(r);
    r.skip(8)?; // name/library idxs
    let _ = r.read_lzt()?; // symbol name
    r.skip(16)?; // db_id(4), box(8), loc(4)
    let rotation = ((r.read_u16()? >> 8) & 3) as u8;
    r.skip(2)?;
    let len_sdps = r.read_u16()? as usize;
    for _ in 0..len_sdps {
        let _ = parse_display_prop(r)?;
    }
    r.skip(1)?; // symbol kind 2

    let obj = auto_read_prefixes(r, Some(TYPE_STH_IN_PAGES_0))?;
    read_preamble(r);
    let _ = r.read_lzt()?;
    let _ = r.read_lzt()?;
    r.skip(4)?; // color
    let prims = read_primitive_list(r, lib)?;
    let _ = r.skip(8); // box
    let _ = obj.future.read_rest_of_structure(r);
    let _ = pr.future.read_rest_of_structure(r);

    Ok(prims.into_iter().next().map(|p| match p {
        SchPrimitive::Text {
            x,
            y,
            text,
            font_size,
            ..
        } => SchPrimitive::Text {
            x,
            y,
            text,
            font_size,
            rotation,
        },
        other => other,
    }))
}

fn parse_page_stream(buf: &[u8], lib: &LibraryInfo) -> Result<RawPage, String> {
    let mut r = BinReader::new(buf);
    let mut pr = auto_read_prefixes(&mut r, Some(TYPE_PAGE))?;
    read_preamble(&mut r);
    pr.future.checkpoint(r.tell());

    let name = r.read_lzt()?;
    let size_name = r.read_lzt()?;
    let settings_start = r.tell();
    r.skip(PAGE_SETTINGS_SIZE)?;
    let metric = u32::from_le_bytes([
        buf[settings_start + 0x7C],
        buf[settings_start + 0x7D],
        buf[settings_start + 0x7E],
        buf[settings_start + 0x7F],
    ]) == 1;
    let raw_w = u32::from_le_bytes([
        buf[settings_start + 0x18],
        buf[settings_start + 0x19],
        buf[settings_start + 0x1A],
        buf[settings_start + 0x1B],
    ]) as f32;
    let raw_h = u32::from_le_bytes([
        buf[settings_start + 0x1C],
        buf[settings_start + 0x1D],
        buf[settings_start + 0x1E],
        buf[settings_start + 0x1F],
    ]) as f32;
    let (width, height) = if metric {
        (raw_w * 100.0 / 25400.0, raw_h * 100.0 / 25400.0)
    } else {
        (raw_w / 10.0, raw_h / 10.0)
    };

    // Title blocks
    let len_tb = r.read_u16()? as usize;
    let mut title_block = None;
    for _ in 0..len_tb {
        let start = r.tell();
        match parse_title_block(&mut r) {
            Ok(tb) => {
                if title_block.is_none() {
                    title_block = Some(tb);
                }
            }
            Err(_) => {
                let _ = r.seek(start);
                skip_structure(&mut r)?;
            }
        }
    }

    // T0x34 & T0x35
    let len_34 = r.read_u16()? as usize;
    for _ in 0..len_34 {
        skip_t0x34(&mut r)?;
    }
    let len_35 = r.read_u16()? as usize;
    for _ in 0..len_35 {
        skip_t0x35(&mut r)?;
    }

    // Net name/ID table
    let len_nets = r.read_u16()? as usize;
    let mut net_table: HashMap<u32, Vec<String>> = HashMap::new();
    for _ in 0..len_nets {
        let net_name = r.read_lzt()?;
        let net_id = r.read_u32()?;
        net_table.entry(net_id).or_default().push(net_name);
    }

    // Wires
    let len_wires = r.read_u16()? as usize;
    let mut wires = Vec::with_capacity(len_wires);
    for _ in 0..len_wires {
        wires.push(parse_wire(&mut r)?);
    }

    // PlacedInstances & DrawnInstances
    let len_placed = r.read_u16()? as usize;
    let mut parts = Vec::new();
    let mut blocks = Vec::new();
    for _ in 0..len_placed {
        let start = r.tell();
        let peek = r.peek_u8()?;
        if peek == TYPE_DRAWN_INSTANCE {
            match parse_drawn_block(&mut r, lib) {
                Ok(bl) => blocks.push(bl),
                Err(_) => {
                    let _ = r.seek(start);
                    skip_structure(&mut r)?;
                }
            }
        } else {
            match parse_placed_part(&mut r) {
                Ok(p) => parts.push(p),
                Err(_) => {
                    let _ = r.seek(start);
                    skip_structure(&mut r)?;
                }
            }
        }
    }

    // Connectors: Ports, Globals, OffPageConnectors
    let mut connectors = Vec::new();
    for kind in [
        RawConnectorKind::Port,
        RawConnectorKind::Global,
        RawConnectorKind::OffPage,
    ] {
        let len_c = r.read_u16()? as usize;
        for _ in 0..len_c {
            let start = r.tell();
            match parse_connector(&mut r, kind) {
                Ok(c) => connectors.push(c),
                Err(_) => {
                    let _ = r.seek(start);
                    let _ = skip_structure(&mut r);
                    if kind != RawConnectorKind::Port {
                        let _ = r.skip(5);
                    }
                }
            }
        }
    }

    // Best-effort tail: ERC markers, BusEntries, and free Page Graphics
    let mut bus_entries = Vec::new();
    let mut graphics = Vec::new();
    if let Ok(len_erc) = r.read_u16() {
        let mut erc_ok = true;
        for _ in 0..len_erc {
            if parse_erc_object(&mut r).is_err() {
                erc_ok = false;
                break;
            }
        }
        if erc_ok {
            if let Ok(len_bus) = r.read_u16() {
                let mut bus_ok = true;
                for _ in 0..len_bus {
                    if let Ok(be) = parse_bus_entry(&mut r) {
                        bus_entries.push(be);
                    } else {
                        bus_ok = false;
                        break;
                    }
                }
                if bus_ok {
                    if let Ok(len_gfx) = r.read_u16() {
                        for _ in 0..len_gfx {
                            let start = r.tell();
                            match parse_page_graphic(&mut r, lib) {
                                Ok(Some(g)) => graphics.push(g),
                                Ok(None) => {}
                                Err(_) => {
                                    let _ = r.seek(start);
                                    if skip_structure(&mut r).is_err() {
                                        break;
                                    }
                                }
                            }
                        }
                    }
                }
            }
        }
    }

    Ok(RawPage {
        name,
        size_name,
        width: width.max(100.0),
        height: height.max(100.0),
        title_block,
        net_table,
        wires,
        parts,
        blocks,
        connectors,
        bus_entries,
        graphics,
    })
}

// =============================================================================
// Hierarchy Stream Parser (4-layout auto-detect)
// =============================================================================

#[derive(Clone, Copy)]
struct TopLayout {
    wide_aux: bool,
    wide_occ: bool,
}

const TOP_LAYOUTS: [TopLayout; 4] = [
    TopLayout { wide_aux: true, wide_occ: false },
    TopLayout { wide_aux: false, wide_occ: false },
    TopLayout { wide_aux: true, wide_occ: true },
    TopLayout { wide_aux: false, wide_occ: true },
];

fn read_hier_struct(r: &mut BinReader<'_>) -> Result<(u8, Vec<(u32, u32)>), String> {
    let pr = auto_read_prefixes(r, None)?;
    read_preamble(r);
    Ok((pr.struct_type, pr.properties))
}

fn read_hier_scope(
    r: &mut BinReader<'_>,
    lib: &LibraryInfo,
    top: Option<TopLayout>,
    depth: usize,
) -> Result<OccScope, String> {
    if depth > MAX_HIERARCHY_DEPTH {
        return Err("hierarchy nesting exceeds limit".to_string());
    }
    let mut scope = OccScope::default();

    let net_count = r.read_u16()? as usize;
    for _ in 0..net_count {
        let (t, _) = read_hier_struct(r)?;
        if t != TYPE_OCCURRENCE_NET {
            return Err(format!("expected hierarchy net (67), got {t}"));
        }
        let _db_id = r.read_u32()?;
        let _name = r.read_lzt()?;
    }

    let aux1 = r.read_u16()? as usize;
    for _ in 0..aux1 {
        let _ = read_hier_struct(r)?;
        r.skip(8)?;
    }

    let aux2 = match top {
        None => r.read_u32()? as usize,
        Some(tl) if tl.wide_aux => r.read_u32()? as usize,
        Some(_) => r.read_u16()? as usize,
    };
    for _ in 0..aux2 {
        let _ = read_hier_struct(r)?;
        r.skip(8)?;
    }

    if top.is_some() {
        read_preamble(r);
    }

    let occ_count = match top {
        Some(tl) if tl.wide_occ => r.read_u32()? as usize,
        _ => r.read_u16()? as usize,
    };
    for _ in 0..occ_count {
        let (t, occ_props) = read_hier_struct(r)?;
        if t != TYPE_OCCURRENCE {
            return Err(format!("expected occurrence (66), got {t}"));
        }
        let occurrence_id = r.read_u32()?;
        let db_id = r.read_u32()?;
        let inner = r.read_u8()?;
        if inner != 0x42 {
            return Err(format!("expected occurrence inner 0x42, got 0x{inner:02X}"));
        }
        r.skip(8)?;
        let schematic = r.read_lzt()?;
        let reference = r.read_lzt()?;
        r.skip(4)?;
        let pin_count = r.read_u16()? as usize;
        let mut pin_number_overrides = HashMap::new();
        for _ in 0..pin_count {
            let (_pt, p_props) = read_hier_struct(r)?;
            r.skip(4)?; // pin occurrence id
            let ordinal = r.read_u16()? as usize;
            for &(k, v) in &p_props {
                if lib.str(k).eq_ignore_ascii_case("Number") {
                    let val = lib.str(v);
                    if !val.is_empty() {
                        pin_number_overrides.insert(ordinal, val.to_string());
                    }
                }
            }
        }
        let nested = read_hier_scope(r, lib, None, depth + 1)?;
        if schematic.is_empty() {
            scope.parts.insert(
                db_id,
                PartOcc {
                    occurrence_id,
                    db_id,
                    reference,
                    pin_number_overrides,
                    props: occ_props,
                },
            );
        } else {
            scope.blocks.insert(
                db_id,
                BlockOcc {
                    occurrence_id,
                    db_id,
                    schematic,
                    reference,
                    nested,
                },
            );
        }
    }

    Ok(scope)
}

fn parse_hierarchy_stream(buf: &[u8], lib: &LibraryInfo) -> Option<OccScope> {
    for &layout in &TOP_LAYOUTS {
        let mut r = BinReader::new(buf);
        let attempt = (|| -> Result<OccScope, String> {
            r.skip(9)?;
            let _sch = r.read_lzt()?;
            r.skip(7)?;
            let named = r.read_u16()? as usize;
            for _ in 0..named {
                let _ = read_hier_struct(&mut r)?;
                r.skip(4)?;
                let _ = r.read_lzt()?;
            }
            let sc = read_hier_scope(&mut r, lib, Some(layout), 0)?;
            if r.tell() == buf.len() {
                Ok(sc)
            } else {
                Err("did not end at EOF".to_string())
            }
        })();
        if let Ok(sc) = attempt {
            return Some(sc);
        }
    }
    None
}

// =============================================================================
// CIS VariantStore Parser (BOM Variants & Do Not Stuff)
// =============================================================================

fn list_cis_variants(container: &DsnContainer) -> Vec<String> {
    let mut out = Vec::new();
    let mut seen = HashSet::new();
    for path in container.streams.keys() {
        let parts: Vec<&str> = path.split('/').collect();
        if parts.len() == 5
            && parts[0].eq_ignore_ascii_case("CIS")
            && parts[1].eq_ignore_ascii_case("VariantStore")
            && parts[2].eq_ignore_ascii_case("BOM")
            && parts[3].eq_ignore_ascii_case(parts[4])
        {
            let key = parts[3].to_ascii_lowercase();
            if seen.insert(key) {
                out.push(parts[3].to_string());
            }
        }
    }
    out.sort_by(|a, b| natural_cmp(a, b));
    out
}

fn parse_variant_group_stream(buf: &[u8]) -> Vec<(u32, bool)> {
    if buf.len() < 4 {
        return Vec::new();
    }
    let declared = u32::from_le_bytes([buf[0], buf[1], buf[2], buf[3]]) as usize;
    let slice = &buf[4..4 + declared.min(buf.len() - 4)];
    let text: String = slice.iter().map(|&b| b as char).collect();
    let mut tokens: Vec<&str> = text.split('\u{00B0}').collect();
    if matches!(tokens.first().copied(), Some("0") | Some("1")) {
        tokens.remove(0);
    }
    let mut entries = Vec::new();
    let mut bare = Vec::new();
    for tok in tokens {
        if let Some((id_str, state)) = tok.split_once('~') {
            if let Ok(id) = id_str.parse::<u32>() {
                if id > 0 && (state == "0" || state == "1") {
                    entries.push((id, state == "1"));
                }
            }
        } else if let Ok(id) = tok.parse::<u32>() {
            if id > 0 {
                bare.push(id);
            }
        }
    }
    if !bare.is_empty() {
        let states: HashSet<bool> = entries.iter().map(|&(_, s)| s).collect();
        if states.len() == 1 {
            let s = *states.iter().next().unwrap();
            for id in bare {
                entries.push((id, s));
            }
        }
    }
    entries
}

fn parse_bom_variant_groups(buf: &[u8]) -> Vec<String> {
    if buf.len() < 4 {
        return Vec::new();
    }
    let declared = u32::from_le_bytes([buf[0], buf[1], buf[2], buf[3]]) as usize;
    let slice = &buf[4..4 + declared.min(buf.len() - 4)];
    let text: String = slice.iter().map(|&b| b as char).collect();
    let mut parts = text.split('\u{00F9}');
    let count = parts
        .next()
        .and_then(|s| s.parse::<usize>().ok())
        .unwrap_or(0);
    parts
        .take(count)
        .filter(|s| !s.is_empty())
        .map(String::from)
        .collect()
}

fn read_variant_unstuffed_occ_ids(
    container: &DsnContainer,
    selected_variant: Option<&str>,
) -> HashSet<u32> {
    let selected_groups: Option<HashSet<String>> = selected_variant
        .map(str::trim)
        .filter(|v| !v.is_empty())
        .and_then(|vname| {
            let v_low = vname.to_ascii_lowercase();
            for (path, data) in &container.streams {
                let parts: Vec<&str> = path.split('/').collect();
                if parts.len() == 5
                    && parts[0].eq_ignore_ascii_case("CIS")
                    && parts[1].eq_ignore_ascii_case("VariantStore")
                    && parts[2].eq_ignore_ascii_case("BOM")
                    && parts[3].eq_ignore_ascii_case(&v_low)
                    && parts[4].eq_ignore_ascii_case(&v_low)
                {
                    let gs = parse_bom_variant_groups(data)
                        .into_iter()
                        .map(|g| g.to_ascii_lowercase())
                        .collect();
                    return Some(gs);
                }
            }
            None
        });

    let mut unstuffed = HashSet::new();
    let mut stuffed = HashSet::new();
    for (path, data) in &container.streams {
        let parts: Vec<&str> = path.split('/').collect();
        if parts.len() == 5
            && parts[0].eq_ignore_ascii_case("CIS")
            && parts[1].eq_ignore_ascii_case("VariantStore")
            && parts[2].eq_ignore_ascii_case("Groups")
            && parts[3].eq_ignore_ascii_case(parts[4])
        {
            if let Some(ref filter) = selected_groups {
                if !filter.contains(&parts[3].to_ascii_lowercase()) {
                    continue;
                }
            }
            for (occ_id, is_stuffed) in parse_variant_group_stream(data) {
                if is_stuffed {
                    stuffed.insert(occ_id);
                } else {
                    unstuffed.insert(occ_id);
                }
            }
        }
    }
    for id in stuffed {
        unstuffed.remove(&id);
    }
    unstuffed
}

// =============================================================================
// Union-Find & Flattener
// =============================================================================

#[derive(Default)]
struct UnionFind {
    parent: HashMap<String, String>,
}

impl UnionFind {
    fn find(&mut self, x: &str) -> String {
        if !self.parent.contains_key(x) {
            self.parent.insert(x.to_string(), x.to_string());
            return x.to_string();
        }
        let mut cur = x.to_string();
        while let Some(p) = self.parent.get(&cur) {
            if p == &cur {
                break;
            }
            cur = p.clone();
        }
        let root = cur;
        let mut cur = x.to_string();
        while let Some(p) = self.parent.get(&cur).cloned() {
            if p == root {
                break;
            }
            self.parent.insert(cur, root.clone());
            cur = p;
        }
        root
    }

    fn join(&mut self, a: &str, b: &str) {
        let ra = self.find(a);
        let rb = self.find(b);
        if ra != rb {
            self.parent.insert(ra, rb);
        }
    }
}

#[derive(Debug, Clone)]
struct NetNameCandidate {
    name: String,
    depth: usize,
    global: bool,
    path: String,
    is_gen: bool,
    gen_num: u32,
}

fn better_net_name(a: &NetNameCandidate, b: &NetNameCandidate) -> bool {
    if a.global != b.global {
        return a.global;
    }
    if a.depth != b.depth {
        return a.depth < b.depth;
    }
    if a.is_gen != b.is_gen {
        return !a.is_gen;
    }
    if a.gen_num != b.gen_num {
        return a.gen_num < b.gen_num;
    }
    a.name < b.name
}

fn generated_net_name(id: u32, depth: usize, bpath: &str) -> NetNameCandidate {
    NetNameCandidate {
        name: format!("N{id:05}"),
        depth,
        global: false,
        path: bpath.to_string(),
        is_gen: true,
        gen_num: id,
    }
}

fn detect_dnp_from_props(value: &str, props: &BTreeMap<String, String>, variant_dnp: bool) -> (bool, String) {
    if variant_dnp {
        return (true, "CIS Variant".to_string());
    }
    let val_up = value.trim().to_ascii_uppercase();
    if val_up.starts_with("NC/")
        || val_up.starts_with("NC_")
        || val_up == "NC"
        || val_up.starts_with("DNP")
        || val_up.starts_with("DNI")
        || val_up.starts_with("NM/")
        || val_up.starts_with("***")
    {
        return (true, format!("Value={value}"));
    }
    for (k, v) in props {
        let ku = k.trim().to_ascii_uppercase();
        let vu = v.trim().to_ascii_uppercase();
        if matches!(ku.as_str(), "DNI" | "DNP" | "DNS" | "NO_STUFF" | "BOM_IGNORE") {
            if matches!(vu.as_str(), "1" | "TRUE" | "YES" | "Y" | "DNI" | "DNP" | "DNS" | "NC") {
                return (true, format!("{k}={v}"));
            }
        }
        if ku == "BOM_STATUS" || ku == "POPULATE" || ku == "STUFF" {
            if matches!(vu.as_str(), "0" | "FALSE" | "NO" | "N" | "DNI" | "DNP" | "NC") {
                return (true, format!("{k}={v}"));
            }
        }
    }
    (false, String::new())
}

// =============================================================================
// Top-Level DSN Entry Point
// =============================================================================

pub fn parse_dsn_file(
    path: &Path,
    password: Option<&str>,
    selected_variant: Option<&str>,
) -> Result<SchDesignDocument, String> {
    let t0 = Instant::now();
    let container = DsnContainer::open_file(path, password)?;
    let design_name = path
        .file_stem()
        .and_then(|s| s.to_str())
        .unwrap_or("Design")
        .to_string();
    let source_path = path.to_string_lossy().to_string();
    parse_dsn_container(&container, design_name, source_path, selected_variant, t0)
}

#[allow(dead_code)]
pub fn parse_dsn_bytes(
    bytes: &[u8],
    design_name: String,
    source_path: String,
    password: Option<&str>,
    selected_variant: Option<&str>,
) -> Result<SchDesignDocument, String> {
    let t0 = Instant::now();
    let container = DsnContainer::open_bytes(bytes, password)?;
    parse_dsn_container(&container, design_name, source_path, selected_variant, t0)
}

fn parse_dsn_container(
    container: &DsnContainer,
    design_name: String,
    source_path: String,
    selected_variant: Option<&str>,
    t0: Instant,
) -> Result<SchDesignDocument, String> {
    let mut warnings = Vec::<String>::new();

    let lib_bytes = container
        .get_stream("Library")
        .ok_or_else(|| "缺少 Library 流，无法解析为 OrCAD Capture 设计。".to_string())?;
    let lib = parse_library_stream(lib_bytes)?;

    let mut cache = if let Some(cb) = container.get_stream("Cache") {
        parse_cache_stream(cb, &lib)
    } else {
        warnings.push("缺少 Cache 流，符号图形可能降级为占位框。".to_string());
        CacheData::default()
    };
    merge_packages_streams(container, &lib, &mut cache);

    // Discover schematic folders and pages under `Views/<folder>/Pages/<page>`
    let mut folder_pages: BTreeMap<String, Vec<(String, RawPage)>> = BTreeMap::new();
    let mut folder_display_names: HashMap<String, String> = HashMap::new();

    for (stream_path, data) in &container.streams {
        let parts: Vec<&str> = stream_path.split('/').collect();
        if parts.len() == 4
            && parts[0].eq_ignore_ascii_case("Views")
            && parts[2].eq_ignore_ascii_case("Pages")
        {
            let folder_orig = parts[1].to_string();
            let folder_key = folder_orig.to_ascii_lowercase();
            let page_stream_name = parts[3].to_string();
            folder_display_names
                .entry(folder_key.clone())
                .or_insert_with(|| folder_orig.clone());
            match parse_page_stream(data, &lib) {
                Ok(mut pg) => {
                    if pg.name.is_empty() {
                        pg.name = page_stream_name.clone();
                    }
                    folder_pages
                        .entry(folder_key)
                        .or_default()
                        .push((page_stream_name, pg));
                }
                Err(err) => {
                    warnings.push(format!("页面 {folder_orig}/{page_stream_name} 解析失败: {err}"));
                }
            }
        }
    }

    if folder_pages.is_empty() {
        return Err("该 .DSN 文件中未找到任何原理图页面 (Views/*/Pages/*)。".to_string());
    }

    // Sort pages within each folder naturally
    for pages in folder_pages.values_mut() {
        pages.sort_by(|a, b| natural_cmp(&a.1.name, &b.1.name));
    }

    // Determine root schematic folder
    let root_key = if !lib.root_schematic.is_empty()
        && folder_pages.contains_key(&lib.root_schematic.to_ascii_lowercase())
    {
        lib.root_schematic.to_ascii_lowercase()
    } else {
        folder_pages.keys().next().cloned().unwrap_or_default()
    };
    let root_display = folder_display_names
        .get(&root_key)
        .cloned()
        .unwrap_or_else(|| root_key.clone());

    // Parse root Hierarchy occurrence tree
    let root_occ = container
        .get_stream_ci(&format!("Views/{root_display}/Hierarchy/Hierarchy"))
        .and_then(|hb| parse_hierarchy_stream(hb, &lib));

    // CIS Variant store
    let variants = list_cis_variants(container);
    let unstuffed_occs = if selected_variant.is_some() || !variants.is_empty() {
        read_variant_unstuffed_occ_ids(container, selected_variant)
    } else {
        HashSet::new()
    };

    // Walk folders (root + local hierarchical blocks), build connectivity union-find
    let mut uf = UnionFind::default();
    let mut node_names: HashMap<String, Vec<NetNameCandidate>> = HashMap::new();
    let mut node_gen: HashMap<String, NetNameCandidate> = HashMap::new();
    let mut pin_nodes: HashMap<String, (String, String, String, String, f32, f32)> = HashMap::new(); // node -> (refdes, pin_num, pin_name, page_id, x, y)

    struct VisitedPage {
        folder_display: String,
        folder_key: String,
        page_idx_in_folder: usize,
        #[allow(dead_code)]
        bpath: String,
        sheet_id: String,
        pk: String,
        occ: Option<OccScope>,
    }

    struct ResolvedPartRecord {
        page_visit_idx: usize,
        part_idx_in_page: usize,
        refdes: String,
        occurrence_id: u32,
        value: String,
        footprint: String,
        part_name: String,
        #[allow(dead_code)]
        source_package: String,
        #[allow(dead_code)]
        unit_index: u16,
        is_dnp: bool,
        dnp_reason: String,
        props: BTreeMap<String, String>,
        pin_numbers: HashMap<i16, (String, String)>, // raw_index -> (pin_num, pin_name)
    }

    let mut visited_pages: Vec<VisitedPage> = Vec::new();
    let mut visited_keys: HashSet<String> = HashSet::new();
    let mut resolved_parts: Vec<ResolvedPartRecord> = Vec::new();

    #[allow(clippy::too_many_arguments)]
    fn walk_folder(
        folder_key: &str,
        bpath: &str,
        occ: Option<&OccScope>,
        depth: usize,
        open_folders: &mut HashSet<String>,
        folder_pages: &BTreeMap<String, Vec<(String, RawPage)>>,
        folder_display_names: &HashMap<String, String>,
        lib: &LibraryInfo,
        cache: &CacheData,
        unstuffed_occs: &HashSet<u32>,
        uf: &mut UnionFind,
        node_names: &mut HashMap<String, Vec<NetNameCandidate>>,
        node_gen: &mut HashMap<String, NetNameCandidate>,
        pin_nodes: &mut HashMap<String, (String, String, String, String, f32, f32)>,
        visited_pages: &mut Vec<VisitedPage>,
        visited_keys: &mut HashSet<String>,
        resolved_parts: &mut Vec<ResolvedPartRecord>,
    ) {
        if depth > MAX_HIERARCHY_DEPTH {
            return;
        }
        let Some(pages) = folder_pages.get(folder_key) else {
            return;
        };
        let folder_display = folder_display_names
            .get(folder_key)
            .cloned()
            .unwrap_or_else(|| folder_key.to_string());

        // Collect port names in this folder (uppercased)
        let mut folder_ports: HashSet<String> = HashSet::new();
        for (_, pg) in pages {
            for c in &pg.connectors {
                if c.kind == RawConnectorKind::Port {
                    let nm = lib.str(c.pairing_id);
                    if !nm.is_empty() {
                        folder_ports.insert(nm.to_ascii_uppercase());
                    }
                }
            }
        }

        for (pi, (_, pg)) in pages.iter().enumerate() {
            let pk = format!("{bpath}|{folder_key}|{pi}");
            let folder_ns = format!("name|{bpath}|{folder_key}|");
            let sheet_id = if bpath.is_empty() {
                pg.name.clone()
            } else if pages.len() > 1 {
                format!("{bpath}/{}", pg.name)
            } else {
                bpath.to_string()
            };
            let vkey = format!("{folder_key}:{}", pg.name);
            let visit_idx = if visited_keys.insert(vkey) {
                let idx = visited_pages.len();
                visited_pages.push(VisitedPage {
                    folder_display: folder_display.clone(),
                    folder_key: folder_key.to_string(),
                    page_idx_in_folder: pi,
                    bpath: bpath.to_string(),
                    sheet_id: sheet_id.clone(),
                    pk: pk.clone(),
                    occ: occ.cloned(),
                });
                idx
            } else {
                visited_pages
                    .iter()
                    .position(|v| v.folder_key == folder_key && v.page_idx_in_folder == pi)
                    .unwrap_or(0)
            };

            // Index wire segments and their net IDs
            for w in &pg.wires {
                if w.bus {
                    continue;
                }
                let wnode = format!("w|{pk}|{}", w.net_id);
                uf.find(&wnode);
                let gcand = generated_net_name(w.segment_id, depth, bpath);
                node_gen
                    .entry(wnode.clone())
                    .and_modify(|cur| {
                        if gcand.gen_num < cur.gen_num {
                            *cur = gcand.clone();
                        }
                    })
                    .or_insert(gcand);
                if let Some(names) = pg.net_table.get(&w.net_id) {
                    for nm in names {
                        if !nm.is_empty() {
                            uf.join(&wnode, &format!("{folder_ns}{}", nm.to_ascii_uppercase()));
                            node_names.entry(wnode.clone()).or_default().push(NetNameCandidate {
                                name: nm.clone(),
                                depth,
                                global: false,
                                path: bpath.to_string(),
                                is_gen: false,
                                gen_num: 0,
                            });
                        }
                    }
                }
                for al in &w.aliases {
                    if !al.name.is_empty() {
                        uf.join(&wnode, &format!("{folder_ns}{}", al.name.to_ascii_uppercase()));
                        node_names.entry(wnode.clone()).or_default().push(NetNameCandidate {
                            name: al.name.clone(),
                            depth,
                            global: false,
                            path: bpath.to_string(),
                            is_gen: false,
                            gen_num: 0,
                        });
                    }
                }
            }

            // Connect page symbols (globals, ports, off-page connectors) to touching wires
            let sym_key_of = |c: &RawConnector, name: &str| -> String {
                let up = name.to_ascii_uppercase();
                match c.kind {
                    RawConnectorKind::Global if folder_ports.contains(&up) => {
                        format!("port|{bpath}|{up}")
                    }
                    RawConnectorKind::Global => format!("global|{up}"),
                    RawConnectorKind::Port => format!("port|{bpath}|{up}"),
                    RawConnectorKind::OffPage => format!("{folder_ns}{up}"),
                }
            };

            // Build wire_id -> net_id lookup for direct trailer wire attachment
            let wire_by_seg: HashMap<u32, u32> = pg
                .wires
                .iter()
                .filter(|w| !w.bus)
                .map(|w| (w.segment_id, w.net_id))
                .collect();

            for c in &pg.connectors {
                let cname = lib.str(c.pairing_id);
                if cname.is_empty() {
                    continue;
                }
                let skey = sym_key_of(c, cname);
                let is_true_global =
                    c.kind == RawConnectorKind::Global && !folder_ports.contains(&cname.to_ascii_uppercase());

                // 1) Direct trailer wireId link
                if c.wire_id != 0 {
                    if let Some(&net_id) = wire_by_seg.get(&c.wire_id) {
                        let wnode = format!("w|{pk}|{net_id}");
                        uf.join(&wnode, &skey);
                        if is_true_global {
                            node_names.entry(wnode).or_default().push(NetNameCandidate {
                                name: cname.to_string(),
                                depth: 0,
                                global: true,
                                path: String::new(),
                                is_gen: false,
                                gen_num: 0,
                            });
                        }
                    }
                }

                // 2) Geometric box coverage link (wire ends inside connector box)
                for w in &pg.wires {
                    if w.bus {
                        continue;
                    }
                    if box_covers_non_corner(c.box_coords, w.x1, w.y1)
                        || box_covers_non_corner(c.box_coords, w.x2, w.y2)
                    {
                        let wnode = format!("w|{pk}|{}", w.net_id);
                        uf.join(&wnode, &skey);
                        if is_true_global {
                            node_names.entry(wnode).or_default().push(NetNameCandidate {
                                name: cname.to_string(),
                                depth: 0,
                                global: true,
                                path: String::new(),
                                is_gen: false,
                                gen_num: 0,
                            });
                        }
                    }
                }
            }

            // Track pin points for direct pin-to-pin contact
            let mut pin_points: HashMap<(i32, i32), Vec<String>> = HashMap::new();

            // Resolve placed parts
            for (part_idx, part) in pg.parts.iter().enumerate() {
                let p_occ = occ.and_then(|s| s.parts.get(&part.db_id));
                let refdes = p_occ
                    .map(|o| o.reference.as_str())
                    .filter(|s| !s.is_empty())
                    .unwrap_or(part.reference.as_str())
                    .trim()
                    .to_string();
                let occ_id = p_occ.map(|o| o.occurrence_id).unwrap_or(0);

                let src_lib = lib.str(part.library_idx);
                let sym = cache.find_symbol(src_lib, &part.pkg_name);
                let pkg = cache.find_package(src_lib, &part.source_package);

                let mut props = BTreeMap::new();
                if let Some(s) = sym {
                    for (k, v) in &s.props {
                        props.insert(k.clone(), v.clone());
                    }
                }
                for (k, v) in lib.props(&part.prefix_props) {
                    props.insert(k, v);
                }
                if let Some(o) = p_occ {
                    for (k, v) in lib.props(&o.props) {
                        props.insert(k, v);
                    }
                }
                let val_str = lib.str(part.value_idx).to_string();
                if !val_str.is_empty() {
                    props.insert("Value".to_string(), val_str.clone());
                }
                let value = props.get("Value").cloned().unwrap_or(val_str);
                let footprint = props
                    .get("PCB Footprint")
                    .cloned()
                    .filter(|s| !s.is_empty())
                    .or_else(|| pkg.map(|p| p.footprint.clone()))
                    .unwrap_or_default();
                let part_name = if !part.source_package.is_empty() {
                    part.source_package.clone()
                } else {
                    part.pkg_name.clone()
                };

                let variant_dnp = occ_id > 0 && unstuffed_occs.contains(&occ_id);
                let (is_dnp, dnp_reason) = detect_dnp_from_props(&value, &props, variant_dnp);

                // Resolve pin numbers and names
                let device = pkg.and_then(|p| {
                    p.devices
                        .get(part.section_index as usize)
                        .or_else(|| p.devices.first())
                });
                let sym_pins_by_slot: HashMap<usize, &RawSymPin> = sym
                    .map(|s| s.pins.iter().map(|p| (p.slot, p)).collect())
                    .unwrap_or_default();

                let mut pin_numbers: HashMap<i16, (String, String)> = HashMap::new();
                let mut by_pin_name: HashMap<String, Vec<String>> = HashMap::new();

                for pin in &part.pins {
                    let abs_idx = pin.raw_index.unsigned_abs() as usize;
                    if abs_idx == 0 {
                        continue;
                    }
                    let slot = abs_idx - 1;
                    // Check Pin Ignore bit
                    if let Some(dev) = device {
                        if dev.pin_ignore.get(slot).copied().unwrap_or(false) {
                            continue;
                        }
                    }
                    let pin_num = p_occ
                        .and_then(|o| o.pin_number_overrides.get(&slot))
                        .cloned()
                        .or_else(|| {
                            device
                                .and_then(|d| d.pin_map.get(slot))
                                .and_then(|opt| opt.clone())
                        })
                        .unwrap_or_else(|| abs_idx.to_string());
                    let pin_name = sym_pins_by_slot
                        .get(&slot)
                        .map(|sp| sp.name.clone())
                        .unwrap_or_default();

                    pin_numbers.insert(pin.raw_index, (pin_num.clone(), pin_name.clone()));

                    if pin.raw_index < 0 && pin.net_id == 0 {
                        continue;
                    }
                    if refdes.is_empty() {
                        continue;
                    }

                    let pnode = format!("pin|{refdes}|{pin_num}");
                    uf.find(&pnode);
                    pin_nodes.entry(pnode.clone()).or_insert_with(|| {
                        (
                            refdes.clone(),
                            pin_num.clone(),
                            pin_name.clone(),
                            sheet_id.clone(),
                            pin.x as f32,
                            pin.y as f32,
                        )
                    });

                    // Connect via wireId
                    if pin.wire_id != 0 && pin.wire_id != u32::MAX {
                        if let Some(&net_id) = wire_by_seg.get(&pin.wire_id) {
                            uf.join(&pnode, &format!("w|{pk}|{net_id}"));
                        }
                    }

                    // Connect via geometric wire contact
                    for w in &pg.wires {
                        if !w.bus && on_segment(pin.x, pin.y, w.x1, w.y1, w.x2, w.y2) {
                            uf.join(&pnode, &format!("w|{pk}|{}", w.net_id));
                        }
                    }

                    // Direct pin-to-pin contact
                    if let Some(others) = pin_points.get(&(pin.x, pin.y)) {
                        for other in others {
                            uf.join(&pnode, other);
                        }
                    }
                    pin_points
                        .entry((pin.x, pin.y))
                        .or_default()
                        .push(pnode.clone());

                    // Direct pin net_id
                    if pin.net_id != 0 {
                        let wnode = format!("w|{pk}|{}", pin.net_id);
                        uf.join(&pnode, &wnode);
                        node_gen
                            .entry(wnode.clone())
                            .or_insert_with(|| generated_net_name(pin.net_id, depth, bpath));
                        if let Some(names) = pg.net_table.get(&pin.net_id) {
                            for nm in names {
                                if !nm.is_empty() {
                                    uf.join(&pnode, &format!("{folder_ns}{}", nm.to_ascii_uppercase()));
                                    node_names.entry(pnode.clone()).or_default().push(
                                        NetNameCandidate {
                                            name: nm.clone(),
                                            depth,
                                            global: false,
                                            path: bpath.to_string(),
                                            is_gen: false,
                                            gen_num: 0,
                                        },
                                    );
                                }
                            }
                        }
                    }

                    // Direct contact with page connector symbol
                    for c in &pg.connectors {
                        let cname = lib.str(c.pairing_id);
                        if cname.is_empty() {
                            continue;
                        }
                        if box_covers_non_corner(c.box_coords, pin.x, pin.y) {
                            uf.join(&pnode, &sym_key_of(c, cname));
                            if c.kind == RawConnectorKind::Global
                                && !folder_ports.contains(&cname.to_ascii_uppercase())
                            {
                                node_names.entry(pnode.clone()).or_default().push(
                                    NetNameCandidate {
                                        name: cname.to_string(),
                                        depth: 0,
                                        global: true,
                                        path: String::new(),
                                        is_gen: false,
                                        gen_num: 0,
                                    },
                                );
                            }
                        }
                    }

                    if !pin_name.is_empty() {
                        by_pin_name.entry(pin_name).or_default().push(pnode);
                    }
                }

                // PACK_SHORT internal shorts
                if let Some(shorts) = props.get("PACK_SHORT") {
                    for grp in parse_pack_shorts(shorts) {
                        let mut first: Option<String> = None;
                        for pname in grp {
                            if let Some(nodes) = by_pin_name.get(&pname) {
                                for nd in nodes {
                                    if let Some(ref f) = first {
                                        uf.join(nd, f);
                                    } else {
                                        first = Some(nd.clone());
                                    }
                                }
                            }
                        }
                    }
                }

                resolved_parts.push(ResolvedPartRecord {
                    page_visit_idx: visit_idx,
                    part_idx_in_page: part_idx,
                    refdes,
                    occurrence_id: occ_id,
                    value,
                    footprint,
                    part_name,
                    source_package: part.source_package.clone(),
                    unit_index: part.section_index,
                    is_dnp,
                    dnp_reason,
                    props,
                    pin_numbers,
                });
            }

            // Hierarchical blocks pointing to folders in the same DSN
            for bl in &pg.blocks {
                let b_occ = occ.and_then(|s| s.blocks.get(&bl.db_id));
                let bref = b_occ
                    .map(|o| o.reference.as_str())
                    .filter(|s| !s.is_empty())
                    .unwrap_or(bl.reference.as_str());
                let child_path = format!("{bpath}/{bref}");

                for (i, pin) in bl.pins.iter().enumerate() {
                    if pin.raw_index < 0 || i >= bl.port_names.len() {
                        continue;
                    }
                    let pname = bl.port_names[i].to_ascii_uppercase();
                    let bnode = format!("bpin|{child_path}|{pname}");
                    for w in &pg.wires {
                        if !w.bus && on_segment(pin.x, pin.y, w.x1, w.y1, w.x2, w.y2) {
                            uf.join(&bnode, &format!("w|{pk}|{}", w.net_id));
                        }
                    }
                    uf.join(&bnode, &format!("port|{child_path}|{pname}"));
                }

                if !bl.file.is_empty() {
                    continue; // External DSN block file (skip silently to keep single-file fast)
                }
                let target_folder = b_occ
                    .map(|o| o.schematic.to_ascii_lowercase())
                    .filter(|f| folder_pages.contains_key(f))
                    .or_else(|| {
                        let f = bl.folder.to_ascii_lowercase();
                        if folder_pages.contains_key(&f) {
                            Some(f)
                        } else {
                            None
                        }
                    });
                if let Some(child_folder) = target_folder {
                    if open_folders.insert(child_folder.clone()) {
                        walk_folder(
                            &child_folder,
                            &child_path,
                            b_occ.map(|o| &o.nested),
                            depth + 1,
                            open_folders,
                            folder_pages,
                            folder_display_names,
                            lib,
                            cache,
                            unstuffed_occs,
                            uf,
                            node_names,
                            node_gen,
                            pin_nodes,
                            visited_pages,
                            visited_keys,
                            resolved_parts,
                        );
                        open_folders.remove(&child_folder);
                    }
                }
            }
        }
    }

    let mut open_folders = HashSet::new();
    open_folders.insert(root_key.clone());
    walk_folder(
        &root_key,
        "",
        root_occ.as_ref(),
        0,
        &mut open_folders,
        &folder_pages,
        &folder_display_names,
        &lib,
        &cache,
        &unstuffed_occs,
        &mut uf,
        &mut node_names,
        &mut node_gen,
        &mut pin_nodes,
        &mut visited_pages,
        &mut visited_keys,
        &mut resolved_parts,
    );

    // Also include any unreferenced schematic folders so no page is ever dropped
    let unvisited_folders: Vec<String> = folder_pages
        .keys()
        .filter(|fk| !visited_pages.iter().any(|v| &v.folder_key == *fk))
        .cloned()
        .collect();
    for fk in unvisited_folders {
        walk_folder(
            &fk,
            &format!("/{fk}"),
            None,
            1,
            &mut open_folders,
            &folder_pages,
            &folder_display_names,
            &lib,
            &cache,
            &unstuffed_occs,
            &mut uf,
            &mut node_names,
            &mut node_gen,
            &mut pin_nodes,
            &mut visited_pages,
            &mut visited_keys,
            &mut resolved_parts,
        );
    }

    // Resolve final net names per Union-Find root
    let mut members_by_root: HashMap<String, Vec<String>> = HashMap::new();
    let all_pin_keys: Vec<String> = pin_nodes.keys().cloned().collect();
    for pnode in all_pin_keys {
        let root = uf.find(&pnode);
        members_by_root.entry(root).or_default().push(pnode);
    }

    let mut names_by_root: HashMap<String, Vec<NetNameCandidate>> = HashMap::new();
    for (node, cands) in node_names {
        let root = uf.find(&node);
        names_by_root.entry(root).or_default().extend(cands);
    }
    let mut gen_by_root: HashMap<String, NetNameCandidate> = HashMap::new();
    for (node, g) in node_gen {
        let root = uf.find(&node);
        gen_by_root
            .entry(root)
            .and_modify(|cur| {
                if better_net_name(&g, cur) {
                    *cur = g.clone();
                }
            })
            .or_insert(g);
    }

    let mut chosen_by_root: HashMap<String, NetNameCandidate> = HashMap::new();
    let mut all_roots: HashSet<String> = HashSet::new();
    all_roots.extend(members_by_root.keys().cloned());
    all_roots.extend(names_by_root.keys().cloned());
    all_roots.extend(gen_by_root.keys().cloned());

    for root in all_roots {
        let mut best: Option<NetNameCandidate> = gen_by_root.get(&root).cloned();
        if let Some(cands) = names_by_root.get(&root) {
            for c in cands {
                if best.as_ref().map(|b| better_net_name(c, b)).unwrap_or(true) {
                    best = Some(c.clone());
                }
            }
        }
        if let Some(b) = best {
            if !b.name.is_empty() {
                chosen_by_root.insert(root, b);
            }
        }
    }

    // Disambiguate non-global identical names across different block paths
    let mut name_uses: HashMap<String, usize> = HashMap::new();
    for cand in chosen_by_root.values() {
        *name_uses.entry(cand.name.to_ascii_uppercase()).or_insert(0) += 1;
    }

    let mut net_name_by_root: HashMap<String, (String, bool, bool)> = HashMap::new();
    for (root, cand) in chosen_by_root {
        let mut final_name = cand.name.clone();
        if !cand.global
            && name_uses
                .get(&cand.name.to_ascii_uppercase())
                .copied()
                .unwrap_or(0)
                > 1
            && !cand.path.is_empty()
        {
            final_name = format!("{}/{}", cand.path.trim_start_matches('/'), cand.name);
        }
        net_name_by_root.insert(root, (final_name, cand.global, cand.is_gen));
    }

    // Build flattened nets
    let mut nets_map: HashMap<String, SchNet> = HashMap::new();
    for (root, pnodes) in &members_by_root {
        let Some((net_name, is_global, is_generated)) = net_name_by_root.get(root) else {
            continue;
        };
        let entry = nets_map.entry(net_name.clone()).or_insert_with(|| SchNet {
            name: net_name.clone(),
            is_global: *is_global,
            is_generated: *is_generated,
            page_ids: Vec::new(),
            pins: Vec::new(),
        });
        for pnode in pnodes {
            if let Some((refdes, pin_num, pin_name, page_id, x, y)) = pin_nodes.get(pnode) {
                if !entry.page_ids.contains(page_id) {
                    entry.page_ids.push(page_id.clone());
                }
                entry.pins.push(SchNetPin {
                    refdes: refdes.clone(),
                    pin: pin_num.clone(),
                    pin_name: pin_name.clone(),
                    page_id: page_id.clone(),
                    x: *x,
                    y: *y,
                });
            }
        }
    }
    let mut nets: Vec<SchNet> = nets_map.into_values().collect();
    for n in &mut nets {
        n.pins
            .sort_by(|a, b| natural_cmp(&a.refdes, &b.refdes).then_with(|| natural_cmp(&a.pin, &b.pin)));
        n.page_ids.sort_by(|a, b| natural_cmp(a, b));
    }
    nets.sort_by(|a, b| natural_cmp(&a.name, &b.name));

    // Build deduplicated symbol definitions + renderable pages + flattened components
    let mut symbols_out: BTreeMap<String, SchSymbolDef> = BTreeMap::new();
    let mut register_symbol = |sym: &RawSymbolDef| -> String {
        let key = sym.key.clone();
        symbols_out.entry(key.clone()).or_insert_with(|| SchSymbolDef {
            key: key.clone(),
            name: sym.name.clone(),
            box_coords: [
                sym.box_coords[0] as f32,
                sym.box_coords[1] as f32,
                sym.box_coords[2] as f32,
                sym.box_coords[3] as f32,
            ],
            primitives: sym.primitives.clone(),
        });
        key
    };

    // Index resolved parts by (visit_idx, part_idx_in_page)
    let mut resolved_lookup: HashMap<(usize, usize), usize> = HashMap::new();
    for (idx, rp) in resolved_parts.iter().enumerate() {
        resolved_lookup
            .entry((rp.page_visit_idx, rp.part_idx_in_page))
            .or_insert(idx);
    }

    let mut pages_out: Vec<SchPage> = Vec::with_capacity(visited_pages.len());
    let mut comp_map: HashMap<String, SchComponent> = HashMap::new();

    for (visit_idx, vp) in visited_pages.iter().enumerate() {
        let Some(page_list) = folder_pages.get(&vp.folder_key) else {
            continue;
        };
        let Some((_, raw_pg)) = page_list.get(vp.page_idx_in_folder) else {
            continue;
        };

        // Resolve page parts
        let mut page_parts = Vec::with_capacity(raw_pg.parts.len());
        let mut no_connects = Vec::new();

        for (pi, part) in raw_pg.parts.iter().enumerate() {
            let rp_idx = resolved_lookup.get(&(visit_idx, pi)).copied();
            let rp = rp_idx.map(|i| &resolved_parts[i]);
            let refdes = rp
                .map(|r| r.refdes.clone())
                .unwrap_or_else(|| part.reference.clone());
            let value = rp.map(|r| r.value.clone()).unwrap_or_default();
            let footprint = rp.map(|r| r.footprint.clone()).unwrap_or_default();
            let part_name = rp
                .map(|r| r.part_name.clone())
                .unwrap_or_else(|| part.pkg_name.clone());
            let is_dnp = rp.map(|r| r.is_dnp).unwrap_or(false);

            let src_lib = lib.str(part.library_idx);
            let sym_opt = cache.find_symbol(src_lib, &part.pkg_name);
            let (symbol_key, xf_opt, show_pin_names, show_pin_numbers) = if let Some(s) = sym_opt {
                let sk = register_symbol(s);
                let xf = PlacementXform::from_box(
                    s.box_coords,
                    part.loc_x as f32,
                    part.loc_y as f32,
                    part.rotation,
                    part.mirrored,
                );
                (sk, Some(xf), s.show_names, s.show_numbers)
            } else {
                (String::new(), None, false, true)
            };

            // Compute bbox
            let mut min_x = f32::INFINITY;
            let mut min_y = f32::INFINITY;
            let mut max_x = f32::NEG_INFINITY;
            let mut max_y = f32::NEG_INFINITY;
            let mut include_pt = |x: f32, y: f32| {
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
            if part.box_coords[0] != part.box_coords[2] || part.box_coords[1] != part.box_coords[3] {
                include_pt(part.box_coords[0] as f32, part.box_coords[1] as f32);
                include_pt(part.box_coords[2] as f32, part.box_coords[3] as f32);
            } else if let (Some(s), Some(xf)) = (sym_opt, xf_opt) {
                for corner in [
                    [s.box_coords[0] as f32, s.box_coords[1] as f32],
                    [s.box_coords[2] as f32, s.box_coords[1] as f32],
                    [s.box_coords[2] as f32, s.box_coords[3] as f32],
                    [s.box_coords[0] as f32, s.box_coords[3] as f32],
                ] {
                    let [tx, ty] = xf.apply(corner);
                    include_pt(tx, ty);
                }
            }

            // Build placed pins with exact hot/start coordinates and resolved nets
            let sym_pins_map: HashMap<usize, &RawSymPin> = sym_opt
                .map(|s| s.pins.iter().map(|p| (p.slot, p)).collect())
                .unwrap_or_default();
            let mut placed_pins = Vec::new();
            for pp in &part.pins {
                let no_connect = pp.raw_index < 0;
                if no_connect {
                    no_connects.push([pp.x as f32, pp.y as f32]);
                }
                let abs_idx = pp.raw_index.unsigned_abs() as usize;
                let slot = abs_idx.saturating_sub(1);
                let (pnum, pname) = rp
                    .and_then(|r| r.pin_numbers.get(&pp.raw_index))
                    .cloned()
                    .unwrap_or_else(|| (abs_idx.to_string(), String::new()));

                let net_name = if !refdes.is_empty() && !(no_connect && pp.net_id == 0) {
                    let pnode = format!("pin|{refdes}|{pnum}");
                    let root = uf.find(&pnode);
                    net_name_by_root
                        .get(&root)
                        .map(|(n, _, _)| n.clone())
                        .unwrap_or_default()
                } else {
                    String::new()
                };

                let (start_x, start_y, hidden, shape) = match (sym_pins_map.get(&slot), xf_opt) {
                    (Some(sp), Some(xf)) => {
                        let [sx, sy] = xf.apply([sp.start_x as f32, sp.start_y as f32]);
                        (sx, sy, (sp.shape & 0x20) == 0, sp.shape)
                    }
                    _ => (pp.x as f32, pp.y as f32, false, 0x20),
                };

                include_pt(pp.x as f32, pp.y as f32);
                include_pt(start_x, start_y);

                placed_pins.push(SchPlacedPin {
                    slot: slot as u32,
                    number: pnum,
                    name: pname,
                    net: net_name,
                    hot_x: pp.x as f32,
                    hot_y: pp.y as f32,
                    start_x,
                    start_y,
                    hidden,
                    no_connect,
                    shape,
                });
            }

            if !min_x.is_finite() {
                min_x = part.loc_x as f32 - 15.0;
                min_y = part.loc_y as f32 - 15.0;
                max_x = part.loc_x as f32 + 15.0;
                max_y = part.loc_y as f32 + 15.0;
            }
            let bbox = [min_x, min_y, max_x, max_y];

            // Displayed properties
            let mut displays = Vec::new();
            for d in &part.displays {
                if d.display_mode == 0 {
                    continue;
                }
                let prop_name = lib.str(d.name_idx);
                let prop_val = if prop_name.eq_ignore_ascii_case("Part Reference")
                    || prop_name.eq_ignore_ascii_case("Reference")
                {
                    refdes.clone()
                } else if prop_name.eq_ignore_ascii_case("Value") {
                    value.clone()
                } else {
                    rp.and_then(|r| r.props.get(prop_name))
                        .cloned()
                        .unwrap_or_default()
                };
                let text = match d.display_mode {
                    3 => prop_name.to_string(),
                    2 => format!("{prop_name}={prop_val}"),
                    _ => prop_val,
                };
                if !text.is_empty() {
                    displays.push(SchTextLabel {
                        x: part.loc_x as f32 + d.x as f32,
                        y: part.loc_y as f32 + d.y as f32,
                        text,
                        font_size: lib.font_size(d.font_idx as usize),
                        rotation: d.rotation & 3,
                        align: "start".to_string(),
                    });
                }
            }

            // Merge into flattened component map
            if !refdes.is_empty() {
                let comp = comp_map.entry(refdes.clone()).or_insert_with(|| SchComponent {
                    refdes: refdes.clone(),
                    value: value.clone(),
                    footprint: footprint.clone(),
                    part_name: part_name.clone(),
                    source_package: part.source_package.clone(),
                    is_dnp,
                    dnp_reason: rp.map(|r| r.dnp_reason.clone()).unwrap_or_default(),
                    primary_page_id: vp.sheet_id.clone(),
                    page_ids: Vec::new(),
                    primary_bbox: bbox,
                    unit_count: 0,
                    properties: BTreeMap::new(),
                    pins: Vec::new(),
                });
                comp.unit_count += 1;
                if !comp.page_ids.contains(&vp.sheet_id) {
                    comp.page_ids.push(vp.sheet_id.clone());
                }
                if comp.value.is_empty() && !value.is_empty() {
                    comp.value = value.clone();
                }
                if comp.footprint.is_empty() && !footprint.is_empty() {
                    comp.footprint = footprint.clone();
                }
                if is_dnp && !comp.is_dnp {
                    comp.is_dnp = true;
                    if let Some(r) = rp {
                        comp.dnp_reason = r.dnp_reason.clone();
                    }
                }
                if let Some(r) = rp {
                    for (k, v) in &r.props {
                        if !v.is_empty() {
                            comp.properties.entry(k.clone()).or_insert_with(|| v.clone());
                        }
                    }
                }
                for plp in &placed_pins {
                    comp.pins.push(SchCompPin {
                        pin: plp.number.clone(),
                        name: plp.name.clone(),
                        net: plp.net.clone(),
                        page_id: vp.sheet_id.clone(),
                        x: plp.hot_x,
                        y: plp.hot_y,
                        no_connect: plp.no_connect,
                    });
                }
            }

            page_parts.push(SchPagePart {
                db_id: part.db_id,
                occurrence_id: rp.map(|r| r.occurrence_id).unwrap_or(0),
                refdes,
                value,
                footprint,
                part_name,
                source_package: part.source_package.clone(),
                unit_index: part.section_index,
                is_dnp,
                symbol_key,
                loc_x: part.loc_x as f32,
                loc_y: part.loc_y as f32,
                rotation: part.rotation,
                mirrored: part.mirrored,
                bbox,
                show_pin_names,
                show_pin_numbers,
                pins: placed_pins,
                displays,
            });
        }

        // Resolve wires, aliases, and junction dots
        let mut wires_out = Vec::with_capacity(raw_pg.wires.len());
        let mut aliases_out = Vec::new();
        let mut junc_set: HashSet<(i32, i32)> = HashSet::new();
        let mut wire_end_counts: HashMap<(i32, i32), usize> = HashMap::new();

        for w in &raw_pg.wires {
            let net = if w.bus {
                String::new()
            } else {
                let wnode = format!("w|{}|{}", vp.pk, w.net_id);
                let root = uf.find(&wnode);
                net_name_by_root
                    .get(&root)
                    .map(|(n, _, _)| n.clone())
                    .unwrap_or_default()
            };
            if (w.junctions & 1) != 0 {
                junc_set.insert((w.x1, w.y1));
            }
            if (w.junctions & 2) != 0 {
                junc_set.insert((w.x2, w.y2));
            }
            if !w.bus {
                *wire_end_counts.entry((w.x1, w.y1)).or_insert(0) += 1;
                *wire_end_counts.entry((w.x2, w.y2)).or_insert(0) += 1;
            }
            for al in &w.aliases {
                aliases_out.push(SchTextLabel {
                    x: al.x as f32,
                    y: al.y as f32 - 2.5,
                    text: al.name.clone(),
                    font_size: lib.font_size(al.font_idx),
                    rotation: al.rotation,
                    align: "start".to_string(),
                });
            }
            wires_out.push(SchWire {
                x1: w.x1 as f32,
                y1: w.y1 as f32,
                x2: w.x2 as f32,
                y2: w.y2 as f32,
                bus: w.bus,
                net,
            });
        }

        // Computed T-junctions & 3-way crossings (where Capture omits stored junction bits)
        for (&(px, py), &cnt) in &wire_end_counts {
            if cnt >= 3 {
                junc_set.insert((px, py));
                continue;
            }
            for w in &raw_pg.wires {
                if !w.bus
                    && (px, py) != (w.x1, w.y1)
                    && (px, py) != (w.x2, w.y2)
                    && on_segment(px, py, w.x1, w.y1, w.x2, w.y2)
                {
                    junc_set.insert((px, py));
                    break;
                }
            }
        }
        let mut junctions: Vec<[f32; 2]> = junc_set
            .into_iter()
            .map(|(x, y)| [x as f32, y as f32])
            .collect();
        junctions.sort_by(|a, b| a[0].total_cmp(&b[0]).then_with(|| a[1].total_cmp(&b[1])));

        // Connectors (globals, ports, offpage)
        let mut connectors_out = Vec::with_capacity(raw_pg.connectors.len());
        for c in &raw_pg.connectors {
            let cname = lib.str(c.pairing_id).to_string();
            let sym_key = cache
                .find_symbol("", &c.symbol_name)
                .map(&mut register_symbol)
                .unwrap_or_default();
            let kind_str = match c.kind {
                RawConnectorKind::Global => "global",
                RawConnectorKind::Port => "port",
                RawConnectorKind::OffPage => "offpage",
            };
            let min_x = c.box_coords[0].min(c.box_coords[2]) as f32;
            let max_x = c.box_coords[0].max(c.box_coords[2]) as f32;
            let min_y = c.box_coords[1].min(c.box_coords[3]) as f32;
            let max_y = c.box_coords[1].max(c.box_coords[3]) as f32;

            let mut displays = Vec::new();
            for d in &c.displays {
                if d.display_mode == 0 {
                    continue;
                }
                let pnm = lib.str(d.name_idx);
                if pnm.eq_ignore_ascii_case("IREF") {
                    continue;
                }
                if !cname.is_empty() {
                    displays.push(SchTextLabel {
                        x: c.loc_x as f32 + d.x as f32,
                        y: c.loc_y as f32 + d.y as f32,
                        text: cname.clone(),
                        font_size: lib.font_size(d.font_idx as usize),
                        rotation: d.rotation & 3,
                        align: "start".to_string(),
                    });
                }
            }
            if displays.is_empty() && !cname.is_empty() {
                displays.push(SchTextLabel {
                    x: (min_x + max_x) * 0.5,
                    y: (min_y + max_y) * 0.5,
                    text: cname.clone(),
                    font_size: 8.5,
                    rotation: 0,
                    align: "center".to_string(),
                });
            }

            connectors_out.push(SchConnector {
                kind: kind_str.to_string(),
                name: cname.clone(),
                net: cname,
                symbol_key: sym_key,
                loc_x: c.loc_x as f32,
                loc_y: c.loc_y as f32,
                rotation: c.rotation,
                mirrored: c.mirrored,
                bbox: [min_x, min_y, max_x, max_y],
                displays,
            });
        }

        // Hierarchical blocks
        let mut blocks_out = Vec::with_capacity(raw_pg.blocks.len());
        for bl in &raw_pg.blocks {
            let b_occ = vp.occ.as_ref().and_then(|s| s.blocks.get(&bl.db_id));
            let bref = b_occ
                .map(|o| o.reference.clone())
                .filter(|s| !s.is_empty())
                .unwrap_or_else(|| bl.reference.clone());
            let min_x = bl.box_coords[0].min(bl.box_coords[2]) as f32;
            let max_x = bl.box_coords[0].max(bl.box_coords[2]) as f32;
            let min_y = bl.box_coords[1].min(bl.box_coords[3]) as f32;
            let max_y = bl.box_coords[1].max(bl.box_coords[3]) as f32;
            let bpins = bl
                .pins
                .iter()
                .enumerate()
                .map(|(i, p)| SchBlockPin {
                    name: bl.port_names.get(i).cloned().unwrap_or_default(),
                    x: p.x as f32,
                    y: p.y as f32,
                    net: String::new(),
                })
                .collect();
            blocks_out.push(SchBlock {
                db_id: bl.db_id,
                refdes: bref,
                schematic: bl.folder.clone(),
                file: bl.file.clone(),
                bbox: [min_x, min_y, max_x, max_y],
                pins: bpins,
            });
        }

        // Page graphics + rendered title block primitives
        let mut graphics = raw_pg.graphics.clone();
        let mut title_block_meta = None;
        if let Some(ref tb) = raw_pg.title_block {
            let tb_props = lib.props(&tb.props);
            title_block_meta = Some(SchTitleBlock {
                title: tb_props.get("Title").cloned().unwrap_or_default(),
                rev: tb_props.get("RevCode").cloned().unwrap_or_default(),
                date: tb_props
                    .get("Page Modify Date")
                    .or_else(|| tb_props.get("Doc"))
                    .cloned()
                    .unwrap_or_default(),
                org: tb_props.get("OrgName").cloned().unwrap_or_default(),
                doc: tb_props.get("Doc").cloned().unwrap_or_default(),
                page_number: tb.page_number,
                page_count: tb.page_count,
            });
            if let Some(cs) = cache.find_symbol("", &tb.symbol_name) {
                let xf = PlacementXform::from_box(
                    cs.box_coords,
                    tb.loc_x as f32,
                    tb.loc_y as f32,
                    tb.rotation,
                    tb.mirrored,
                );
                for prim in &cs.primitives {
                    graphics.push(transform_prim(prim, xf));
                }
            }
            for d in &tb.displays {
                if d.display_mode == 0 {
                    continue;
                }
                let fname = lib.str(d.name_idx);
                let fval = if fname.eq_ignore_ascii_case("Page Number") {
                    tb.page_number.to_string()
                } else if fname.eq_ignore_ascii_case("Page Count") {
                    tb.page_count.to_string()
                } else {
                    tb_props.get(fname).cloned().unwrap_or_default()
                };
                if !fval.is_empty() {
                    graphics.push(SchPrimitive::Text {
                        x: tb.loc_x as f32 + d.x as f32,
                        y: tb.loc_y as f32 + d.y as f32,
                        text: fval,
                        font_size: lib.font_size(d.font_idx as usize),
                        rotation: d.rotation & 3,
                    });
                }
            }
        }

        pages_out.push(SchPage {
            id: vp.sheet_id.clone(),
            schematic: vp.folder_display.clone(),
            name: raw_pg.name.clone(),
            page_index: visit_idx as u32,
            size_name: raw_pg.size_name.clone(),
            width: raw_pg.width,
            height: raw_pg.height,
            title_block: title_block_meta,
            parts: page_parts,
            wires: wires_out,
            bus_entries: raw_pg.bus_entries.clone(),
            junctions,
            no_connects,
            aliases: aliases_out,
            connectors: connectors_out,
            blocks: blocks_out,
            graphics,
        });
    }

    let mut components: Vec<SchComponent> = comp_map.into_values().collect();
    for c in &mut components {
        c.pins.sort_by(|a, b| natural_cmp(&a.pin, &b.pin));
        c.page_ids.sort_by(|a, b| natural_cmp(a, b));
    }
    components.sort_by(|a, b| natural_cmp(&a.refdes, &b.refdes));

    let page_count = pages_out.len() as u32;
    let component_count = components.len() as u32;
    let net_count = nets.len() as u32;

    Ok(SchDesignDocument {
        design_name,
        source_path,
        format_version: format!("{}.{}", lib.major, lib.minor),
        root_schematic: root_display,
        variants,
        selected_variant: selected_variant.map(String::from),
        page_count,
        component_count,
        net_count,
        parse_warnings: warnings,
        elapsed_ms: t0.elapsed().as_secs_f64() * 1000.0,
        symbols: symbols_out,
        pages: pages_out,
        components,
        nets,
    })
}
