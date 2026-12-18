//! Vector silkscreen engine for BoomFlow (Tauri backend).
//!
//! Wraps `silk-core` (DirectWrite + ttf-parser text outlining, usvg SVG vector
//! import, multi-format bitmap recognition & vectorization, bounded line/arc
//! fitting, 16 built-in PCB standard marks, and L2A/2 payload emission) and
//! delivers placement jobs to Allegro over BoomFlow's TCP Bridge.

use std::{
    collections::VecDeque,
    fs,
    path::{Path, PathBuf},
    sync::{
        atomic::{AtomicU64, Ordering},
        Arc, Mutex,
    },
    time::{Instant, SystemTime, UNIX_EPOCH},
};

use image::ImageEncoder;
use serde::{
    ser::{SerializeMap, SerializeSeq, SerializeStruct},
    Deserialize, Serialize, Serializer,
};
use serde_json::{json, Value};
use silk_core::{
    curve,
    emit::{self, EmitOptions},
    geom::{self, Pt, Rect, Shapes},
    logo,
    output::{self, OutputScene},
    quality,
    raster::{self, ImageData, MaskOptions},
    recognition::StructureMode,
    scene::{self, DrawKind, ImageFit, Transform},
    svg,
    text::{self, Align, FontEntry, LoadedFace, TextSpec},
};
use tauri::{ipc::Response, AppHandle, State};

use crate::{
    bridge,
    error::{CommandError, CommandResult},
};

const MAX_FILE_BYTES: usize = 64 * 1024 * 1024;
const MAX_POINTS_BUDGET: usize = 100_000;
const EM_SCALE: f64 = 1.0;

static JOB_SEQ: AtomicU64 = AtomicU64::new(1);

// ── Engine State ─────────────────────────────────────────────────────────────

#[derive(Clone)]
pub struct SilkEngineState {
    inner: Arc<SilkEngineInner>,
}

struct SilkEngineInner {
    fonts: Mutex<Option<Vec<FontEntry>>>,
    face: Mutex<Option<(String, LoadedFace, bool, bool)>>,
    sources: Mutex<SourceStore>,
    image: Mutex<Option<CachedImageSource>>,
    svg: Mutex<Option<CachedSvgSource>>,
    output_cache: Mutex<Option<(OutputCacheKey, Arc<OutputScene>)>>,
}

impl SilkEngineState {
    pub fn new() -> Self {
        Self {
            inner: Arc::new(SilkEngineInner {
                fonts: Mutex::new(None),
                face: Mutex::new(None),
                sources: Mutex::new(SourceStore::default()),
                image: Mutex::new(None),
                svg: Mutex::new(None),
                output_cache: Mutex::new(None),
            }),
        }
    }
}

impl Default for SilkEngineState {
    fn default() -> Self {
        Self::new()
    }
}

struct CachedImageSource {
    image: ImageData,
    key: String,
    vectors: Shapes,
    notes: Vec<String>,
    quality: Vec<String>,
    pixel_pitch: f64,
}

struct CachedSvgSource {
    doc: svg::Document,
    name: String,
    builtin: bool,
    key: String,
    vectors: Shapes,
    notes: Vec<String>,
}

#[derive(Default)]
struct SourceStore {
    next: u64,
    items: VecDeque<SourceSnapshot>,
}

#[derive(Clone)]
struct SourceSnapshot {
    id: u64,
    shapes: Arc<Shapes>,
    is_image: bool,
    default_curve_error: f64,
}

impl SourceStore {
    fn insert(&mut self, shapes: Shapes, is_image: bool, default_curve_error: f64) -> u64 {
        self.next += 1;
        let id = self.next;
        self.items.push_back(SourceSnapshot {
            id,
            shapes: Arc::new(shapes),
            is_image,
            default_curve_error,
        });
        while self.items.len() > 4 {
            self.items.pop_front();
        }
        id
    }

    fn get(&self, id: u64) -> CommandResult<SourceSnapshot> {
        self.items
            .iter()
            .find(|item| item.id == id)
            .cloned()
            .ok_or_else(|| {
                CommandError::new(
                    "SILK_SOURCE_EXPIRED",
                    "Preview geometry expired. Please regenerate preview before placing.",
                    format!("sourceId={id}"),
                )
            })
    }
}

#[derive(Clone, PartialEq)]
struct OutputCacheKey {
    source_id: u64,
    kind: DrawKind,
    stroke_width_bits: u64,
    hatch_gap_bits: u64,
    curve_error_bits: u64,
    layer_subclass: String,
    auto_mirror_bottom: bool,
}

// ── Request / Response DTOs ──────────────────────────────────────────────────

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SilkOutputOptions {
    #[serde(default = "default_kind")]
    pub kind: String,
    #[serde(default = "default_stroke_width")]
    pub stroke_width_mm: f64,
    #[serde(default)]
    pub hatch_gap_mm: f64,
    #[serde(default)]
    pub curve_error_mm: Option<f64>,
    #[serde(default = "default_layer_subclass")]
    pub layer_subclass: String,
    #[serde(default = "default_true")]
    pub auto_mirror_bottom: bool,
}

