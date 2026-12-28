//! Pure-Rust exact 2D polygon-with-holes triangulator (Earcut with hole bridging)
//! plus rounded-endcap trace capsule & extruded copper wall builder.
//!
//! Decouples FVM solver grid cells from CAD rendering geometry so 3D/2D views render
//! razor-sharp true-vector copper pours, circular antipad voids, angled corners, and
//! rounded traces — with GPU fragment-level bilinear heatmap shading on top.

use super::{DcIrPin, DcIrPolygon, DcIrTrace, DcIrVia};

const EPS: f64 = 1e-7;

/// Signed area of a 2D ring (> 0 for CCW, < 0 for CW).
fn signed_area(pts: &[[f64; 2]]) -> f64 {
    let n = pts.len();
    if n < 3 {
        return 0.0;
    }
    let mut sum = 0.0;
    for i in 0..n {
        let a = pts[i];
        let b = pts[(i + 1) % n];
        sum += a[0] * b[1] - b[0] * a[1];
    }
    0.5 * sum
}

/// Remove consecutive near-duplicate points and ensure closing vertex isn't duplicated.
fn clean_ring(raw: &[[f64; 2]], want_ccw: bool) -> Vec<[f64; 2]> {
    let mut out: Vec<[f64; 2]> = Vec::with_capacity(raw.len());
    for &p in raw {
        if !p[0].is_finite() || !p[1].is_finite() {
            continue;
        }
        if let Some(prev) = out.last() {
            if (p[0] - prev[0]).hypot(p[1] - prev[1]) < 1e-4 {
                continue;
            }
        }
        out.push(p);
    }
    while out.len() >= 2 {
        let first = out[0];
        let last = *out.last().unwrap();
        if (first[0] - last[0]).hypot(first[1] - last[1]) < 1e-4 {
            out.pop();
        } else {
            break;
        }
    }
    if out.len() < 3 {
        return Vec::new();
    }
    let area = signed_area(&out);
    if area.abs() < 1e-8 {
        return Vec::new();
    }
    if (want_ccw && area < 0.0) || (!want_ccw && area > 0.0) {
        out.reverse();
    }
    out
}

#[inline]
fn cross(a: [f64; 2], b: [f64; 2], c: [f64; 2]) -> f64 {
    (b[0] - a[0]) * (c[1] - a[1]) - (b[1] - a[1]) * (c[0] - a[0])
}

#[inline]
fn point_in_triangle(p: [f64; 2], a: [f64; 2], b: [f64; 2], c: [f64; 2]) -> bool {
    let c1 = cross(a, b, p);
    let c2 = cross(b, c, p);
    let c3 = cross(c, a, p);
    c1 >= -EPS && c2 >= -EPS && c3 >= -EPS
}

/// Returns true if directed segment `a -> b` enters the interior of the CCW polygon at vertex `a`.
#[inline]
fn locally_inside(nodes: &[Node], a: usize, b: usize) -> bool {
    let ap = [nodes[nodes[a].prev].x, nodes[nodes[a].prev].y];
    let aa = [nodes[a].x, nodes[a].y];
    let an = [nodes[nodes[a].next].x, nodes[nodes[a].next].y];
    let bb = [nodes[b].x, nodes[b].y];
    if cross(ap, aa, an) >= 0.0 {
        // Convex corner: interior is to the left of both incident edges
        cross(ap, aa, bb) >= -EPS && cross(aa, an, bb) >= -EPS
    } else {
        // Reflex corner: interior is union of left half-planes
        cross(ap, aa, bb) >= -EPS || cross(aa, an, bb) >= -EPS
    }
}

/// Doubly-linked polygon vertex ring for classic Mapbox/Eberly earcut.
struct Node {
    x: f64,
    y: f64,
    prev: usize,
    next: usize,
}

fn build_linked_ring(nodes: &mut Vec<Node>, pts: &[[f64; 2]]) -> Option<usize> {
    if pts.len() < 3 {
        return None;
    }
    let base = nodes.len();
    let n = pts.len();
    for i in 0..n {
        nodes.push(Node {
            x: pts[i][0],
            y: pts[i][1],
            prev: base + (i + n - 1) % n,
            next: base + (i + 1) % n,
        });
    }
    Some(base)
}

