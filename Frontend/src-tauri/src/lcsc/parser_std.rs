use serde_json::Value;

use crate::error::{CommandError, CommandResult};

use super::{
    client::{normalize_http_url, RawComponentBundle},
    ir::{
        DrillIr, DrillKind, FootprintGraphic, FootprintIr, FootprintLayer, HoleIr, LcscComponentIr,
        PadIr, PadLayer, PadShape, StepModelIr, SymbolGraphic, SymbolIr, SymbolPinIr, SymbolUnitIr,
    },
};

const UNIT_TO_MM: f64 = 0.254; // EasyEDA 1 unit = 10 mil = 0.254 mm

pub fn parse_standard_component(
    lcsc_code: &str,
    bundle: &RawComponentBundle,
) -> CommandResult<LcscComponentIr> {
    let result = bundle
        .component_json
        .get("result")
        .filter(|v| v.is_object())
        .ok_or_else(|| {
            CommandError::new(
                "LCSC_PARSE_FAILED",
                format!("Missing result object for {lcsc_code}."),
                String::new(),
            )
        })?;

    let head = result.pointer("/dataStr/head");
    let c_para = head.and_then(|h| h.get("c_para"));

    let meta = bundle.search_meta.as_ref();

    let mpn = first_non_empty(&[
        str_at(c_para, "Manufacturer Part"),
        meta.map(|m| m.mpn.as_str()),
        result.get("title").and_then(Value::as_str),
        str_at(c_para, "name"),
    ])
    .unwrap_or_else(|| lcsc_code.to_string());

    let manufacturer = first_non_empty(&[
        str_at(c_para, "Manufacturer"),
        meta.map(|m| m.manufacturer.as_str()),
    ])
    .unwrap_or_default();

    let package_raw = first_non_empty(&[
        result.pointer("/packageDetail/title").and_then(Value::as_str),
        str_at(c_para, "package"),
        meta.map(|m| m.package_name.as_str()),
    ])
    .unwrap_or_else(|| format!("PKG_{lcsc_code}"));

    let description = first_non_empty(&[
        meta.map(|m| m.description.as_str()),
        result.get("description").and_then(Value::as_str),
    ])
    .unwrap_or_default();

    let refdes_prefix = extract_refdes_prefix(
        str_at(c_para, "pre")
            .or_else(|| {
                result
                    .pointer("/packageDetail/dataStr/head/c_para/pre")
                    .and_then(Value::as_str)
            })
            .unwrap_or("U?"),
    );

    let thumb_url = result
        .get("thumb")
        .and_then(Value::as_str)
        .map(normalize_http_url)
        .unwrap_or_default();

    let product_image_url = meta
        .map(|m| m.product_image_url.clone())
        .filter(|s| !s.is_empty())
        .unwrap_or_else(|| thumb_url.clone());

    let datasheet_url = first_non_empty(&[
        meta.map(|m| m.datasheet_url.as_str()),
        result
            .pointer("/packageDetail/dataStr/head/c_para/link")
            .and_then(Value::as_str),
        str_at(c_para, "link"),
    ])
    .map(|s| normalize_http_url(&s))
    .unwrap_or_default();

    let product_url = first_non_empty(&[
        meta.map(|m| m.product_url.as_str()),
        result.pointer("/lcsc/url").and_then(Value::as_str),
    ])
    .unwrap_or_else(|| format!("https://so.szlcsc.com/global.html?k={lcsc_code}"));

    let price = meta
        .and_then(|m| m.price)
        .or_else(|| result.pointer("/lcsc/price").and_then(Value::as_f64));
    let stock = meta
        .and_then(|m| m.stock)
        .or_else(|| result.pointer("/lcsc/stock").and_then(Value::as_i64));

    let symbol = parse_symbol(result)?;
    let (footprint, step_model) = parse_footprint_and_step(result, &package_raw)?;

    Ok(LcscComponentIr {
        lcsc_code: lcsc_code.to_string(),
        mpn: mpn.clone(),
        manufacturer,
        description,
        package_raw: package_raw.clone(),
        footprint_name: package_raw,
        symbol_name: mpn,
        refdes_prefix,
        thumb_url,
        product_image_url,
        datasheet_url,
        product_url,
        price,
        stock,
        symbol,
        footprint,
        step_model,
        repairs: Vec::new(),
        source_attribution: "数据来源：嘉立创EDA / EasyEDA 官方库 (https://lceda.cn/ · https://easyeda.com)".to_string(),
    })
}

fn parse_symbol(result: &Value) -> CommandResult<SymbolIr> {
    let mut units = Vec::new();

    // Check subparts first (multi-unit / heterogeneous symbols)
    if let Some(subparts) = result.get("subparts").and_then(Value::as_array) {
        if !subparts.is_empty() {
            for (idx, sub) in subparts.iter().enumerate() {
                if let Some(data_str) = sub.get("dataStr") {
                    if let Some(unit) = parse_symbol_unit(data_str, idx) {
                        units.push(unit);
                    }
                }
            }
        }
    }

    if units.is_empty() {
        let data_str = result.get("dataStr").ok_or_else(|| {
            CommandError::new(
                "LCSC_NO_SYMBOL_DATA",
                "EasyEDA component has no schematic symbol data.",
                String::new(),
            )
        })?;
        if let Some(unit) = parse_symbol_unit(data_str, 0) {
            units.push(unit);
        }
    }

    if units.is_empty() {
        return Err(CommandError::new(
            "LCSC_EMPTY_SYMBOL",
            "Parsed schematic symbol contains no geometry or pins.",
            String::new(),
        ));
    }

    let total_units = units.len();
    let symbol_uses_long_pins = total_units > 1
        || units.iter().any(|u| {
            u.pins.iter().any(|p| {
                (p.hot_x - p.start_x)
                    .abs()
                    .max((p.hot_y - p.start_y).abs())
                    >= super::olb_xml::ORCAD_LONG_PIN_LEN
            })
        });
    for (idx, unit) in units.iter_mut().enumerate() {
        unit.unit_index = idx;
        unit.unit_label = format_symbol_unit_label(idx, total_units);
        if symbol_uses_long_pins {
            for pin in &mut unit.pins {
                let (hx, hy) = pin_hotspot(
                    pin.start_x,
                    pin.start_y,
                    &pin.side,
                    super::olb_xml::ORCAD_LONG_PIN_LEN,
                );
                pin.hot_x = hx;
                pin.hot_y = hy;
            }
        }
    }

    Ok(SymbolIr {
        is_heterogeneous: units.len() > 1,
        units,
    })
}

fn format_symbol_unit_label(unit_index: usize, total_units: usize) -> String {
    if total_units <= 26 {
        char::from_u32(('A' as u32) + (unit_index as u32))
            .unwrap_or('A')
            .to_string()
    } else {
        (unit_index + 1).to_string()
    }
}

struct RawSymbolPin {
    pin: SymbolPinIr,
    raw_bx: f64,
    raw_by: f64,
    raw_len: f64,
}

fn pin_hotspot(start_x: i32, start_y: i32, side: &str, pin_len: i32) -> (i32, i32) {
    match side {
        "left" => (start_x - pin_len, start_y),
        "right" => (start_x + pin_len, start_y),
        "top" => (start_x, start_y - pin_len),
        "bottom" => (start_x, start_y + pin_len),
        _ => (start_x - pin_len, start_y),
    }
}

enum RawSymbolGraphic {
    Rect {
        raw_x1: f64,
        raw_y1: f64,
        raw_x2: f64,
        raw_y2: f64,
        graphic: SymbolGraphic,
    },
    Points {
        raw_pts: Vec<[f64; 2]>,
        graphic: SymbolGraphic,
    },
    Arc {
        /// Tight integer bounds [min_x, min_y, max_x, max_y] of the drawn arc sweep
        bounds: [i32; 4],
        graphic: SymbolGraphic,
    },
    Other(SymbolGraphic),
}

impl RawSymbolGraphic {
    fn into_graphic(self) -> SymbolGraphic {
        match self {
            Self::Rect { graphic, .. }
            | Self::Points { graphic, .. }
            | Self::Arc { graphic, .. }
            | Self::Other(graphic) => graphic,
        }
    }
}

fn dominant_grid_phase_origin_with_count(values: &[f64], fallback: f64) -> (f64, usize) {
    if values.is_empty() {
        return (fallback, 0);
    }
    // Group raw coordinates by modulo-10 phase bucket (0.5-unit resolution) so an outlier
    // half-grid pin listed first never knocks the majority of pins off the 10-mil grid.
    let mut best_val = values[0];
    let mut best_count = 0usize;
    let mut counts: std::collections::BTreeMap<i32, (usize, f64)> =
        std::collections::BTreeMap::new();
    for &v in values {
        let phase = ((v.rem_euclid(10.0) * 2.0).round() as i32).rem_euclid(20);
        let entry = counts.entry(phase).or_insert((0, v));
        entry.0 += 1;
        if entry.0 > best_count {
            best_count = entry.0;
            best_val = entry.1;
        }
    }
    (best_val, best_count)
}

fn choose_symbol_grid_origin(body_vals: &[f64], dot_vals: &[f64], fallback: f64) -> f64 {
    let (body_origin, body_count) = dominant_grid_phase_origin_with_count(body_vals, fallback);
    let (dot_origin, dot_count) = dominant_grid_phase_origin_with_count(dot_vals, fallback);
    // Prefer body-side pin phase so standard symbols stay flush with body edges,
    // but fall back to hotspot (dot) phase when short stub pins (e.g. inductors with h ±3/±4)
    // share a strictly more consistent 10-unit grid at their connection ends.
    if dot_count > body_count {
        dot_origin
    } else {
        body_origin
    }
}

fn point_touches_symbol_graphics(x: i32, y: i32, graphics: &[SymbolGraphic]) -> bool {
    let on_axis_seg = |px: i32, py: i32, ax: i32, ay: i32, bx: i32, by: i32| -> bool {
        (ax == bx && px == ax && py >= ay.min(by) && py <= ay.max(by))
            || (ay == by && py == ay && px >= ax.min(bx) && px <= ax.max(bx))
            || (px == ax && py == ay)
            || (px == bx && py == by)
    };
    for g in graphics {
        match g {
            SymbolGraphic::Rect { x1, y1, x2, y2, .. } => {
                let (lx, rx) = (*x1.min(x2), *x1.max(x2));
                let (ty, by) = (*y1.min(y2), *y1.max(y2));
                if ((x == lx || x == rx) && y >= ty && y <= by)
                    || ((y == ty || y == by) && x >= lx && x <= rx)
                {
                    return true;
                }
            }
            SymbolGraphic::Line { x1, y1, x2, y2 } => {
                if on_axis_seg(x, y, *x1, *y1, *x2, *y2) {
                    return true;
                }
            }
            SymbolGraphic::Polyline { points } | SymbolGraphic::Polygon { points, .. } => {
                let closed = matches!(g, SymbolGraphic::Polygon { .. });
                let segs = if closed {
                    points.len()
                } else {
                    points.len().saturating_sub(1)
                };
                for i in 0..segs {
                    let a = points[i];
                    let b = points[(i + 1) % points.len()];
                    if on_axis_seg(x, y, a[0], a[1], b[0], b[1]) {
                        return true;
                    }
                }
            }
            SymbolGraphic::Arc {
                start_x,
                start_y,
                end_x,
                end_y,
                ..
            } => {
                if (x == *start_x && y == *start_y) || (x == *end_x && y == *end_y) {
                    return true;
                }
            }
            SymbolGraphic::Ellipse { .. } | SymbolGraphic::Text { .. } => {}
        }
    }
    false
}

