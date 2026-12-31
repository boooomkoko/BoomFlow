use std::collections::{BTreeMap, BTreeSet};

use sha2::{Digest, Sha256};

use super::ir::{
    DrillKind, FootprintDimensions, FootprintGraphic, FootprintLayer, HoleIr, LcscComponentIr,
    PadIr, PadLayer, PadShape, RepairItem, SymbolPinIr,
};

/// OrCAD Capture electrical pin type integer for Passive (4).
pub const ORCAD_PIN_TYPE_PASSIVE: i32 = 4;

pub fn normalize_and_repair(ir: &mut LcscComponentIr) {
    sanitize_names(ir, false);
    simplify_and_classify_polygons(ir);
    repair_duplicate_and_empty_pins(ir);
    assign_padstack_names(ir);
    ensure_required_footprint_layers(ir);
    compute_footprint_dimensions(ir);
}

pub fn apply_compat_naming(ir: &mut LcscComponentIr, compat_31: bool) {
    sanitize_names(ir, compat_31);
}

#[derive(Debug, Clone, Copy, Default)]
pub struct AppliedNameOverride {
    pub symbol_overridden: bool,
    pub footprint_overridden: bool,
}

/// Applies optional user-specified symbol / footprint names after default sanitization and
/// 31-char compatibility rules, keeping `.olb` PCB Footprint, Allegro `.dra/.psm`, `devices/*.txt`,
/// and 3D `.step` filenames consistent.
pub fn apply_custom_name_overrides(
    ir: &mut LcscComponentIr,
    symbol_override: Option<&str>,
    footprint_override: Option<&str>,
    compat_31: bool,
) -> AppliedNameOverride {
    let max_len = if compat_31 { 31 } else { 64 };
    let mut applied = AppliedNameOverride::default();

    if let Some(raw_sym) = symbol_override.map(str::trim).filter(|s| !s.is_empty()) {
        let clean_sym = sanitize_cadence_identifier(raw_sym, max_len, &ir.symbol_name);
        if clean_sym != ir.symbol_name {
            let prev = ir.symbol_name.clone();
            ir.symbol_name = clean_sym.clone();
            applied.symbol_overridden = true;
            ir.repairs.push(RepairItem {
                severity: "info".to_string(),
                rule_code: "USER_SYMBOL_RENAMED".to_string(),
                message: format!("用户自定义符号名：{prev} → {clean_sym}"),
            });
        }
    }

    if let Some(raw_fp) = footprint_override.map(str::trim).filter(|s| !s.is_empty()) {
        let clean_fp = sanitize_cadence_identifier(raw_fp, max_len, &ir.footprint_name);
        if clean_fp != ir.footprint_name {
            let prev = ir.footprint_name.clone();
            ir.footprint_name = clean_fp.clone();
            applied.footprint_overridden = true;
            ir.repairs.push(RepairItem {
                severity: "info".to_string(),
                rule_code: "USER_FOOTPRINT_RENAMED".to_string(),
                message: format!("用户自定义封装名：{prev} → {clean_fp}"),
            });
        }
    }

    if let Some(step) = ir.step_model.as_mut() {
        if applied.footprint_overridden {
            let step_base = sanitize_cadence_identifier(&ir.footprint_name, 48, &ir.lcsc_code);
            step.file_name = format!("{step_base}.step");
        } else if applied.symbol_overridden {
            let step_base = sanitize_cadence_identifier(&ir.symbol_name, 48, &ir.lcsc_code);
            step.file_name = format!("{step_base}.step");
        }
    }

    applied
}

pub fn apply_symbol_pin_options(
    ir: &mut LcscComponentIr,
    force_passive_pins: bool,
    deduplicate_pin_names: bool,
) {
    if force_passive_pins {
        force_symbol_pins_passive(ir);
    }
    if deduplicate_pin_names {
        deduplicate_symbol_pin_names(ir);
    }
}

fn force_symbol_pins_passive(ir: &mut LcscComponentIr) {
    let mut converted = 0usize;
    for unit in &mut ir.symbol.units {
        for pin in &mut unit.pins {
            if pin.electrical_type != ORCAD_PIN_TYPE_PASSIVE {
                pin.electrical_type = ORCAD_PIN_TYPE_PASSIVE;
                converted += 1;
            }
        }
    }
    if converted > 0 {
        ir.repairs.push(RepairItem {
            severity: "info".to_string(),
            rule_code: "SYMBOL_PINS_FORCED_PASSIVE".to_string(),
            message: format!("已将 {converted} 个原理图引脚电气属性统一设为 Passive"),
        });
    }
}

fn normalized_pin_base_name(pin: &SymbolPinIr) -> String {
    let trimmed = pin.name.trim();
    if !trimmed.is_empty() {
        return trimmed.to_string();
    }
    let num = pin.number.trim();
    if !num.is_empty() {
        return num.to_string();
    }
    "PIN".to_string()
}

fn deduplicate_symbol_pin_names(ir: &mut LcscComponentIr) {
    let mut counts: BTreeMap<String, usize> = BTreeMap::new();
    for unit in &ir.symbol.units {
        for pin in &unit.pins {
            let base = normalized_pin_base_name(pin);
            *counts.entry(base.to_uppercase()).or_default() += 1;
        }
    }

    if !counts.values().any(|&cnt| cnt > 1) {
        return;
    }

    // Reserve all already-unique names (case-insensitive) so renamed duplicates
    // never collide with another pin whose original name matches `<base>_<number>`.
    let mut used_upper: BTreeSet<String> = BTreeSet::new();
    for unit in &ir.symbol.units {
        for pin in &unit.pins {
            let base = normalized_pin_base_name(pin);
            let key = base.to_uppercase();
            if counts.get(&key).copied().unwrap_or(0) <= 1 {
                used_upper.insert(key);
            }
        }
    }

    let mut renamed_pins = 0usize;
    let mut dup_groups: BTreeSet<String> = BTreeSet::new();
    for unit in &mut ir.symbol.units {
        for pin in &mut unit.pins {
            let base = normalized_pin_base_name(pin);
            let key = base.to_uppercase();
            if counts.get(&key).copied().unwrap_or(0) <= 1 {
                continue;
            }
            dup_groups.insert(key);

            let num_tag = pin.number.trim();
            let primary_cand = if num_tag.is_empty() {
                format!("{base}_1")
            } else {
                format!("{base}_{num_tag}")
            };
            let final_name = if used_upper.insert(primary_cand.to_uppercase()) {
                primary_cand
            } else {
                let mut seq = 2usize;
                loop {
                    let cand = format!("{primary_cand}_{seq}");
                    if used_upper.insert(cand.to_uppercase()) {
                        break cand;
                    }
                    seq += 1;
                }
            };
            if pin.name != final_name {
                pin.name = final_name;
                renamed_pins += 1;
            }
        }
    }

    if renamed_pins > 0 {
        ir.repairs.push(RepairItem {
            severity: "info".to_string(),
            rule_code: "SYMBOL_PIN_NAMES_DEDUPED".to_string(),
            message: format!(
                "已为 {} 组共 {renamed_pins} 个重名原理图引脚自动追加 _引脚号 后缀",
                dup_groups.len()
            ),
        });
    }
}

pub fn sanitize_cadence_identifier(raw: &str, max_len: usize, fallback: &str) -> String {
    let mut out = String::new();
    let mut prev_underscore = false;

    for ch in raw.trim().chars() {
        if ch.is_ascii_alphanumeric() || ch == '-' || ch == '_' {
            if ch == '_' {
                if !prev_underscore && !out.is_empty() {
                    out.push('_');
                    prev_underscore = true;
                }
            } else {
                out.push(ch);
                prev_underscore = false;
            }
        } else if !prev_underscore && !out.is_empty() {
            out.push('_');
            prev_underscore = true;
        }
    }

    let trimmed = out.trim_matches(['_', '-']).to_string();
    let mut safe = if trimmed.is_empty() {
        fallback.to_string()
    } else {
        trimmed
    };

    // Cadence identifiers should not start with punctuation; leading digit is allowed in 17.2+
    if safe.len() > max_len && max_len >= 8 {
        let hash = short_hash(&safe, 6);
        let prefix_len = max_len.saturating_sub(7);
        safe = format!("{}_{}", &safe[..prefix_len], hash);
    }

    safe
}

fn sanitize_names(ir: &mut LcscComponentIr, compat_31: bool) {
    let fp_max = if compat_31 { 31 } else { 64 };
    let sym_max = if compat_31 { 31 } else { 64 };

    let raw_sym = if ir.mpn.trim().is_empty() {
        ir.lcsc_code.as_str()
    } else {
        ir.mpn.as_str()
    };
    let raw_fp = if ir.package_raw.trim().is_empty() {
        ir.mpn.as_str()
    } else {
        ir.package_raw.as_str()
    };

    let clean_sym = sanitize_cadence_identifier(raw_sym, sym_max, &ir.lcsc_code);
    let clean_fp = sanitize_cadence_identifier(raw_fp, fp_max, &format!("FP_{}", ir.lcsc_code));

    if clean_fp != ir.package_raw && !ir.package_raw.is_empty() {
        let already = ir.repairs.iter().any(|r| r.rule_code == "NAME_SANITIZED");
        if !already {
            ir.repairs.push(RepairItem {
                severity: "info".to_string(),
                rule_code: "NAME_SANITIZED".to_string(),
                message: format!("封装名已规范化：{} → {}", ir.package_raw, clean_fp),
            });
        }
    }

    ir.symbol_name = clean_sym;
    ir.footprint_name = clean_fp;

    if let Some(step) = ir.step_model.as_mut() {
        let step_base = sanitize_cadence_identifier(&ir.symbol_name, 48, &ir.lcsc_code);
        step.file_name = format!("{step_base}.step");
    }
}