fn split_polygon_bridge(nodes: &mut Vec<Node>, a: usize, b: usize) -> usize {
    let a2 = nodes.len();
    let b2 = a2 + 1;
    let ax = nodes[a].x;
    let ay = nodes[a].y;
    let bx = nodes[b].x;
    let by = nodes[b].y;
    let an = nodes[a].next;
    let bp = nodes[b].prev;

    nodes.push(Node {
        x: ax,
        y: ay,
        prev: b2,
        next: an,
    });
    nodes.push(Node {
        x: bx,
        y: by,
        prev: bp,
        next: a2,
    });

    nodes[a].next = b;
    nodes[b].prev = a;
    nodes[an].prev = a2;
    nodes[bp].next = b2;
    a2
}

/// Find a mutually visible outer-ring vertex for hole's rightmost vertex `h_idx`
/// using David Eberly's ray-to-right (+X) bridge algorithm with `locally_inside` guard.
fn find_hole_bridge(nodes: &[Node], hole_idx: usize, outer_head: usize) -> usize {
    let hx = nodes[hole_idx].x;
    let hy = nodes[hole_idx].y;

    // 1. Cast horizontal ray +X from (hx, hy) to find closest upward-crossing edge on CCW outer ring
    let mut best_x = f64::INFINITY;
    let mut m_idx: Option<usize> = None;
    let mut hit_exact_vertex = false;
    let mut p = outer_head;
    loop {
        let q = nodes[p].next;
        let px = nodes[p].x;
        let py = nodes[p].y;
        let qx = nodes[q].x;
        let qy = nodes[q].y;

        // Interior of a CCW polygon is to the LEFT of directed edge p->q, so a +X ray
        // exiting the interior hits an upward-going edge (py <= hy <= qy, qy > py).
        if py <= hy + 1e-9 && qy >= hy - 1e-9 && qy > py + 1e-12 {
            let ix = px + ((hy - py) * (qx - px)) / (qy - py);
            if ix >= hx - 1e-9 && ix < best_x - 1e-9 {
                best_x = ix;
                if (py - hy).abs() < 1e-7 && locally_inside(nodes, p, hole_idx) {
                    m_idx = Some(p);
                    hit_exact_vertex = true;
                } else if (qy - hy).abs() < 1e-7 && locally_inside(nodes, q, hole_idx) {
                    m_idx = Some(q);
                    hit_exact_vertex = true;
                } else {
                    m_idx = Some(if px >= qx { p } else { q });
                    hit_exact_vertex = false;
                }
            }
        }
        p = q;
        if p == outer_head {
            break;
        }
    }

    let Some(mut bridge) = m_idx else {
        // Geometric fallback: nearest locally-inside outer vertex to hole vertex
        let mut best = outer_head;
        let mut best_d = f64::INFINITY;
        let mut cur = outer_head;
        loop {
            let d = (nodes[cur].x - hx).hypot(nodes[cur].y - hy);
            if d < best_d && locally_inside(nodes, cur, hole_idx) {
                best_d = d;
                best = cur;
            }
            cur = nodes[cur].next;
            if cur == outer_head {
                break;
            }
        }
        return best;
    };

    if hit_exact_vertex {
        return bridge;
    }

    // 2. Check if any locally-inside outer vertex lies inside triangle (H, I, M);
    //    if so, pick the one with minimum angle to the +X ray (guaranteed visible!).
    let ix_pt = [best_x, hy];
    let h_pt = [hx, hy];
    let m_pt = [nodes[bridge].x, nodes[bridge].y];
    if (m_pt[0] - hx).abs() < 1e-9 && (m_pt[1] - hy).abs() < 1e-9 {
        return bridge;
    }

    let mut min_tan = f64::INFINITY;
    let mut best_dist = f64::INFINITY;
    let mut cur = outer_head;
    loop {
        if cur != bridge {
            let cp = [nodes[cur].x, nodes[cur].y];
            if cp[0] >= hx - 1e-9 && cp[0] <= m_pt[0].max(best_x) + 1e-9 {
                let inside = if m_pt[1] >= hy {
                    point_in_triangle(cp, h_pt, ix_pt, m_pt)
                } else {
                    point_in_triangle(cp, h_pt, m_pt, ix_pt)
                };
                if inside && locally_inside(nodes, cur, hole_idx) {
                    let dx = (cp[0] - hx).max(1e-9);
                    let tan_val = (hy - cp[1]).abs() / dx;
                    let dist = (cp[0] - hx).hypot(cp[1] - hy);
                    if tan_val < min_tan - 1e-9
                        || ((tan_val - min_tan).abs() <= 1e-9 && dist < best_dist)
                    {
                        min_tan = tan_val;
                        best_dist = dist;
                        bridge = cur;
                    }
                }
            }
        }
        cur = nodes[cur].next;
        if cur == outer_head {
            break;
        }
    }

    bridge
}