impl Default for SilkOutputOptions {
    fn default() -> Self {
        Self {
            kind: default_kind(),
            stroke_width_mm: default_stroke_width(),
            hatch_gap_mm: 0.0,
            curve_error_mm: None,
            layer_subclass: default_layer_subclass(),
            auto_mirror_bottom: true,
        }
    }
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SilkTextRequest {
    pub text: String,
    pub family: String,
    #[serde(default = "default_text_size_mm")]
    pub size_mm: f64,
    #[serde(default)]
    pub font_points: Option<f64>,
    #[serde(default)]
    pub custom_width_mm: Option<f64>,
    #[serde(default)]
    pub custom_height_mm: Option<f64>,
    #[serde(default)]
    pub spacing_mm: f64,
    #[serde(default)]
    pub line_spacing_mm: Option<f64>,
    #[serde(default = "default_align")]
    pub align: String,
    #[serde(default)]
    pub bold: bool,
    #[serde(default)]
    pub italic: bool,
    #[serde(default)]
    pub underline: bool,
    #[serde(default)]
    pub mirror_h: bool,
    #[serde(default)]
    pub mirror_v: bool,
    #[serde(default)]
    pub angle: f64,
    #[serde(default)]
    pub output: SilkOutputOptions,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SilkImageOptions {
    #[serde(default = "default_dim_mm")]
    pub width_mm: f64,
    #[serde(default = "default_dim_mm")]
    pub height_mm: f64,
    #[serde(default = "default_true")]
    pub keep_ratio: bool,
    #[serde(default = "default_structure_mode")]
    pub structure_mode: String,
    #[serde(default = "default_detail_strength")]
    pub detail_strength: u8,
    #[serde(default = "default_true")]
    pub auto_threshold: bool,
    #[serde(default = "default_threshold")]
    pub threshold: u8,
    #[serde(default)]
    pub invert: bool,
    #[serde(default = "default_true")]
    pub denoise: bool,
    #[serde(default = "default_true")]
    pub crop: bool,
    #[serde(default = "default_true")]
    pub subpixel: bool,
    #[serde(default)]
    pub eps_px: f64,
    #[serde(default = "default_bg_tol")]
    pub background_tolerance: u8,
    #[serde(default = "default_alpha")]
    pub alpha_threshold: u8,
    #[serde(default)]
    pub alpha_only: bool,
    #[serde(default = "default_svg_error")]
    pub svg_error_mm: f64,
    #[serde(default = "default_true")]
    pub svg_white_cutout: bool,
    #[serde(default)]
    pub mirror_h: bool,
    #[serde(default)]
    pub mirror_v: bool,
    #[serde(default)]
    pub angle: f64,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SilkLoadFileRequest {
    pub path: String,
    pub opts: SilkImageOptions,
    #[serde(default)]
    pub output: SilkOutputOptions,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SilkLoadBytesRequest {
    pub data_base64: String,
    pub name: String,
    pub opts: SilkImageOptions,
    #[serde(default)]
    pub output: SilkOutputOptions,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SilkPasteRequest {
    pub opts: SilkImageOptions,
    #[serde(default)]
    pub output: SilkOutputOptions,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SilkSelectLogoRequest {
    pub id_or_name: String,
    pub opts: SilkImageOptions,
    #[serde(default)]
    pub output: SilkOutputOptions,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SilkRebuildImageRequest {
    pub opts: SilkImageOptions,
    #[serde(default)]
    pub output: SilkOutputOptions,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SilkRenderOutputRequest {
    pub source_id: u64,
    #[serde(default)]
    pub output: SilkOutputOptions,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SilkPlaceVectorRequest {
    pub source_id: u64,
    pub layer_class: String,
    pub layer_subclass: String,
    #[serde(default)]
    pub output: SilkOutputOptions,
    #[serde(default = "default_place_mode")]
    pub place_mode: String,
    #[serde(default)]
    pub x_mm: f64,
    #[serde(default)]
    pub y_mm: f64,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SilkFontDto {
    pub family: String,
    pub english: String,
    pub coverage: String,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SilkLogoDto {
    pub id: String,
    pub name: String,
    pub height_mm: f64,
    pub category: String,
    pub thumbnail: String,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SilkPlaceVectorResult {
    pub status: String,
    pub job_id: String,
    pub entities: usize,
    pub message: String,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SilkAllegroLayer {
    pub layer_class: String,
    pub layer_subclass: String,
}

fn default_kind() -> String {
    "shape".into()
}
fn default_stroke_width() -> f64 {
    0.08
}
fn default_layer_subclass() -> String {
    "SILKSCREEN_TOP".into()
}
fn default_text_size_mm() -> f64 {
    3.0
}
fn default_align() -> String {
    "left".into()
}
fn default_dim_mm() -> f64 {
    20.0
}
fn default_structure_mode() -> String {
    "auto".into()
}
fn default_detail_strength() -> u8 {
    60
}
fn default_threshold() -> u8 {
    128
}
fn default_bg_tol() -> u8 {
    16
}
fn default_alpha() -> u8 {
    1
}
fn default_svg_error() -> f64 {
    0.0001
}
fn default_place_mode() -> String {
    "pick".into()
}
fn default_true() -> bool {
    true
}

fn silk_err(code: &str, message: impl Into<String>) -> CommandError {
    CommandError::new(code, message, String::new())
}

fn parse_draw_kind(raw: &str) -> DrawKind {
    match raw.trim().to_ascii_lowercase().as_str() {
        "line" => DrawKind::Line,
        "knockout" => DrawKind::Knockout,
        _ => DrawKind::Shape,
    }
}

fn parse_structure_mode(raw: &str) -> StructureMode {
    match raw.trim().to_ascii_lowercase().as_str() {
        "artwork" => StructureMode::Artwork,
        "tone" => StructureMode::Tone,
        "lines" | "lineart" | "line_art" | "line-art" => StructureMode::Lines,
        "silhouette" => StructureMode::Silhouette,
        _ => StructureMode::Auto,
    }
}

pub fn is_bottom_layer(subclass: &str) -> bool {
    let side = subclass.trim().to_ascii_uppercase();
    side == "BOTTOM" || side.ends_with("_BOTTOM")
}

/// Mirror final output horizontally when placing onto a Bottom layer so the
/// silkscreen reads correctly from the bottom side of the PCB.
pub fn orient_for_layer(scene: &mut OutputScene, subclass: &str, auto_mirror_bottom: bool) -> bool {
    if !auto_mirror_bottom || !is_bottom_layer(subclass) {
        return false;
    }
    let cx = scene.bounds().center().x;
    geom::mirror(&mut scene.polygons, true, false, Pt::new(cx, 0.));
    for point in scene.lines.iter_mut().flatten() {
        point.x = 2. * cx - point.x;
    }
    for path in scene
        .curve_regions
        .iter_mut()
        .flatten()
        .chain(&mut scene.curve_lines)
    {
        path.start[0] = 2. * cx - path.start[0];
        for segment in &mut path.segments {
            segment.end[0] = 2. * cx - segment.end[0];
            if let Some(center) = &mut segment.center {
                center[0] = 2. * cx - center[0];
                segment.clockwise = !segment.clockwise;
            }
        }
    }
    true
}

// ── Binary Preview Serializer (JSON header + packed Float32Array) ────────────

struct PathsSer<'a>(&'a [curve::Path], Pt);
struct RegionsSer<'a>(&'a [Vec<curve::Path>], Pt);
struct TranslatedPathSer<'a>(&'a curve::Path, Pt);
struct SegmentsSer<'a>(&'a [curve::Segment], Pt);
struct SegmentSer<'a>(&'a curve::Segment, Pt);

fn shifted(p: [f64; 2], d: Pt) -> [f64; 2] {
    [p[0] + d.x, p[1] + d.y]
}

impl Serialize for RegionsSer<'_> {
    fn serialize<S: Serializer>(&self, s: S) -> Result<S::Ok, S::Error> {
        let mut seq = s.serialize_seq(Some(self.0.len()))?;
        for group in self.0 {
            seq.serialize_element(&PathsSer(group, self.1))?;
        }
        seq.end()
    }
}

impl Serialize for PathsSer<'_> {
    fn serialize<S: Serializer>(&self, s: S) -> Result<S::Ok, S::Error> {
        let mut seq = s.serialize_seq(Some(self.0.len()))?;
        for path in self.0 {
            seq.serialize_element(&TranslatedPathSer(path, self.1))?;
        }
        seq.end()
    }
}

impl Serialize for TranslatedPathSer<'_> {
    fn serialize<S: Serializer>(&self, s: S) -> Result<S::Ok, S::Error> {
        let mut st = s.serialize_struct("Path", 3)?;
        st.serialize_field("start", &shifted(self.0.start, self.1))?;
        st.serialize_field("segments", &SegmentsSer(&self.0.segments, self.1))?;
        st.serialize_field("closed", &self.0.closed)?;
        st.end()
    }
}

impl Serialize for SegmentsSer<'_> {
    fn serialize<S: Serializer>(&self, s: S) -> Result<S::Ok, S::Error> {
        let mut seq = s.serialize_seq(Some(self.0.len()))?;
        for part in self.0 {
            seq.serialize_element(&SegmentSer(part, self.1))?;
        }
        seq.end()
    }
}

impl Serialize for SegmentSer<'_> {
    fn serialize<S: Serializer>(&self, s: S) -> Result<S::Ok, S::Error> {
        let mut st =
            s.serialize_struct("Segment", if self.0.center.is_some() { 3 } else { 2 })?;
        st.serialize_field("end", &shifted(self.0.end, self.1))?;
        if let Some(c) = self.0.center {
            st.serialize_field("center", &shifted(c, self.1))?;
        }
        st.serialize_field("clockwise", &self.0.clockwise)?;
        st.end()
    }
}

struct MetaSer<'a> {
    scene: &'a OutputScene,
    bounds: Rect,
    extra: &'a Value,
    points: usize,
    sizes: &'a [usize],
    closed: &'a [bool],
}

impl Serialize for MetaSer<'_> {
    fn serialize<S: Serializer>(&self, s: S) -> Result<S::Ok, S::Error> {
        let b = self.bounds;
        let delta = Pt::ZERO - b.min;
        let extra = self.extra.as_object();
        let mut map = s.serialize_map(None)?;
        macro_rules! field {
            ($key:expr, $value:expr) => {
                if !extra.is_some_and(|m| m.contains_key($key)) {
                    map.serialize_entry($key, &$value)?;
                }
            };
        }
        field!("curveRegions", RegionsSer(&self.scene.curve_regions, delta));
        field!("curveLines", PathsSer(&self.scene.curve_lines, delta));
        field!(
            "nativeArcs",
            self.scene
                .curve_regions
                .iter()
                .flatten()
                .chain(&self.scene.curve_lines)
                .map(|p| p.arcs())
                .sum::<usize>()
        );
        field!("w", b.width());
        field!("h", b.height());
        field!("points", self.points);
        field!("sizes", self.sizes);
        field!("closed", self.closed);
        field!("lineWidth", self.scene.width);
        field!("notes", self.scene.notes);
        if let Some(extra) = extra {
            for (k, v) in extra {
                map.serialize_entry(k, v)?;
            }
        }
        map.end()
    }
}

fn encode_scene_binary(scene: &OutputScene, extra: &Value) -> CommandResult<Vec<u8>> {
    let bounds = scene.bounds();
    let mut paths = Vec::new();
    let mut closed = Vec::new();
    for p in &scene.polygons {
        for r in p.rings() {
            paths.push(r);
            closed.push(true);
        }
    }
    for line in &scene.lines {
        paths.push(line);
        closed.push(false);
    }
    let points = paths.iter().map(|r| r.len()).sum::<usize>();
    let sizes = paths.iter().map(|r| r.len()).collect::<Vec<_>>();
    let mut json = serde_json::to_vec(&MetaSer {
        scene,
        bounds,
        extra,
        points,
        sizes: &sizes,
        closed: &closed,
    })
    .map_err(|e| silk_err("SILK_SERIALIZE_FAILED", e.to_string()))?;
    while json.len() % 4 != 0 {
        json.push(b' ');
    }
    let mut bytes = Vec::with_capacity(4 + json.len() + points * 8);
    bytes.extend_from_slice(&(json.len() as u32).to_le_bytes());
    bytes.extend(json);
    for r in paths {
        for p in r {
            bytes.extend_from_slice(&((p.x - bounds.min.x) as f32).to_le_bytes());
            bytes.extend_from_slice(&((p.y - bounds.min.y) as f32).to_le_bytes());
        }
    }
    Ok(bytes)
}

fn b64_encode(data: &[u8]) -> String {
    const TABLE: &[u8; 64] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
    let mut out = String::with_capacity(data.len() * 4 / 3 + 4);
    for chunk in data.chunks(3) {
        let b = [
            chunk[0],
            *chunk.get(1).unwrap_or(&0),
            *chunk.get(2).unwrap_or(&0),
        ];
        let n = ((b[0] as u32) << 16) | ((b[1] as u32) << 8) | b[2] as u32;
        out.push(TABLE[(n >> 18) as usize & 63] as char);
        out.push(TABLE[(n >> 12) as usize & 63] as char);
        out.push(if chunk.len() > 1 {
            TABLE[(n >> 6) as usize & 63] as char
        } else {
            '='
        });
        out.push(if chunk.len() > 2 {
            TABLE[n as usize & 63] as char
        } else {
            '='
        });
    }
    out
}

fn b64_decode(raw: &str) -> CommandResult<Vec<u8>> {
    // Strip optional data URL prefix such as "data:image/png;base64,"
    let payload = raw.split_once(',').map(|(_, rhs)| rhs).unwrap_or(raw);
    let mut table = [255u8; 256];
    const TABLE: &[u8; 64] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
    for (i, c) in TABLE.iter().enumerate() {
        table[*c as usize] = i as u8;
    }
    let bytes: Vec<u8> = payload
        .bytes()
        .filter(|b| !matches!(b, b'\n' | b'\r' | b' ' | b'\t'))
        .collect();
    let mut out = Vec::with_capacity(bytes.len() * 3 / 4);
    let mut acc = 0u32;
    let mut bits = 0u32;
    for b in bytes {
        if b == b'=' {
            break;
        }
        let v = table[b as usize];
        if v == 255 {
            return Err(silk_err("SILK_BASE64_INVALID", "Invalid base64 image data."));
        }
        acc = (acc << 6) | v as u32;
        bits += 6;
        if bits >= 8 {
            bits -= 8;
            out.push(((acc >> bits) & 0xFF) as u8);
        }
    }
    Ok(out)
}

fn thumb_data_url(img: &ImageData) -> String {
    let (rgba, w, h) = raster::thumbnail(img, 128);
    let buf = image::RgbaImage::from_raw(w as u32, h as u32, rgba)
        .unwrap_or_else(|| image::RgbaImage::new(1, 1));
    let mut png = Vec::new();
    let enc = image::codecs::png::PngEncoder::new(&mut png);
    let _ = enc.write_image(
        buf.as_raw(),
        w as u32,
        h as u32,
        image::ExtendedColorType::Rgba8,
    );
    format!("data:image/png;base64,{}", b64_encode(&png))
}

// ── Output Preparation & Caching ─────────────────────────────────────────────

fn build_output_scene(
    engine: &SilkEngineInner,
    snapshot: &SourceSnapshot,
    opt: &SilkOutputOptions,
) -> CommandResult<(Arc<OutputScene>, bool)> {
    let kind = parse_draw_kind(&opt.kind);
    if snapshot.is_image && kind == DrawKind::Knockout {
        return Err(silk_err(
            "SILK_KIND_UNSUPPORTED",
            "Images and built-in marks only support Shape and Line modes.",
        ));
    }
    let stroke_w = if opt.stroke_width_mm.is_finite() && opt.stroke_width_mm > 0.0 {
        opt.stroke_width_mm
    } else {
        0.08
    };
    let hatch_gap = if opt.hatch_gap_mm.is_finite() && opt.hatch_gap_mm >= 0.0 {
        opt.hatch_gap_mm
    } else {
        0.0
    };
    let curve_error = opt
        .curve_error_mm
        .filter(|v| v.is_finite() && *v >= 0.0)
        .unwrap_or(snapshot.default_curve_error);

    let key = OutputCacheKey {
        source_id: snapshot.id,
        kind,
        stroke_width_bits: stroke_w.to_bits(),
        hatch_gap_bits: hatch_gap.to_bits(),
        curve_error_bits: curve_error.to_bits(),
        layer_subclass: opt.layer_subclass.trim().to_ascii_uppercase(),
        auto_mirror_bottom: opt.auto_mirror_bottom,
    };
    let bottom_mirrored = opt.auto_mirror_bottom && is_bottom_layer(&opt.layer_subclass);

    if let Some((cached_key, cached_scene)) = engine.output_cache.lock().unwrap().as_ref() {
        if *cached_key == key {
            return Ok((cached_scene.clone(), bottom_mirrored));
        }
    }

    let mut scene = if snapshot.is_image {
        output::prepare_image(&snapshot.shapes, kind, stroke_w, hatch_gap, 45.0, curve_error)
    } else {
        let emit_opt = EmitOptions {
            kind,
            stroke_width: stroke_w,
            hatch_width: stroke_w,
            hatch_gap,
            hatch_angle: 45.0,
            ..Default::default()
        };
        emit::output(&snapshot.shapes, &emit_opt)
    }
    .map_err(|e| silk_err("SILK_OUTPUT_FAILED", e))?;

    let mirrored = orient_for_layer(&mut scene, &opt.layer_subclass, opt.auto_mirror_bottom);
    let arc = Arc::new(scene);
    *engine.output_cache.lock().unwrap() = Some((key, arc.clone()));
    Ok((arc, mirrored))
}

fn finalize_preview_response(
    engine: &SilkEngineInner,
    shapes: Shapes,
    is_image: bool,
    default_curve_error: f64,
    extra_notes: Vec<String>,
    mut extra: serde_json::Map<String, Value>,
    output_opt: &SilkOutputOptions,
    elapsed_ms: f64,
) -> CommandResult<Response> {
    let source_id = engine
        .sources
        .lock()
        .unwrap()
        .insert(shapes, is_image, default_curve_error);
    *engine.output_cache.lock().unwrap() = None;
    let snapshot = engine.sources.lock().unwrap().get(source_id)?;
    let (scene, bottom_mirrored) = build_output_scene(engine, &snapshot, output_opt)?;

    let mut combined_notes = scene.notes.clone();
    for note in extra_notes {
        if !combined_notes.contains(&note) {
            combined_notes.push(note);
        }
    }
    extra.insert("sourceId".into(), json!(source_id));
    extra.insert("convertMs".into(), json!(elapsed_ms));
    extra.insert("bottomMirrored".into(), json!(bottom_mirrored));
    extra.insert("notes".into(), json!(combined_notes));

    encode_scene_binary(&scene, &Value::Object(extra)).map(Response::new)
}

// ── Core Builders (Text / Image / SVG / Logo) ────────────────────────────────

fn build_text_sync(engine: &SilkEngineInner, req: SilkTextRequest) -> CommandResult<Response> {
    let start = Instant::now();
    if req.text.trim().is_empty() {
        return Err(silk_err("SILK_TEXT_EMPTY", "Please enter silkscreen text."));
    }
    if !req.angle.is_finite() {
        return Err(silk_err("SILK_ANGLE_INVALID", "Rotation angle must be finite."));
    }

    let cache_key = format!("{}|{}|{}", req.family, req.bold, req.italic);
    let mut face_guard = engine.face.lock().unwrap();
    if face_guard.as_ref().is_none_or(|(key, _, _, _)| key != &cache_key) {
        let mut fonts_guard = engine.fonts.lock().unwrap();
        if fonts_guard.is_none() {
            *fonts_guard = Some(text::system_fonts());
        }
        let fonts = fonts_guard.as_ref().unwrap();
        let entry = fonts
            .iter()
            .find(|f| f.family == req.family || f.english == req.family)
            .or_else(|| fonts.first())
            .ok_or_else(|| silk_err("SILK_FONT_NOT_FOUND", "No system font available."))?;
        let variant = text::resolve_font_variant(entry, req.bold, req.italic);
        let loaded = LoadedFace::load_variant(&variant)
            .map_err(|e| silk_err("SILK_FONT_LOAD_FAILED", e))?;
        *face_guard = Some((cache_key, loaded, variant.faux_bold, variant.faux_italic));
    }

    let (_, ref loaded_face, faux_bold, faux_italic) = *face_guard.as_ref().unwrap();
    let spec = TextSpec {
        size: if req.size_mm.is_finite() && req.size_mm > 0.0 {
            req.size_mm
        } else {
            3.0
        },
        point_size: req.font_points.filter(|v| v.is_finite() && *v > 0.0),
        custom_width: req.custom_width_mm.filter(|v| v.is_finite() && *v > 0.0),
        custom_height: req.custom_height_mm.filter(|v| v.is_finite() && *v > 0.0),
        line_spacing: req.line_spacing_mm.filter(|v| v.is_finite() && *v >= 0.0),
        spacing: if req.spacing_mm.is_finite() {
            req.spacing_mm
        } else {
            0.0
        },
        width_scale: 1.0,
        line_gap: 0.15,
        align: match req.align.as_str() {
            "center" => Align::Center,
            "right" => Align::Right,
            _ => Align::Left,
        },
        em_scale: EM_SCALE,
        bold: req.bold,
        faux_bold,
        faux_italic,
        underline: req.underline,
    };

    let (mut shapes, _, notes) = text::layout_text(&req.text, loaded_face, &spec)
        .map_err(|e| silk_err("SILK_TEXT_LAYOUT_FAILED", e))?;
    drop(face_guard);

    if scene::point_count(&shapes) > MAX_POINTS_BUDGET {
        return Err(silk_err(
            "SILK_POINTS_EXCEEDED",
            "Text vertex count exceeds budget. Shorten text or reduce complexity.",
        ));
    }

    scene::apply_transform(
        &mut shapes,
        &Transform {
            mirror_h: req.mirror_h,
            mirror_v: req.mirror_v,
            angle: req.angle,
        },
    );

    finalize_preview_response(
        engine,
        shapes,
        false,
        0.0,
        notes,
        serde_json::Map::new(),
        &req.output,
        start.elapsed().as_secs_f64() * 1000.0,
    )
}

fn rebuild_image_sync(
    engine: &SilkEngineInner,
    o: &SilkImageOptions,
    output_opt: &SilkOutputOptions,
    thumb_override: Option<String>,
) -> CommandResult<Response> {
    let start = Instant::now();
    if !o.width_mm.is_finite()
        || !o.height_mm.is_finite()
        || o.width_mm <= 0.0
        || o.height_mm <= 0.0
        || o.width_mm > 1_000_000.0
        || o.height_mm > 1_000_000.0
        || !o.angle.is_finite()
        || !o.eps_px.is_finite()
        || o.eps_px < 0.0
    {
        return Err(silk_err(
            "SILK_IMAGE_PARAM_INVALID",
            "Image width and height must be positive, angle finite, and contour tolerance >= 0.",
        ));
    }

    // 1. SVG or built-in vector mark branch
    {
        let mut svg_guard = engine.svg.lock().unwrap();
        if let Some(src) = svg_guard.as_mut() {
            let svg_err = if o.svg_error_mm.is_finite() && o.svg_error_mm > 0.0 {
                o.svg_error_mm
            } else {
                0.0001
            };
            let key = format!(
                "{}:{}:{}:{}:{}",
                o.width_mm, o.height_mm, o.keep_ratio, svg_err, o.svg_white_cutout
            );
            if src.key != key {
                let (vectors, notes, _) = src
                    .doc
                    .shapes_with_source_frame(
                        o.width_mm,
                        o.height_mm,
                        o.keep_ratio,
                        svg_err,
                        o.svg_white_cutout,
                        MAX_POINTS_BUDGET,
                    )
                    .map_err(|e| silk_err("SILK_SVG_VECTORIZE_FAILED", e))?;
                src.vectors = vectors;
                src.notes = notes;
                src.key = key;
            }
            let mut shapes = src.vectors.clone();
            let b = geom::bounds(&shapes);
            scene::apply_transform(
                &mut shapes,
                &Transform {
                    mirror_h: o.mirror_h,
                    mirror_v: o.mirror_v,
                    angle: o.angle,
                },
            );
            let (sw, sh) = src.doc.size();
            let mut extra = serde_json::Map::new();
            extra.insert("name".into(), json!(src.name));
            extra.insert("vector".into(), json!(true));
            extra.insert("builtin".into(), json!(src.builtin));
            extra.insert("imgW".into(), json!(sw));
            extra.insert("imgH".into(), json!(sh));
            extra.insert("aspect".into(), json!(b.width() / b.height().max(1e-9)));
            extra.insert("fitW".into(), json!(b.width()));
            extra.insert("fitH".into(), json!(b.height()));
            if let Some(thumb) = thumb_override {
                extra.insert("thumb".into(), json!(thumb));
            }
            let notes = src.notes.clone();
            drop(svg_guard);
            return finalize_preview_response(
                engine,
                shapes,
                true,
                0.0,
                notes,
                extra,
                output_opt,
                start.elapsed().as_secs_f64() * 1000.0,
            );
        }
    }

    // 2. Bitmap image branch (three-layer recognition: coverage + ink + geometry)
    let mut img_guard = engine.image.lock().unwrap();
    let src = img_guard
        .as_mut()
        .ok_or_else(|| silk_err("SILK_NO_IMAGE", "Please load an image, SVG, or built-in mark first."))?;
    raster::validate_dimensions(src.image.w, src.image.h)
        .map_err(|e| silk_err("SILK_IMAGE_DIM_INVALID", e))?;

    let structure_mode = parse_structure_mode(&o.structure_mode);
    let key = json!([
        o.structure_mode,
        o.detail_strength,
        o.auto_threshold,
        o.threshold,
        o.invert,
        o.denoise,
        o.crop,
        o.eps_px,
        o.subpixel,
        o.alpha_threshold,
        o.alpha_only,
        o.background_tolerance,
    ])
    .to_string();

    if src.key != key {
        let mask_opt = MaskOptions {
            model_alpha: false,
            structure_mode,
            detail_strength: o.detail_strength.min(100),
            alpha_threshold: o.alpha_threshold.max(1),
            alpha_only: o.alpha_only,
            trust_original_alpha: true,
            background_tolerance: o.background_tolerance,
            corrections: Vec::new(),
            threshold: if o.auto_threshold { 0 } else { o.threshold },
            invert: o.invert,
            denoise: o.denoise,
            crop: o.crop,
            min_area_px: 6,
            color_details: true,
        };
        let fit = ImageFit {
            width: 1.0,
            height: 1.0,
            keep_ratio: true,
            eps_px: o.eps_px,
            subpixel: o.subpixel,
        };
        let (vectors, notes, pixel_pitch, _) = scene::image_to_shapes_with_source_frame(
            &src.image,
            &mask_opt,
            &fit,
            MAX_POINTS_BUDGET,
            None,
            None,
        )
        .map_err(|e| silk_err("SILK_IMAGE_VECTORIZE_FAILED", e))?;

        src.quality = quality::review(&vectors, None, src.image.w, src.image.h);
        src.pixel_pitch = pixel_pitch;
        src.notes = notes;
        src.vectors = vectors;
        src.key = key;
    }

    let mut shapes = src.vectors.clone();
    let b = geom::bounds(&shapes);
    let (frame_w, frame_h) = if o.crop {
        (b.width().max(1e-9), b.height().max(1e-9))
    } else {
        (1.0, src.image.h as f64 / (src.image.w.max(1) as f64))
    };
    let sx = o.width_mm / frame_w;
    let sy = if o.keep_ratio {
        sx
    } else {
        o.height_mm / frame_h
    };
    geom::scale(&mut shapes, sx, sy);
    scene::apply_transform(
        &mut shapes,
        &Transform {
            mirror_h: o.mirror_h,
            mirror_v: o.mirror_v,
            angle: o.angle,
        },
    );

    let default_curve_error = src.pixel_pitch * sx * output::IMAGE_CURVE_ERROR_PIXELS;
    let fit_h = if o.keep_ratio {
        o.width_mm * frame_h / frame_w
    } else {
        o.height_mm
    };

    let mut extra = serde_json::Map::new();
    extra.insert("name".into(), json!(src.image.name));
    extra.insert("vector".into(), json!(false));
    extra.insert("builtin".into(), json!(false));
    extra.insert("imgW".into(), json!(src.image.w));
    extra.insert("imgH".into(), json!(src.image.h));
    extra.insert("aspect".into(), json!(frame_w / frame_h));
    extra.insert("fitW".into(), json!(o.width_mm));
    extra.insert("fitH".into(), json!(fit_h));
    extra.insert("qualityWarnings".into(), json!(src.quality));
    if let Some(thumb) = thumb_override {
        extra.insert("thumb".into(), json!(thumb));
    }
    let notes = src.notes.clone();
    drop(img_guard);

    finalize_preview_response(
        engine,
        shapes,
        true,
        default_curve_error,
        notes,
        extra,
        output_opt,
        start.elapsed().as_secs_f64() * 1000.0,
    )
}

fn adopt_bytes_sync(
    engine: &SilkEngineInner,
    bytes: &[u8],
    name: &str,
    opts: &SilkImageOptions,
    output_opt: &SilkOutputOptions,
) -> CommandResult<Response> {
    if bytes.len() > MAX_FILE_BYTES {
        return Err(silk_err("SILK_FILE_TOO_LARGE", "Image file exceeds 64 MiB limit."));
    }
    *engine.output_cache.lock().unwrap() = None;
    if svg::is_svg(bytes, name) {
        let doc = svg::Document::parse(bytes, name)
            .map_err(|e| silk_err("SILK_SVG_PARSE_FAILED", e))?;
        *engine.image.lock().unwrap() = None;
        *engine.svg.lock().unwrap() = Some(CachedSvgSource {
            name: doc.name.clone(),
            doc,
            builtin: false,
            key: String::new(),
            vectors: Vec::new(),
            notes: Vec::new(),
        });
        rebuild_image_sync(engine, opts, output_opt, None)
    } else {
        let image = raster::decode_bytes(bytes, name)
            .map_err(|e| silk_err("SILK_IMAGE_DECODE_FAILED", e))?;
        raster::validate_dimensions(image.w, image.h)
            .map_err(|e| silk_err("SILK_IMAGE_DIM_INVALID", e))?;
        let thumb = thumb_data_url(&image);
        *engine.svg.lock().unwrap() = None;
        *engine.image.lock().unwrap() = Some(CachedImageSource {
            image,
            key: String::new(),
            vectors: Vec::new(),
            notes: Vec::new(),
            quality: Vec::new(),
            pixel_pitch: 0.0,
        });
        rebuild_image_sync(engine, opts, output_opt, Some(thumb))
    }
}

// ── Allegro Placement & Bridge Delivery ──────────────────────────────────────

fn resolve_ascii_bridge_dir() -> CommandResult<PathBuf> {
    let chosen = crate::util::ascii_temp_dir().join("boomflow_bridge");
    fs::create_dir_all(&chosen).map_err(|e| {
        CommandError::new(
            "SILK_TEMP_DIR_FAILED",
            "Failed to create temporary bridge directory.",
            e.to_string(),
        )
    })?;
    Ok(chosen)
}

fn place_vector_sync(
    app: &AppHandle,
    engine: &SilkEngineInner,
    req: SilkPlaceVectorRequest,
) -> CommandResult<SilkPlaceVectorResult> {
    let layer_class = req.layer_class.trim();
    let layer_subclass = req.layer_subclass.trim();
    if layer_class.is_empty() || layer_subclass.is_empty() {
        return Err(silk_err("SILK_LAYER_EMPTY", "Target layer class and subclass are required."));
    }
    let layer = format!("{layer_class}/{layer_subclass}");
    let mut output_opt = req.output.clone();
    output_opt.layer_subclass = layer_subclass.to_string();

    let snapshot = engine.sources.lock().unwrap().get(req.source_id)?;
    let (scene, _) = build_output_scene(engine, &snapshot, &output_opt)?;

    let ts = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis())
        .unwrap_or(0);
    let seq = JOB_SEQ.fetch_add(1, Ordering::Relaxed);
    let job_id = format!("bf{ts}_{seq}");