fn simplify_and_classify_polygons(ir: &mut LcscComponentIr) {
    let mut converted_to_rect = 0usize;
    let mut irregular_count = 0usize;

    for pad in &mut ir.footprint.pads {
        let PadShape::Polygon { points } = &pad.shape else {
            continue;
        };
        let cleaned = dedupe_polygon_points(points, 0.005);
        if cleaned.len() < 3 {
            pad.shape = PadShape::Rect;
            converted_to_rect += 1;
            continue;
        }

        // Check whether this polygon is actually a simple axis-aligned rectangle
        if let Some((w, h, cx_off, cy_off)) = try_axis_aligned_rect(&cleaned, 0.025) {
            pad.x_mm += cx_off;
            pad.y_mm += cy_off;
            pad.width_mm = w;
            pad.height_mm = h;
            pad.shape = PadShape::Rect;
            converted_to_rect += 1;
        } else {
            // Genuine irregular/chamfered/L-shaped polygon -> enforce CCW winding for Allegro .ssm
            let ccw_pts = ensure_ccw(cleaned);
            let (min_x, min_y, max_x, max_y) = polygon_bounds(&ccw_pts);
            pad.width_mm = (max_x - min_x).max(0.1);
            pad.height_mm = (max_y - min_y).max(0.1);
            pad.shape = PadShape::Polygon { points: ccw_pts };
            irregular_count += 1;
        }
    }

    if converted_to_rect > 0 {
        ir.repairs.push(RepairItem {
            severity: "info".to_string(),
            rule_code: "POLYGON_SIMPLIFIED_RECT".to_string(),
            message: format!(
                "已将 {converted_to_rect} 个冗余多边形矩形焊盘优化为标准矩形焊盘"
            ),
        });
    }
    if irregular_count > 0 {
        ir.repairs.push(RepairItem {
            severity: "info".to_string(),
            rule_code: "IRREGULAR_PAD_SSM".to_string(),
            message: format!(
                "检测到 {irregular_count} 个异形多边形焊盘，将自动编译 Allegro Shape Symbol (.ssm)"
            ),
        });
    }
}

fn dedupe_polygon_points(pts: &[[f64; 2]], eps: f64) -> Vec<[f64; 2]> {
    let mut out: Vec<[f64; 2]> = Vec::new();
    for &p in pts {
        if let Some(&last) = out.last() {
            if (p[0] - last[0]).hypot(p[1] - last[1]) < eps {
                continue;
            }
        }
        out.push(p);
    }
    if out.len() > 2 {
        if let (Some(&first), Some(&last)) = (out.first(), out.last()) {
            if (first[0] - last[0]).hypot(first[1] - last[1]) < eps {
                out.pop();
            }
        }
    }
    // Remove scale-invariant collinear redundant midpoints (|sin(theta)| <= 1e-4)
    if out.len() >= 4 {
        let mut simplified = Vec::new();
        let n = out.len();
        for i in 0..n {
            let prev = out[(i + n - 1) % n];
            let curr = out[i];
            let next = out[(i + 1) % n];
            let dx1 = curr[0] - prev[0];
            let dy1 = curr[1] - prev[1];
            let dx2 = next[0] - curr[0];
            let dy2 = next[1] - curr[1];
            let cross = dx1 * dy2 - dy1 * dx2;
            let len_prod = dx1.hypot(dy1) * dx2.hypot(dy2);
            if len_prod > 1e-10 && cross.abs() > 1e-4 * len_prod {
                simplified.push(curr);
            }
        }
        if simplified.len() >= 3 {
            return simplified;
        }
    }
    out
}

fn try_axis_aligned_rect(pts: &[[f64; 2]], tol: f64) -> Option<(f64, f64, f64, f64)> {
    if pts.len() != 4 {
        return None;
    }
    let (min_x, min_y, max_x, max_y) = polygon_bounds(pts);
    let w = max_x - min_x;
    let h = max_y - min_y;
    if w < 0.02 || h < 0.02 {
        return None;
    }
    for &[x, y] in pts {
        let on_x = (x - min_x).abs() <= tol || (x - max_x).abs() <= tol;
        let on_y = (y - min_y).abs() <= tol || (y - max_y).abs() <= tol;
        if !on_x || !on_y {
            return None;
        }
    }
    Some((w, h, (min_x + max_x) / 2.0, (min_y + max_y) / 2.0))
}

fn polygon_bounds(pts: &[[f64; 2]]) -> (f64, f64, f64, f64) {
    let mut min_x = f64::MAX;
    let mut min_y = f64::MAX;
    let mut max_x = f64::MIN;
    let mut max_y = f64::MIN;
    for &[x, y] in pts {
        min_x = min_x.min(x);
        min_y = min_y.min(y);
        max_x = max_x.max(x);
        max_y = max_y.max(y);
    }
    (min_x, min_y, max_x, max_y)
}

pub fn polygon_signed_area(pts: &[[f64; 2]]) -> f64 {
    if pts.len() < 3 {
        return 0.0;
    }
    let mut area2 = 0.0;
    let n = pts.len();
    for i in 0..n {
        let [x1, y1] = pts[i];
        let [x2, y2] = pts[(i + 1) % n];
        area2 += x1 * y2 - x2 * y1;
    }
    area2 * 0.5
}

pub fn ensure_ccw(mut pts: Vec<[f64; 2]>) -> Vec<[f64; 2]> {
    if polygon_signed_area(&pts) < 0.0 {
        pts.reverse();
    }
    pts
}

/// Computes a non-self-intersecting outward-expanded simple CCW polygon by `delta_mm`
/// (used to build true soldermask `.ssm` shape symbols for irregular polygon pads in Allegro).
/// If tight concave gaps would cause the offset edges to self-intersect, safely halves `delta_mm`
/// until a valid simple polygon is produced.
pub fn offset_polygon_outward(pts: &[[f64; 2]], delta_mm: f64) -> Vec<[f64; 2]> {
    if pts.len() < 3 || delta_mm.abs() < 1e-4 {
        return pts.to_vec();
    }
    let ccw = ensure_ccw(pts.to_vec());
    let orig_area = polygon_signed_area(&ccw);
    let mut step = delta_mm;
    for _ in 0..5 {
        let candidate = offset_polygon_miter_raw(&ccw, step);
        if candidate.len() >= 3
            && !polygon_has_self_intersection(&candidate)
            && (step < 0.0 || polygon_signed_area(&candidate) > orig_area)
        {
            return candidate;
        }
        step *= 0.5;
        if step.abs() < 0.005 {
            break;
        }
    }
    ccw
}

fn offset_polygon_miter_raw(ccw: &[[f64; 2]], delta_mm: f64) -> Vec<[f64; 2]> {
    let n = ccw.len();
    let mut normals: Vec<[f64; 2]> = Vec::with_capacity(n);
    let mut dirs: Vec<[f64; 2]> = Vec::with_capacity(n);

    for i in 0..n {
        let a = ccw[i];
        let b = ccw[(i + 1) % n];
        let dx = b[0] - a[0];
        let dy = b[1] - a[1];
        let len = dx.hypot(dy);
        if len < 1e-8 {
            dirs.push([1.0, 0.0]);
            normals.push([0.0, -1.0]);
        } else {
            let ux = dx / len;
            let uy = dy / len;
            dirs.push([ux, uy]);
            // Outward normal for CCW edge (ux, uy) is (uy, -ux)
            normals.push([uy, -ux]);
        }
    }

    let mut out = Vec::with_capacity(n);
    let max_miter = delta_mm.abs() * 2.5;
    for i in 0..n {
        let prev = (i + n - 1) % n;
        let p = ccw[i];
        let n1 = normals[prev];
        let n2 = normals[i];
        let d1 = dirs[prev];
        let d2 = dirs[i];

        // Intersect shifted lines: (p + n1*delta + t*d1) = (p + n2*delta + u*d2)
        let cross = d1[0] * d2[1] - d1[1] * d2[0];
        if cross.abs() > 1e-4 {
            let rx = (n2[0] - n1[0]) * delta_mm;
            let ry = (n2[1] - n1[1]) * delta_mm;
            let t = (rx * d2[1] - ry * d2[0]) / cross;
            let ox = n1[0] * delta_mm + t * d1[0];
            let oy = n1[1] * delta_mm + t * d1[1];
            let mlen = ox.hypot(oy);
            if mlen <= max_miter {
                out.push([p[0] + ox, p[1] + oy]);
                continue;
            }
        }
        // Fallback for near-collinear / sharp corners: average outward normal
        let ax = n1[0] + n2[0];
        let ay = n1[1] + n2[1];
        let alen = ax.hypot(ay);
        if alen > 1e-6 {
            out.push([p[0] + (ax / alen) * delta_mm, p[1] + (ay / alen) * delta_mm]);
        } else {
            out.push([p[0] + n2[0] * delta_mm, p[1] + n2[1] * delta_mm]);
        }
    }
    out
}