fn is_ear(nodes: &[Node], ear: usize) -> bool {
    let a = nodes[ear].prev;
    let b = ear;
    let c = nodes[ear].next;
    let pa = [nodes[a].x, nodes[a].y];
    let pb = [nodes[b].x, nodes[b].y];
    let pc = [nodes[c].x, nodes[c].y];

    // Must be strictly convex (CCW)
    if cross(pa, pb, pc) <= EPS {
        return false;
    }

    let min_x = pa[0].min(pb[0]).min(pc[0]) - EPS;
    let max_x = pa[0].max(pb[0]).max(pc[0]) + EPS;
    let min_y = pa[1].min(pb[1]).min(pc[1]) - EPS;
    let max_y = pa[1].max(pb[1]).max(pc[1]) + EPS;

    let mut p = nodes[c].next;
    while p != a {
        let pp = [nodes[p].x, nodes[p].y];
        if pp[0] >= min_x && pp[0] <= max_x && pp[1] >= min_y && pp[1] <= max_y {
            // Skip duplicate bridge vertices coinciding with triangle corners
            let coincides = (pp[0] - pa[0]).abs() < 1e-7 && (pp[1] - pa[1]).abs() < 1e-7
                || (pp[0] - pb[0]).abs() < 1e-7 && (pp[1] - pb[1]).abs() < 1e-7
                || (pp[0] - pc[0]).abs() < 1e-7 && (pp[1] - pc[1]).abs() < 1e-7;
            if !coincides && point_in_triangle(pp, pa, pb, pc) {
                return false;
            }
        }
        p = nodes[p].next;
    }
    true
}