fn align_symbol_graphics_to_snapped_pins(
    raw_graphics: &mut [RawSymbolGraphic],
    raw_pins: &[RawSymbolPin],
) {
    if raw_pins.is_empty() {
        return;
    }
    const EDGE_TOL: f64 = 1.5;
    const SPAN_PAD: f64 = 6.0;
    const VERTEX_TOL: f64 = 0.6;

    for rg in raw_graphics.iter_mut() {
        match rg {
            RawSymbolGraphic::Rect {
                raw_x1,
                raw_y1,
                raw_x2,
                raw_y2,
                graphic: SymbolGraphic::Rect { x1, y1, x2, y2, .. },
            } => {
                let mut left_snapped: Option<i32> = None;
                let mut right_snapped: Option<i32> = None;
                let mut top_snapped: Option<i32> = None;
                let mut bottom_snapped: Option<i32> = None;
                let mut tb_min_x: Option<i32> = None;
                let mut tb_max_x: Option<i32> = None;
                let mut lr_min_y: Option<i32> = None;
                let mut lr_max_y: Option<i32> = None;

                for rp in raw_pins {
                    match rp.pin.side.as_str() {
                        "left" => {
                            if (rp.raw_bx - *raw_x1).abs() <= EDGE_TOL
                                && rp.raw_by >= *raw_y1 - SPAN_PAD
                                && rp.raw_by <= *raw_y2 + SPAN_PAD
                            {
                                left_snapped = Some(
                                    left_snapped
                                        .map_or(rp.pin.start_x, |v| v.min(rp.pin.start_x)),
                                );
                                lr_min_y =
                                    Some(lr_min_y.map_or(rp.pin.start_y, |v| v.min(rp.pin.start_y)));
                                lr_max_y =
                                    Some(lr_max_y.map_or(rp.pin.start_y, |v| v.max(rp.pin.start_y)));
                            }
                        }
                        "right" => {
                            if (rp.raw_bx - *raw_x2).abs() <= EDGE_TOL
                                && rp.raw_by >= *raw_y1 - SPAN_PAD
                                && rp.raw_by <= *raw_y2 + SPAN_PAD
                            {
                                right_snapped = Some(
                                    right_snapped
                                        .map_or(rp.pin.start_x, |v| v.max(rp.pin.start_x)),
                                );
                                lr_min_y =
                                    Some(lr_min_y.map_or(rp.pin.start_y, |v| v.min(rp.pin.start_y)));
                                lr_max_y =
                                    Some(lr_max_y.map_or(rp.pin.start_y, |v| v.max(rp.pin.start_y)));
                            }
                        }
                        "top" => {
                            if (rp.raw_by - *raw_y1).abs() <= EDGE_TOL
                                && rp.raw_bx >= *raw_x1 - SPAN_PAD
                                && rp.raw_bx <= *raw_x2 + SPAN_PAD
                            {
                                top_snapped = Some(
                                    top_snapped.map_or(rp.pin.start_y, |v| v.min(rp.pin.start_y)),
                                );
                                tb_min_x =
                                    Some(tb_min_x.map_or(rp.pin.start_x, |v| v.min(rp.pin.start_x)));
                                tb_max_x =
                                    Some(tb_max_x.map_or(rp.pin.start_x, |v| v.max(rp.pin.start_x)));
                            }
                        }
                        "bottom" => {
                            if (rp.raw_by - *raw_y2).abs() <= EDGE_TOL
                                && rp.raw_bx >= *raw_x1 - SPAN_PAD
                                && rp.raw_bx <= *raw_x2 + SPAN_PAD
                            {
                                bottom_snapped = Some(
                                    bottom_snapped
                                        .map_or(rp.pin.start_y, |v| v.max(rp.pin.start_y)),
                                );
                                tb_min_x =
                                    Some(tb_min_x.map_or(rp.pin.start_x, |v| v.min(rp.pin.start_x)));
                                tb_max_x =
                                    Some(tb_max_x.map_or(rp.pin.start_x, |v| v.max(rp.pin.start_x)));
                            }
                        }
                        _ => {}
                    }
                }

                if let Some(lx) = left_snapped {
                    *x1 = lx;
                }
                if let Some(rx) = right_snapped {
                    *x2 = rx;
                }
                if let Some(ty) = top_snapped {
                    *y1 = ty;
                }
                if let Some(by) = bottom_snapped {
                    *y2 = by;
                }

                // Ensure snapped perpendicular pins never overhang an unlocked edge
                if left_snapped.is_none() {
                    if let Some(px) = tb_min_x {
                        if px < *x1 && (*x1 - px) <= 10 {
                            *x1 = px;
                        }
                    }
                }
                if right_snapped.is_none() {
                    if let Some(px) = tb_max_x {
                        if px > *x2 && (px - *x2) <= 10 {
                            *x2 = px;
                        }
                    }
                }
                if top_snapped.is_none() {
                    if let Some(py) = lr_min_y {
                        if py < *y1 && (*y1 - py) <= 10 {
                            *y1 = py;
                        }
                    }
                }
                if bottom_snapped.is_none() {
                    if let Some(py) = lr_max_y {
                        if py > *y2 && (py - *y2) <= 10 {
                            *y2 = py;
                        }
                    }
                }

                if *x1 > *x2 {
                    std::mem::swap(x1, x2);
                }
                if *y1 > *y2 {
                    std::mem::swap(y1, y2);
                }
            }
            RawSymbolGraphic::Points { raw_pts, graphic } => {
                let mut pts_buf: Vec<[i32; 2]> = match graphic {
                    SymbolGraphic::Line { x1, y1, x2, y2 } => vec![[*x1, *y1], [*x2, *y2]],
                    SymbolGraphic::Polyline { points } | SymbolGraphic::Polygon { points, .. } => {
                        points.clone()
                    }
                    _ => continue,
                };
                if pts_buf.len() != raw_pts.len() {
                    continue;
                }
                let is_closed = matches!(graphic, SymbolGraphic::Polygon { .. });
                let seg_count = if is_closed {
                    pts_buf.len()
                } else {
                    pts_buf.len().saturating_sub(1)
                };

                // 1. Align axis-aligned segments that had pins flush on them
                for s in 0..seg_count {
                    let i1 = s;
                    let i2 = (s + 1) % pts_buf.len();
                    let [ax, ay] = raw_pts[i1];
                    let [bx, by] = raw_pts[i2];
                    if (ay - by).abs() <= 0.5 && (ax - bx).abs() >= 5.0 {
                        let seg_y = 0.5 * (ay + by);
                        let min_sx = ax.min(bx) - 3.0;
                        let max_sx = ax.max(bx) + 3.0;
                        if let Some(rp) = raw_pins.iter().find(|rp| {
                            (rp.pin.side == "top" || rp.pin.side == "bottom")
                                && (rp.raw_by - seg_y).abs() <= EDGE_TOL
                                && rp.raw_bx >= min_sx
                                && rp.raw_bx <= max_sx
                        }) {
                            pts_buf[i1][1] = rp.pin.start_y;
                            pts_buf[i2][1] = rp.pin.start_y;
                        }
                    } else if (ax - bx).abs() <= 0.5 && (ay - by).abs() >= 5.0 {
                        let seg_x = 0.5 * (ax + bx);
                        let min_sy = ay.min(by) - 3.0;
                        let max_sy = ay.max(by) + 3.0;
                        if let Some(rp) = raw_pins.iter().find(|rp| {
                            (rp.pin.side == "left" || rp.pin.side == "right")
                                && (rp.raw_bx - seg_x).abs() <= EDGE_TOL
                                && rp.raw_by >= min_sy
                                && rp.raw_by <= max_sy
                        }) {
                            pts_buf[i1][0] = rp.pin.start_x;
                            pts_buf[i2][0] = rp.pin.start_x;
                        }
                    }
                }

                // 2. Align vertices directly coincident with a pin body endpoint
                for (i, &[rx, ry]) in raw_pts.iter().enumerate() {
                    if let Some(rp) = raw_pins
                        .iter()
                        .find(|rp| (rx - rp.raw_bx).hypot(ry - rp.raw_by) <= VERTEX_TOL)
                    {
                        pts_buf[i] = [rp.pin.start_x, rp.pin.start_y];
                    }
                }

                match graphic {
                    SymbolGraphic::Line { x1, y1, x2, y2 } if pts_buf.len() == 2 => {
                        *x1 = pts_buf[0][0];
                        *y1 = pts_buf[0][1];
                        *x2 = pts_buf[1][0];
                        *y2 = pts_buf[1][1];
                    }
                    SymbolGraphic::Polyline { points } | SymbolGraphic::Polygon { points, .. } => {
                        *points = pts_buf;
                    }
                    _ => {}
                }
            }
            _ => {}
        }
    }
}

fn parse_symbol_unit(data_str: &Value, unit_index: usize) -> Option<SymbolUnitIr> {
    let shapes = data_str.get("shape").and_then(Value::as_array)?;
    let head_x = data_str
        .pointer("/head/x")
        .and_then(Value::as_f64)
        .unwrap_or(0.0);
    let head_y = data_str
        .pointer("/head/y")
        .and_then(Value::as_f64)
        .unwrap_or(0.0);

    // Compute a shared grid-aligned reference origin using the dominant modulo-10 phase across
    // all pins so the majority of pins AND body graphics stay aligned with zero half-grid drift.
    let mut raw_pin_xs = Vec::new();
    let mut raw_pin_ys = Vec::new();
    let mut raw_dot_xs = Vec::new();
    let mut raw_dot_ys = Vec::new();
    for shape_val in shapes {
        if let Some(raw) = shape_val.as_str() {
            if raw.starts_with("P~") {
                if let Some((dx, dy, bx, by)) = extract_pin_raw_endpoints(raw) {
                    raw_dot_xs.push(dx);
                    raw_dot_ys.push(dy);
                    raw_pin_xs.push(bx);
                    raw_pin_ys.push(by);
                }
            }
        }
    }
    let origin_x = choose_symbol_grid_origin(&raw_pin_xs, &raw_dot_xs, head_x);
    let origin_y = choose_symbol_grid_origin(&raw_pin_ys, &raw_dot_ys, head_y);

    let mut raw_pins = Vec::new();
    let mut raw_graphics = Vec::new();

    for shape_val in shapes {
        let Some(raw) = shape_val.as_str() else {
            continue;
        };
        if raw.starts_with("P~") {
            if let Some(rp) = parse_symbol_pin(raw, origin_x, origin_y) {
                raw_pins.push(rp);
            }
        } else if raw.starts_with("R~") {
            if let Some(rg) = parse_symbol_rect(raw, origin_x, origin_y) {
                raw_graphics.push(rg);
            }
        } else if raw.starts_with("PL~") || raw.starts_with("PG~") {
            let is_poly = raw.starts_with("PG~");
            if let Some(rg) = parse_symbol_poly(raw, origin_x, origin_y, is_poly) {
                raw_graphics.push(rg);
            }
        } else if raw.starts_with("E~") || raw.starts_with("C~") {
            if let Some(g) = parse_symbol_ellipse(raw, origin_x, origin_y) {
                raw_graphics.push(RawSymbolGraphic::Other(g));
            }
        } else if raw.starts_with("PT~") || raw.starts_with("A~") {
            raw_graphics.extend(parse_symbol_path(raw, origin_x, origin_y));
        } else if raw.starts_with("T~") {
            if let Some(g) = parse_symbol_text(raw, origin_x, origin_y) {
                raw_graphics.push(RawSymbolGraphic::Other(g));
            }
        }
    }

    if raw_pins.is_empty() && raw_graphics.is_empty() {
        return None;
    }

    // OrCAD Capture default `Line` (Long, IsLong=1) pins are 30 (300 mil = 3 grid units),
    // whereas compact 2-4 pin passives/discretes (R/C/L/D/Q/Y/F) with hidden pin names use
    // `Short` (10 = 100 mil, IsLong=0), matching native Capture MicroController/Discrete libraries.
    let use_long_pins = raw_pins.iter().any(|rp| rp.pin.name_visible)
        || raw_pins.len() >= 5
        || raw_pins.iter().any(|rp| rp.raw_len >= 18.0);
    let uniform_pin_len = if use_long_pins {
        super::olb_xml::ORCAD_LONG_PIN_LEN
    } else {
        super::olb_xml::ORCAD_SHORT_PIN_LEN
    };
    for rp in &mut raw_pins {
        let (hx, hy) = pin_hotspot(rp.pin.start_x, rp.pin.start_y, &rp.pin.side, uniform_pin_len);
        rp.pin.hot_x = hx;
        rp.pin.hot_y = hy;
    }

    // Keep body rectangle / outline edges strictly flush with pins that snapped to the 10-mil grid.
    align_symbol_graphics_to_snapped_pins(&mut raw_graphics, &raw_pins);

    // Compute raw bbox from aligned body graphics (using tight arc sweep bounds) and pin start points
    let mut min_x = i32::MAX;
    let mut min_y = i32::MAX;
    let mut max_x = i32::MIN;
    let mut max_y = i32::MIN;

    let mut include_pt = |x: i32, y: i32| {
        min_x = min_x.min(x);
        min_y = min_y.min(y);
        max_x = max_x.max(x);
        max_y = max_y.max(y);
    };

    for rg in &raw_graphics {
        if let RawSymbolGraphic::Arc { bounds, .. } = rg {
            include_pt(bounds[0], bounds[1]);
            include_pt(bounds[2], bounds[3]);
            continue;
        }
        let g = match rg {
            RawSymbolGraphic::Rect { graphic, .. }
            | RawSymbolGraphic::Points { graphic, .. }
            | RawSymbolGraphic::Other(graphic) => graphic,
            RawSymbolGraphic::Arc { .. } => unreachable!(),
        };
        match g {
            SymbolGraphic::Rect { x1, y1, x2, y2, .. }
            | SymbolGraphic::Line { x1, y1, x2, y2 }
            | SymbolGraphic::Ellipse { x1, y1, x2, y2, .. } => {
                include_pt(*x1, *y1);
                include_pt(*x2, *y2);
            }
            SymbolGraphic::Polyline { points } | SymbolGraphic::Polygon { points, .. } => {
                for p in points {
                    include_pt(p[0], p[1]);
                }
            }
            SymbolGraphic::Arc {
                start_x,
                start_y,
                end_x,
                end_y,
                ..
            } => {
                include_pt(*start_x, *start_y);
                include_pt(*end_x, *end_y);
            }
            SymbolGraphic::Text { .. } => {}
        }
    }

    let mut graphics: Vec<SymbolGraphic> = raw_graphics
        .into_iter()
        .map(RawSymbolGraphic::into_graphic)
        .collect();

    // When a pin root snapped outward along its axis away from unstretched curves (e.g. inductor arcs),
    // bridge the small axial gap with a straight lead line instead of distorting the curve endpoint.
    let mut bridge_lines = Vec::new();
    for rp in &raw_pins {
        let bx = rp.raw_bx.round() as i32;
        let by = rp.raw_by.round() as i32;
        let moved_outward = match rp.pin.side.as_str() {
            "left" => rp.pin.start_y == by && rp.pin.start_x < bx,
            "right" => rp.pin.start_y == by && rp.pin.start_x > bx,
            "top" => rp.pin.start_x == bx && rp.pin.start_y < by,
            "bottom" => rp.pin.start_x == bx && rp.pin.start_y > by,
            _ => false,
        };
        if moved_outward
            && (bx != rp.pin.start_x || by != rp.pin.start_y)
            && !point_touches_symbol_graphics(rp.pin.start_x, rp.pin.start_y, &graphics)
            && point_touches_symbol_graphics(bx, by, &graphics)
        {
            include_pt(bx, by);
            bridge_lines.push(SymbolGraphic::Line {
                x1: rp.pin.start_x,
                y1: rp.pin.start_y,
                x2: bx,
                y2: by,
            });
        }
    }
    graphics.extend(bridge_lines);

    let mut pins: Vec<SymbolPinIr> = raw_pins.into_iter().map(|rp| rp.pin).collect();

    for pin in &pins {
        include_pt(pin.start_x, pin.start_y);
    }

    if min_x == i32::MAX {
        min_x = 0;
        min_y = 0;
        max_x = 40;
        max_y = 40;
    }

    // Shift everything by a multiple of 10 so all pins stay strictly on OrCAD's 100-mil grid
    let shift_x = snap_floor(min_x, 10);
    let shift_y = snap_floor(min_y, 10);

    for pin in &mut pins {
        pin.start_x -= shift_x;
        pin.start_y -= shift_y;
        pin.hot_x -= shift_x;
        pin.hot_y -= shift_y;
    }
    for g in &mut graphics {
        match g {
            SymbolGraphic::Rect { x1, y1, x2, y2, .. }
            | SymbolGraphic::Line { x1, y1, x2, y2 }
            | SymbolGraphic::Ellipse { x1, y1, x2, y2, .. } => {
                *x1 -= shift_x;
                *x2 -= shift_x;
                *y1 -= shift_y;
                *y2 -= shift_y;
            }
            SymbolGraphic::Polyline { points } | SymbolGraphic::Polygon { points, .. } => {
                for p in points {
                    p[0] -= shift_x;
                    p[1] -= shift_y;
                }
            }
            SymbolGraphic::Arc {
                x1,
                y1,
                x2,
                y2,
                start_x,
                start_y,
                end_x,
                end_y,
            } => {
                *x1 -= shift_x;
                *x2 -= shift_x;
                *y1 -= shift_y;
                *y2 -= shift_y;
                *start_x -= shift_x;
                *start_y -= shift_y;
                *end_x -= shift_x;
                *end_y -= shift_y;
            }
            SymbolGraphic::Text { x, y, .. } => {
                *x -= shift_x;
                *y -= shift_y;
            }
        }
    }

    // OrCAD Capture snaps placement to SymbolBBox's top-left corner and computes rotation/mirror
    // pin offsets from SymbolBBox width and height. Anchor the box at (0, 0) and expand its far
    // corner up to multiples of 10 (100 mil), matching native Capture libraries, while keeping
    // the underlying body graphics (e.g. narrow resistor/capacitor/inductor outlines) unmodified.
    let bx1 = 0;
    let by1 = 0;
    let bx2 = snap_ceil(max_x - shift_x, 10).max(10);
    let by2 = snap_ceil(max_y - shift_y, 10).max(10);
    let bbox = [bx1, by1, bx2, by2];

    let label = char::from_u32(('A' as u32) + (unit_index as u32 % 26))
        .unwrap_or('A')
        .to_string();

    Some(SymbolUnitIr {
        unit_index,
        unit_label: label,
        bbox_mil10: bbox,
        pins,
        graphics,
    })
}