fn segments_properly_intersect(a: [f64; 2], b: [f64; 2], c: [f64; 2], d: [f64; 2]) -> bool {
    let orient = |p: [f64; 2], q: [f64; 2], r: [f64; 2]| -> f64 {
        (q[0] - p[0]) * (r[1] - p[1]) - (q[1] - p[1]) * (r[0] - p[0])
    };
    let max_x1 = a[0].max(b[0]);
    let min_x1 = a[0].min(b[0]);
    let max_y1 = a[1].max(b[1]);
    let min_y1 = a[1].min(b[1]);
    let max_x2 = c[0].max(d[0]);
    let min_x2 = c[0].min(d[0]);
    let max_y2 = c[1].max(d[1]);
    let min_y2 = c[1].min(d[1]);
    if max_x1 < min_x2 - 1e-7
        || max_x2 < min_x1 - 1e-7
        || max_y1 < min_y2 - 1e-7
        || max_y2 < min_y1 - 1e-7
    {
        return false;
    }
    let o1 = orient(a, b, c);
    let o2 = orient(a, b, d);
    let o3 = orient(c, d, a);
    let o4 = orient(c, d, b);
    let eps = 1e-9;
    ((o1 > eps && o2 < -eps) || (o1 < -eps && o2 > eps))
        && ((o3 > eps && o4 < -eps) || (o3 < -eps && o4 > eps))
}

pub fn polygon_has_self_intersection(pts: &[[f64; 2]]) -> bool {
    let n = pts.len();
    if n < 4 {
        return false;
    }
    for i in 0..n {
        let a = pts[i];
        let b = pts[(i + 1) % n];
        for j in (i + 2)..n {
            if i == 0 && j == n - 1 {
                continue;
            }
            let c = pts[j];
            let d = pts[(j + 1) % n];
            if segments_properly_intersect(a, b, c, d) {
                return true;
            }
        }
    }
    false
}

/// Returns true iff `pts` is a simple, non-degenerate convex CCW polygon.
pub fn is_convex_ccw(pts: &[[f64; 2]]) -> bool {
    let n = pts.len();
    if n < 3 || polygon_signed_area(pts) <= 1e-6 {
        return false;
    }
    for i in 0..n {
        let prev = pts[(i + n - 1) % n];
        let curr = pts[i];
        let next = pts[(i + 1) % n];
        let dx1 = curr[0] - prev[0];
        let dy1 = curr[1] - prev[1];
        let dx2 = next[0] - curr[0];
        let dy2 = next[1] - curr[1];
        let len_prod = dx1.hypot(dy1) * dx2.hypot(dy2);
        let cross = dx1 * dy2 - dy1 * dx2;
        if len_prod > 1e-10 && cross < -1e-5 * len_prod {
            return false;
        }
    }
    true
}

/// Clips a simple polygon against the half-plane `(p - origin) · inward_normal >= 0`.
fn clip_polygon_halfplane(
    poly: &[[f64; 2]],
    origin: [f64; 2],
    inward_normal: [f64; 2],
) -> Vec<[f64; 2]> {
    if poly.is_empty() {
        return Vec::new();
    }
    let dist = |p: [f64; 2]| -> f64 {
        (p[0] - origin[0]) * inward_normal[0] + (p[1] - origin[1]) * inward_normal[1]
    };
    let mut out: Vec<[f64; 2]> = Vec::with_capacity(poly.len() + 2);
    let n = poly.len();
    for i in 0..n {
        let s = poly[i];
        let e = poly[(i + 1) % n];
        let ds = dist(s);
        let de = dist(e);
        let s_in = ds >= -1e-9;
        let e_in = de >= -1e-9;
        match (s_in, e_in) {
            (true, true) => out.push(e),
            (true, false) => {
                let denom = ds - de;
                if denom.abs() > 1e-12 {
                    let t = (ds / denom).clamp(0.0, 1.0);
                    out.push([s[0] + t * (e[0] - s[0]), s[1] + t * (e[1] - s[1])]);
                }
            }
            (false, true) => {
                let denom = ds - de;
                if denom.abs() > 1e-12 {
                    let t = (ds / denom).clamp(0.0, 1.0);
                    out.push([s[0] + t * (e[0] - s[0]), s[1] + t * (e[1] - s[1])]);
                }
                out.push(e);
            }
            (false, false) => {}
        }
    }
    dedupe_polygon_points(&out, 1e-4)
}

/// Computes the exact inward-inset polygon of a convex CCW polygon by clipping against every
/// inward-shifted edge half-plane. Short edges that collapse under `margin` disappear cleanly
/// with zero self-intersection.
pub fn convex_polygon_inset(ccw: &[[f64; 2]], margin: f64) -> Option<Vec<[f64; 2]>> {
    if !is_convex_ccw(ccw) || margin < 0.0 {
        return None;
    }
    if margin < 1e-6 {
        return Some(ccw.to_vec());
    }
    let mut clipped = ccw.to_vec();
    let n = ccw.len();
    for i in 0..n {
        let a = ccw[i];
        let b = ccw[(i + 1) % n];
        let dx = b[0] - a[0];
        let dy = b[1] - a[1];
        let len = dx.hypot(dy);
        if len < 1e-8 {
            continue;
        }
        // Inward unit normal for CCW edge (ux, uy) is (-uy, ux)
        let nx = -dy / len;
        let ny = dx / len;
        let origin = [a[0] + nx * margin, a[1] + ny * margin];
        clipped = clip_polygon_halfplane(&clipped, origin, [nx, ny]);
        if clipped.len() < 3 {
            return None;
        }
    }
    if polygon_signed_area(&clipped) > 1e-4 {
        Some(clipped)
    } else {
        None
    }
}

fn pad_convex_local_polygon(pad: &PadIr) -> Option<Vec<[f64; 2]>> {
    let w = pad.width_mm;
    let h = pad.height_mm;
    if w < 0.05 || h < 0.05 {
        return None;
    }
    match &pad.shape {
        PadShape::Rect => Some(vec![
            [-w / 2.0, -h / 2.0],
            [w / 2.0, -h / 2.0],
            [w / 2.0, h / 2.0],
            [-w / 2.0, h / 2.0],
        ]),
        PadShape::Circle => {
            let r = 0.5 * w.min(h);
            let segs = 32usize;
            let pts = (0..segs)
                .map(|i| {
                    let a = 2.0 * std::f64::consts::PI * (i as f64) / (segs as f64);
                    [r * a.cos(), r * a.sin()]
                })
                .collect();
            Some(pts)
        }
        PadShape::Oblong => {
            let half_segs = 16usize;
            let mut pts = Vec::with_capacity(half_segs * 2 + 2);
            if w >= h {
                let r = h / 2.0;
                let s = (w - h) / 2.0;
                for i in 0..=half_segs {
                    let a = -std::f64::consts::FRAC_PI_2
                        + std::f64::consts::PI * (i as f64) / (half_segs as f64);
                    pts.push([s + r * a.cos(), r * a.sin()]);
                }
                for i in 0..=half_segs {
                    let a = std::f64::consts::FRAC_PI_2
                        + std::f64::consts::PI * (i as f64) / (half_segs as f64);
                    pts.push([-s + r * a.cos(), r * a.sin()]);
                }
            } else {
                let r = w / 2.0;
                let s = (h - w) / 2.0;
                for i in 0..=half_segs {
                    let a = std::f64::consts::PI * (i as f64) / (half_segs as f64);
                    pts.push([r * a.cos(), s + r * a.sin()]);
                }
                for i in 0..=half_segs {
                    let a = std::f64::consts::PI
                        + std::f64::consts::PI * (i as f64) / (half_segs as f64);
                    pts.push([r * a.cos(), -s + r * a.sin()]);
                }
            }
            Some(dedupe_polygon_points(&pts, 1e-4))
        }
        PadShape::Polygon { points } => {
            let ccw = ensure_ccw(points.clone());
            if is_convex_ccw(&ccw) {
                Some(ccw)
            } else {
                None
            }
        }
    }
}