/// Triangulate a single polygon with arbitrary holes into flat `[x0,y0, x1,y1, x2,y2, ...]` f32 coordinates.
pub fn triangulate_polygon_with_holes(poly: &DcIrPolygon, out_tris_xy: &mut Vec<f32>, out_walls: &mut Vec<f32>) {
    let outer = clean_ring(&poly.outer, true);
    if outer.len() < 3 {
        return;
    }

    // Emit crisp outward-normal copper wall segments for outer ring (CCW -> outward normal is (dy, -dx))
    emit_ring_walls(&outer, out_walls);

    let mut holes: Vec<Vec<[f64; 2]>> = Vec::new();
    for h in &poly.holes {
        let ch = clean_ring(h, false); // CW
        if ch.len() >= 3 {
            // Emit inward-facing (into hole) normal wall segments (CW -> (dy, -dx) points into the hole!)
            emit_ring_walls(&ch, out_walls);
            holes.push(ch);
        }
    }

    let mut nodes: Vec<Node> = Vec::with_capacity(
        outer.len() + holes.iter().map(|h| h.len() + 2).sum::<usize>(),
    );
    let Some(mut head) = build_linked_ring(&mut nodes, &outer) else {
        return;
    };

    // Sort holes by rightmost vertex X descending (guarantees bridge never crosses unprocessed holes)
    let mut hole_entries: Vec<(f64, usize)> = Vec::with_capacity(holes.len());
    for h in &holes {
        if let Some(h_head) = build_linked_ring(&mut nodes, h) {
            let mut max_x = f64::NEG_INFINITY;
            let mut right_idx = h_head;
            let mut cur = h_head;
            loop {
                if nodes[cur].x > max_x
                    || ((nodes[cur].x - max_x).abs() < 1e-9 && nodes[cur].y < nodes[right_idx].y)
                {
                    max_x = nodes[cur].x;
                    right_idx = cur;
                }
                cur = nodes[cur].next;
                if cur == h_head {
                    break;
                }
            }
            hole_entries.push((max_x, right_idx));
        }
    }
    hole_entries.sort_by(|a, b| b.0.partial_cmp(&a.0).unwrap_or(std::cmp::Ordering::Equal));

    for (_, hole_right_idx) in hole_entries {
        let bridge_outer = find_hole_bridge(&nodes, hole_right_idx, head);
        let _ = split_polygon_bridge(&mut nodes, bridge_outer, hole_right_idx);
        head = bridge_outer;
    }

    // Ear-clipping pass
    let mut ear = head;
    let mut stop = head;
    let mut guard = 0usize;
    let max_steps = (nodes.len() * 4).max(64);
    let mut pass_relaxed = false;

    while nodes[ear].prev != nodes[ear].next && guard < max_steps {
        guard += 1;
        let prev = nodes[ear].prev;
        let next = nodes[ear].next;

        let ok = if !pass_relaxed {
            is_ear(&nodes, ear)
        } else {
            // Relaxed fallback for nearly collinear / micro-sliver vertices
            let a = [nodes[prev].x, nodes[prev].y];
            let b = [nodes[ear].x, nodes[ear].y];
            let c = [nodes[next].x, nodes[next].y];
            cross(a, b, c) >= -1e-5
        };

        if ok {
            let pa = [nodes[prev].x, nodes[prev].y];
            let pb = [nodes[ear].x, nodes[ear].y];
            let pc = [nodes[next].x, nodes[next].y];
            if cross(pa, pb, pc).abs() > 1e-8 {
                out_tris_xy.push(pa[0] as f32);
                out_tris_xy.push(pa[1] as f32);
                out_tris_xy.push(pb[0] as f32);
                out_tris_xy.push(pb[1] as f32);
                out_tris_xy.push(pc[0] as f32);
                out_tris_xy.push(pc[1] as f32);
            }
            nodes[prev].next = next;
            nodes[next].prev = prev;
            ear = next;
            stop = next;
            pass_relaxed = false;
            continue;
        }

        ear = next;
        if ear == stop {
            if !pass_relaxed {
                pass_relaxed = true;
            } else {
                // Degenerate vertex: skip it cleanly to prevent infinite loop
                let p = nodes[ear].prev;
                let n = nodes[ear].next;
                nodes[p].next = n;
                nodes[n].prev = p;
                ear = n;
                stop = n;
                pass_relaxed = false;
            }
        }
    }
}

fn emit_ring_walls(ring: &[[f64; 2]], out_walls: &mut Vec<f32>) {
    let n = ring.len();
    for i in 0..n {
        let a = ring[i];
        let b = ring[(i + 1) % n];
        let dx = b[0] - a[0];
        let dy = b[1] - a[1];
        let len = dx.hypot(dy);
        if len < 1e-5 {
            continue;
        }
        // For CCW outer ring, outward normal is (dy/len, -dx/len).
        // For CW hole ring, (dy/len, -dx/len) points cleanly into the hole cavity.
        let nx = (dy / len) as f32;
        let ny = (-dx / len) as f32;
        out_walls.push(a[0] as f32);
        out_walls.push(a[1] as f32);
        out_walls.push(b[0] as f32);
        out_walls.push(b[1] as f32);
        out_walls.push(nx);
        out_walls.push(ny);
    }
}