    let payload = emit::payload(&scene, &layer, &job_id)
        .map_err(|e| silk_err("SILK_PAYLOAD_EMIT_FAILED", e))?;

    let bridge_dir = resolve_ascii_bridge_dir()?;
    let geom_path = bridge_dir.join(format!("silk_job_{job_id}.geom"));
    fs::write(&geom_path, payload.as_bytes()).map_err(|e| {
        CommandError::new(
            "SILK_GEOM_WRITE_FAILED",
            "Failed to write vector geometry payload.",
            e.to_string(),
        )
    })?;

    let place_mode = if req.place_mode.eq_ignore_ascii_case("xy") {
        "xy"
    } else {
        "pick"
    };
    let expression = format!(
        "boomflow_Silk_SubmitVector({} {} {:.6} {:.6})",
        bridge::to_skill_path_literal(&geom_path.to_string_lossy()),
        bridge::to_skill_literal(place_mode),
        if req.x_mm.is_finite() { req.x_mm } else { 0.0 },
        if req.y_mm.is_finite() { req.y_mm } else { 0.0 },
    );
    let timeout_ms = if place_mode == "pick" {
        300_000
    } else {
        45_000
    };

    let call = bridge::execute_allegro_expression(
        app,
        &expression,
        Some("silk"),
        Some("boomflow_Silk_SubmitVector"),
        false,
        timeout_ms,
    );
    let result = match call {
        Ok(res) => res,
        Err(err) => {
            let _ = fs::remove_file(&geom_path);
            return Err(err);
        }
    };
    let _ = fs::remove_file(&geom_path);