fn extract_pin_raw_endpoints(raw: &str) -> Option<(f64, f64, f64, f64)> {
    let sections: Vec<&str> = raw.split("^^").collect();
    let p0: Vec<&str> = sections.first()?.split('~').collect();
    if p0.len() < 7 {
        return None;
    }
    let dot_x = p0[4].trim().parse::<f64>().ok()?;
    let dot_y = p0[5].trim().parse::<f64>().ok()?;
    let rot = p0[6].trim().parse::<f64>().unwrap_or(0.0);
    let (body_x, body_y) = sections
        .get(2)
        .and_then(|s| s.split('~').next())
        .and_then(|path_str| parse_pin_svg_endpoint(path_str, dot_x, dot_y))
        .unwrap_or_else(|| pin_endpoint_from_rotation(dot_x, dot_y, rot, 10.0));
    Some((dot_x, dot_y, body_x, body_y))
}

fn parse_symbol_pin(raw: &str, ox: f64, oy: f64) -> Option<RawSymbolPin> {
    let sections: Vec<&str> = raw.split("^^").collect();
    let p0: Vec<&str> = sections.first()?.split('~').collect();
    if p0.len() < 7 {
        return None;
    }

    let visible = p0[1] != "0";
    let elec_raw = p0[2].trim().parse::<i32>().unwrap_or(0);
    let spice_pin_number = p0[3].trim().to_string();
    let dot_x = p0[4].trim().parse::<f64>().ok()?;
    let dot_y = p0[5].trim().parse::<f64>().ok()?;
    let rot = p0[6].trim().parse::<f64>().unwrap_or(0.0);

    // Parse section 2 SVG path e.g. "M 495 260 h 10~#000000" to get exact pin length & body-side endpoint
    let (body_x, body_y) = sections
        .get(2)
        .and_then(|s| s.split('~').next())
        .and_then(|path_str| parse_pin_svg_endpoint(path_str, dot_x, dot_y))
        .unwrap_or_else(|| pin_endpoint_from_rotation(dot_x, dot_y, rot, 10.0));

    // Section 4: pin number text & visibility: "1~504.5~259~0~1~end~~~#0000FF"
    // In EasyEDA Standard Edition, `p0[3]` is `spicePinNumber`, while section 4 field 4 is
    // the actual schematic/PCB pin number (which can differ when spicePinNumber repeats per side,
    // e.g. C3013946 ESP32-S3-WROOM-1U-N16R8).
    let (number_visible, section_pin_number) = sections
        .get(4)
        .map(|s| {
            let parts: Vec<&str> = s.split('~').collect();
            let vis = parts.first().copied().unwrap_or("1") != "0";
            let num = parts.get(4).copied().unwrap_or("").trim().to_string();
            (vis, num)
        })
        .unwrap_or((true, String::new()));

    let pin_number = if !section_pin_number.is_empty() {
        section_pin_number
    } else {
        spice_pin_number
    };

    // Section 3: pin name: "1~508.7~264~0~GND~start~~~#000000"
    let (name_visible, pin_name) = sections
        .get(3)
        .map(|s| {
            let parts: Vec<&str> = s.split('~').collect();
            let vis = parts.first().copied().unwrap_or("1") != "0";
            let nm = parts.get(4).copied().unwrap_or("").trim().to_string();
            (vis, nm)
        })
        .unwrap_or((true, pin_number.clone()));

    // Section 5: dot (inverted), Section 6: clock
    let is_inverted = sections
        .get(5)
        .and_then(|s| s.split('~').next())
        .map(|v| v == "1")
        .unwrap_or(false);
    let is_clock = sections
        .get(6)
        .and_then(|s| s.split('~').next())
        .map(|v| v == "1")
        .unwrap_or(false);

    // Snap body point to 10-mil grid (multiples of 10 = 100 mil).
    // For stub pins shorter than OrCAD's 10-unit minimum pin length whose root sits well off-grid,
    // snap outward toward the pin hotspot so the pin never pokes backward into curved coils/bodies.
    let raw_bx = body_x - ox;
    let raw_by = body_y - oy;
    let dx = dot_x - body_x;
    let dy = dot_y - body_y;
    let raw_len = (dx * dx + dy * dy).sqrt();
    let snap_axis = |val: f64, outward_dir: f64| -> i32 {
        let rounded = snap_round(val, 10);
        if raw_len < 9.5 && (val - rounded as f64).abs() > 1.5 {
            if outward_dir < 0.0 {
                (val / 10.0).floor() as i32 * 10
            } else {
                (val / 10.0).ceil() as i32 * 10
            }
        } else {
            rounded
        }
    };
    let (start_x, start_y) = if dx.abs() >= dy.abs() {
        (snap_axis(raw_bx, dx), snap_round(raw_by, 10))
    } else {
        (snap_round(raw_bx, 10), snap_axis(raw_by, dy))
    };
    // Initial pin length; `parse_symbol_unit` / `parse_symbol` normalize the whole symbol
    // uniformly to OrCAD's native Long (`Line`, 30 = 300 mil) or compact `Short` (10 = 100 mil).
    let pin_len = if raw_len >= 18.0 {
        super::olb_xml::ORCAD_LONG_PIN_LEN
    } else {
        super::olb_xml::ORCAD_SHORT_PIN_LEN
    };

    let side = if dx.abs() >= dy.abs() {
        if dx <= 0.0 { "left" } else { "right" }
    } else if dy <= 0.0 {
        "top"
    } else {
        "bottom"
    }
    .to_string();
    let (hot_x, hot_y) = pin_hotspot(start_x, start_y, &side, pin_len);

    let electrical_type = match elec_raw {
        1 => 0, // Input
        2 => 2, // Output
        3 => 1, // Bidirectional
        4 => 7, // Power
        _ => 4, // Passive
    };

    Some(RawSymbolPin {
        pin: SymbolPinIr {
            number: pin_number.clone(),
            name: if pin_name.is_empty() {
                pin_number
            } else {
                pin_name
            },
            original_number: None,
            hot_x,
            hot_y,
            start_x,
            start_y,
            side,
            electrical_type,
            visible,
            name_visible,
            number_visible,
            is_clock,
            is_inverted,
        },
        raw_bx,
        raw_by,
        raw_len,
    })
}

fn parse_pin_svg_endpoint(path_str: &str, dot_x: f64, dot_y: f64) -> Option<(f64, f64)> {
    // Handles both spaced ("M 495 260 h 10") and compact ("M360,275h10", "M440,325h-10") SVG paths.
    let pts = sample_svg_path_points(path_str);
    if pts.len() < 2 {
        return None;
    }
    let last = *pts.last()?;
    if (last[0] - dot_x).abs() >= 0.01 || (last[1] - dot_y).abs() >= 0.01 {
        return Some((last[0], last[1]));
    }
    let first = *pts.first()?;
    if (first[0] - dot_x).abs() >= 0.01 || (first[1] - dot_y).abs() >= 0.01 {
        return Some((first[0], first[1]));
    }
    None
}

fn pin_endpoint_from_rotation(dot_x: f64, dot_y: f64, rot: f64, len: f64) -> (f64, f64) {
    // EasyEDA SVG coordinates (Y increases downward):
    //   0°   -> right pin  (h -len): body = (dot_x - len, dot_y)
    //   90°  -> top pin    (v +len): body = (dot_x, dot_y + len)
    //   180° -> left pin   (h +len): body = (dot_x + len, dot_y)
    //   270° -> bottom pin (v -len): body = (dot_x, dot_y - len)
    let norm = ((rot.round() as i32 % 360) + 360) % 360;
    match norm {
        0 => (dot_x - len, dot_y),
        90 => (dot_x, dot_y + len),
        180 => (dot_x + len, dot_y),
        270 => (dot_x, dot_y - len),
        _ => {
            let rad = rot.to_radians();
            (dot_x - len * rad.cos(), dot_y + len * rad.sin())
        }
    }
}

fn parse_symbol_rect(raw: &str, ox: f64, oy: f64) -> Option<RawSymbolGraphic> {
    // R~x~y~rx~ry~w~h~strokeColor~strokeWidth~strokeStyle~fillColor~id~locked
    let p: Vec<&str> = raw.split('~').collect();
    if p.len() < 7 {
        return None;
    }
    let x = p[1].parse::<f64>().ok()? - ox;
    let y = p[2].parse::<f64>().ok()? - oy;
    let w = p[5].parse::<f64>().ok()?;
    let h = p[6].parse::<f64>().ok()?;
    let fill = p.get(10).copied().unwrap_or("none");
    let filled = !fill.is_empty() && !fill.eq_ignore_ascii_case("none");

    let raw_x1 = x.min(x + w);
    let raw_y1 = y.min(y + h);
    let raw_x2 = x.max(x + w);
    let raw_y2 = y.max(y + h);
    Some(RawSymbolGraphic::Rect {
        raw_x1,
        raw_y1,
        raw_x2,
        raw_y2,
        graphic: SymbolGraphic::Rect {
            x1: raw_x1.round() as i32,
            y1: raw_y1.round() as i32,
            x2: raw_x2.round() as i32,
            y2: raw_y2.round() as i32,
            filled,
        },
    })
}

fn parse_symbol_poly(raw: &str, ox: f64, oy: f64, is_polygon: bool) -> Option<RawSymbolGraphic> {
    // PL~points~strokeColor~strokeWidth~strokeStyle~fillColor~id~locked
    let p: Vec<&str> = raw.split('~').collect();
    if p.len() < 2 {
        return None;
    }
    let raw_pts: Vec<[f64; 2]> = parse_flat_xy_pairs(p[1])
        .into_iter()
        .map(|[x, y]| [x - ox, y - oy])
        .collect();
    if raw_pts.len() < 2 {
        return None;
    }
    let pts: Vec<[i32; 2]> = raw_pts
        .iter()
        .map(|&[x, y]| [x.round() as i32, y.round() as i32])
        .collect();
    let fill = p.get(5).copied().unwrap_or("none");
    let has_fill = !fill.is_empty() && !fill.eq_ignore_ascii_case("none");
    // EasyEDA often saves filled triangular arrows (MOSFET/BJT/diode) as closed PL~ polylines.
    let is_closed_filled_poly = has_fill && pts.len() >= 4 && pts.first() == pts.last();
    let graphic = if (is_polygon && pts.len() >= 3) || is_closed_filled_poly {
        SymbolGraphic::Polygon {
            points: pts,
            filled: has_fill,
        }
    } else if pts.len() == 2 {
        SymbolGraphic::Line {
            x1: pts[0][0],
            y1: pts[0][1],
            x2: pts[1][0],
            y2: pts[1][1],
        }
    } else {
        SymbolGraphic::Polyline { points: pts }
    };
    Some(RawSymbolGraphic::Points { raw_pts, graphic })
}

fn parse_symbol_ellipse(raw: &str, ox: f64, oy: f64) -> Option<SymbolGraphic> {
    let p: Vec<&str> = raw.split('~').collect();
    if raw.starts_with("C~") && p.len() >= 4 {
        // C~cx~cy~r~...
        let cx = p[1].parse::<f64>().ok()? - ox;
        let cy = p[2].parse::<f64>().ok()? - oy;
        let r = p[3].parse::<f64>().ok()?.abs();
        let fill = p.get(7).copied().unwrap_or("none");
        let filled = !fill.is_empty() && !fill.eq_ignore_ascii_case("none");
        return Some(SymbolGraphic::Ellipse {
            x1: (cx - r).round() as i32,
            y1: (cy - r).round() as i32,
            x2: (cx + r).round() as i32,
            y2: (cy + r).round() as i32,
            filled,
        });
    }
    if p.len() >= 5 {
        // E~cx~cy~rx~ry~...
        let cx = p[1].parse::<f64>().ok()? - ox;
        let cy = p[2].parse::<f64>().ok()? - oy;
        let rx = p[3].parse::<f64>().ok()?.abs();
        let ry = p[4].parse::<f64>().ok()?.abs();
        let fill = p.get(8).copied().unwrap_or("none");
        let filled = !fill.is_empty() && !fill.eq_ignore_ascii_case("none");
        return Some(SymbolGraphic::Ellipse {
            x1: (cx - rx).round() as i32,
            y1: (cy - ry).round() as i32,
            x2: (cx + rx).round() as i32,
            y2: (cy + ry).round() as i32,
            filled,
        });
    }
    None
}

fn parse_symbol_path(raw: &str, ox: f64, oy: f64) -> Vec<RawSymbolGraphic> {
    // PT~M ...~stroke~... OR A~M ...~...
    let p: Vec<&str> = raw.split('~').collect();
    if p.len() < 2 {
        return Vec::new();
    }
    let is_closed = p[1].contains('Z') || p[1].contains('z');
    let fill = p.get(5).copied().unwrap_or("none");
    let filled = is_closed && !fill.is_empty() && !fill.eq_ignore_ascii_case("none");

    if !filled {
        if let Some(primitives) = try_parse_symbol_arc_path(p[1], ox, oy) {
            return primitives;
        }
    }

    let sampled = sample_svg_path_points(p[1]);
    if sampled.len() < 2 {
        return Vec::new();
    }
    let raw_pts: Vec<[f64; 2]> = sampled
        .into_iter()
        .map(|[x, y]| [x - ox, y - oy])
        .collect();
    let pts: Vec<[i32; 2]> = raw_pts
        .iter()
        .map(|&[x, y]| [x.round() as i32, y.round() as i32])
        .collect();
    let graphic = if is_closed && pts.len() >= 3 {
        SymbolGraphic::Polygon {
            points: pts,
            filled,
        }
    } else {
        SymbolGraphic::Polyline { points: pts }
    };
    vec![RawSymbolGraphic::Points { raw_pts, graphic }]
}