/// Emit razor-sharp rounded-endcap capsule triangles & side walls for a PCB trace segment.
pub fn emit_trace_capsule(trace: &DcIrTrace, out_tris_xy: &mut Vec<f32>, out_walls: &mut Vec<f32>) {
    let r = (trace.width_mm * 0.5).max(0.03);
    let dx = trace.x2 - trace.x1;
    let dy = trace.y2 - trace.y1;
    let len = dx.hypot(dy);
    let cap_segs = 6usize;

    let mut ring: Vec<[f64; 2]> = Vec::with_capacity(cap_segs * 2 + 2);
    if len < 1e-4 {
        let segs = 10usize;
        for k in 0..segs {
            let a = (k as f64 / segs as f64) * std::f64::consts::TAU;
            ring.push([trace.x1 + r * a.cos(), trace.y1 + r * a.sin()]);
        }
    } else {
        let base_ang = dy.atan2(dx);
        // Endcap around p2 from base_ang - pi/2 to base_ang + pi/2
        for k in 0..=cap_segs {
            let a = base_ang - std::f64::consts::FRAC_PI_2
                + (k as f64 / cap_segs as f64) * std::f64::consts::PI;
            ring.push([trace.x2 + r * a.cos(), trace.y2 + r * a.sin()]);
        }
        // Endcap around p1 from base_ang + pi/2 to base_ang + 3*pi/2
        for k in 0..=cap_segs {
            let a = base_ang + std::f64::consts::FRAC_PI_2
                + (k as f64 / cap_segs as f64) * std::f64::consts::PI;
            ring.push([trace.x1 + r * a.cos(), trace.y1 + r * a.sin()]);
        }
    }

    emit_convex_fan(&ring, out_tris_xy);
    emit_ring_walls(&ring, out_walls);
}

/// Build the exact CCW 2D CAD contour polygon (board mm) for a pin pad, honoring
/// `circle`, `oblong`, `rounded_rect`, `octagon`, `rect`, and custom Allegro `SHAPE` outlines.
pub fn pin_outline_ring(pin: &DcIrPin) -> Vec<[f64; 2]> {
    if pin.outline.len() >= 3 {
        let cleaned = clean_ring(&pin.outline, true);
        if cleaned.len() >= 3 {
            return cleaned;
        }
    }

    let hw = (pin.width_mm * 0.5).max(0.05);
    let hh = (pin.height_mm * 0.5).max(0.05);
    let shape = pin.shape.to_ascii_lowercase();

    if shape == "circle" || shape == "oval" {
        let segs = 24usize;
        let mut ring = Vec::with_capacity(segs);
        for k in 0..segs {
            let a = (k as f64 / segs as f64) * std::f64::consts::TAU;
            ring.push([pin.x_mm + hw * a.cos(), pin.y_mm + hh * a.sin()]);
        }
        return ring;
    }

    if shape == "oblong" {
        let cap_segs = 10usize;
        let mut ring = Vec::with_capacity(cap_segs * 2 + 2);
        if hw >= hh {
            let r = hh;
            let flat = (hw - r).max(0.0);
            for k in 0..=cap_segs {
                let a = -std::f64::consts::FRAC_PI_2
                    + (k as f64 / cap_segs as f64) * std::f64::consts::PI;
                ring.push([pin.x_mm + flat + r * a.cos(), pin.y_mm + r * a.sin()]);
            }
            for k in 0..=cap_segs {
                let a = std::f64::consts::FRAC_PI_2
                    + (k as f64 / cap_segs as f64) * std::f64::consts::PI;
                ring.push([pin.x_mm - flat + r * a.cos(), pin.y_mm + r * a.sin()]);
            }
        } else {
            let r = hw;
            let flat = (hh - r).max(0.0);
            for k in 0..=cap_segs {
                let a = (k as f64 / cap_segs as f64) * std::f64::consts::PI;
                ring.push([pin.x_mm + r * a.cos(), pin.y_mm + flat + r * a.sin()]);
            }
            for k in 0..=cap_segs {
                let a = std::f64::consts::PI
                    + (k as f64 / cap_segs as f64) * std::f64::consts::PI;
                ring.push([pin.x_mm + r * a.cos(), pin.y_mm - flat + r * a.sin()]);
            }
        }
        return ring;
    }

    if shape == "rounded_rect" {
        let r = (hw.min(hh) * 0.35).min(0.18).max(0.02);
        let ix = (hw - r).max(0.0);
        let iy = (hh - r).max(0.0);
        let corner_segs = 4usize;
        let corners: [(f64, f64, f64); 4] = [
            (ix, -iy, -std::f64::consts::FRAC_PI_2),
            (ix, iy, 0.0),
            (-ix, iy, std::f64::consts::FRAC_PI_2),
            (-ix, -iy, std::f64::consts::PI),
        ];
        let mut ring = Vec::with_capacity(4 * (corner_segs + 1));
        for (cx, cy, a0) in corners {
            for k in 0..=corner_segs {
                let a = a0 + (k as f64 / corner_segs as f64) * std::f64::consts::FRAC_PI_2;
                ring.push([pin.x_mm + cx + r * a.cos(), pin.y_mm + cy + r * a.sin()]);
            }
        }
        return ring;
    }

    if shape == "octagon" {
        let c = hw.min(hh) * 0.42;
        return vec![
            [pin.x_mm - hw + c, pin.y_mm - hh],
            [pin.x_mm + hw - c, pin.y_mm - hh],
            [pin.x_mm + hw, pin.y_mm - hh + c],
            [pin.x_mm + hw, pin.y_mm + hh - c],
            [pin.x_mm + hw - c, pin.y_mm + hh],
            [pin.x_mm - hw + c, pin.y_mm + hh],
            [pin.x_mm - hw, pin.y_mm + hh - c],
            [pin.x_mm - hw, pin.y_mm - hh + c],
        ];
    }

    vec![
        [pin.x_mm - hw, pin.y_mm - hh],
        [pin.x_mm + hw, pin.y_mm - hh],
        [pin.x_mm + hw, pin.y_mm + hh],
        [pin.x_mm - hw, pin.y_mm + hh],
    ]
}