/// Computes IPC-7525 segmented stencil paste windows in world coordinates for ANY convex SMD
/// thermal pad (`Rect`, `Circle`, `Oblong`, or convex `Polygon` such as chamfered QFN EPs).
///
/// Every returned polygon is mathematically guaranteed to be simple, CCW, and strictly inset
/// inside the copper pad boundary (zero overhang on chamfers or curves).
/// Returns an empty `Vec` for non-convex/concave polygons (e.g. TOLL-8 comb pads, L/U/T shapes)
/// or pads that are too small/narrow, signaling callers to keep exact 1:1 copper PASTEMASK.
pub fn compute_convex_thermal_paste_windows(pad: &PadIr) -> Vec<Vec<[f64; 2]>> {
    if pad.drill.is_some() || pad.width_mm < 2.8 || pad.height_mm < 2.8 {
        return Vec::new();
    }
    let Some(local_poly) = pad_convex_local_polygon(pad) else {
        return Vec::new();
    };
    let pad_area = polygon_signed_area(&local_poly).abs();
    if pad_area < 9.0 {
        return Vec::new();
    }

    let margin = 0.20;
    let gap = 0.35;
    let Some(inset) = convex_polygon_inset(&local_poly, margin) else {
        return Vec::new();
    };
    let (min_x, min_y, max_x, max_y) = polygon_bounds(&inset);
    let w_in = max_x - min_x;
    let h_in = max_y - min_y;
    if w_in < 1.2 || h_in < 1.2 {
        return Vec::new();
    }

    let mut cols = (pad.width_mm / 1.8).round().clamp(2.0, 5.0) as usize;
    let mut rows = (pad.height_mm / 1.8).round().clamp(2.0, 5.0) as usize;
    while cols > 1 && (w_in - ((cols - 1) as f64) * gap) / (cols as f64) < 0.45 {
        cols -= 1;
    }
    while rows > 1 && (h_in - ((rows - 1) as f64) * gap) / (rows as f64) < 0.45 {
        rows -= 1;
    }
    if cols * rows < 2 {
        return Vec::new();
    }

    let usable_w = w_in - ((cols.saturating_sub(1)) as f64) * gap;
    let usable_h = h_in - ((rows.saturating_sub(1)) as f64) * gap;
    if usable_w <= 0.4 || usable_h <= 0.4 {
        return Vec::new();
    }
    let cell_w = usable_w / cols as f64;
    let cell_h = usable_h / rows as f64;

    let (sin_r, cos_r) = pad.rotation_deg.to_radians().sin_cos();
    let to_world = |lx: f64, ly: f64| -> [f64; 2] {
        [
            pad.x_mm + lx * cos_r - ly * sin_r,
            pad.y_mm + lx * sin_r + ly * cos_r,
        ]
    };

    let mut windows: Vec<Vec<[f64; 2]>> = Vec::with_capacity(cols * rows);
    let mut total_window_area = 0.0;
    for r in 0..rows {
        let ly1 = min_y + (r as f64) * (cell_h + gap);
        let ly2 = ly1 + cell_h;
        for c in 0..cols {
            let lx1 = min_x + (c as f64) * (cell_w + gap);
            let lx2 = lx1 + cell_w;

            // Clip the convex inset polygon against the cell rectangle [lx1, lx2] x [ly1, ly2]
            let mut cell = clip_polygon_halfplane(&inset, [lx1, 0.0], [1.0, 0.0]);
            cell = clip_polygon_halfplane(&cell, [lx2, 0.0], [-1.0, 0.0]);
            cell = clip_polygon_halfplane(&cell, [0.0, ly1], [0.0, 1.0]);
            cell = clip_polygon_halfplane(&cell, [0.0, ly2], [0.0, -1.0]);
            if cell.len() < 3 {
                continue;
            }
            let area = polygon_signed_area(&cell).abs();
            let (cx1, cy1, cx2, cy2) = polygon_bounds(&cell);
            // Reject tiny non-manufacturable slivers on rounded/chamfered corners
            if area < 0.16 || (cx2 - cx1) < 0.35 || (cy2 - cy1) < 0.35 {
                continue;
            }
            total_window_area += area;
            let world_pts = ensure_ccw(cell)
                .into_iter()
                .map(|[lx, ly]| to_world(lx, ly))
                .collect();
            windows.push(world_pts);
        }
    }

    if windows.len() < 2 || total_window_area < pad_area * 0.35 {
        return Vec::new();
    }
    windows
}

fn repair_duplicate_and_empty_pins(ir: &mut LcscComponentIr) {
    // 1. Convert empty-numbered non-plated THT pads into NPTH mechanical holes
    let mut extra_holes: Vec<HoleIr> = Vec::new();
    let mut kept_pads: Vec<PadIr> = Vec::with_capacity(ir.footprint.pads.len());
    let mut empty_mh_idx = 0usize;

    for mut pad in std::mem::take(&mut ir.footprint.pads) {
        if pad.number.trim().is_empty() {
            if let Some(drill) = &pad.drill {
                if !drill.plated && matches!(drill.kind, DrillKind::Circle) {
                    extra_holes.push(HoleIr {
                        x_mm: pad.x_mm,
                        y_mm: pad.y_mm,
                        diameter_mm: drill.diameter_mm,
                        padstack_name: String::new(),
                    });
                    continue;
                }
            }
            empty_mh_idx += 1;
            pad.original_number = Some(String::new());
            pad.number = format!("MH{empty_mh_idx}");
        }
        kept_pads.push(pad);
    }
    ir.footprint.pads = kept_pads;
    ir.footprint.holes.extend(extra_holes);

    if empty_mh_idx > 0 {
        ir.repairs.push(RepairItem {
            severity: "warning".to_string(),
            rule_code: "EMPTY_PIN_NUMBER_ASSIGNED".to_string(),
            message: format!("发现 {empty_mh_idx} 个空编号镀铜焊盘，已自动分配 MH1..MH{empty_mh_idx}"),
        });
    }

    // 2. Clean illegal whitespace in pin numbers
    for pad in &mut ir.footprint.pads {
        let cleaned = pad.number.trim().replace(' ', "_");
        if cleaned != pad.number {
            pad.original_number = Some(pad.number.clone());
            pad.number = cleaned;
        }
    }
    for unit in &mut ir.symbol.units {
        for pin in &mut unit.pins {
            let cleaned = pin.number.trim().replace(' ', "_");
            if cleaned != pin.number {
                pin.original_number = Some(pin.number.clone());
                pin.number = cleaned;
            }
        }
    }

    // 3. Detect and repair duplicate pad numbers on footprint
    let mut fp_counts: BTreeMap<String, usize> = BTreeMap::new();
    for pad in &ir.footprint.pads {
        *fp_counts.entry(pad.number.clone()).or_default() += 1;
    }

    let dup_keys: Vec<String> = fp_counts
        .iter()
        .filter(|(_, &cnt)| cnt > 1)
        .map(|(k, _)| k.clone())
        .collect();

    if !dup_keys.is_empty() {
        let mut all_existing: BTreeSet<String> = ir
            .footprint
            .pads
            .iter()
            .map(|p| p.number.clone())
            .collect();
        let mut dup_seen: BTreeMap<String, usize> = BTreeMap::new();
        let mut renames: BTreeMap<String, Vec<String>> = BTreeMap::new();

        for pad in &mut ir.footprint.pads {
            if fp_counts.get(&pad.number).copied().unwrap_or(0) > 1 {
                let orig = pad.number.clone();
                let seq = dup_seen.entry(orig.clone()).or_default();
                *seq += 1;
                let new_num = if *seq == 1 {
                    orig.clone()
                } else {
                    let mut suffix = *seq;
                    loop {
                        let cand = format!("{orig}_{suffix}");
                        if !all_existing.contains(&cand) {
                            all_existing.insert(cand.clone());
                            break cand;
                        }
                        suffix += 1;
                    }
                };
                if new_num != orig {
                    pad.original_number = Some(orig.clone());
                    pad.number = new_num.clone();
                }
                renames.entry(orig).or_default().push(new_num);
            }
        }

        // Sync symbol pins: if symbol has duplicate pin numbers matching renamed pads, update them in order;
        // if symbol only has 1 pin for N duplicate pads, clone stacked pins on the same location so Capture→Allegro netlist matches!
        for (orig, new_nums) in &renames {
            let mut matching_sym_indices: Vec<(usize, usize)> = Vec::new();
            for (u_idx, unit) in ir.symbol.units.iter().enumerate() {
                for (p_idx, pin) in unit.pins.iter().enumerate() {
                    if pin.number == *orig {
                        matching_sym_indices.push((u_idx, p_idx));
                    }
                }
            }

            if matching_sym_indices.len() == new_nums.len() {
                for ((u_idx, p_idx), new_num) in matching_sym_indices.iter().zip(new_nums.iter()) {
                    let pin = &mut ir.symbol.units[*u_idx].pins[*p_idx];
                    if pin.number != *new_num {
                        pin.original_number = Some(pin.number.clone());
                        pin.number = new_num.clone();
                    }
                }
            } else if let Some(&(u_idx, p_idx)) = matching_sym_indices.first() {
                let template = ir.symbol.units[u_idx].pins[p_idx].clone();
                for extra_num in new_nums.iter().skip(1) {
                    let mut cloned = template.clone();
                    cloned.original_number = Some(orig.clone());
                    cloned.number = extra_num.clone();
                    // Hide pin number on stacked clones so only the primary pin's number renders
                    // cleanly (no garbled overlapping "41_2..41_9" text) while keeping all pads
                    // electrically tied at the exact same connection hotspot.
                    cloned.number_visible = false;
                    ir.symbol.units[u_idx].pins.push(cloned);
                }
            }
        }

        ir.repairs.push(RepairItem {
            severity: "warning".to_string(),
            rule_code: "DUPLICATE_PIN_REPAIRED".to_string(),
            message: format!(
                "已自动修复 {} 组重复引脚编号 ({}) 并同步至原理图与封装，避免导网表报错",
                dup_keys.len(),
                dup_keys.join(", ")
            ),
        });
    }

    // 4. Warn if electrical symbol pins and footprint pins still mismatch
    let sym_pins: BTreeSet<String> = ir
        .symbol
        .units
        .iter()
        .flat_map(|u| u.pins.iter().map(|p| p.number.clone()))
        .collect();
    let fp_pins: BTreeSet<String> = ir
        .footprint
        .pads
        .iter()
        .map(|p| p.number.clone())
        .collect();
    let missing_on_fp: Vec<String> = sym_pins.difference(&fp_pins).cloned().collect();
    let extra_on_fp: Vec<String> = fp_pins.difference(&sym_pins).cloned().collect();

    if !missing_on_fp.is_empty() || !extra_on_fp.is_empty() {
        let mut parts = Vec::new();
        if !missing_on_fp.is_empty() {
            parts.push(format!("原理图多出: {}", missing_on_fp.join(",")));
        }
        if !extra_on_fp.is_empty() {
            parts.push(format!("封装多出: {}", extra_on_fp.join(",")));
        }
        ir.repairs.push(RepairItem {
            severity: "warning".to_string(),
            rule_code: "PIN_MISMATCH_CHECK".to_string(),
            message: format!("原理图与封装引脚编号存在差异（{}），请核对", parts.join("；")),
        });
    }
}