/// Converts open/unfilled SVG paths containing axis-aligned or circular `A`/`a` commands into
/// native OrCAD `Arc` (and `Line`) primitives so small arcs (e.g. inductor coils) stay smooth
/// instead of turning into staircase-quantized polylines.
fn try_parse_symbol_arc_path(path_str: &str, ox: f64, oy: f64) -> Option<Vec<RawSymbolGraphic>> {
    if !path_str.contains('A') && !path_str.contains('a') {
        return None;
    }
    let tokens = tokenize_svg_path(path_str);
    let mut out = Vec::new();
    let mut cx = 0.0_f64;
    let mut cy = 0.0_f64;
    let mut sx = 0.0_f64;
    let mut sy = 0.0_f64;
    let mut cmd = "";
    let mut i = 0;

    let push_line = |out: &mut Vec<RawSymbolGraphic>, ax: f64, ay: f64, bx: f64, by: f64| {
        let rax = ax - ox;
        let ray = ay - oy;
        let rbx = bx - ox;
        let rby = by - oy;
        out.push(RawSymbolGraphic::Points {
            raw_pts: vec![[rax, ray], [rbx, rby]],
            graphic: SymbolGraphic::Line {
                x1: rax.round() as i32,
                y1: ray.round() as i32,
                x2: rbx.round() as i32,
                y2: rby.round() as i32,
            },
        });
    };

    while i < tokens.len() {
        let tok = tokens[i].as_str();
        if tok.len() == 1 && tok.chars().next()?.is_ascii_alphabetic() {
            cmd = tok;
            i += 1;
            if cmd == "Z" || cmd == "z" {
                if (cx - sx).hypot(cy - sy) >= 0.01 {
                    push_line(&mut out, cx, cy, sx, sy);
                    cx = sx;
                    cy = sy;
                }
                continue;
            }
        }
        match cmd {
            "M" | "L" if i + 1 < tokens.len() => {
                let nx = tokens[i].parse::<f64>().ok()?;
                let ny = tokens[i + 1].parse::<f64>().ok()?;
                if cmd == "M" {
                    sx = nx;
                    sy = ny;
                    cmd = "L";
                } else {
                    push_line(&mut out, cx, cy, nx, ny);
                }
                cx = nx;
                cy = ny;
                i += 2;
            }
            "m" | "l" if i + 1 < tokens.len() => {
                let nx = cx + tokens[i].parse::<f64>().ok()?;
                let ny = cy + tokens[i + 1].parse::<f64>().ok()?;
                if cmd == "m" {
                    sx = nx;
                    sy = ny;
                    cmd = "l";
                } else {
                    push_line(&mut out, cx, cy, nx, ny);
                }
                cx = nx;
                cy = ny;
                i += 2;
            }
            "H" | "h" if i < tokens.len() => {
                let v = tokens[i].parse::<f64>().ok()?;
                let nx = if cmd == "h" { cx + v } else { v };
                push_line(&mut out, cx, cy, nx, cy);
                cx = nx;
                i += 1;
            }
            "V" | "v" if i < tokens.len() => {
                let v = tokens[i].parse::<f64>().ok()?;
                let ny = if cmd == "v" { cy + v } else { v };
                push_line(&mut out, cx, cy, cx, ny);
                cy = ny;
                i += 1;
            }
            "A" | "a" if i + 6 < tokens.len() => {
                let rx_in = tokens[i].parse::<f64>().ok()?;
                let ry_in = tokens[i + 1].parse::<f64>().ok()?;
                let x_rot = tokens[i + 2].parse::<f64>().ok()?;
                let large_arc = tokens[i + 3].parse::<f64>().ok()? > 0.5;
                let sweep = tokens[i + 4].parse::<f64>().ok()? > 0.5;
                let ex_raw = tokens[i + 5].parse::<f64>().ok()?;
                let ey_raw = tokens[i + 6].parse::<f64>().ok()?;
                let (nx, ny) = if cmd == "a" {
                    (cx + ex_raw, cy + ey_raw)
                } else {
                    (ex_raw, ey_raw)
                };

                let params = compute_svg_arc_params(cx, cy, rx_in, ry_in, x_rot, large_arc, sweep, nx, ny)?;
                let rot_mod = x_rot.rem_euclid(180.0);
                let is_circle = (params.rx - params.ry).abs() <= 0.15;
                let (arx, ary) = if is_circle || rot_mod <= 1.0 || (180.0 - rot_mod) <= 1.0 {
                    (params.rx, params.ry)
                } else if (rot_mod - 90.0).abs() <= 1.0 {
                    (params.ry, params.rx)
                } else {
                    return None;
                };

                let rcx = params.cx - ox;
                let rcy = params.cy - oy;
                let x1 = (rcx - arx).round() as i32;
                let y1 = (rcy - ary).round() as i32;
                let x2 = (rcx + arx).round() as i32;
                let y2 = (rcy + ary).round() as i32;
                if x1 == x2 || y1 == y2 {
                    push_line(&mut out, cx, cy, nx, ny);
                } else {
                    let ax = (cx - ox).round() as i32;
                    let ay = (cy - oy).round() as i32;
                    let bx = (nx - ox).round() as i32;
                    let by = (ny - oy).round() as i32;
                    if ax == bx && ay == by {
                        if params.dtheta.abs() >= 5.5 {
                            out.push(RawSymbolGraphic::Other(SymbolGraphic::Ellipse {
                                x1,
                                y1,
                                x2,
                                y2,
                                filled: false,
                            }));
                        } else {
                            return None;
                        }
                    } else {
                        // OrCAD Arc winds counter-clockwise in Y-down space (SVG sweep = false).
                        let (start_x, start_y, end_x, end_y) = if sweep {
                            (bx, by, ax, ay)
                        } else {
                            (ax, ay, bx, by)
                        };
                        let mut min_bx = ax.min(bx);
                        let mut min_by = ay.min(by);
                        let mut max_bx = ax.max(bx);
                        let mut max_by = ay.max(by);
                        for [px, py] in sample_svg_arc_params(&params, 12) {
                            let ipx = (px - ox).round() as i32;
                            let ipy = (py - oy).round() as i32;
                            min_bx = min_bx.min(ipx);
                            min_by = min_by.min(ipy);
                            max_bx = max_bx.max(ipx);
                            max_by = max_by.max(ipy);
                        }
                        out.push(RawSymbolGraphic::Arc {
                            bounds: [min_bx, min_by, max_bx, max_by],
                            graphic: SymbolGraphic::Arc {
                                x1,
                                y1,
                                x2,
                                y2,
                                start_x,
                                start_y,
                                end_x,
                                end_y,
                            },
                        });
                    }
                }
                cx = nx;
                cy = ny;
                i += 7;
            }
            _ => return None,
        }
    }

    if out.is_empty() {
        None
    } else {
        Some(out)
    }
}

fn parse_symbol_text(raw: &str, ox: f64, oy: f64) -> Option<SymbolGraphic> {
    // T~mark~x~y~rot~color~font~size~...~text~...
    let p: Vec<&str> = raw.split('~').collect();
    if p.len() < 11 {
        return None;
    }
    let mark = p[1];
    // Skip refdes/name placeholder markers (P / N / L); keep descriptive graphic labels
    if mark == "P" || mark == "N" || mark == "L" {
        return None;
    }
    let x = (p[2].parse::<f64>().ok()? - ox).round() as i32;
    let y = (p[3].parse::<f64>().ok()? - oy).round() as i32;
    let text = p[10].trim().to_string();
    if text.is_empty() {
        return None;
    }
    Some(SymbolGraphic::Text { x, y, text })
}

// ── Footprint & 3D STEP parsing ──

fn parse_footprint_and_step(
    result: &Value,
    package_raw: &str,
) -> CommandResult<(FootprintIr, Option<StepModelIr>)> {
    let pkg = result.get("packageDetail").ok_or_else(|| {
        CommandError::new(
            "LCSC_NO_FOOTPRINT_DATA",
            "EasyEDA component has no PCB footprint data.",
            String::new(),
        )
    })?;
    let data_str = pkg.get("dataStr").ok_or_else(|| {
        CommandError::new(
            "LCSC_NO_FOOTPRINT_DATA",
            "EasyEDA footprint packageDetail has no dataStr.",
            String::new(),
        )
    })?;
    let shapes = data_str
        .get("shape")
        .and_then(Value::as_array)
        .ok_or_else(|| {
            CommandError::new(
                "LCSC_NO_FOOTPRINT_DATA",
                "EasyEDA footprint has no shape list.",
                String::new(),
            )
        })?;

    let head_x = data_str
        .pointer("/head/x")
        .and_then(Value::as_f64)
        .unwrap_or(0.0);
    let head_y = data_str
        .pointer("/head/y")
        .and_then(Value::as_f64)
        .unwrap_or(0.0);

    let mut pads = Vec::new();
    let mut holes = Vec::new();
    let mut graphics = Vec::new();
    let mut step_model: Option<StepModelIr> = None;

    for shape_val in shapes {
        let Some(raw) = shape_val.as_str() else {
            continue;
        };
        if raw.starts_with("PAD~") {
            if let Some(pad) = parse_footprint_pad(raw, head_x, head_y) {
                pads.push(pad);
            }
        } else if raw.starts_with("HOLE~") {
            if let Some(hole) = parse_footprint_hole(raw, head_x, head_y) {
                holes.push(hole);
            }
        } else if raw.starts_with("TRACK~") {
            if let Some(g) = parse_footprint_track(raw, head_x, head_y) {
                graphics.push(g);
            }
        } else if raw.starts_with("CIRCLE~") {
            if let Some(g) = parse_footprint_circle(raw, head_x, head_y) {
                graphics.push(g);
            }
        } else if raw.starts_with("ARC~") {
            if let Some(g) = parse_footprint_arc(raw, head_x, head_y) {
                graphics.push(g);
            }
        } else if raw.starts_with("RECT~") {
            if let Some(g) = parse_footprint_rect(raw, head_x, head_y) {
                graphics.push(g);
            }
        } else if raw.starts_with("SOLIDREGION~") {
            if let Some(g) = parse_footprint_solidregion(raw, head_x, head_y) {
                graphics.push(g);
            }
        } else if raw.starts_with("SVGNODE~") && step_model.is_none() {
            step_model = parse_svgnode_step(raw, head_x, head_y, package_raw);
        }
    }

    Ok((
        FootprintIr {
            origin_x_mm: head_x * UNIT_TO_MM,
            origin_y_mm: head_y * UNIT_TO_MM,
            pads,
            holes,
            graphics,
            dimensions: Default::default(),
        },
        step_model,
    ))
}

fn to_allegro_xy(raw_x: f64, raw_y: f64, ox: f64, oy: f64) -> [f64; 2] {
    [(raw_x - ox) * UNIT_TO_MM, -(raw_y - oy) * UNIT_TO_MM]
}

fn parse_footprint_pad(raw: &str, ox: f64, oy: f64) -> Option<PadIr> {
    let p: Vec<&str> = raw.split('~').collect();
    if p.len() < 12 {
        return None;
    }

    let shape_str = p[1].trim().to_uppercase();
    let raw_cx = p[2].trim().parse::<f64>().ok()?;
    let raw_cy = p[3].trim().parse::<f64>().ok()?;
    let width_mm = (p[4].trim().parse::<f64>().ok()? * UNIT_TO_MM).abs();
    let height_mm = (p[5].trim().parse::<f64>().ok()? * UNIT_TO_MM).abs();
    let layer_id = p[6].trim();
    let number = p[8].trim().to_string();
    let hole_radius_units = p[9].trim().parse::<f64>().unwrap_or(0.0).abs();
    let points_str = p[10].trim();
    let rot_raw = p[11].trim().parse::<f64>().unwrap_or(0.0);
    let hole_length_units = p
        .get(13)
        .and_then(|s| s.trim().parse::<f64>().ok())
        .unwrap_or(0.0)
        .abs();
    let hole_points_str = p.get(14).copied().unwrap_or("").trim();
    let plated_str = p.get(15).copied().unwrap_or("Y").trim();
    let plated = !plated_str.eq_ignore_ascii_case("N");
    let solder_exp_mm = p
        .get(18)
        .and_then(|s| s.trim().parse::<f64>().ok())
        .map(|v| (v * UNIT_TO_MM).clamp(0.0, 0.3))
        .unwrap_or(0.05);

    let layer = match layer_id {
        "1" => PadLayer::Top,
        "2" => PadLayer::Bottom,
        "11" => PadLayer::Multi,
        _ => PadLayer::Top,
    };

    let [x_mm, y_mm] = to_allegro_xy(raw_cx, raw_cy, ox, oy);
    // EasyEDA rotation is CW; Allegro rotation is CCW
    let rotation_deg = normalize_deg(-rot_raw);

    let drill = if hole_radius_units > 1e-4 {
        let dia_mm = hole_radius_units * 2.0 * UNIT_TO_MM;
        if hole_length_units > hole_radius_units * 2.0 + 1e-4 {
            let slot_len_mm = hole_length_units * UNIT_TO_MM;
            // Determine slot orientation from hole_points if available (in Allegro Y-up frame)
            let slot_world_deg = parse_slot_angle_allegro(hole_points_str)
                .unwrap_or_else(|| if height_mm > width_mm { 90.0 } else { 0.0 });
            let slot_local_deg = normalize_deg(slot_world_deg - rotation_deg);
            Some(DrillIr {
                kind: DrillKind::OvalSlot,
                diameter_mm: dia_mm,
                slot_length_mm: slot_len_mm,
                slot_rotation_deg: slot_local_deg,
                plated,
            })
        } else {
            Some(DrillIr {
                kind: DrillKind::Circle,
                diameter_mm: dia_mm,
                slot_length_mm: 0.0,
                slot_rotation_deg: 0.0,
                plated,
            })
        }
    } else {
        None
    };

    let shape = match shape_str.as_str() {
        "ELLIPSE" => {
            if (width_mm - height_mm).abs() < 0.015 {
                PadShape::Circle
            } else {
                PadShape::Oblong
            }
        }
        "OVAL" => {
            if (width_mm - height_mm).abs() < 0.015 {
                PadShape::Circle
            } else {
                PadShape::Oblong
            }
        }
        "POLYGON" => {
            let raw_pts = parse_flat_xy_pairs(points_str);
            let local_pts: Vec<[f64; 2]> = raw_pts
                .into_iter()
                .map(|[px, py]| [(px - raw_cx) * UNIT_TO_MM, -(py - raw_cy) * UNIT_TO_MM])
                .collect();
            if local_pts.len() >= 3 {
                PadShape::Polygon { points: local_pts }
            } else {
                PadShape::Rect
            }
        }
        _ => PadShape::Rect,
    };

    // For POLYGON pads, points already embed world rotation, so pad instance rotation is 0
    let final_rotation = match shape {
        PadShape::Polygon { .. } => 0.0,
        _ => rotation_deg,
    };

    Some(PadIr {
        number,
        original_number: None,
        layer,
        x_mm,
        y_mm,
        rotation_deg: final_rotation,
        shape,
        width_mm: width_mm.max(0.05),
        height_mm: height_mm.max(0.05),
        drill,
        soldermask_expansion_mm: solder_exp_mm,
        pastemask_expansion_mm: 0.0,
        padstack_name: String::new(),
        shape_symbol_name: None,
        sm_shape_symbol_name: None,
        pm_shape_symbol_name: None,
        is_thermal_pad: false,
    })
}