/// Emit exact pad geometry (circle, oblong, rounded_rect, octagon, custom SHAPE, or rect) on its layer.
pub fn emit_pin_pad(pin: &DcIrPin, out_tris_xy: &mut Vec<f32>, out_walls: &mut Vec<f32>) {
    let ring = pin_outline_ring(pin);
    if ring.len() < 3 {
        return;
    }
    if pin.outline.len() >= 3 {
        // Custom Allegro SHAPE pads may be non-convex -> use full earcut triangulator
        let poly = DcIrPolygon {
            layer_index: pin.start_layer,
            outer: ring,
            holes: Vec::new(),
        };
        triangulate_polygon_with_holes(&poly, out_tris_xy, out_walls);
    } else {
        emit_convex_fan(&ring, out_tris_xy);
        emit_ring_walls(&ring, out_walls);
    }
}

/// Emit exact circular via pad annular ring (outer = pad_mm/2, inner drill hole = drill_mm/2)
/// on layers where the via connects.
pub fn emit_via_pad(via: &DcIrVia, out_tris_xy: &mut Vec<f32>, out_walls: &mut Vec<f32>) {
    let drill_r = (via.drill_mm * 0.5).max(0.025);
    let outer_r = (via.pad_mm * 0.5).max(drill_r + 0.03).max(0.06);
    let segs = 24usize;
    let mut outer = Vec::with_capacity(segs);
    for k in 0..segs {
        let a = (k as f64 / segs as f64) * std::f64::consts::TAU;
        outer.push([via.x_mm + outer_r * a.cos(), via.y_mm + outer_r * a.sin()]);
    }

    if outer_r > drill_r + 0.015 {
        let mut inner = Vec::with_capacity(segs);
        for k in 0..segs {
            let a = (k as f64 / segs as f64) * std::f64::consts::TAU;
            inner.push([via.x_mm + drill_r * a.cos(), via.y_mm + drill_r * a.sin()]);
        }
        // Build exact annular ring strip directly (zero triangulation ambiguity & ultra-fast!)
        for k in 0..segs {
            let kn = (k + 1) % segs;
            let o0 = outer[k];
            let o1 = outer[kn];
            let i0 = inner[k];
            let i1 = inner[kn];
            out_tris_xy.push(o0[0] as f32);
            out_tris_xy.push(o0[1] as f32);
            out_tris_xy.push(o1[0] as f32);
            out_tris_xy.push(o1[1] as f32);
            out_tris_xy.push(i1[0] as f32);
            out_tris_xy.push(i1[1] as f32);

            out_tris_xy.push(o0[0] as f32);
            out_tris_xy.push(o0[1] as f32);
            out_tris_xy.push(i1[0] as f32);
            out_tris_xy.push(i1[1] as f32);
            out_tris_xy.push(i0[0] as f32);
            out_tris_xy.push(i0[1] as f32);
        }
        emit_ring_walls(&outer, out_walls);
        inner.reverse(); // CW hole ring -> walls face cleanly into the drill bore
        emit_ring_walls(&inner, out_walls);
    } else {
        emit_convex_fan(&outer, out_tris_xy);
        emit_ring_walls(&outer, out_walls);
    }
}