    let text = result
        .result
        .as_ref()
        .map(bridge::normalize_skill_result_text)
        .unwrap_or_default();

    if let Some(rest) = text.strip_prefix("ERROR:") {
        let (sub_code, detail) = rest.split_once(':').unwrap_or(("FAILED", rest));
        return Err(CommandError::new(
            format!("SILK_{}", sub_code.trim()),
            detail.trim().to_string(),
            String::new(),
        ));
    }

    if text.eq_ignore_ascii_case("CANCEL") {
        return Ok(SilkPlaceVectorResult {
            status: "cancelled".into(),
            job_id,
            entities: 0,
            message: "Silkscreen placement cancelled in Allegro.".into(),
        });
    }

    if let Some(rest) = text.strip_prefix("PLACED|") {
        let parts: Vec<&str> = rest.split('|').collect();
        let entities = parts
            .first()
            .and_then(|s| s.parse::<usize>().ok())
            .unwrap_or(0);
        return Ok(SilkPlaceVectorResult {
            status: "placed".into(),
            job_id,
            entities,
            message: format!("Placed {entities} entities on {layer}."),
        });
    }

    Err(CommandError::new(
        "SILK_PLACE_RESULT_INVALID",
        "Unexpected silkscreen placement response from Allegro.",
        text,
    ))
}