fn assign_padstack_names(ir: &mut LcscComponentIr) {
    let mut slot_count = 0usize;
    let mut thermal_count = 0usize;

    for pad in &mut ir.footprint.pads {
        let w = (pad.width_mm * 100.0).round() as i32;
        let h = (pad.height_mm * 100.0).round() as i32;

        // Single source of truth: a pad qualifies for IPC-7525 segmented paste windowing iff
        // `compute_convex_thermal_paste_windows` produces valid, strictly-contained windows
        // (covers Rect, Circle, Oblong, and convex Polygons such as chamfered QFN EPs;
        // concave polygons like TOLL-8 comb pads cleanly keep exact 1:1 copper PASTEMASK).
        let is_thermal = !compute_convex_thermal_paste_windows(pad).is_empty();
        pad.is_thermal_pad = is_thermal;
        if is_thermal {
            thermal_count += 1;
        }

        if let PadShape::Polygon { points } = &pad.shape {
            let sig = points
                .iter()
                .map(|[x, y]| format!("{:.2},{:.2}", x, y))
                .collect::<Vec<_>>()
                .join(";");
            let hash = short_hash(&sig, 8);
            let ssm_name = format!("ssm_{hash}");
            pad.shape_symbol_name = Some(ssm_name.clone());
            pad.sm_shape_symbol_name = Some(format!("{ssm_name}_sm"));
            pad.pm_shape_symbol_name = None;
            let layer_prefix = match pad.layer {
                PadLayer::Bottom => "smdb",
                _ => "smd",
            };
            let ep_tag = if is_thermal { "_ep" } else { "" };
            pad.padstack_name = if pad.drill.is_some() {
                format!("pth_s_{hash}")
            } else {
                format!("{layer_prefix}_s_{hash}{ep_tag}")
            };
            continue;
        }

        if let Some(drill) = &pad.drill {
            let d = (drill.diameter_mm * 100.0).round() as i32;
            match drill.kind {
                DrillKind::OvalSlot | DrillKind::RectSlot => {
                    slot_count += 1;
                    let sl = (drill.slot_length_mm * 100.0).round() as i32;
                    let prefix = if drill.plated { "pth" } else { "npth" };
                    let shape_code = match pad.shape {
                        PadShape::Rect => "r",
                        PadShape::Circle => "c",
                        _ => "o",
                    };
                    let srot = ((drill.slot_rotation_deg.round() as i32 % 180) + 180) % 180;
                    let rot_tag = if srot == 0 {
                        String::new()
                    } else {
                        format!("_a{srot}")
                    };
                    pad.padstack_name =
                        format!("{prefix}_{shape_code}{w}x{h}_s{d}x{sl}{rot_tag}");
                }
                DrillKind::Circle => {
                    let prefix = if drill.plated { "pth" } else { "npth" };
                    pad.padstack_name = match pad.shape {
                        PadShape::Circle => format!("{prefix}_c{w}_d{d}"),
                        PadShape::Rect => format!("{prefix}_r{w}x{h}_d{d}"),
                        _ => format!("{prefix}_o{w}x{h}_d{d}"),
                    };
                }
            }
        } else {
            let layer_prefix = match pad.layer {
                PadLayer::Bottom => "smdb",
                _ => "smd",
            };
            let ep_tag = if is_thermal { "_ep" } else { "" };
            pad.padstack_name = match pad.shape {
                PadShape::Circle => format!("{layer_prefix}_c{w}{ep_tag}"),
                PadShape::Oblong => format!("{layer_prefix}_o{w}x{h}{ep_tag}"),
                _ => format!("{layer_prefix}_r{w}x{h}{ep_tag}"),
            };
        }
    }

    for hole in &mut ir.footprint.holes {
        let d = (hole.diameter_mm * 100.0).round() as i32;
        hole.padstack_name = format!("npth_d{d}");
    }

    if slot_count > 0 {
        ir.repairs.push(RepairItem {
            severity: "info".to_string(),
            rule_code: "TRUE_SLOT_HOLE".to_string(),
            message: format!("检测到 {slot_count} 个槽孔焊盘，已映射为 Allegro 真槽孔 (OVAL_SLOT)"),
        });
    }
    if thermal_count > 0 {
        ir.repairs.push(RepairItem {
            severity: "info".to_string(),
            rule_code: "THERMAL_PASTE_WINDOWING".to_string(),
            message: format!(
                "检测到 {thermal_count} 个大面积散热焊盘 (≥9 mm²)，生成时支持钢网分窗开孔 (~65% 覆盖率)"
            ),
        });
    }
}

fn ensure_required_footprint_layers(ir: &mut LcscComponentIr) {
    let (min_x, min_y, max_x, max_y) = compute_overall_bounds(ir);
    if min_x >= max_x || min_y >= max_y {
        return;
    }

    let has_place_bound = ir
        .footprint
        .graphics
        .iter()
        .any(|g| matches!(g, FootprintGraphic::Polygon { layer: FootprintLayer::PlaceBoundTop, .. }));

    if !has_place_bound {
        let m = 0.25;
        let x1 = min_x - m;
        let y1 = min_y - m;
        let x2 = max_x + m;
        let y2 = max_y + m;
        ir.footprint.graphics.push(FootprintGraphic::Polygon {
            layer: FootprintLayer::PlaceBoundTop,
            points: vec![[x1, y1], [x2, y1], [x2, y2], [x1, y2], [x1, y1]],
            filled: true,
        });
        ir.repairs.push(RepairItem {
            severity: "info".to_string(),
            rule_code: "PLACE_BOUND_GENERATED".to_string(),
            message: "原封装缺少 PLACE_BOUND_TOP，已按外轮廓外扩 0.25mm 自动补齐".to_string(),
        });
    }

    let has_assembly_lines = ir.footprint.graphics.iter().any(|g| {
        matches!(
            g,
            FootprintGraphic::Polyline {
                layer: FootprintLayer::AssemblyTop,
                ..
            }
        )
    });

    if !has_assembly_lines {
        // Mirror silkscreen outer frame lines (and large cylindrical body circles) onto ASSEMBLY_TOP
        // so ASSEMBLY_TOP always contains both Line body outlines and Shape pin indicators.
        let mut copied_assembly_outlines: Vec<FootprintGraphic> = Vec::new();
        for g in &ir.footprint.graphics {
            match g {
                FootprintGraphic::Polyline {
                    layer: FootprintLayer::SilkTop,
                    width_mm,
                    points,
                } => {
                    copied_assembly_outlines.push(FootprintGraphic::Polyline {
                        layer: FootprintLayer::AssemblyTop,
                        width_mm: (*width_mm).clamp(0.08, 0.15),
                        points: points.clone(),
                    });
                }
                FootprintGraphic::Circle {
                    layer: FootprintLayer::SilkTop,
                    cx_mm,
                    cy_mm,
                    radius_mm,
                    ..
                } if *radius_mm >= 0.8 => {
                    copied_assembly_outlines.push(FootprintGraphic::Circle {
                        layer: FootprintLayer::AssemblyTop,
                        cx_mm: *cx_mm,
                        cy_mm: *cy_mm,
                        radius_mm: *radius_mm,
                        width_mm: 0.1,
                    });
                }
                _ => {}
            }
        }

        if !copied_assembly_outlines.is_empty() {
            // Insert before SilkTop so SVG preview keeps bright yellow SilkTop on top of grey AssemblyTop
            ir.footprint
                .graphics
                .splice(0..0, copied_assembly_outlines);
        } else {
            let x1 = min_x;
            let y1 = min_y;
            let x2 = max_x;
            let y2 = max_y;
            let ch = ((x2 - x1).min(y2 - y1) * 0.12).clamp(0.15, 0.6);
            ir.footprint.graphics.insert(
                0,
                FootprintGraphic::Polyline {
                    layer: FootprintLayer::AssemblyTop,
                    width_mm: 0.1,
                    points: vec![
                        [x1 + ch, y2],
                        [x2, y2],
                        [x2, y1],
                        [x1, y1],
                        [x1, y2 - ch],
                        [x1 + ch, y2],
                    ],
                },
            );
        }
    }
}