fn emit_convex_fan(ring: &[[f64; 2]], out_tris_xy: &mut Vec<f32>) {
    if ring.len() < 3 {
        return;
    }
    let p0 = ring[0];
    for i in 1..ring.len() - 1 {
        let p1 = ring[i];
        let p2 = ring[i + 1];
        out_tris_xy.push(p0[0] as f32);
        out_tris_xy.push(p0[1] as f32);
        out_tris_xy.push(p1[0] as f32);
        out_tris_xy.push(p1[1] as f32);
        out_tris_xy.push(p2[0] as f32);
        out_tris_xy.push(p2[1] as f32);
    }
}

/// Subdivide only overly large triangles (longest edge > `max_edge`) by longest-edge bisection
/// so 3D relief mode (`reliefScale > 0`) bends smoothly across wide rectangular pours without
/// inflating vertex count on already-detailed BGA regions.
pub fn subdivide_large_triangles(tris_xy: &mut Vec<f32>, max_edge: f32, max_passes: usize) {
    let max_edge_sq = max_edge * max_edge;
    for _ in 0..max_passes {
        let mut changed = false;
        let mut next: Vec<f32> = Vec::with_capacity(tris_xy.len());
        for chunk in tris_xy.chunks_exact(6) {
            let (ax, ay) = (chunk[0], chunk[1]);
            let (bx, by) = (chunk[2], chunk[3]);
            let (cx, cy) = (chunk[4], chunk[5]);
            let d_ab = (bx - ax) * (bx - ax) + (by - ay) * (by - ay);
            let d_bc = (cx - bx) * (cx - bx) + (cy - by) * (cy - by);
            let d_ca = (ax - cx) * (ax - cx) + (ay - cy) * (ay - cy);
            let max_d = d_ab.max(d_bc).max(d_ca);
            if max_d <= max_edge_sq || next.len() > 240_000 {
                next.extend_from_slice(chunk);
                continue;
            }
            changed = true;
            if d_ab >= d_bc && d_ab >= d_ca {
                let (mx, my) = (0.5 * (ax + bx), 0.5 * (ay + by));
                next.extend_from_slice(&[ax, ay, mx, my, cx, cy, mx, my, bx, by, cx, cy]);
            } else if d_bc >= d_ab && d_bc >= d_ca {
                let (mx, my) = (0.5 * (bx + cx), 0.5 * (by + cy));
                next.extend_from_slice(&[ax, ay, bx, by, mx, my, ax, ay, mx, my, cx, cy]);
            } else {
                let (mx, my) = (0.5 * (cx + ax), 0.5 * (cy + ay));
                next.extend_from_slice(&[ax, ay, bx, by, mx, my, mx, my, bx, by, cx, cy]);
            }
        }
        *tris_xy = next;
        if !changed {
            break;
        }
    }
}