// ── Tauri Commands ───────────────────────────────────────────────────────────

#[tauri::command]
pub async fn silk_get_fonts(state: State<'_, SilkEngineState>) -> CommandResult<Vec<SilkFontDto>> {
    let engine = state.inner.clone();
    tauri::async_runtime::spawn_blocking(move || {
        let mut guard = engine.fonts.lock().unwrap();
        if guard.is_none() {
            *guard = Some(text::system_fonts());
        }
        Ok(guard
            .as_ref()
            .unwrap()
            .iter()
            .map(|f| SilkFontDto {
                family: f.family.clone(),
                english: f.english.clone(),
                coverage: f.coverage.clone(),
            })
            .collect())
    })
    .await
    .map_err(|e| silk_err("SILK_TASK_JOIN_FAILED", e.to_string()))?
}

#[tauri::command]
pub async fn silk_get_logos() -> CommandResult<Vec<SilkLogoDto>> {
    Ok(logo::MARKS
        .iter()
        .map(|m| SilkLogoDto {
            id: m.id.to_string(),
            name: m.name.to_string(),
            height_mm: m.height_mm,
            category: logo::category(m.id).to_string(),
            thumbnail: format!("data:image/png;base64,{}", b64_encode(m.thumbnail_png)),
        })
        .collect())
}