fn parse_slot_angle_allegro(hole_points_str: &str) -> Option<f64> {
    let pts = parse_flat_xy_pairs(hole_points_str);
    if pts.len() < 2 {
        return None;
    }
    let dx = pts[1][0] - pts[0][0];
    let dy = -(pts[1][1] - pts[0][1]); // flip Y for Allegro
    if dx * dx + dy * dy < 1e-8 {
        return None;
    }
    Some(normalize_deg(dy.atan2(dx).to_degrees()))
}

fn parse_footprint_hole(raw: &str, ox: f64, oy: f64) -> Option<HoleIr> {
    // HOLE~cx~cy~radius~id~locked
    let p: Vec<&str> = raw.split('~').collect();
    if p.len() < 4 {
        return None;
    }
    let cx = p[1].trim().parse::<f64>().ok()?;
    let cy = p[2].trim().parse::<f64>().ok()?;
    let radius = p[3].trim().parse::<f64>().ok()?.abs();
    if radius < 1e-4 {
        return None;
    }
    let [x_mm, y_mm] = to_allegro_xy(cx, cy, ox, oy);
    Some(HoleIr {
        x_mm,
        y_mm,
        diameter_mm: radius * 2.0 * UNIT_TO_MM,
        padstack_name: String::new(),
    })
}

fn map_pcb_layer(layer_id: &str) -> FootprintLayer {
    match layer_id.trim() {
        "3" => FootprintLayer::SilkTop,
        "12" | "13" | "100" | "101" => FootprintLayer::AssemblyTop,
        "99" => FootprintLayer::PlaceBoundTop,
        "10" | "15" => FootprintLayer::BoardOutline,
        _ => FootprintLayer::Other,
    }
}

fn parse_footprint_track(raw: &str, ox: f64, oy: f64) -> Option<FootprintGraphic> {
    // TRACK~strokeWidth~layerId~net~points~id~locked
    let p: Vec<&str> = raw.split('~').collect();
    if p.len() < 5 {
        return None;
    }
    let layer = map_pcb_layer(p[2]);
    if layer == FootprintLayer::Other {
        return None;
    }
    let width_mm = (p[1].trim().parse::<f64>().unwrap_or(0.6) * UNIT_TO_MM).clamp(0.05, 1.0);
    let points = parse_flat_xy_pairs(p[4])
        .into_iter()
        .map(|[x, y]| to_allegro_xy(x, y, ox, oy))
        .collect::<Vec<_>>();
    if points.len() < 2 {
        return None;
    }
    Some(FootprintGraphic::Polyline {
        layer,
        width_mm,
        points,
    })
}

fn parse_footprint_circle(raw: &str, ox: f64, oy: f64) -> Option<FootprintGraphic> {
    // CIRCLE~cx~cy~radius~strokeWidth~layerId~id~locked
    let p: Vec<&str> = raw.split('~').collect();
    if p.len() < 6 {
        return None;
    }
    let layer = map_pcb_layer(p[5]);
    if layer == FootprintLayer::Other {
        return None;
    }
    let cx = p[1].trim().parse::<f64>().ok()?;
    let cy = p[2].trim().parse::<f64>().ok()?;
    let radius_mm = (p[3].trim().parse::<f64>().ok()? * UNIT_TO_MM).abs();
    let width_mm = (p[4].trim().parse::<f64>().unwrap_or(0.6) * UNIT_TO_MM).clamp(0.05, 1.0);
    if radius_mm < 0.01 {
        return None;
    }
    let [cx_mm, cy_mm] = to_allegro_xy(cx, cy, ox, oy);
    Some(FootprintGraphic::Circle {
        layer,
        cx_mm,
        cy_mm,
        radius_mm,
        width_mm,
    })
}

fn parse_footprint_arc(raw: &str, ox: f64, oy: f64) -> Option<FootprintGraphic> {
    // ARC~strokeWidth~layerId~net~svgPath~helperDots~id~locked
    let p: Vec<&str> = raw.split('~').collect();
    if p.len() < 5 {
        return None;
    }
    let layer = map_pcb_layer(p[2]);
    if layer == FootprintLayer::Other {
        return None;
    }
    let width_mm = (p[1].trim().parse::<f64>().unwrap_or(0.6) * UNIT_TO_MM).clamp(0.05, 1.0);
    let sampled = sample_svg_path_points(p[4]);
    let points: Vec<[f64; 2]> = sampled
        .into_iter()
        .map(|[x, y]| to_allegro_xy(x, y, ox, oy))
        .collect();
    if points.len() < 2 {
        return None;
    }
    Some(FootprintGraphic::Polyline {
        layer,
        width_mm,
        points,
    })
}

fn parse_footprint_rect(raw: &str, ox: f64, oy: f64) -> Option<FootprintGraphic> {
    // RECT~x~y~w~h~layerId~id~locked~strokeWidth~fill
    let p: Vec<&str> = raw.split('~').collect();
    if p.len() < 6 {
        return None;
    }
    let layer = map_pcb_layer(p[5]);
    if layer == FootprintLayer::Other {
        return None;
    }
    let x = p[1].trim().parse::<f64>().ok()?;
    let y = p[2].trim().parse::<f64>().ok()?;
    let w = p[3].trim().parse::<f64>().ok()?;
    let h = p[4].trim().parse::<f64>().ok()?;
    let width_mm = p
        .get(8)
        .and_then(|s| s.trim().parse::<f64>().ok())
        .map(|v| (v * UNIT_TO_MM).clamp(0.05, 1.0))
        .unwrap_or(0.15);

    let p1 = to_allegro_xy(x, y, ox, oy);
    let p2 = to_allegro_xy(x + w, y, ox, oy);
    let p3 = to_allegro_xy(x + w, y + h, ox, oy);
    let p4 = to_allegro_xy(x, y + h, ox, oy);

    let layer_id = p[5].trim();
    let fill_attr = p.get(9).map(|s| s.trim().to_ascii_lowercase()).unwrap_or_default();
    let is_filled = matches!(fill_attr.as_str(), "solid" | "1" | "true" | "yes")
        || layer == FootprintLayer::PlaceBoundTop
        || layer_id == "100";

    if is_filled {
        return Some(FootprintGraphic::Polygon {
            layer,
            points: vec![p1, p2, p3, p4],
            filled: true,
        });
    }

    Some(FootprintGraphic::Polyline {
        layer,
        width_mm,
        points: vec![p1, p2, p3, p4, p1],
    })
}

fn parse_footprint_solidregion(raw: &str, ox: f64, oy: f64) -> Option<FootprintGraphic> {
    // SOLIDREGION~layerId~net~svgPath~type~id...
    let p: Vec<&str> = raw.split('~').collect();
    if p.len() < 5 {
        return None;
    }
    let layer = map_pcb_layer(p[1]);
    if layer != FootprintLayer::PlaceBoundTop
        && layer != FootprintLayer::SilkTop
        && layer != FootprintLayer::AssemblyTop
    {
        return None;
    }
    let sampled = sample_svg_path_points(p[3]);
    let points: Vec<[f64; 2]> = sampled
        .into_iter()
        .map(|[x, y]| to_allegro_xy(x, y, ox, oy))
        .collect();
    if points.len() < 3 {
        return None;
    }
    let region_type = p[4].trim().to_ascii_lowercase();
    let filled = region_type != "none";
    Some(FootprintGraphic::Polygon {
        layer,
        points,
        filled,
    })
}

fn parse_svgnode_step(raw: &str, ox: f64, oy: f64, package_raw: &str) -> Option<StepModelIr> {
    let json_str = raw.strip_prefix("SVGNODE~")?;
    let val = serde_json::from_str::<Value>(json_str).ok()?;
    let attrs = val.get("attrs")?;
    let uuid = attrs.get("uuid").and_then(Value::as_str)?.trim().to_string();
    if uuid.is_empty() {
        return None;
    }

    let title = attrs
        .get("title")
        .and_then(Value::as_str)
        .filter(|s| !s.trim().is_empty())
        .unwrap_or(package_raw)
        .trim()
        .to_string();

    let width_mm = attrs
        .get("c_width")
        .and_then(|v| v.as_str().and_then(|s| s.parse::<f64>().ok()).or_else(|| v.as_f64()))
        .unwrap_or(0.0)
        * UNIT_TO_MM;
    let height_mm = attrs
        .get("c_height")
        .and_then(|v| v.as_str().and_then(|s| s.parse::<f64>().ok()).or_else(|| v.as_f64()))
        .unwrap_or(0.0)
        * UNIT_TO_MM;

    // Prefer the combined 2D outline bounding-box center from `childNodes` over `attrs.c_origin`:
    // EasyEDA's `childNodes` holds the actual rendered 2D projection of the 3D model, whereas
    // `attrs.c_origin` can contain stale/corrupted canvas coordinates (e.g. hundreds of mm off).
    let (origin_x_raw, origin_y_raw) = extract_svgnode_outline_center_raw(&val)
        .or_else(|| {
            attrs
                .get("c_origin")
                .and_then(Value::as_str)
                .and_then(|s| {
                    let mut it = s.split(',');
                    let x = it.next()?.trim().parse::<f64>().ok()?;
                    let y = it.next()?.trim().parse::<f64>().ok()?;
                    Some((x, y))
                })
        })
        .unwrap_or((ox, oy));

    let [offset_x_mm, offset_y_mm] = to_allegro_xy(origin_x_raw, origin_y_raw, ox, oy);
    let offset_z_mm = attrs
        .get("z")
        .and_then(|v| v.as_str().and_then(|s| s.parse::<f64>().ok()).or_else(|| v.as_f64()))
        .unwrap_or(0.0)
        * UNIT_TO_MM;

    let (rx, ry, rz) = attrs
        .get("c_rotation")
        .and_then(Value::as_str)
        .map(|s| {
            let parts: Vec<f64> = s
                .split(',')
                .filter_map(|t| t.trim().parse::<f64>().ok())
                .collect();
            (
                parts.first().copied().unwrap_or(0.0),
                parts.get(1).copied().unwrap_or(0.0),
                parts.get(2).copied().unwrap_or(0.0),
            )
        })
        .unwrap_or((0.0, 0.0, 0.0));

    Some(StepModelIr {
        uuid,
        title: title.clone(),
        file_name: format!("{title}.step"),
        width_mm,
        height_mm,
        model_height_mm: None,
        offset_calibrated: false,
        offset_x_mm,
        offset_y_mm,
        offset_z_mm,
        rotation_x_deg: normalize_deg(rx),
        rotation_y_deg: normalize_deg(ry),
        rotation_z_deg: normalize_deg(rz),
    })
}

fn extract_svgnode_outline_center_raw(val: &Value) -> Option<(f64, f64)> {
    let children = val.get("childNodes").and_then(Value::as_array)?;
    let mut min_x = f64::MAX;
    let mut max_x = f64::MIN;
    let mut min_y = f64::MAX;
    let mut max_y = f64::MIN;
    let mut count = 0usize;

    for child in children {
        let Some(attrs) = child.get("attrs") else {
            continue;
        };
        if let Some(pts_str) = attrs.get("points").and_then(Value::as_str) {
            for [x, y] in parse_flat_xy_pairs(pts_str) {
                if x.is_finite() && y.is_finite() {
                    min_x = min_x.min(x);
                    max_x = max_x.max(x);
                    min_y = min_y.min(y);
                    max_y = max_y.max(y);
                    count += 1;
                }
            }
        } else if let Some(d_str) = attrs.get("d").and_then(Value::as_str) {
            for [x, y] in sample_svg_path_points(d_str) {
                if x.is_finite() && y.is_finite() {
                    min_x = min_x.min(x);
                    max_x = max_x.max(x);
                    min_y = min_y.min(y);
                    max_y = max_y.max(y);
                    count += 1;
                }
            }
        }
    }

    if count >= 2 && min_x < max_x && min_y < max_y {
        Some(((min_x + max_x) * 0.5, (min_y + max_y) * 0.5))
    } else {
        None
    }
}

// ── Geometry & string helpers ──

fn str_at<'a>(obj: Option<&'a Value>, key: &str) -> Option<&'a str> {
    obj.and_then(|v| v.get(key)).and_then(Value::as_str)
}

fn first_non_empty(candidates: &[Option<&str>]) -> Option<String> {
    for c in candidates {
        if let Some(s) = c {
            let trimmed = s.trim();
            if !trimmed.is_empty() {
                return Some(trimmed.to_string());
            }
        }
    }
    None
}

fn extract_refdes_prefix(raw: &str) -> String {
    let cleaned: String = raw
        .trim()
        .chars()
        .take_while(|c| c.is_ascii_alphabetic())
        .collect();
    if cleaned.is_empty() {
        "U".to_string()
    } else {
        cleaned.to_uppercase()
    }
}

fn snap_round(val: f64, grid: i32) -> i32 {
    let g = grid as f64;
    // Consistent half-up rounding preserves uniform grid pitch even across zero
    // (avoids 2*grid gaps that f64::round produces on [-0.5, +0.5] ties).
    ((val / g) + 0.5).floor() as i32 * grid
}

fn snap_floor(val: i32, grid: i32) -> i32 {
    val.div_euclid(grid) * grid
}

fn snap_ceil(val: i32, grid: i32) -> i32 {
    (val + grid - 1).div_euclid(grid) * grid
}

pub fn normalize_deg(deg: f64) -> f64 {
    let mut d = deg % 360.0;
    if d < 0.0 {
        d += 360.0;
    }
    if (d - 360.0).abs() < 1e-4 || d.abs() < 1e-4 {
        0.0
    } else {
        (d * 100.0).round() / 100.0
    }
}