/// Extrapolate scalar field values outward from active copper (`mask == 1`) into empty
/// border cells (`mask == 0`) for `passes` iterations. Disconnected islands (`mask == 2`)
/// are NOT overwritten so they stay cleanly separated as muted grey islands.
/// Returns `(padded_field, padded_active_mask)` where `padded_active_mask[i] == 1` on
/// active copper + dilated border cells and `0` on disconnected islands & far empty space.
pub fn extrapolate_field_padding(
    field: &[f32],
    mask: &[u8],
    nx: usize,
    ny: usize,
    passes: usize,
) -> (Vec<f32>, Vec<u8>) {
    let mut cur = field.to_vec();
    let mut valid: Vec<u8> = mask.iter().map(|&m| if m == 1 { 1 } else { 0 }).collect();

    for _ in 0..passes {
        let mut next = cur.clone();
        let mut next_valid = valid.clone();
        for iy in 0..ny {
            let row = iy * nx;
            for ix in 0..nx {
                let idx = row + ix;
                if valid[idx] == 1 || mask[idx] == 2 {
                    continue;
                }
                let mut sum = 0.0f32;
                let mut cnt = 0.0f32;
                let dirs: [(isize, isize); 8] = [
                    (-1, 0),
                    (1, 0),
                    (0, -1),
                    (0, 1),
                    (-1, -1),
                    (1, -1),
                    (-1, 1),
                    (1, 1),
                ];
                for (dx, dy) in dirs {
                    let nx_i = ix as isize + dx;
                    let ny_i = iy as isize + dy;
                    if nx_i >= 0 && nx_i < nx as isize && ny_i >= 0 && ny_i < ny as isize {
                        let k = ny_i as usize * nx + nx_i as usize;
                        if valid[k] == 1 && cur[k].is_finite() {
                            let w = if dx == 0 || dy == 0 { 1.0 } else { 0.707 };
                            sum += cur[k] * w;
                            cnt += w;
                        }
                    }
                }
                if cnt > 0.0 {
                    next[idx] = sum / cnt;
                    next_valid[idx] = 1;
                }
            }
        }
        cur = next;
        valid = next_valid;
    }
    (cur, valid)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn earcut_preserves_exact_area_with_multiple_holes() {
        // 10x10 outer square (area 100) minus two 2x2 holes (area 8) => exact area 92
        let poly = DcIrPolygon {
            layer_index: 0,
            outer: vec![[0.0, 0.0], [10.0, 0.0], [10.0, 10.0], [0.0, 10.0]],
            holes: vec![
                vec![[2.0, 2.0], [4.0, 2.0], [4.0, 4.0], [2.0, 4.0]],
                vec![[6.0, 6.0], [8.0, 6.0], [8.0, 8.0], [6.0, 8.0]],
            ],
        };
        let mut tris = Vec::new();
        let mut walls = Vec::new();
        triangulate_polygon_with_holes(&poly, &mut tris, &mut walls);
        assert!(tris.len() >= 18);
        let mut area = 0.0f64;
        for chunk in tris.chunks_exact(6) {
            let a = [chunk[0] as f64, chunk[1] as f64];
            let b = [chunk[2] as f64, chunk[3] as f64];
            let c = [chunk[4] as f64, chunk[5] as f64];
            area += 0.5 * cross(a, b, c).abs();
        }
        assert!(
            (area - 92.0).abs() < 1e-3,
            "Triangulated area {area} != 92.0"
        );
    }

    #[test]
    fn earcut_handles_16_bga_circular_antipad_holes() {
        // 10x10mm BGA power pour with 4x4 grid of circular 12-gon antipad voids (r = 0.4mm)
        let mut holes = Vec::new();
        let r = 0.4f64;
        let segs = 12usize;
        let mut expected_hole_area = 0.0f64;
        for gy in 0..4 {
            for gx in 0..4 {
                let cx = 2.0 + gx as f64 * 2.0;
                let cy = 2.0 + gy as f64 * 2.0;
                let mut ring = Vec::with_capacity(segs);
                for k in 0..segs {
                    let a = (k as f64 / segs as f64) * std::f64::consts::TAU;
                    ring.push([cx + r * a.cos(), cy + r * a.sin()]);
                }
                expected_hole_area += signed_area(&ring).abs();
                holes.push(ring);
            }
        }
        let poly = DcIrPolygon {
            layer_index: 0,
            outer: vec![[0.0, 0.0], [10.0, 0.0], [10.0, 10.0], [0.0, 10.0]],
            holes,
        };
        let mut tris = Vec::new();
        let mut walls = Vec::new();
        triangulate_polygon_with_holes(&poly, &mut tris, &mut walls);
        let mut area = 0.0f64;
        for chunk in tris.chunks_exact(6) {
            let a = [chunk[0] as f64, chunk[1] as f64];
            let b = [chunk[2] as f64, chunk[3] as f64];
            let c = [chunk[4] as f64, chunk[5] as f64];
            area += 0.5 * cross(a, b, c).abs();
        }
        let expected = 100.0 - expected_hole_area;
        assert!(
            (area - expected).abs() < 1e-2,
            "16-hole BGA triangulated area {area:.4} != expected {expected:.4}"
        );
    }
}