#[tauri::command]
pub async fn silk_build_text(
    state: State<'_, SilkEngineState>,
    payload: SilkTextRequest,
) -> CommandResult<Response> {
    let engine = state.inner.clone();
    tauri::async_runtime::spawn_blocking(move || build_text_sync(&engine, payload))
        .await
        .map_err(|e| silk_err("SILK_TASK_JOIN_FAILED", e.to_string()))?
}

#[tauri::command]
pub async fn silk_load_image_file(
    state: State<'_, SilkEngineState>,
    payload: SilkLoadFileRequest,
) -> CommandResult<Response> {
    let engine = state.inner.clone();
    tauri::async_runtime::spawn_blocking(move || {
        let path = Path::new(payload.path.trim());
        if !path.is_file() {
            return Err(silk_err("SILK_FILE_NOT_FOUND", "Selected image file does not exist."));
        }
        let meta = fs::metadata(path).map_err(|e| silk_err("SILK_FILE_READ_FAILED", e.to_string()))?;
        if meta.len() as usize > MAX_FILE_BYTES {
            return Err(silk_err("SILK_FILE_TOO_LARGE", "Image file exceeds 64 MiB limit."));
        }
        let bytes = fs::read(path).map_err(|e| silk_err("SILK_FILE_READ_FAILED", e.to_string()))?;
        let name = path
            .file_name()
            .map(|n| n.to_string_lossy().into_owned())
            .unwrap_or_else(|| "image".into());
        adopt_bytes_sync(&engine, &bytes, &name, &payload.opts, &payload.output)
    })
    .await
    .map_err(|e| silk_err("SILK_TASK_JOIN_FAILED", e.to_string()))?
}