fn parse_flat_xy_pairs(text: &str) -> Vec<[f64; 2]> {
    let nums: Vec<f64> = text
        .split(|c: char| c.is_whitespace() || c == ',')
        .filter(|s| !s.is_empty())
        .filter_map(|s| s.parse::<f64>().ok())
        .collect();
    let mut pts = Vec::with_capacity(nums.len() / 2);
    for chunk in nums.chunks_exact(2) {
        pts.push([chunk[0], chunk[1]]);
    }
    pts
}

fn tokenize_svg_path(path_str: &str) -> Vec<String> {
    let mut tokens: Vec<String> = Vec::new();
    let mut cur = String::new();
    for ch in path_str.chars() {
        if ch.is_ascii_alphabetic() && ch != 'e' && ch != 'E' {
            if !cur.is_empty() {
                tokens.push(std::mem::take(&mut cur));
            }
            tokens.push(ch.to_string());
        } else if ch.is_whitespace() || ch == ',' {
            if !cur.is_empty() {
                tokens.push(std::mem::take(&mut cur));
            }
        } else if (ch == '-' || ch == '+')
            && !cur.is_empty()
            && !cur.ends_with('e')
            && !cur.ends_with('E')
        {
            tokens.push(std::mem::take(&mut cur));
            cur.push(ch);
        } else {
            cur.push(ch);
        }
    }
    if !cur.is_empty() {
        tokens.push(cur);
    }
    tokens
}

/// Samples basic SVG path commands (M, L, H, V, A, Z) into a polyline.
fn sample_svg_path_points(path_str: &str) -> Vec<[f64; 2]> {
    let tokens = tokenize_svg_path(path_str);

    let mut pts: Vec<[f64; 2]> = Vec::new();
    let mut cx = 0.0_f64;
    let mut cy = 0.0_f64;
    let mut start_x = 0.0_f64;
    let mut start_y = 0.0_f64;
    let mut cmd = "";
    let mut i = 0;

    while i < tokens.len() {
        let tok = tokens[i].as_str();
        if tok.len() == 1 && tok.chars().next().unwrap().is_ascii_alphabetic() {
            cmd = tok;
            i += 1;
            if cmd == "Z" || cmd == "z" {
                if !pts.is_empty() {
                    pts.push([start_x, start_y]);
                }
                continue;
            }
        }

        match cmd {
            "M" | "L" if i + 1 < tokens.len() => {
                if let (Ok(x), Ok(y)) = (tokens[i].parse::<f64>(), tokens[i + 1].parse::<f64>()) {
                    cx = x;
                    cy = y;
                    if cmd == "M" {
                        start_x = cx;
                        start_y = cy;
                        cmd = "L";
                    }
                    pts.push([cx, cy]);
                }
                i += 2;
            }
            "m" | "l" if i + 1 < tokens.len() => {
                if let (Ok(dx), Ok(dy)) = (tokens[i].parse::<f64>(), tokens[i + 1].parse::<f64>()) {
                    cx += dx;
                    cy += dy;
                    if cmd == "m" {
                        start_x = cx;
                        start_y = cy;
                        cmd = "l";
                    }
                    pts.push([cx, cy]);
                }
                i += 2;
            }
            "H" if i < tokens.len() => {
                if let Ok(x) = tokens[i].parse::<f64>() {
                    cx = x;
                    pts.push([cx, cy]);
                }
                i += 1;
            }
            "h" if i < tokens.len() => {
                if let Ok(dx) = tokens[i].parse::<f64>() {
                    cx += dx;
                    pts.push([cx, cy]);
                }
                i += 1;
            }
            "V" if i < tokens.len() => {
                if let Ok(y) = tokens[i].parse::<f64>() {
                    cy = y;
                    pts.push([cx, cy]);
                }
                i += 1;
            }
            "v" if i < tokens.len() => {
                if let Ok(dy) = tokens[i].parse::<f64>() {
                    cy += dy;
                    pts.push([cx, cy]);
                }
                i += 1;
            }
            "A" | "a" if i + 6 < tokens.len() => {
                let nums: Option<[f64; 7]> = (|| {
                    Some([
                        tokens[i].parse().ok()?,
                        tokens[i + 1].parse().ok()?,
                        tokens[i + 2].parse().ok()?,
                        tokens[i + 3].parse().ok()?,
                        tokens[i + 4].parse().ok()?,
                        tokens[i + 5].parse().ok()?,
                        tokens[i + 6].parse().ok()?,
                    ])
                })();
                if let Some([rx, ry, x_rot, large_arc, sweep, ex, ey]) = nums {
                    let (nx, ny) = if cmd == "a" {
                        (cx + ex, cy + ey)
                    } else {
                        (ex, ey)
                    };
                    let arc_pts = sample_svg_arc(
                        cx,
                        cy,
                        rx,
                        ry,
                        x_rot,
                        large_arc > 0.5,
                        sweep > 0.5,
                        nx,
                        ny,
                        12,
                    );
                    pts.extend(arc_pts);
                    cx = nx;
                    cy = ny;
                }
                i += 7;
            }
            "Q" | "q" if i + 3 < tokens.len() => {
                if let (Ok(x1), Ok(y1), Ok(x2), Ok(y2)) = (
                    tokens[i].parse::<f64>(),
                    tokens[i + 1].parse::<f64>(),
                    tokens[i + 2].parse::<f64>(),
                    tokens[i + 3].parse::<f64>(),
                ) {
                    let (qx1, qy1, qx2, qy2) = if cmd == "q" {
                        (cx + x1, cy + y1, cx + x2, cy + y2)
                    } else {
                        (x1, y1, x2, y2)
                    };
                    let segs = 8usize;
                    for s in 1..=segs {
                        let t = s as f64 / segs as f64;
                        let mt = 1.0 - t;
                        let px = mt * mt * cx + 2.0 * mt * t * qx1 + t * t * qx2;
                        let py = mt * mt * cy + 2.0 * mt * t * qy1 + t * t * qy2;
                        pts.push([px, py]);
                    }
                    cx = qx2;
                    cy = qy2;
                }
                i += 4;
            }
            "C" | "c" if i + 5 < tokens.len() => {
                if let (Ok(x1), Ok(y1), Ok(x2), Ok(y2), Ok(x3), Ok(y3)) = (
                    tokens[i].parse::<f64>(),
                    tokens[i + 1].parse::<f64>(),
                    tokens[i + 2].parse::<f64>(),
                    tokens[i + 3].parse::<f64>(),
                    tokens[i + 4].parse::<f64>(),
                    tokens[i + 5].parse::<f64>(),
                ) {
                    let (c1x, c1y, c2x, c2y, ex, ey) = if cmd == "c" {
                        (cx + x1, cy + y1, cx + x2, cy + y2, cx + x3, cy + y3)
                    } else {
                        (x1, y1, x2, y2, x3, y3)
                    };
                    let segs = 10usize;
                    for s in 1..=segs {
                        let t = s as f64 / segs as f64;
                        let mt = 1.0 - t;
                        let px = mt * mt * mt * cx
                            + 3.0 * mt * mt * t * c1x
                            + 3.0 * mt * t * t * c2x
                            + t * t * t * ex;
                        let py = mt * mt * mt * cy
                            + 3.0 * mt * mt * t * c1y
                            + 3.0 * mt * t * t * c2y
                            + t * t * t * ey;
                        pts.push([px, py]);
                    }
                    cx = ex;
                    cy = ey;
                }
                i += 6;
            }
            _ => {
                i += 1;
            }
        }
    }

    pts
}

struct SvgArcParams {
    cx: f64,
    cy: f64,
    rx: f64,
    ry: f64,
    sin_phi: f64,
    cos_phi: f64,
    theta1: f64,
    dtheta: f64,
}

#[allow(clippy::too_many_arguments)]
fn compute_svg_arc_params(
    x1: f64,
    y1: f64,
    rx_in: f64,
    ry_in: f64,
    x_rot_deg: f64,
    large_arc: bool,
    sweep: bool,
    x2: f64,
    y2: f64,
) -> Option<SvgArcParams> {
    let mut rx = rx_in.abs();
    let mut ry = ry_in.abs();
    if rx < 1e-6 || ry < 1e-6 || ((x1 - x2).abs() < 1e-6 && (y1 - y2).abs() < 1e-6) {
        return None;
    }

    let phi = x_rot_deg.to_radians();
    let (sin_phi, cos_phi) = phi.sin_cos();

    let dx2 = (x1 - x2) / 2.0;
    let dy2 = (y1 - y2) / 2.0;
    let x1p = cos_phi * dx2 + sin_phi * dy2;
    let y1p = -sin_phi * dx2 + cos_phi * dy2;

    let lambda = (x1p * x1p) / (rx * rx) + (y1p * y1p) / (ry * ry);
    if lambda > 1.0 {
        let scale = lambda.sqrt();
        rx *= scale;
        ry *= scale;
    }

    let rx2 = rx * rx;
    let ry2 = ry * ry;
    let x1p2 = x1p * x1p;
    let y1p2 = y1p * y1p;
    let denom = rx2 * y1p2 + ry2 * x1p2;
    if denom.abs() < 1e-12 {
        return None;
    }
    let num = (rx2 * ry2 - rx2 * y1p2 - ry2 * x1p2).max(0.0);
    let sign = if large_arc == sweep { -1.0 } else { 1.0 };
    let coef = sign * (num / denom).sqrt();
    let cxp = coef * (rx * y1p / ry);
    let cyp = coef * (-ry * x1p / rx);

    let cx = cos_phi * cxp - sin_phi * cyp + (x1 + x2) / 2.0;
    let cy = sin_phi * cxp + cos_phi * cyp + (y1 + y2) / 2.0;

    let angle = |ux: f64, uy: f64, vx: f64, vy: f64| -> f64 {
        let dot = ux * vx + uy * vy;
        let len = ((ux * ux + uy * uy) * (vx * vx + vy * vy)).sqrt();
        if len < 1e-12 {
            return 0.0;
        }
        let cos_a = (dot / len).clamp(-1.0, 1.0);
        let sign = if ux * vy - uy * vx < 0.0 { -1.0 } else { 1.0 };
        sign * cos_a.acos()
    };

    let ux = (x1p - cxp) / rx;
    let uy = (y1p - cyp) / ry;
    let vx = (-x1p - cxp) / rx;
    let vy = (-y1p - cyp) / ry;

    let theta1 = angle(1.0, 0.0, ux, uy);
    let mut dtheta = angle(ux, uy, vx, vy);
    if !sweep && dtheta > 0.0 {
        dtheta -= std::f64::consts::TAU;
    } else if sweep && dtheta < 0.0 {
        dtheta += std::f64::consts::TAU;
    }

    Some(SvgArcParams {
        cx,
        cy,
        rx,
        ry,
        sin_phi,
        cos_phi,
        theta1,
        dtheta,
    })
}

fn sample_svg_arc_params(params: &SvgArcParams, segments: usize) -> Vec<[f64; 2]> {
    let n = segments.max(4);
    let mut out = Vec::with_capacity(n);
    for s in 1..=n {
        let t = params.theta1 + params.dtheta * (s as f64 / n as f64);
        let (st, ct) = t.sin_cos();
        let px = params.cos_phi * params.rx * ct - params.sin_phi * params.ry * st + params.cx;
        let py = params.sin_phi * params.rx * ct + params.cos_phi * params.ry * st + params.cy;
        out.push([px, py]);
    }
    out
}