fn compute_overall_bounds(ir: &LcscComponentIr) -> (f64, f64, f64, f64) {
    let mut min_x = f64::MAX;
    let mut min_y = f64::MAX;
    let mut max_x = f64::MIN;
    let mut max_y = f64::MIN;

    let mut include = |x: f64, y: f64| {
        min_x = min_x.min(x);
        min_y = min_y.min(y);
        max_x = max_x.max(x);
        max_y = max_y.max(y);
    };

    for pad in &ir.footprint.pads {
        let rad = pad.rotation_deg.to_radians();
        let (s, c) = rad.sin_cos();
        let hw = (pad.width_mm * c.abs() + pad.height_mm * s.abs()) / 2.0;
        let hh = (pad.width_mm * s.abs() + pad.height_mm * c.abs()) / 2.0;
        include(pad.x_mm - hw, pad.y_mm - hh);
        include(pad.x_mm + hw, pad.y_mm + hh);
    }
    for hole in &ir.footprint.holes {
        let r = hole.diameter_mm / 2.0;
        include(hole.x_mm - r, hole.y_mm - r);
        include(hole.x_mm + r, hole.y_mm + r);
    }
    for g in &ir.footprint.graphics {
        match g {
            FootprintGraphic::Polyline { points, .. } | FootprintGraphic::Polygon { points, .. } => {
                for &[x, y] in points {
                    include(x, y);
                }
            }
            FootprintGraphic::Circle {
                cx_mm,
                cy_mm,
                radius_mm,
                ..
            } => {
                include(cx_mm - radius_mm, cy_mm - radius_mm);
                include(cx_mm + radius_mm, cy_mm + radius_mm);
            }
        }
    }

    if min_x == f64::MAX {
        (-1.0, -1.0, 1.0, 1.0)
    } else {
        (min_x, min_y, max_x, max_y)
    }
}

fn compute_footprint_dimensions(ir: &mut LcscComponentIr) {
    let (min_x, min_y, max_x, max_y) = compute_overall_bounds(ir);

    // Silkscreen bounds
    let mut s_min_x = f64::MAX;
    let mut s_min_y = f64::MAX;
    let mut s_max_x = f64::MIN;
    let mut s_max_y = f64::MIN;
    for g in &ir.footprint.graphics {
        match g {
            FootprintGraphic::Polyline {
                layer: FootprintLayer::SilkTop,
                points,
                ..
            }
            | FootprintGraphic::Polygon {
                layer: FootprintLayer::SilkTop,
                points,
                ..
            } => {
                for &[x, y] in points {
                    s_min_x = s_min_x.min(x);
                    s_min_y = s_min_y.min(y);
                    s_max_x = s_max_x.max(x);
                    s_max_y = s_max_y.max(y);
                }
            }
            FootprintGraphic::Circle {
                layer: FootprintLayer::SilkTop,
                cx_mm,
                cy_mm,
                radius_mm,
                ..
            } => {
                s_min_x = s_min_x.min(cx_mm - radius_mm);
                s_min_y = s_min_y.min(cy_mm - radius_mm);
                s_max_x = s_max_x.max(cx_mm + radius_mm);
                s_max_y = s_max_y.max(cy_mm + radius_mm);
            }
            _ => {}
        }
    }

    let silk_w = if s_min_x < s_max_x {
        s_max_x - s_min_x
    } else {
        max_x - min_x
    };
    let silk_h = if s_min_y < s_max_y {
        s_max_y - s_min_y
    } else {
        max_y - min_y
    };

    // Estimate typical pitch from nearest-neighbor pad distances
    let mut pitch_histogram: BTreeMap<i32, usize> = BTreeMap::new();
    let pads = &ir.footprint.pads;
    for i in 0..pads.len() {
        let mut best = f64::MAX;
        for j in 0..pads.len() {
            if i == j {
                continue;
            }
            let d = (pads[i].x_mm - pads[j].x_mm).hypot(pads[i].y_mm - pads[j].y_mm);
            if d > 0.15 && d < best {
                best = d;
            }
        }
        if best < 10.0 {
            let bucket = (best * 100.0).round() as i32;
            *pitch_histogram.entry(bucket).or_default() += 1;
        }
    }
    let typical_pitch_mm = pitch_histogram
        .into_iter()
        .max_by_key(|(_, cnt)| *cnt)
        .map(|(bucket, _)| bucket as f64 / 100.0);

    // Estimate most common pad size
    let mut size_histogram: BTreeMap<(i32, i32), usize> = BTreeMap::new();
    for pad in pads {
        let key = (
            (pad.width_mm * 100.0).round() as i32,
            (pad.height_mm * 100.0).round() as i32,
        );
        *size_histogram.entry(key).or_default() += 1;
    }
    let (typical_pad_width_mm, typical_pad_height_mm) = size_histogram
        .into_iter()
        .max_by_key(|(_, cnt)| *cnt)
        .map(|((w, h), _)| (Some(w as f64 / 100.0), Some(h as f64 / 100.0)))
        .unwrap_or((None, None));

    let slot_pad_count = pads
        .iter()
        .filter(|p| {
            matches!(
                p.drill.as_ref().map(|d| &d.kind),
                Some(DrillKind::OvalSlot | DrillKind::RectSlot)
            )
        })
        .count();
    let polygon_pad_count = pads
        .iter()
        .filter(|p| matches!(p.shape, PadShape::Polygon { .. }))
        .count();

    ir.footprint.dimensions = FootprintDimensions {
        total_width_mm: round2(max_x - min_x),
        total_height_mm: round2(max_y - min_y),
        silk_width_mm: round2(silk_w),
        silk_height_mm: round2(silk_h),
        typical_pitch_mm,
        typical_pad_width_mm,
        typical_pad_height_mm,
        pad_count: pads.len(),
        slot_pad_count,
        polygon_pad_count,
        npth_hole_count: ir.footprint.holes.len(),
        bbox_min_x_mm: round2(min_x),
        bbox_min_y_mm: round2(min_y),
        bbox_max_x_mm: round2(max_x),
        bbox_max_y_mm: round2(max_y),
    };
}

fn round2(v: f64) -> f64 {
    (v * 100.0).round() / 100.0
}