#[tauri::command]
pub async fn silk_load_image_bytes(
    state: State<'_, SilkEngineState>,
    payload: SilkLoadBytesRequest,
) -> CommandResult<Response> {
    let engine = state.inner.clone();
    tauri::async_runtime::spawn_blocking(move || {
        if payload.data_base64.len() > 90 * 1024 * 1024 {
            return Err(silk_err("SILK_FILE_TOO_LARGE", "Image payload exceeds size limit."));
        }
        let bytes = b64_decode(&payload.data_base64)?;
        adopt_bytes_sync(&engine, &bytes, &payload.name, &payload.opts, &payload.output)
    })
    .await
    .map_err(|e| silk_err("SILK_TASK_JOIN_FAILED", e.to_string()))?
}

#[tauri::command]
pub async fn silk_paste_clipboard_image(
    state: State<'_, SilkEngineState>,
    payload: SilkPasteRequest,
) -> CommandResult<Response> {
    let engine = state.inner.clone();
    tauri::async_runtime::spawn_blocking(move || {
        #[cfg(windows)]
        {
            if let Ok(bytes) = clipboard_win::get_clipboard(clipboard_win::formats::Bitmap) {
                return adopt_bytes_sync(
                    &engine,
                    &bytes,
                    "clipboard.bmp",
                    &payload.opts,
                    &payload.output,
                );
            }
            if let Ok(files) = clipboard_win::get_clipboard(clipboard_win::formats::FileList) {
                if let Some(first) = files.first() {
                    let path = Path::new(first);
                    if path.is_file() {
                        let bytes = fs::read(path)
                            .map_err(|e| silk_err("SILK_FILE_READ_FAILED", e.to_string()))?;
                        let name = path
                            .file_name()
                            .map(|n| n.to_string_lossy().into_owned())
                            .unwrap_or_else(|| "clipboard".into());
                        return adopt_bytes_sync(&engine, &bytes, &name, &payload.opts, &payload.output);
                    }
                }
            }
            Err(silk_err(
                "SILK_CLIPBOARD_EMPTY",
                "No image or SVG file found in clipboard.",
            ))
        }
        #[cfg(not(windows))]
        {
            let _ = (&engine, &payload);
            Err(silk_err(
                "SILK_CLIPBOARD_UNSUPPORTED",
                "Native clipboard paste is only supported on Windows.",
            ))
        }
    })
    .await
    .map_err(|e| silk_err("SILK_TASK_JOIN_FAILED", e.to_string()))?
}

#[tauri::command]
pub async fn silk_select_logo(
    state: State<'_, SilkEngineState>,
    payload: SilkSelectLogoRequest,
) -> CommandResult<Response> {
    let engine = state.inner.clone();
    tauri::async_runtime::spawn_blocking(move || {
        let lookup = payload.id_or_name.trim();
        let mark_name = logo::MARKS
            .iter()
            .find(|m| m.id.eq_ignore_ascii_case(lookup) || m.name == lookup)
            .map(|m| m.name)
            .unwrap_or(lookup);
        let (mark, mut shapes) = logo::get(mark_name)
            .map_err(|e| silk_err("SILK_LOGO_NOT_FOUND", e))?;
        let doc = svg::Document::parse(mark.svg, mark.name)
            .map_err(|e| silk_err("SILK_SVG_PARSE_FAILED", e))?;
        let b = geom::bounds(&shapes);

        let mut opts = payload.opts.clone();
        opts.width_mm = mark.height_mm * b.width() / b.height().max(1e-9);
        opts.height_mm = mark.height_mm;
        opts.keep_ratio = true;

        let svg_err = if opts.svg_error_mm.is_finite() && opts.svg_error_mm > 0.0 {
            opts.svg_error_mm
        } else {
            0.0001
        };
        let key = if (svg_err - 0.0001).abs() < 1e-12 && opts.svg_white_cutout {
            format!(
                "{}:{}:{}:{}:{}",
                opts.width_mm, opts.height_mm, opts.keep_ratio, svg_err, opts.svg_white_cutout
            )
        } else {
            String::new()
        };
        geom::scale(
            &mut shapes,
            opts.width_mm / b.width().max(1e-9),
            opts.height_mm / b.height().max(1e-9),
        );
        let thumb = format!("data:image/png;base64,{}", b64_encode(mark.thumbnail_png));

        *engine.output_cache.lock().unwrap() = None;
        *engine.image.lock().unwrap() = None;
        *engine.svg.lock().unwrap() = Some(CachedSvgSource {
            name: mark.name.to_string(),
            doc,
            builtin: true,
            key,
            vectors: shapes,
            notes: Vec::new(),
        });

        rebuild_image_sync(&engine, &opts, &payload.output, Some(thumb))
    })
    .await
    .map_err(|e| silk_err("SILK_TASK_JOIN_FAILED", e.to_string()))?
}