#[allow(clippy::too_many_arguments)]
fn sample_svg_arc(
    x1: f64,
    y1: f64,
    rx_in: f64,
    ry_in: f64,
    x_rot_deg: f64,
    large_arc: bool,
    sweep: bool,
    x2: f64,
    y2: f64,
    segments: usize,
) -> Vec<[f64; 2]> {
    match compute_svg_arc_params(x1, y1, rx_in, ry_in, x_rot_deg, large_arc, sweep, x2, y2) {
        Some(params) => sample_svg_arc_params(&params, segments),
        None => vec![[x2, y2]],
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::lcsc::{ir::FootprintDimensions, olb_xml};

    #[test]
    fn anchors_half_grid_schematic_pins_flush_to_rect_and_hollow_fill() {
        let data_str = serde_json::json!({
            "head": { "x": 530, "y": 315 },
            "shape": [
                "R~505~250~2~2~50~130~#880000~1~0~none~gge300~0~",
                "P~show~0~A1B12~495~260~180~gge303~0^^495~260^^M 495 260 h 10~#000000^^1~508.7~264~0~GND~start~~~#000000^^1~504.5~259~0~A1B12~end~~~#000000^^0~502~260^^0~",
                "P~show~0~B8~495~280~180~gge345~0^^495~280^^M 495 280 h 10~#880000^^1~508.7~284~0~SBU2~start~~~#0000FF^^1~504.5~279~0~B8~end~~~#0000FF^^0~502~280^^0~",
                "P~show~0~1~565~370~0~gge500~0^^565~370^^M 565 370 h -10~#880000^^1~550~374~0~EH~end~~~#0000FF^^1~558~369~0~1~start~~~#0000FF^^0~558~370^^0~"
            ]
        });
        let unit = parse_symbol_unit(&data_str, 0).expect("parse unit");
        assert_eq!(unit.bbox_mil10, [0, 0, 50, 130]);
        match &unit.graphics[0] {
            SymbolGraphic::Rect { x1, y1, x2, y2, filled } => {
                assert_eq!((*x1, *y1, *x2, *y2), (0, 0, 50, 130));
                assert!(!filled);
            }
            other => panic!("expected Rect, got {other:?}"),
        }
        // Left pins flush to x=0 with OrCAD default Long (Line) length 30 (300 mil)
        assert_eq!((unit.pins[0].start_x, unit.pins[0].hot_x), (0, -30));
        assert_eq!((unit.pins[1].start_x, unit.pins[1].hot_x), (0, -30));
        // Right pin flush to x=50 with OrCAD default Long (Line) length 30 (300 mil)
        assert_eq!((unit.pins[2].start_x, unit.pins[2].hot_x), (50, 80));

        // Verify XML fillStyle="1" (None/Hollow in OrCAD olb.xsd)
        let dummy = LcscComponentIr {
            lcsc_code: "C165948".into(),
            mpn: "TYPE-C-31-M-12".into(),
            manufacturer: "Test".into(),
            description: "Test".into(),
            package_raw: "USB-C".into(),
            footprint_name: "USB_C".into(),
            symbol_name: "TYPE-C-31-M-12".into(),
            refdes_prefix: "USBC".into(),
            thumb_url: String::new(),
            product_image_url: String::new(),
            datasheet_url: String::new(),
            product_url: String::new(),
            price: None,
            stock: None,
            symbol: SymbolIr {
                is_heterogeneous: false,
                units: vec![unit],
            },
            footprint: FootprintIr {
                origin_x_mm: 0.0,
                origin_y_mm: 0.0,
                pads: Vec::new(),
                holes: Vec::new(),
                graphics: Vec::new(),
                dimensions: FootprintDimensions::default(),
            },
            step_model: None,
            repairs: Vec::new(),
            source_attribution: String::new(),
        };
        let xml = olb_xml::generate_olb_xml("TEST", "", &[&dummy]);
        assert!(xml.contains(r#"<Rect><Defn fillStyle="1" hatchStyle="0" lineStyle="0" lineWidth="0" x1="0" x2="50" y1="0" y2="130"/></Rect>"#));
        assert!(xml.contains(r#"<IsLong><Defn val="1"/></IsLong>"#));
    }

    #[test]
    fn prefers_section4_pcb_pin_number_over_spice_pin_number_and_uses_orcad_default_long_pins() {
        // Real C3013946 (ESP32-S3-WROOM-1U-N16R8) pattern: p0[3] holds repeating spicePinNumber
        // (12, 11, 12), while section 4 holds true PCB pin numbers (1, 2, 3).
        let data_str = serde_json::json!({
            "head": { "x": 400, "y": 300 },
            "shape": [
                "R~350~210~2~2~150~180~#880000~1~0~none~gge1~0~",
                "P~show~4~12~340~230~180~gge2~0^^340~230^^M 340 230 h 10~#880000^^1~352~233~0~GND~start~~~#000000^^1~345~229~0~1~end~~~#0000FF^^0~^^0~",
                "P~show~4~11~340~240~180~gge3~0^^340~240^^M 340 240 h 10~#880000^^1~352~243~0~3V3~start~~~#0000FF^^1~345~239~0~2~end~~~#0000FF^^0~^^0~",
                "P~show~0~12~340~250~180~gge4~0^^340~250^^M 340 250 h 10~#880000^^1~352~253~0~EN~start~~~#0000FF^^1~345~249~0~3~end~~~#0000FF^^0~^^0~"
            ]
        });
        let unit = parse_symbol_unit(&data_str, 0).expect("parse unit");
        let nums: Vec<&str> = unit.pins.iter().map(|p| p.number.as_str()).collect();
        assert_eq!(nums, vec!["1", "2", "3"]);
        for p in &unit.pins {
            assert_eq!((p.start_x, p.hot_x), (0, -30), "IC pin {} should use OrCAD default long pin (30)", p.name);
            assert_eq!(olb_xml::pin_is_long(p), 1);
        }
    }

    #[test]
    fn svgnode_prefers_childnodes_outline_center_over_corrupt_c_origin() {
        // Real pattern observed on SOT-23 parts (e.g. C22379475 / C7420321):
        // c_origin is stale "608,-320" (-861mm, +843mm away), while childNodes outline is centered on head (4000,3000)
        let raw = r#"SVGNODE~{"attrs":{"c_width":"9.8425","c_height":"11.4173","c_rotation":"0,0,180","z":"0","c_origin":"608,-320","uuid":"d777607a152f4f3aac9bb0d0c14ed6fd","title":"SOT-23-3P"},"childNodes":[{"nodeName":"polyline","attrs":{"points":"3995.0787 2994.2913 4004.9213 2994.2913 4004.9213 3005.7087 3995.0787 3005.7087"}}]}"#;
        let step = parse_svgnode_step(raw, 4000.0, 3000.0, "SOT-23").expect("step");
        assert!(step.offset_x_mm.abs() < 0.01, "offset_x={}", step.offset_x_mm);
        assert!(step.offset_y_mm.abs() < 0.01, "offset_y={}", step.offset_y_mm);
    }

    #[test]
    fn aligns_half_grid_four_sided_rect_and_compact_svg_pins_uniformly() {
        // Exercises 4 general EasyEDA patterns together:
        // 1. Compact SVG pin paths without spaces ("M355,230h10", "M525,230h-10")
        // 2. Half-grid outlier pin listed first (y=215) while dominant pin phase is 0 (y=230,240)
        // 3. Half-grid Rect height (y1=130, y2=405 -> h=275) with bottom pins flush at y=405
        // 4. Half-grid bottom pin X coordinates across origin preserving uniform 10-mil pitch
        let data_str = serde_json::json!({
            "head": { "x": 400, "y": 300 },
            "shape": [
                "R~365~130~2~2~150~275~#880000~1~0~none~gge1~0~",
                "P~show~0~41~525~215~~gge2~0^^525~215^^M 525 215 h -10~#880000^^1~510~218~0~GND~end~~~#0000FF^^1~520~214~0~41~start~~~#0000FF^^0~^^0~",
                "P~show~0~1~355~230~180~gge3~0^^355~230^^M355,230h10~#880000^^1~370~233~0~VCC~start~~~#0000FF^^1~360~229~0~1~end~~~#0000FF^^0~^^0~",
                "P~show~0~2~355~240~180~gge4~0^^355~240^^M355,240h10~#880000^^1~370~243~0~EN~start~~~#0000FF^^1~360~239~0~2~end~~~#0000FF^^0~^^0~",
                "P~show~0~40~525~230~0~gge5~0^^525~230^^M525,230h-10~#880000^^1~510~233~0~IO0~end~~~#0000FF^^1~520~229~0~40~start~~~#0000FF^^0~^^0~",
                "P~show~0~39~525~240~0~gge6~0^^525~240^^M525,240h-10~#880000^^1~510~243~0~IO1~end~~~#0000FF^^1~520~239~0~39~start~~~#0000FF^^0~^^0~",
                "P~show~0~15~390~415~270~gge7~0^^390~415^^M 390 415 v -10~#880000^^1~393~400~90~IO3~start~~~#0000FF^^1~389~410~90~15~end~~~#0000FF^^0~^^0~",
                "P~show~0~16~400~415~270~gge8~0^^400~415^^M 400 415 v -10~#880000^^1~403~400~90~IO4~start~~~#0000FF^^1~399~410~90~16~end~~~#0000FF^^0~^^0~",
                "P~show~0~17~410~415~270~gge9~0^^410~415^^M 410 415 v -10~#880000^^1~413~400~90~IO5~start~~~#0000FF^^1~409~410~90~17~end~~~#0000FF^^0~^^0~"
            ]
        });

        let unit = parse_symbol_unit(&data_str, 0).expect("parse unit");
        let (rx1, ry1, rx2, ry2) = match &unit.graphics[0] {
            SymbolGraphic::Rect { x1, y1, x2, y2, .. } => (*x1, *y1, *x2, *y2),
            other => panic!("expected Rect, got {other:?}"),
        };
        assert_eq!(unit.bbox_mil10, [rx1, ry1, rx2, ry2]);
        assert_eq!((rx1, ry1, rx2, ry2), (0, 0, 150, 280));

        // Every pin must stay strictly on OrCAD's 100-mil grid and flush against its body edge
        for p in &unit.pins {
            assert_eq!(p.start_x % 10, 0, "pin {} start_x off-grid: {}", p.number, p.start_x);
            assert_eq!(p.start_y % 10, 0, "pin {} start_y off-grid: {}", p.number, p.start_y);
            match p.side.as_str() {
                "left" => assert_eq!(p.start_x, rx1, "left pin {} detached", p.number),
                "right" => assert_eq!(p.start_x, rx2, "right pin {} detached", p.number),
                "bottom" => assert_eq!(p.start_y, ry2, "bottom pin {} detached", p.number),
                "top" => assert_eq!(p.start_y, ry1, "top pin {} detached", p.number),
                other => panic!("unexpected side {other}"),
            }
        }

        // Bottom pins preserve exact 10-mil pitch
        let mut bot_xs: Vec<i32> = unit
            .pins
            .iter()
            .filter(|p| p.side == "bottom")
            .map(|p| p.start_x)
            .collect();
        bot_xs.sort();
        assert_eq!(bot_xs, vec![30, 40, 50]);
    }

    #[test]
    fn preserves_closed_filled_polyline_arrows_and_vertical_rotation_fallback() {
        // Closed filled PL~ arrow (common on MOSFET/BJT symbols) + missing SVG path fallback for 90°/270°
        let data_str = serde_json::json!({
            "head": { "x": 400, "y": 300 },
            "shape": [
                "P~show~0~D~410~250~90~gge1~0^^410~250^^^^1~410~265~90~D~start~~~#0000FF^^1~409~255~90~D~end~~~#0000FF^^0~^^0~",
                "P~show~0~S~410~350~270~gge2~0^^410~350^^^^1~410~335~90~S~end~~~#0000FF^^1~409~345~90~S~start~~~#0000FF^^0~^^0~",
                "PL~400 300 396 298 396 302 400 300~#880000~1~0~#880000~gge3~0"
            ]
        });
        let unit = parse_symbol_unit(&data_str, 0).expect("parse unit");
        let drain = unit.pins.iter().find(|p| p.number == "D").unwrap();
        let source = unit.pins.iter().find(|p| p.number == "S").unwrap();
        assert_eq!(drain.side, "top");
        assert!(drain.hot_y < drain.start_y);
        assert_eq!(source.side, "bottom");
        assert!(source.hot_y > source.start_y);

        assert!(unit.graphics.iter().any(|g| matches!(
            g,
            SymbolGraphic::Polygon { points, filled: true } if points.len() == 4
        )));
    }

    #[test]
    fn aligns_polyline_body_outline_and_keeps_inner_frame_untouched() {
        // Outer polygon body flush with half-grid bottom pin + inner decorative frame 3 units inside
        let data_str = serde_json::json!({
            "head": { "x": 100, "y": 100 },
            "shape": [
                "PG~100 100 140 100 140 135 100 135~#880000~1~0~none~gge1~0",
                "R~103~103~0~0~34~29~#880000~1~0~none~gge2~0~",
                "P~show~0~1~90~110~180~gge3~0^^90~110^^M 90 110 h 10~#880000^^1~102~112~0~A~start~~~#0000FF^^1~95~109~0~1~end~~~#0000FF^^0~^^0~",
                "P~show~0~2~150~110~0~gge4~0^^150~110^^M 150 110 h -10~#880000^^1~138~112~0~B~end~~~#0000FF^^1~145~109~0~2~start~~~#0000FF^^0~^^0~",
                "P~show~0~3~120~145~270~gge5~0^^120~145^^M 120 145 v -10~#880000^^1~122~132~90~C~start~~~#0000FF^^1~119~140~90~3~end~~~#0000FF^^0~^^0~"
            ]
        });
        let unit = parse_symbol_unit(&data_str, 0).expect("parse unit");
        let bot_pin = unit.pins.iter().find(|p| p.number == "3").unwrap();
        // Outer polygon's bottom segment must snap flush to bottom pin (start_y = 40)
        match &unit.graphics[0] {
            SymbolGraphic::Polygon { points, .. } => {
                assert_eq!(points[2][1], bot_pin.start_y);
                assert_eq!(points[3][1], bot_pin.start_y);
            }
            other => panic!("expected Polygon, got {other:?}"),
        }
        // Inner decorative Rect (inset 3 units from outer body) must NOT collapse onto outer pins
        match &unit.graphics[1] {
            SymbolGraphic::Rect { x1, y1, x2, y2, .. } => {
                assert_eq!((*x1, *y1, *x2, *y2), (3, 3, 37, 32));
            }
            other => panic!("expected inner Rect, got {other:?}"),
        }
    }

    #[test]
    fn expands_passive_and_discrete_symbol_bbox_to_orcad_grid() {
        let assert_orcad_grid_invariant = |label: &str, unit: &SymbolUnitIr, expected_bbox: [i32; 4]| {
            let [bx1, by1, bx2, by2] = unit.bbox_mil10;
            assert_eq!(unit.bbox_mil10, expected_bbox, "{label} bbox mismatch");
            assert_eq!((bx1, by1), (0, 0), "{label} bbox top-left must be (0, 0)");
            assert!(bx2 >= 10 && bx2 % 10 == 0, "{label} bbox x2 off grid: {bx2}");
            assert!(by2 >= 10 && by2 % 10 == 0, "{label} bbox y2 off grid: {by2}");
            let w = bx2 - bx1;
            let h = by2 - by1;
            for pin in &unit.pins {
                for (kind, x, y) in [
                    ("start", pin.start_x, pin.start_y),
                    ("hot", pin.hot_x, pin.hot_y),
                ] {
                    // Verify all 8 OrCAD rotation/mirror pin offset transforms remain on 100-mil grid.
                    let transformed = [
                        (x, y),
                        (w - x, y),
                        (y, w - x),
                        (y, x),
                        (w - x, h - y),
                        (x, h - y),
                        (h - y, x),
                        (h - y, w - x),
                    ];
                    for (idx, (tx, ty)) in transformed.into_iter().enumerate() {
                        assert_eq!(
                            (tx.rem_euclid(10), ty.rem_euclid(10)),
                            (0, 0),
                            "{label} pin {} {kind} orient#{idx} off grid: ({tx}, {ty})",
                            pin.number
                        );
                    }
                }
            }
        };

        // Resistor (C25804 pattern): 20x8 body centered vertically on y=0
        let resistor = parse_symbol_unit(
            &serde_json::json!({
                "head": { "x": 20, "y": 0 },
                "shape": [
                    "P~show~1~2~40~0~0~rep2~0^^40~0^^M 40 -0 h-10~#000000^^0~25~3~0~2~end~~~#000000^^0~35~-1~0~2~start~~~#000000^^0~33~0^^0~",
                    "P~show~1~1~0~0~180~rep3~0^^0~0^^M 0 -0 h10~#000000^^0~15~3~0~1~start~~~#000000^^0~5~-1~0~1~end~~~#000000^^0~7~0^^0~",
                    "R~10~-4~~~20~8~#880000~1~0~none~rep4~0"
                ]
            }),
            0,
        )
        .expect("parse resistor");
        assert_orcad_grid_invariant("resistor", &resistor, [0, 0, 20, 20]);
        assert!(matches!(
            resistor.graphics[0],
            SymbolGraphic::Rect { x1: 0, y1: 6, x2: 20, y2: 14, .. }
        ));

        // Capacitor (C14663 pattern): plates spanning y=-8..8
        let capacitor = parse_symbol_unit(
            &serde_json::json!({
                "head": { "x": 0, "y": 0 },
                "shape": [
                    "PL~-2 8 -2 -8~#A00000~1~0~none~gge9~0",
                    "P~show~0~1~-20~0~180~gge10~0^^-20~0^^M -10 0 h -10~#800^^0~-6~0~0~1~start~~~#800^^0~-14~-4~0~1~end~~~#800^^0~-33~0^^0~",
                    "PL~10 0 2 0~#A00000~1~0~none~gge19~0",
                    "PL~2 -8 2 8~#A00000~1~0~none~gge20~0",
                    "P~show~0~2~20~0~0~gge21~0^^20~0^^M 10 0 h 10~#800^^0~6~0~0~2~end~~~#800^^0~14~-4~0~2~start~~~#800^^0~33~0^^0~",
                    "PL~-2 0 -10 0~#A00000~1~0~none~gge28~0"
                ]
            }),
            0,
        )
        .expect("parse capacitor");
        assert_orcad_grid_invariant("capacitor", &capacitor, [0, 0, 20, 20]);

        // Inductor (C167220 pattern): short 3-unit stubs with upward coil arcs
        let inductor = parse_symbol_unit(
            &serde_json::json!({
                "head": { "x": 400, "y": 300 },
                "shape": [
                    "P~show~0~2~420~300~0~gge3~0^^420~300^^M 420 300 h -3~#800^^0~413~300~0~2~end~~~#800^^0~421~296~0~2~start~~~#800^^0~420~300^^0~",
                    "P~show~0~1~380~300~180~gge10~0^^380~300^^M 380 300 h 3~#800^^0~387~300~0~1~start~~~#800^^0~379~296~0~1~end~~~#800^^0~380~300^^0~",
                    "A~M 383.117 299.932 A 4 3.9 0 1 1 391.082 299.936~~#880000~1~0~none~gge17~0",
                    "A~M 391.6 299.929 A 4 3.9 0 1 1 399.565 299.934~~#880000~1~0~none~gge18~0",
                    "A~M 400.067 299.929 A 4 3.9 0 1 1 408.032 299.934~~#880000~1~0~none~gge19~0",
                    "A~M 408.7 299.931 A 4 3.9 0 1 1 416.665 299.936~~#880000~1~0~none~gge20~0"
                ]
            }),
            0,
        )
        .expect("parse inductor");
        assert_orcad_grid_invariant("inductor", &inductor, [0, 0, 40, 10]);

        // Diode (C81598 pattern): height 12 triangle and cathode bar
        let diode = parse_symbol_unit(
            &serde_json::json!({
                "head": { "x": 0, "y": 0 },
                "shape": [
                    "PL~-5 6 -5 -6~#880000~1~0~none~gge7~0",
                    "P~show~0~2~20~0~0~gge8~0^^20~0^^M 20 0 h -15~#880000^^0~2~3~0~A~end~~~#0000FF^^0~11~-1~0~2~start~~~#0000FF^^0~8~0^^0~",
                    "P~show~0~1~-20~0~180~gge17~0^^-20~0^^M -20 0 h 15~#880000^^0~-2~3~0~K~start~~~#0000FF^^0~-11~-1~0~1~end~~~#0000FF^^0~-8~0^^0~",
                    "PT~M 5 -6 L -5 0 L 5 6 Z~#880000~1~0~none~gge24~0~"
                ]
            }),
            0,
        )
        .expect("parse diode");
        assert_orcad_grid_invariant("diode", &diode, [0, 0, 10, 20]);

        // MOSFET (C20917 pattern): body graphic protruding to x=14 (non-grid right edge)
        let mosfet = parse_symbol_unit(
            &serde_json::json!({
                "head": { "x": -10, "y": 0 },
                "shape": [
                    "PL~14 -2 6 -2~#880000~1~0~none~gge47~0",
                    "P~show~0~3~0~-20~90~gge48~0^^0~-20^^M 0 -20 v 10~#880000^^0~3~-7~270~D~end~~~#0000FF^^0~-1~-11~270~3~start~~~#0000FF^^0~0~-13^^0~",
                    "P~show~0~1~-30~0~180~gge55~0^^-30~0^^M -30 0 h 10~#880000^^0~-17~3~0~G~start~~~#0000FF^^0~-21~-1~0~1~end~~~#0000FF^^0~-23~0^^0~",
                    "P~show~0~2~0~20~270~gge62~0^^0~20^^M 0 20 v -10~#880000^^0~3~7~270~S~start~~~#0000FF^^0~-1~11~270~2~end~~~#0000FF^^0~0~13^^0~"
                ]
            }),
            0,
        )
        .expect("parse mosfet");
        assert_orcad_grid_invariant("mosfet", &mosfet, [0, 0, 40, 20]);
    }

    #[test]
    fn preserves_smooth_inductor_arcs_symmetric_bridge_leads_and_hidden_pin_names() {
        // Real C53462976 (SRG0530-4R7-M) inductor pattern: 4 semicircular r=4 arcs + short h ±4 pins
        let unit = parse_symbol_unit(
            &serde_json::json!({
                "head": { "x": 400, "y": 300 },
                "shape": [
                    "P~show~0~2~420~300~0~gge9~0^^420~300^^M 420 300 h -4~#800^^0~412~300~0~2~end~~~#800^^0~421~296~0~2~start~~~#800^^0~419~300^^0~",
                    "P~show~0~1~380~300~180~gge10~0^^380~300^^M 380 300 h 4~#800^^0~388~300~0~1~start~~~#800^^0~379~296~0~1~end~~~#800^^0~381~300^^0~",
                    "A~M 384 299.98 A 4 4 0 1 1 392 300.02~~#880000~1~0~none~gge12~0",
                    "A~M 392 299.98 A 4 4 0 1 1 400 300.02~~#880000~1~0~none~gge18~0",
                    "A~M 408 299.98 A 4 4 0 1 1 416 300.02~~#880000~1~0~none~gge20~0",
                    "A~M 400 299.98 A 4 4 0 1 1 408 300.02~~#880000~1~0~none~gge21~0"
                ]
            }),
            0,
        )
        .expect("parse inductor");

        assert_eq!(unit.bbox_mil10, [0, 0, 40, 10]);
        let p1 = unit.pins.iter().find(|p| p.number == "1").unwrap();
        let p2 = unit.pins.iter().find(|p| p.number == "2").unwrap();
        assert_eq!((p1.hot_x, p1.hot_y, p1.start_x, p1.start_y), (-10, 10, 0, 10));
        assert_eq!((p2.start_x, p2.start_y, p2.hot_x, p2.hot_y), (40, 10, 50, 10));

        let arcs: Vec<_> = unit
            .graphics
            .iter()
            .filter_map(|g| match g {
                SymbolGraphic::Arc {
                    x1,
                    y1,
                    x2,
                    y2,
                    start_x,
                    start_y,
                    end_x,
                    end_y,
                } => Some((*x1, *y1, *x2, *y2, *start_x, *start_y, *end_x, *end_y)),
                _ => None,
            })
            .collect();
        assert_eq!(arcs.len(), 4);
        assert!(arcs.contains(&(4, 6, 12, 14, 12, 10, 4, 10)));
        assert!(arcs.contains(&(12, 6, 20, 14, 20, 10, 12, 10)));
        assert!(arcs.contains(&(20, 6, 28, 14, 28, 10, 20, 10)));
        assert!(arcs.contains(&(28, 6, 36, 14, 36, 10, 28, 10)));

        // Symmetric bridging lead lines connecting grid-aligned pin roots (0 and 40) to arc ends (4 and 36)
        assert!(unit
            .graphics
            .iter()
            .any(|g| matches!(g, SymbolGraphic::Line { x1: 0, y1: 10, x2: 4, y2: 10 })));
        assert!(unit
            .graphics
            .iter()
            .any(|g| matches!(g, SymbolGraphic::Line { x1: 40, y1: 10, x2: 36, y2: 10 })));

        let dummy = LcscComponentIr {
            lcsc_code: "C53462976".into(),
            mpn: "SRG0530-4R7-M".into(),
            manufacturer: "Test".into(),
            description: "Inductor".into(),
            package_raw: "IND".into(),
            footprint_name: "IND".into(),
            symbol_name: "SRG0530-4R7-M".into(),
            refdes_prefix: "L".into(),
            thumb_url: String::new(),
            product_image_url: String::new(),
            datasheet_url: String::new(),
            product_url: String::new(),
            price: None,
            stock: None,
            symbol: SymbolIr {
                is_heterogeneous: false,
                units: vec![unit],
            },
            footprint: FootprintIr {
                origin_x_mm: 0.0,
                origin_y_mm: 0.0,
                pads: Vec::new(),
                holes: Vec::new(),
                graphics: Vec::new(),
                dimensions: FootprintDimensions::default(),
            },
            step_model: None,
            repairs: Vec::new(),
            source_attribution: String::new(),
        };
        let xml = olb_xml::generate_olb_xml("TEST", "", &[&dummy]);
        assert!(xml.contains(r#"<IsPinNamesVisible><Defn val="0"/></IsPinNamesVisible>"#));
        assert!(xml.contains(
            r#"<Arc><Defn endX="4" endY="10" lineStyle="0" lineWidth="0" startX="12" startY="10" x1="4" x2="12" y1="6" y2="14"/></Arc>"#
        ));
    }

    #[test]
    fn verifies_all_cached_real_lcsc_symbols_when_present() {
        let Ok(appdata) = std::env::var("APPDATA") else {
            return;
        };
        let cache_root = std::path::Path::new(&appdata).join(r"com.boomflow.desktop\lcsc-cache");
        let Ok(entries) = std::fs::read_dir(&cache_root) else {
            return;
        };

        let mut checked = 0usize;
        for entry in entries.flatten() {
            let bundle_path = entry.path().join("bundle.json");
            if !bundle_path.is_file() {
                continue;
            }
            let code = entry.file_name().to_string_lossy().to_string();
            let raw_text = std::fs::read_to_string(&bundle_path).expect("read cached bundle");
            let bundle: RawComponentBundle =
                serde_json::from_str(&raw_text).expect("parse cached bundle");
            let mut ir = parse_standard_component(&code, &bundle)
                .unwrap_or_else(|e| panic!("{code} parse failed: {}", e.message));
            crate::lcsc::fixer::normalize_and_repair(&mut ir);

            for unit in &ir.symbol.units {
                // 1. SymbolBBox anchored at (0, 0) with 100-mil grid dimensions, and all pins strictly on grid
                let [bx1, by1, bx2, by2] = unit.bbox_mil10;
                assert_eq!((bx1, by1), (0, 0), "{code} bbox origin off (0, 0): {:?}", unit.bbox_mil10);
                assert!(bx2 >= 10 && bx2 % 10 == 0, "{code} bbox x2={bx2} off grid");
                assert!(by2 >= 10 && by2 % 10 == 0, "{code} bbox y2={by2} off grid");
                for pin in &unit.pins {
                    assert_eq!(
                        pin.start_x.rem_euclid(10),
                        0,
                        "{code} pin {} start_x={} off grid",
                        pin.number,
                        pin.start_x
                    );
                    assert_eq!(
                        pin.start_y.rem_euclid(10),
                        0,
                        "{code} pin {} start_y={} off grid",
                        pin.number,
                        pin.start_y
                    );
                    assert_eq!(
                        pin.hot_x.rem_euclid(10),
                        0,
                        "{code} pin {} hot_x={} off grid",
                        pin.number,
                        pin.hot_x
                    );
                    assert_eq!(
                        pin.hot_y.rem_euclid(10),
                        0,
                        "{code} pin {} hot_y={} off grid",
                        pin.number,
                        pin.hot_y
                    );
                }

                // 1b. Symbols with visible pin names or >= 5 pins must use OrCAD's default Long (`Line`, 30) pins
                if unit.pins.iter().any(|p| p.name_visible) || unit.pins.len() >= 5 {
                    for pin in &unit.pins {
                        let len = (pin.hot_x - pin.start_x)
                            .abs()
                            .max((pin.hot_y - pin.start_y).abs());
                        assert_eq!(
                            len, 30,
                            "{code} pin {} should use OrCAD default long pin (30), got {len}",
                            pin.number
                        );
                        assert_eq!(olb_xml::pin_is_long(pin), 1, "{code} pin {} IsLong must be 1", pin.number);
                    }
                }

                // 2. Any Rect that encloses the symbol body must have zero detachment gap from side pins
                let rects: Vec<(i32, i32, i32, i32)> = unit
                    .graphics
                    .iter()
                    .filter_map(|g| match g {
                        SymbolGraphic::Rect { x1, y1, x2, y2, .. } => Some((*x1, *y1, *x2, *y2)),
                        _ => None,
                    })
                    .collect();
                if rects.len() == 1 {
                    let (rx1, ry1, rx2, ry2) = rects[0];
                    for pin in &unit.pins {
                        match pin.side.as_str() {
                            "left" => assert_eq!(pin.start_x, rx1, "{code} left pin {} detached from rect", pin.number),
                            "right" => assert_eq!(pin.start_x, rx2, "{code} right pin {} detached from rect", pin.number),
                            "top" => assert_eq!(pin.start_y, ry1, "{code} top pin {} detached from rect", pin.number),
                            "bottom" => assert_eq!(pin.start_y, ry2, "{code} bottom pin {} detached from rect", pin.number),
                            _ => {}
                        }
                    }
                    assert_eq!(
                        unit.bbox_mil10,
                        [0, 0, snap_ceil(rx2, 10).max(10), snap_ceil(ry2, 10).max(10)],
                        "{code} SymbolBBox mismatch with snapped single Rect"
                    );
                }

                // 3. Stacked cloned pins (same hotspot + original_number set) must hide duplicate numbers
                let mut seen_hotspots = std::collections::BTreeMap::<(i32, i32), usize>::new();
                for pin in &unit.pins {
                    if pin.number_visible {
                        *seen_hotspots.entry((pin.hot_x, pin.hot_y)).or_default() += 1;
                    }
                }
                for ((hx, hy), vis_cnt) in seen_hotspots {
                    if vis_cnt > 1 {
                        // Only assert no cloned duplicate-pad pins collide visibly
                        let cloned_vis = unit
                            .pins
                            .iter()
                            .filter(|p| {
                                p.hot_x == hx
                                    && p.hot_y == hy
                                    && p.number_visible
                                    && p.original_number.is_some()
                            })
                            .count();
                        assert_eq!(
                            cloned_vis, 0,
                            "{code} has {cloned_vis} visible cloned pin numbers stacked at ({hx},{hy})"
                        );
                    }
                }
            }
            if code == "C3013946" {
                // C3013946 has repeating spicePinNumber (1..12) in p0[3], while section 4 has true 1..41 PCB pins.
                assert!(
                    !ir.repairs.iter().any(|r| r.rule_code == "PIN_MISMATCH_CHECK"),
                    "C3013946 should have zero pin mismatches after reading section 4 pin numbers: {:?}",
                    ir.repairs
                );
            }
            checked += 1;
        }
        assert!(checked > 0 || !cache_root.is_dir());
    }
}