fn short_hash(input: &str, len: usize) -> String {
    let mut hasher = Sha256::new();
    hasher.update(input.as_bytes());
    let hex_str = hex::encode(hasher.finalize());
    hex_str.chars().take(len).collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn ensure_ccw_flips_clockwise_polygon() {
        let cw = vec![[0.0, 0.0], [0.0, 2.0], [2.0, 2.0], [2.0, 0.0]];
        assert!(polygon_signed_area(&cw) < 0.0);
        let ccw = ensure_ccw(cw);
        assert!(polygon_signed_area(&ccw) > 0.0);
        assert!((polygon_signed_area(&ccw) - 4.0).abs() < 1e-6);
    }

    #[test]
    fn offset_polygon_outward_expands_square_and_concave_l_shape() {
        // 2x2 square centered at origin -> expanded by 0.1 mm becomes 2.2x2.2 (area 4.84)
        let sq = vec![[-1.0, -1.0], [1.0, -1.0], [1.0, 1.0], [-1.0, 1.0]];
        let exp = offset_polygon_outward(&sq, 0.1);
        assert_eq!(exp.len(), 4);
        assert!((polygon_signed_area(&exp) - 4.84).abs() < 1e-3);

        // Concave L-shape should expand outward cleanly (area strictly larger, CCW preserved)
        let l_shape = vec![
            [0.0, 0.0],
            [2.0, 0.0],
            [2.0, 0.8],
            [0.8, 0.8],
            [0.8, 2.0],
            [0.0, 2.0],
        ];
        let orig_area = polygon_signed_area(&l_shape);
        let exp_l = offset_polygon_outward(&l_shape, 0.05);
        assert_eq!(exp_l.len(), 6);
        assert!(polygon_signed_area(&exp_l) > orig_area + 0.35);
    }

    #[test]
    fn offset_polygon_outward_prevents_self_intersection_on_tight_concave_gap() {
        // U-shaped comb with a 0.06 mm gap: expanding by 0.05 mm on both sides (0.10 mm total)
        // would cross in the gap; offset_polygon_outward must halve delta to stay valid.
        let tight_u = vec![
            [0.0, 0.0],
            [0.5, 0.0],
            [0.5, 1.0],
            [0.56, 1.0],
            [0.56, 0.0],
            [1.06, 0.0],
            [1.06, 2.0],
            [0.0, 2.0],
        ];
        let exp = offset_polygon_outward(&tight_u, 0.05);
        assert!(!polygon_has_self_intersection(&exp));
        assert!(polygon_signed_area(&exp) > polygon_signed_area(&tight_u));
    }

    #[test]
    fn convex_thermal_paste_windows_clip_cleanly_inside_circle_oblong_and_chamfered_qfn() {
        // 1. 4.5 mm circular thermal pad: all window vertices must stay strictly inside r - 0.19
        let circ_pad = PadIr {
            number: "EP_C".to_string(),
            original_number: None,
            layer: PadLayer::Top,
            x_mm: 0.0,
            y_mm: 0.0,
            rotation_deg: 0.0,
            shape: PadShape::Circle,
            width_mm: 4.5,
            height_mm: 4.5,
            drill: None,
            soldermask_expansion_mm: 0.05,
            pastemask_expansion_mm: 0.0,
            padstack_name: String::new(),
            shape_symbol_name: None,
            sm_shape_symbol_name: None,
            pm_shape_symbol_name: None,
            is_thermal_pad: false,
        };
        let circ_windows = compute_convex_thermal_paste_windows(&circ_pad);
        assert!(circ_windows.len() >= 4, "expected >=4 windows for 4.5mm circle");
        for win in &circ_windows {
            for &[x, y] in win {
                assert!(
                    x.hypot(y) <= 2.25 - 0.19,
                    "circle paste window vertex ({x}, {y}) protruded outside inset circle!"
                );
            }
        }

        // 2. 5.0 x 5.0 mm QFN EP with 0.8 mm 45-degree Pin-1 chamfer at bottom-left
        let chamfer_pts = vec![
            [-1.7, -2.5],
            [2.5, -2.5],
            [2.5, 2.5],
            [-2.5, 2.5],
            [-2.5, -1.7],
        ];
        assert!(is_convex_ccw(&chamfer_pts));
        let chamfer_pad = PadIr {
            number: "EP_QFN".to_string(),
            original_number: None,
            layer: PadLayer::Top,
            x_mm: 0.0,
            y_mm: 0.0,
            rotation_deg: 0.0,
            shape: PadShape::Polygon {
                points: chamfer_pts,
            },
            width_mm: 5.0,
            height_mm: 5.0,
            drill: None,
            soldermask_expansion_mm: 0.05,
            pastemask_expansion_mm: 0.0,
            padstack_name: String::new(),
            shape_symbol_name: None,
            sm_shape_symbol_name: None,
            pm_shape_symbol_name: None,
            is_thermal_pad: false,
        };
        let qfn_windows = compute_convex_thermal_paste_windows(&chamfer_pad);
        assert_eq!(qfn_windows.len(), 9, "5x5mm chamfered QFN EP should produce 3x3=9 windows");
        // Bottom-left chamfer line is x + y >= -4.2; with 0.20mm normal inset => x + y >= -4.2 + 0.20*sqrt(2) ≈ -3.917
        for win in &qfn_windows {
            for &[x, y] in win {
                assert!(x >= -2.31 && x <= 2.31 && y >= -2.31 && y <= 2.31);
                assert!(
                    x + y >= -3.93,
                    "chamfered QFN paste vertex ({x}, {y}) protruded past 45° chamfer!"
                );
            }
        }
    }

    #[test]
    fn concave_and_convex_pad_classification_is_geometrically_exact() {
        use super::super::ir::{FootprintIr, SymbolIr};

        // Concave comb-shaped TOLL-8 Pad 1 (area >> 9 mm², bbox ~9.5x8.2 mm)
        let comb_pts = vec![
            [-4.73, 4.12],
            [-4.73, 1.35],
            [-4.26, 1.35],
            [-4.26, -0.94],
            [-4.67, -0.94],
            [-4.67, -4.12],
            [-3.77, -4.12],
            [-3.77, -2.33],
            [-3.42, -2.33],
            [-3.42, -4.12],
            [-2.62, -4.12],
            [-2.62, -2.33],
            [2.18, -2.33],
            [2.18, -0.94],
            [4.24, -0.94],
            [4.24, 1.34],
            [4.73, 1.34],
            [4.73, 4.12],
        ];
        // Convex chamfered QFN EP (5.0 x 5.0 mm)
        let chamfer_pts = vec![
            [-1.7, -2.5],
            [2.5, -2.5],
            [2.5, 2.5],
            [-2.5, 2.5],
            [-2.5, -1.7],
        ];
        let mut ir = LcscComponentIr {
            lcsc_code: "C46491531".to_string(),
            mpn: "CID45N65MD8".to_string(),
            manufacturer: "Tokmas".to_string(),
            description: String::new(),
            package_raw: "TOLL-8".to_string(),
            footprint_name: "TOLL-8".to_string(),
            symbol_name: "CID45N65MD8".to_string(),
            refdes_prefix: "Q".to_string(),
            thumb_url: String::new(),
            product_image_url: String::new(),
            datasheet_url: String::new(),
            product_url: String::new(),
            price: None,
            stock: None,
            symbol: SymbolIr {
                is_heterogeneous: false,
                units: Vec::new(),
            },
            footprint: FootprintIr {
                origin_x_mm: 0.0,
                origin_y_mm: 0.0,
                pads: vec![
                    PadIr {
                        number: "1".to_string(),
                        original_number: None,
                        layer: PadLayer::Top,
                        x_mm: 0.0,
                        y_mm: 0.0,
                        rotation_deg: 0.0,
                        shape: PadShape::Polygon { points: comb_pts },
                        width_mm: 9.46,
                        height_mm: 8.24,
                        drill: None,
                        soldermask_expansion_mm: 0.05,
                        pastemask_expansion_mm: 0.0,
                        padstack_name: String::new(),
                        shape_symbol_name: None,
                        sm_shape_symbol_name: None,
                        pm_shape_symbol_name: None,
                        is_thermal_pad: false,
                    },
                    PadIr {
                        number: "EP_RECT".to_string(),
                        original_number: None,
                        layer: PadLayer::Top,
                        x_mm: 20.0,
                        y_mm: 0.0,
                        rotation_deg: 0.0,
                        shape: PadShape::Rect,
                        width_mm: 4.2,
                        height_mm: 4.2,
                        drill: None,
                        soldermask_expansion_mm: 0.05,
                        pastemask_expansion_mm: 0.0,
                        padstack_name: String::new(),
                        shape_symbol_name: None,
                        sm_shape_symbol_name: None,
                        pm_shape_symbol_name: None,
                        is_thermal_pad: false,
                    },
                    PadIr {
                        number: "EP_CHAMFER".to_string(),
                        original_number: None,
                        layer: PadLayer::Top,
                        x_mm: 30.0,
                        y_mm: 0.0,
                        rotation_deg: 0.0,
                        shape: PadShape::Polygon {
                            points: chamfer_pts,
                        },
                        width_mm: 5.0,
                        height_mm: 5.0,
                        drill: None,
                        soldermask_expansion_mm: 0.05,
                        pastemask_expansion_mm: 0.0,
                        padstack_name: String::new(),
                        shape_symbol_name: None,
                        sm_shape_symbol_name: None,
                        pm_shape_symbol_name: None,
                        is_thermal_pad: false,
                    },
                    PadIr {
                        number: "EP_CIRC".to_string(),
                        original_number: None,
                        layer: PadLayer::Top,
                        x_mm: 40.0,
                        y_mm: 0.0,
                        rotation_deg: 0.0,
                        shape: PadShape::Circle,
                        width_mm: 4.5,
                        height_mm: 4.5,
                        drill: None,
                        soldermask_expansion_mm: 0.05,
                        pastemask_expansion_mm: 0.0,
                        padstack_name: String::new(),
                        shape_symbol_name: None,
                        sm_shape_symbol_name: None,
                        pm_shape_symbol_name: None,
                        is_thermal_pad: false,
                    },
                ],
                holes: Vec::new(),
                graphics: Vec::new(),
                dimensions: Default::default(),
            },
            step_model: None,
            repairs: Vec::new(),
            source_attribution: String::new(),
        };

        normalize_and_repair(&mut ir);

        // Concave polygon pad keeps exact 1:1 PASTEMASK (no _pm.ssm, no _ep)
        let poly = ir.footprint.pads.iter().find(|p| p.number == "1").unwrap();
        assert!(!poly.is_thermal_pad);
        assert!(poly.shape_symbol_name.is_some());
        assert!(poly.sm_shape_symbol_name.is_some());
        assert!(poly.pm_shape_symbol_name.is_none());
        assert!(poly.padstack_name.starts_with("smd_s_"));
        assert!(!poly.padstack_name.ends_with("_ep"));

        // Rect, convex chamfered polygon, and Circle thermal pads all qualify for clipped windowing
        let ep_rect = ir.footprint.pads.iter().find(|p| p.number == "EP_RECT").unwrap();
        assert!(ep_rect.is_thermal_pad);
        assert_eq!(ep_rect.padstack_name, "smd_r420x420_ep");

        let ep_chamfer = ir
            .footprint
            .pads
            .iter()
            .find(|p| p.number == "EP_CHAMFER")
            .unwrap();
        assert!(ep_chamfer.is_thermal_pad);
        assert!(ep_chamfer.pm_shape_symbol_name.is_none());
        assert!(ep_chamfer.padstack_name.ends_with("_ep"));

        let ep_circ = ir.footprint.pads.iter().find(|p| p.number == "EP_CIRC").unwrap();
        assert!(ep_circ.is_thermal_pad);
        assert_eq!(ep_circ.padstack_name, "smd_c450_ep");
    }

    #[test]
    fn hides_pin_number_on_cloned_stacked_duplicate_pad_pins() {
        use super::super::ir::{FootprintIr, SymbolIr, SymbolPinIr, SymbolUnitIr};

        let make_pad = |num: &str, x: f64| PadIr {
            number: num.to_string(),
            original_number: None,
            layer: PadLayer::Top,
            x_mm: x,
            y_mm: 0.0,
            rotation_deg: 0.0,
            shape: PadShape::Rect,
            width_mm: 1.0,
            height_mm: 1.0,
            drill: None,
            soldermask_expansion_mm: 0.05,
            pastemask_expansion_mm: 0.0,
            padstack_name: String::new(),
            shape_symbol_name: None,
            sm_shape_symbol_name: None,
            pm_shape_symbol_name: None,
            is_thermal_pad: false,
        };

        let mut ir = LcscComponentIr {
            lcsc_code: "C999999".to_string(),
            mpn: "TEST-MODULE".to_string(),
            manufacturer: "Test".to_string(),
            description: String::new(),
            package_raw: "MOD".to_string(),
            footprint_name: "MOD".to_string(),
            symbol_name: "TEST-MODULE".to_string(),
            refdes_prefix: "U".to_string(),
            thumb_url: String::new(),
            product_image_url: String::new(),
            datasheet_url: String::new(),
            product_url: String::new(),
            price: None,
            stock: None,
            symbol: SymbolIr {
                is_heterogeneous: false,
                units: vec![SymbolUnitIr {
                    unit_index: 0,
                    unit_label: "A".to_string(),
                    bbox_mil10: [0, 0, 100, 100],
                    graphics: Vec::new(),
                    pins: vec![SymbolPinIr {
                        number: "41".to_string(),
                        name: "GND".to_string(),
                        original_number: None,
                        hot_x: 110,
                        hot_y: 20,
                        start_x: 100,
                        start_y: 20,
                        side: "right".to_string(),
                        electrical_type: 7,
                        visible: true,
                        name_visible: true,
                        number_visible: true,
                        is_clock: false,
                        is_inverted: false,
                    }],
                }],
            },
            footprint: FootprintIr {
                origin_x_mm: 0.0,
                origin_y_mm: 0.0,
                pads: vec![make_pad("41", 0.0), make_pad("41", 2.0), make_pad("41", 4.0)],
                holes: Vec::new(),
                graphics: Vec::new(),
                dimensions: Default::default(),
            },
            step_model: None,
            repairs: Vec::new(),
            source_attribution: String::new(),
        };

        normalize_and_repair(&mut ir);

        let pins = &ir.symbol.units[0].pins;
        assert_eq!(pins.len(), 3);
        let primary = pins.iter().find(|p| p.number == "41").unwrap();
        assert!(primary.number_visible);
        let clone2 = pins.iter().find(|p| p.number == "41_2").unwrap();
        let clone3 = pins.iter().find(|p| p.number == "41_3").unwrap();
        assert!(!clone2.number_visible);
        assert!(!clone3.number_visible);
        assert_eq!((clone2.hot_x, clone2.hot_y), (primary.hot_x, primary.hot_y));
        assert_eq!((clone3.hot_x, clone3.hot_y), (primary.hot_x, primary.hot_y));
    }

    #[test]
    fn forces_all_symbol_pins_to_passive_when_enabled() {
        use super::super::ir::{FootprintIr, SymbolIr, SymbolUnitIr};

        let make_pin = |number: &str, name: &str, electrical_type: i32| SymbolPinIr {
            number: number.to_string(),
            name: name.to_string(),
            original_number: None,
            hot_x: -30,
            hot_y: 10,
            start_x: 0,
            start_y: 10,
            side: "left".to_string(),
            electrical_type,
            visible: true,
            name_visible: true,
            number_visible: true,
            is_clock: false,
            is_inverted: false,
        };

        let mut ir = LcscComponentIr {
            lcsc_code: "C100001".to_string(),
            mpn: "TEST-IC".to_string(),
            manufacturer: "Test".to_string(),
            description: String::new(),
            package_raw: "SOIC-8".to_string(),
            footprint_name: "SOIC-8".to_string(),
            symbol_name: "TEST-IC".to_string(),
            refdes_prefix: "U".to_string(),
            thumb_url: String::new(),
            product_image_url: String::new(),
            datasheet_url: String::new(),
            product_url: String::new(),
            price: None,
            stock: None,
            symbol: SymbolIr {
                is_heterogeneous: true,
                units: vec![
                    SymbolUnitIr {
                        unit_index: 0,
                        unit_label: "A".to_string(),
                        bbox_mil10: [0, 0, 100, 100],
                        graphics: Vec::new(),
                        pins: vec![
                            make_pin("1", "IN", 0),
                            make_pin("2", "IO", 1),
                            make_pin("3", "OUT", 2),
                        ],
                    },
                    SymbolUnitIr {
                        unit_index: 1,
                        unit_label: "B".to_string(),
                        bbox_mil10: [0, 0, 100, 100],
                        graphics: Vec::new(),
                        pins: vec![make_pin("4", "VDD", 7), make_pin("5", "PAS", 4)],
                    },
                ],
            },
            footprint: FootprintIr {
                origin_x_mm: 0.0,
                origin_y_mm: 0.0,
                pads: Vec::new(),
                holes: Vec::new(),
                graphics: Vec::new(),
                dimensions: Default::default(),
            },
            step_model: None,
            repairs: Vec::new(),
            source_attribution: String::new(),
        };

        // Disabled leaves electrical types untouched
        apply_symbol_pin_options(&mut ir, false, false);
        assert_eq!(ir.symbol.units[0].pins[0].electrical_type, 0);
        assert_eq!(ir.symbol.units[1].pins[0].electrical_type, 7);

        // Enabled forces every pin across all units to Passive (4)
        apply_symbol_pin_options(&mut ir, true, false);
        for unit in &ir.symbol.units {
            for pin in &unit.pins {
                assert_eq!(pin.electrical_type, ORCAD_PIN_TYPE_PASSIVE);
            }
        }
        assert!(ir
            .repairs
            .iter()
            .any(|r| r.rule_code == "SYMBOL_PINS_FORCED_PASSIVE"));
    }

    #[test]
    fn deduplicates_pin_names_across_units_case_insensitively_with_collision_safety() {
        use super::super::ir::{FootprintIr, SymbolIr, SymbolUnitIr};

        let make_pin = |number: &str, name: &str| SymbolPinIr {
            number: number.to_string(),
            name: name.to_string(),
            original_number: None,
            hot_x: -30,
            hot_y: 10,
            start_x: 0,
            start_y: 10,
            side: "left".to_string(),
            electrical_type: 4,
            visible: true,
            name_visible: true,
            number_visible: true,
            is_clock: false,
            is_inverted: false,
        };

        let mut ir = LcscComponentIr {
            lcsc_code: "C100002".to_string(),
            mpn: "TEST-MULTI".to_string(),
            manufacturer: "Test".to_string(),
            description: String::new(),
            package_raw: "QFN-16".to_string(),
            footprint_name: "QFN-16".to_string(),
            symbol_name: "TEST-MULTI".to_string(),
            refdes_prefix: "U".to_string(),
            thumb_url: String::new(),
            product_image_url: String::new(),
            datasheet_url: String::new(),
            product_url: String::new(),
            price: None,
            stock: None,
            symbol: SymbolIr {
                is_heterogeneous: true,
                units: vec![
                    SymbolUnitIr {
                        unit_index: 0,
                        unit_label: "A".to_string(),
                        bbox_mil10: [0, 0, 100, 100],
                        graphics: Vec::new(),
                        pins: vec![
                            make_pin("1", "VDD"),
                            make_pin("2", "CLK"),
                            make_pin("3", "NC"),
                            make_pin("4", "PWR"),
                            make_pin("9", "PWR_4"), // pre-existing name colliding with PWR + pin 4
                        ],
                    },
                    SymbolUnitIr {
                        unit_index: 1,
                        unit_label: "B".to_string(),
                        bbox_mil10: [0, 0, 100, 100],
                        graphics: Vec::new(),
                        pins: vec![
                            make_pin("8", "vdd "), // cross-unit + case-insensitive + whitespace
                            make_pin("12", "NC"),
                            make_pin("15", "PWR"),
                        ],
                    },
                ],
            },
            footprint: FootprintIr {
                origin_x_mm: 0.0,
                origin_y_mm: 0.0,
                pads: Vec::new(),
                holes: Vec::new(),
                graphics: Vec::new(),
                dimensions: Default::default(),
            },
            step_model: None,
            repairs: Vec::new(),
            source_attribution: String::new(),
        };

        apply_symbol_pin_options(&mut ir, false, true);

        let unit_a_names: Vec<&str> = ir.symbol.units[0]
            .pins
            .iter()
            .map(|p| p.name.as_str())
            .collect();
        let unit_b_names: Vec<&str> = ir.symbol.units[1]
            .pins
            .iter()
            .map(|p| p.name.as_str())
            .collect();

        assert_eq!(unit_a_names, vec!["VDD_1", "CLK", "NC_3", "PWR_4_2", "PWR_4"]);
        assert_eq!(unit_b_names, vec!["vdd_8", "NC_12", "PWR_15"]);

        // Calling a second time must be a complete no-op (idempotent)
        let repair_len = ir.repairs.len();
        apply_symbol_pin_options(&mut ir, false, true);
        assert_eq!(ir.repairs.len(), repair_len);
        assert_eq!(
            ir.symbol.units[0]
                .pins
                .iter()
                .map(|p| p.name.as_str())
                .collect::<Vec<_>>(),
            vec!["VDD_1", "CLK", "NC_3", "PWR_4_2", "PWR_4"]
        );
    }
}