#[tauri::command]
pub async fn silk_rebuild_image(
    state: State<'_, SilkEngineState>,
    payload: SilkRebuildImageRequest,
) -> CommandResult<Response> {
    let engine = state.inner.clone();
    tauri::async_runtime::spawn_blocking(move || {
        rebuild_image_sync(&engine, &payload.opts, &payload.output, None)
    })
    .await
    .map_err(|e| silk_err("SILK_TASK_JOIN_FAILED", e.to_string()))?
}

#[tauri::command]
pub async fn silk_render_output(
    state: State<'_, SilkEngineState>,
    payload: SilkRenderOutputRequest,
) -> CommandResult<Response> {
    let engine = state.inner.clone();
    tauri::async_runtime::spawn_blocking(move || {
        let start = Instant::now();
        let snapshot = engine.sources.lock().unwrap().get(payload.source_id)?;
        let (scene, bottom_mirrored) = build_output_scene(&engine, &snapshot, &payload.output)?;
        let extra = json!({
            "sourceId": payload.source_id,
            "convertMs": start.elapsed().as_secs_f64() * 1000.0,
            "bottomMirrored": bottom_mirrored,
        });
        encode_scene_binary(&scene, &extra).map(Response::new)
    })
    .await
    .map_err(|e| silk_err("SILK_TASK_JOIN_FAILED", e.to_string()))?
}

#[tauri::command]
pub async fn silk_place_vector(
    app: AppHandle,
    state: State<'_, SilkEngineState>,
    payload: SilkPlaceVectorRequest,
) -> CommandResult<SilkPlaceVectorResult> {
    let engine = state.inner.clone();
    tauri::async_runtime::spawn_blocking(move || place_vector_sync(&app, &engine, payload))
        .await
        .map_err(|e| silk_err("SILK_TASK_JOIN_FAILED", e.to_string()))?
}

#[tauri::command]
pub async fn silk_undo_last(app: AppHandle) -> CommandResult<String> {
    tauri::async_runtime::spawn_blocking(move || {
        let result = bridge::execute_allegro_expression(
            &app,
            "boomflow_Silk_UndoLast()",
            Some("silk"),
            Some("boomflow_Silk_UndoLast"),
            false,
            30_000,
        )?;
        let text = result
            .result
            .as_ref()
            .map(bridge::normalize_skill_result_text)
            .unwrap_or_default();
        if let Some(rest) = text.strip_prefix("ERROR:") {
            let (sub_code, detail) = rest.split_once(':').unwrap_or(("UNDO_FAILED", rest));
            return Err(CommandError::new(
                format!("SILK_{}", sub_code.trim()),
                detail.trim().to_string(),
                String::new(),
            ));
        }
        if text.eq_ignore_ascii_case("UNDONE") {
            return Ok("UNDONE".to_string());
        }
        Err(CommandError::new(
            "SILK_UNDO_FAILED",
            "Failed to undo last silk placement in Allegro.",
            text,
        ))
    })
    .await
    .map_err(|e| silk_err("SILK_TASK_JOIN_FAILED", e.to_string()))?
}

#[tauri::command]
pub async fn silk_get_allegro_layers(app: AppHandle) -> CommandResult<Vec<SilkAllegroLayer>> {
    tauri::async_runtime::spawn_blocking(move || {
        let result = bridge::execute_allegro_expression(
            &app,
            "boomflow_Silk_GetLayers()",
            Some("silk"),
            Some("boomflow_Silk_GetLayers"),
            false,
            10_000,
        )?;
        let text = result
            .result
            .as_ref()
            .map(bridge::normalize_skill_result_text)
            .unwrap_or_default();
        let mut layers = Vec::new();
        for item in text.split('|') {
            if let Some((cls, sub)) = item.split_once('/') {
                let cls = cls.trim();
                let sub = sub.trim();
                if !cls.is_empty() && !sub.is_empty() {
                    layers.push(SilkAllegroLayer {
                        layer_class: cls.to_string(),
                        layer_subclass: sub.to_string(),
                    });
                }
            }
        }
        Ok(layers)
    })
    .await
    .map_err(|e| silk_err("SILK_TASK_JOIN_FAILED", e.to_string()))?
}

#[cfg(test)]
mod tests {
    use super::*;
    use silk_core::{
        curve::{Path as CurvePath, Segment},
        geom::Polygon,
    };

    #[test]
    fn bottom_layer_auto_mirrors_polygons_holes_lines_and_arcs() {
        let ring = vec![Pt::new(1., 0.), Pt::new(5., 0.), Pt::new(2., 3.)];
        let arc = CurvePath {
            start: [5., 0.],
            segments: vec![Segment {
                end: [3., 2.],
                center: Some([3., 0.]),
                clockwise: false,
            }],
            closed: false,
        };
        let mut scene = OutputScene {
            polygons: vec![Polygon {
                outer: ring,
                holes: vec![vec![Pt::new(2., 0.5), Pt::new(2.5, 0.5), Pt::new(2., 1.)]],
            }],
            lines: vec![vec![Pt::new(0., 0.), Pt::new(6., 4.)]],
            curve_lines: vec![arc.clone()],
            curve_regions: vec![vec![arc]],
            width: 0.08,
            notes: vec![],
        };
        assert!(!orient_for_layer(&mut scene, "SILKSCREEN_TOP", true));
        assert!(!orient_for_layer(&mut scene, "SILKSCREEN_BOTTOM", false));
        assert!(orient_for_layer(&mut scene, "SILKSCREEN_BOTTOM", true));
        assert!(scene.curve_lines[0].segments[0].clockwise);
    }

    #[test]
    fn binary_preview_payload_packs_and_unpacks_cleanly() {
        let p = Polygon::new(vec![Pt::new(0., 0.), Pt::new(4., 0.), Pt::new(4., 2.), Pt::new(0., 2.)]);
        let scene = output::prepare(&[p], DrawKind::Shape, 0.08, 0.0, 45.0).unwrap();
        let bytes = encode_scene_binary(&scene, &json!({"sourceId": 42})).unwrap();
        let head_len = u32::from_le_bytes(bytes[..4].try_into().unwrap()) as usize;
        assert_eq!(head_len % 4, 0);
        let meta: Value = serde_json::from_slice(&bytes[4..4 + head_len]).unwrap();
        assert_eq!(meta["sourceId"], 42);
        assert!((meta["w"].as_f64().unwrap() - 4.0).abs() < 1e-6);
        assert!((meta["h"].as_f64().unwrap() - 2.0).abs() < 1e-6);
    }
}
