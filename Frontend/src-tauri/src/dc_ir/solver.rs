//! Pure-Rust 2.5D Finite Volume Method (FVM) DC IR Drop & Electro-Thermal Solver.
//!
//! Physics & Numerical Design:
//!   - 2D rasterized conductor mask per etch layer (exact outer polygon minus void/antipad holes,
//!     traces, pads, and via pads) -> immune to sliver/self-intersection triangulation crashes.
//!   - Strict FVM current conservation across planar faces with harmonic conductivity averaging.
//!   - Distributed multi-node via barrel coupling (eliminating single-node current singularity)
//!     spanning full stackup Z intervals across intermediate empty layers.
//!   - Exact Dirichlet elimination for ideal VRM voltage sources (zero penalty-stiffness distortion)
//!     plus optional series contact resistance node.
//!   - Symmetric Successive Over-Relaxation Preconditioned Conjugate Gradient (SSOR-PCG)
//!     for fast, deterministic convergence (||r||/||b|| < 1e-9).
//!   - Weakly coupled 2.5D steady-state thermal solver (Cu in-plane conduction + FR4 inter-layer
//!     conduction + via thermal bridges + surface convection) updating copper sigma(T).
//!   - Runtime self-verification: KCL conservation, power balance, dual-mesh convergence
//!     uncertainty estimation, worst-case manufacturing corner, and open-circuit fail-closed guard.

use std::{
    collections::{HashMap, VecDeque},
    time::Instant,
};

use base64::{engine::general_purpose::STANDARD as B64, Engine as _};

use crate::error::{CommandError, CommandResult};

use super::{
    pins_by_refdes, DcIrHotspot, DcIrLayerFieldResult, DcIrMeshQuality, DcIrNetGeometry,
    DcIrPolygon, DcIrSolveResult, DcIrSolverOptions, DcIrStreamline, DcIrStreamlinePoint,
    DcIrSummaryStats, DcIrTerminalResult, DcIrTerminalRole, DcIrTerminalSpec,
    DcIrVerificationReport, DcIrViaResult,
};

const COPPER_ALPHA_PER_C: f64 = 0.00393; // Temperature coefficient of copper at 20 C
const COPPER_K_W_MK: f64 = 385.0; // Copper thermal conductivity W/(m*K)
const FR4_K_W_MK: f64 = 0.35; // FR4 through-plane thermal conductivity W/(m*K)
const OUTER_H_CONV_W_M2K: f64 = 16.0; // Effective natural convection + radiation W/(m^2*K)
const INNER_H_SPREAD_W_M2K: f64 = 6.0; // Lateral dielectric heat spreading to adjacent board mass

// =============================================================================
// Sparse Symmetric CSR Matrix & SSOR-PCG Solver
// =============================================================================

struct CsrMatrix {
    n: usize,
    row_ptr: Vec<usize>,
    col_idx: Vec<usize>,
    values: Vec<f64>,
    diag: Vec<f64>,
}

impl CsrMatrix {
    fn from_adj(n: usize, mut adj: Vec<Vec<(usize, f64)>>) -> Self {
        let mut row_ptr = Vec::with_capacity(n + 1);
        let mut col_idx = Vec::new();
        let mut values = Vec::new();
        let mut diag = vec![0.0; n];
        row_ptr.push(0);

        for (i, row) in adj.iter_mut().enumerate() {
            row.sort_unstable_by_key(|&(c, _)| c);
            // Merge duplicate column entries
            let mut write = 0usize;
            for read in 0..row.len() {
                let (c, v) = row[read];
                if write > 0 && row[write - 1].0 == c {
                    row[write - 1].1 += v;
                } else {
                    row[write] = (c, v);
                    write += 1;
                }
            }
            row.truncate(write);
            for &(c, v) in row.iter() {
                if c == i {
                    diag[i] = v;
                }
                col_idx.push(c);
                values.push(v);
            }
            row_ptr.push(col_idx.len());
        }

        Self {
            n,
            row_ptr,
            col_idx,
            values,
            diag,
        }
    }

    fn spmv(&self, x: &[f64], y: &mut [f64]) {
        for i in 0..self.n {
            let start = self.row_ptr[i];
            let end = self.row_ptr[i + 1];
            let mut sum = 0.0;
            for k in start..end {
                sum += self.values[k] * x[self.col_idx[k]];
            }
            y[i] = sum;
        }
    }

    /// Apply Symmetric Gauss-Seidel (SSOR) preconditioner z = M^{-1} r with relaxation omega.
    fn apply_ssor(&self, r: &[f64], z: &mut [f64], omega: f64) {
        let n = self.n;
        // Forward sweep: (D/w + L) y = r
        for i in 0..n {
            let mut sum = r[i];
            let start = self.row_ptr[i];
            let end = self.row_ptr[i + 1];
            for k in start..end {
                let c = self.col_idx[k];
                if c >= i {
                    break;
                }
                sum -= self.values[k] * z[c];
            }
            let d = self.diag[i];
            z[i] = if d.abs() > 1e-30 {
                (omega * sum) / d
            } else {
                0.0
            };
        }
        // Scale middle diagonal factor: y <- ((2-w)/w) * D * y
        let scale = (2.0 - omega) / omega;
        for i in 0..n {
            z[i] *= scale * self.diag[i];
        }
        // Backward sweep: (D/w + U) z = y
        for i in (0..n).rev() {
            let mut sum = z[i];
            let start = self.row_ptr[i];
            let end = self.row_ptr[i + 1];
            for k in (start..end).rev() {
                let c = self.col_idx[k];
                if c <= i {
                    break;
                }
                sum -= self.values[k] * z[c];
            }
            let d = self.diag[i];
            z[i] = if d.abs() > 1e-30 {
                (omega * sum) / d
            } else {
                0.0
            };
        }
    }
}

fn dot(a: &[f64], b: &[f64]) -> f64 {
    let mut s = 0.0;
    for i in 0..a.len() {
        s += a[i] * b[i];
    }
    s
}

fn solve_pcg_ssor(
    mat: &CsrMatrix,
    rhs: &[f64],
    x: &mut [f64],
    tol: f64,
    max_iter: usize,
) -> (usize, f64) {
    let n = mat.n;
    if n == 0 {
        return (0, 0.0);
    }

    let b_norm = dot(rhs, rhs).sqrt();
    if b_norm < 1e-30 {
        for v in x.iter_mut() {
            *v = 0.0;
        }
        return (0, 0.0);
    }

    let mut r = vec![0.0; n];
    let mut z = vec![0.0; n];
    let mut p = vec![0.0; n];
    let mut ap = vec![0.0; n];

    mat.spmv(x, &mut ap);
    for i in 0..n {
        r[i] = rhs[i] - ap[i];
    }
    let mut r_norm = dot(&r, &r).sqrt();
    if r_norm / b_norm <= tol {
        return (0, r_norm / b_norm);
    }

    let omega = 1.35;
    mat.apply_ssor(&r, &mut z, omega);
    p.copy_from_slice(&z);
    let mut rz_old = dot(&r, &z);

    let mut iters = 0usize;
    for iter in 1..=max_iter {
        iters = iter;
        mat.spmv(&p, &mut ap);
        let p_ap = dot(&p, &ap);
        if p_ap <= 1e-30 {
            break;
        }
        let alpha = rz_old / p_ap;
        for i in 0..n {
            x[i] += alpha * p[i];
            r[i] -= alpha * ap[i];
        }
        r_norm = dot(&r, &r).sqrt();
        if r_norm / b_norm <= tol {
            return (iters, r_norm / b_norm);
        }
        mat.apply_ssor(&r, &mut z, omega);
        let rz_new = dot(&r, &z);
        if rz_old.abs() <= 1e-30 {
            break;
        }
        let beta = rz_new / rz_old;
        for i in 0..n {
            p[i] = z[i] + beta * p[i];
        }
        rz_old = rz_new;
    }

    (iters, r_norm / b_norm)
}

// =============================================================================
// 2D Conductor Mask Rasterizer (Exact Outer Polygon minus Holes + Traces + Pads)
// =============================================================================

fn point_in_ring(x: f64, y: f64, ring: &[[f64; 2]]) -> bool {
    let n = ring.len();
    if n < 3 {
        return false;
    }
    let mut inside = false;
    let mut j = n - 1;
    for i in 0..n {
        let (xi, yi) = (ring[i][0], ring[i][1]);
        let (xj, yj) = (ring[j][0], ring[j][1]);
        let intersects = ((yi > y) != (yj > y))
            && (x < (xj - xi) * (y - yi) / (yj - yi) + xi);
        if intersects {
            inside = !inside;
        }
        j = i;
    }
    inside
}

fn ring_bbox(ring: &[[f64; 2]]) -> Option<[f64; 4]> {
    let first = ring.first()?;
    let mut min_x = first[0];
    let mut min_y = first[1];
    let mut max_x = first[0];
    let mut max_y = first[1];
    for p in ring.iter().skip(1) {
        if p[0] < min_x {
            min_x = p[0];
        }
        if p[1] < min_y {
            min_y = p[1];
        }
        if p[0] > max_x {
            max_x = p[0];
        }
        if p[1] > max_y {
            max_y = p[1];
        }
    }
    Some([min_x, min_y, max_x, max_y])
}

fn rasterize_polygon(
    poly: &DcIrPolygon,
    origin_x: f64,
    origin_y: f64,
    pitch: f64,
    nx: usize,
    ny: usize,
    layer_mask: &mut [u8],
) {
    let Some(bb) = ring_bbox(&poly.outer) else {
        return;
    };
    let ix0 = (((bb[0] - origin_x) / pitch).floor() as isize).clamp(0, nx as isize - 1) as usize;
    let ix1 = (((bb[2] - origin_x) / pitch).ceil() as isize).clamp(0, nx as isize - 1) as usize;
    let iy0 = (((bb[1] - origin_y) / pitch).floor() as isize).clamp(0, ny as isize - 1) as usize;
    let iy1 = (((bb[3] - origin_y) / pitch).ceil() as isize).clamp(0, ny as isize - 1) as usize;

    let hole_bboxes: Vec<Option<[f64; 4]>> = poly.holes.iter().map(|h| ring_bbox(h)).collect();

    for iy in iy0..=iy1 {
        let cy = origin_y + (iy as f64 + 0.5) * pitch;
        let row_off = iy * nx;
        for ix in ix0..=ix1 {
            let cx = origin_x + (ix as f64 + 0.5) * pitch;
            if !point_in_ring(cx, cy, &poly.outer) {
                continue;
            }
            let mut in_hole = false;
            for (hi, hole) in poly.holes.iter().enumerate() {
                if let Some(hbb) = hole_bboxes[hi] {
                    if cx >= hbb[0] && cx <= hbb[2] && cy >= hbb[1] && cy <= hbb[3] {
                        if point_in_ring(cx, cy, hole) {
                            in_hole = true;
                            break;
                        }
                    }
                }
            }
            if !in_hole {
                layer_mask[row_off + ix] = 1;
            }
        }
    }
}

fn dist_sq_point_to_segment(px: f64, py: f64, x1: f64, y1: f64, x2: f64, y2: f64) -> f64 {
    let dx = x2 - x1;
    let dy = y2 - y1;
    let len_sq = dx * dx + dy * dy;
    if len_sq < 1e-12 {
        let ex = px - x1;
        let ey = py - y1;
        return ex * ex + ey * ey;
    }
    let t = (((px - x1) * dx + (py - y1) * dy) / len_sq).clamp(0.0, 1.0);
    let proj_x = x1 + t * dx;
    let proj_y = y1 + t * dy;
    let ex = px - proj_x;
    let ey = py - proj_y;
    ex * ex + ey * ey
}

fn rasterize_trace(
    x1: f64,
    y1: f64,
    x2: f64,
    y2: f64,
    width_mm: f64,
    origin_x: f64,
    origin_y: f64,
    pitch: f64,
    nx: usize,
    ny: usize,
    layer_mask: &mut [u8],
) {
    let r = (width_mm * 0.5).max(pitch * 0.55);
    let r_sq = r * r;
    let min_x = x1.min(x2) - r;
    let max_x = x1.max(x2) + r;
    let min_y = y1.min(y2) - r;
    let max_y = y1.max(y2) + r;

    let ix0 = (((min_x - origin_x) / pitch).floor() as isize).clamp(0, nx as isize - 1) as usize;
    let ix1 = (((max_x - origin_x) / pitch).ceil() as isize).clamp(0, nx as isize - 1) as usize;
    let iy0 = (((min_y - origin_y) / pitch).floor() as isize).clamp(0, ny as isize - 1) as usize;
    let iy1 = (((max_y - origin_y) / pitch).ceil() as isize).clamp(0, ny as isize - 1) as usize;

    for iy in iy0..=iy1 {
        let cy = origin_y + (iy as f64 + 0.5) * pitch;
        let row_off = iy * nx;
        for ix in ix0..=ix1 {
            let cx = origin_x + (ix as f64 + 0.5) * pitch;
            if dist_sq_point_to_segment(cx, cy, x1, y1, x2, y2) <= r_sq {
                layer_mask[row_off + ix] = 1;
            }
        }
    }
}

fn rasterize_disc(
    cx_mm: f64,
    cy_mm: f64,
    radius_mm: f64,
    origin_x: f64,
    origin_y: f64,
    pitch: f64,
    nx: usize,
    ny: usize,
    layer_mask: &mut [u8],
) -> Vec<(usize, usize)> {
    let r = radius_mm.max(pitch * 0.65);
    let r_sq = r * r;
    let ix0 = (((cx_mm - r - origin_x) / pitch).floor() as isize).clamp(0, nx as isize - 1) as usize;
    let ix1 = (((cx_mm + r - origin_x) / pitch).ceil() as isize).clamp(0, nx as isize - 1) as usize;
    let iy0 = (((cy_mm - r - origin_y) / pitch).floor() as isize).clamp(0, ny as isize - 1) as usize;
    let iy1 = (((cy_mm + r - origin_y) / pitch).ceil() as isize).clamp(0, ny as isize - 1) as usize;

    let mut cells = Vec::new();
    for iy in iy0..=iy1 {
        let cy = origin_y + (iy as f64 + 0.5) * pitch;
        let row_off = iy * nx;
        for ix in ix0..=ix1 {
            let cx = origin_x + (ix as f64 + 0.5) * pitch;
            let dx = cx - cx_mm;
            let dy = cy - cy_mm;
            if dx * dx + dy * dy <= r_sq {
                layer_mask[row_off + ix] = 1;
                cells.push((ix, iy));
            }
        }
    }
    if cells.is_empty() {
        let ix = (((cx_mm - origin_x) / pitch).floor() as isize).clamp(0, nx as isize - 1) as usize;
        let iy = (((cy_mm - origin_y) / pitch).floor() as isize).clamp(0, ny as isize - 1) as usize;
        layer_mask[iy * nx + ix] = 1;
        cells.push((ix, iy));
    }
    cells
}

fn rasterize_rect_pad(
    cx_mm: f64,
    cy_mm: f64,
    w_mm: f64,
    h_mm: f64,
    origin_x: f64,
    origin_y: f64,
    pitch: f64,
    nx: usize,
    ny: usize,
    layer_mask: &mut [u8],
) -> Vec<(usize, usize)> {
    let hw = (w_mm * 0.5).max(pitch * 0.55);
    let hh = (h_mm * 0.5).max(pitch * 0.55);
    let ix0 = (((cx_mm - hw - origin_x) / pitch).floor() as isize).clamp(0, nx as isize - 1) as usize;
    let ix1 = (((cx_mm + hw - origin_x) / pitch).ceil() as isize).clamp(0, nx as isize - 1) as usize;
    let iy0 = (((cy_mm - hh - origin_y) / pitch).floor() as isize).clamp(0, ny as isize - 1) as usize;
    let iy1 = (((cy_mm + hh - origin_y) / pitch).ceil() as isize).clamp(0, ny as isize - 1) as usize;

    let mut cells = Vec::new();
    for iy in iy0..=iy1 {
        let cy = origin_y + (iy as f64 + 0.5) * pitch;
        let row_off = iy * nx;
        for ix in ix0..=ix1 {
            let cx = origin_x + (ix as f64 + 0.5) * pitch;
            if (cx - cx_mm).abs() <= hw && (cy - cy_mm).abs() <= hh {
                layer_mask[row_off + ix] = 1;
                cells.push((ix, iy));
            }
        }
    }
    if cells.is_empty() {
        let ix = (((cx_mm - origin_x) / pitch).floor() as isize).clamp(0, nx as isize - 1) as usize;
        let iy = (((cy_mm - origin_y) / pitch).floor() as isize).clamp(0, ny as isize - 1) as usize;
        layer_mask[iy * nx + ix] = 1;
        cells.push((ix, iy));
    }
    cells
}

// =============================================================================
// Core Physical Engine
// =============================================================================

struct CoreSolveOutput {
    origin_x: f64,
    origin_y: f64,
    pitch_mm: f64,
    nx: usize,
    ny: usize,
    total_stackup_height_mm: f64,
    layer_results: Vec<DcIrLayerFieldResult>,
    via_results: Vec<DcIrViaResult>,
    terminal_results: Vec<DcIrTerminalResult>,
    hotspots: Vec<DcIrHotspot>,
    streamlines: Vec<DcIrStreamline>,
    summary: DcIrSummaryStats,
    kcl_error_pct: f64,
    power_balance_error_pct: f64,
    linear_residual: f64,
    pcg_iterations: usize,
    thermal_iterations: usize,
    disconnected_island_cells: usize,
    warnings: Vec<String>,
}

fn compute_net_bbox(geom: &DcIrNetGeometry) -> [f64; 4] {
    let mut min_x = f64::INFINITY;
    let mut min_y = f64::INFINITY;
    let mut max_x = f64::NEG_INFINITY;
    let mut max_y = f64::NEG_INFINITY;

    let mut expand = |x: f64, y: f64| {
        if x.is_finite() && y.is_finite() {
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
        }
    };

    for shp in &geom.shapes {
        for p in &shp.outer {
            expand(p[0], p[1]);
        }
    }
    for tr in &geom.traces {
        let r = tr.width_mm * 0.5;
        expand(tr.x1 - r, tr.y1 - r);
        expand(tr.x1 + r, tr.y1 + r);
        expand(tr.x2 - r, tr.y2 - r);
        expand(tr.x2 + r, tr.y2 + r);
    }
    for v in &geom.vias {
        let r = v.pad_mm * 0.5;
        expand(v.x_mm - r, v.y_mm - r);
        expand(v.x_mm + r, v.y_mm + r);
    }
    for p in &geom.pins {
        expand(p.x_mm - p.width_mm * 0.5, p.y_mm - p.height_mm * 0.5);
        expand(p.x_mm + p.width_mm * 0.5, p.y_mm + p.height_mm * 0.5);
    }

    if !min_x.is_finite() || !max_x.is_finite() || max_x <= min_x || max_y <= min_y {
        return geom.board_bbox_mm;
    }

    let pad = ((max_x - min_x).max(max_y - min_y) * 0.03).clamp(0.4, 2.0);
    [min_x - pad, min_y - pad, max_x + pad, max_y + pad]
}

fn ipc2152_via_limit_a(drill_mm: f64, plating_um: f64, solid_filled: bool, temp_rise_c: f64) -> f64 {
    let area_mm2 = via_copper_area_m2(drill_mm, plating_um, solid_filled) * 1e6;
    let area_mil2 = (area_mm2 * 1550.0031).max(0.5);
    let dt = temp_rise_c.clamp(5.0, 80.0);
    // IPC-2152 internal/via conservative thermal derating factor (0.72x external baseline)
    0.048 * 0.72 * dt.powf(0.44) * area_mil2.powf(0.725)
}

fn via_copper_area_m2(drill_mm: f64, plating_um: f64, solid_filled: bool) -> f64 {
    let d_m = (drill_mm.max(0.08)) * 1e-3;
    let r_m = d_m * 0.5;
    let tp_m = (plating_um.clamp(5.0, 200.0)) * 1e-6;
    if solid_filled || tp_m >= r_m {
        std::f64::consts::PI * r_m * r_m
    } else {
        std::f64::consts::PI * (d_m * tp_m - tp_m * tp_m)
    }
}

fn copper_sigma(sigma_20: f64, temp_c: f64) -> f64 {
    let denom = (1.0 + COPPER_ALPHA_PER_C * (temp_c - 20.0)).max(0.25);
    sigma_20 / denom
}

fn encode_f32_b64(vals: &[f32]) -> String {
    let mut bytes = Vec::with_capacity(vals.len() * 4);
    for &v in vals {
        bytes.extend_from_slice(&v.to_le_bytes());
    }
    B64.encode(bytes)
}

fn run_core_solve(
    geom: &DcIrNetGeometry,
    terminals: &[DcIrTerminalSpec],
    options: &DcIrSolverOptions,
    target_max_dim: usize,
    copper_thickness_scale: f64,
    emit_fields: bool,
) -> CommandResult<CoreSolveOutput> {
    let started = Instant::now();
    if geom.layers.is_empty() {
        return Err(CommandError::new(
            "DCIR_NO_LAYERS",
            "Stackup has no conductive layers.",
            "Stackup has no conductive layers.",
        ));
    }

    let vrm_specs: Vec<&DcIrTerminalSpec> = terminals
        .iter()
        .filter(|t| t.role == DcIrTerminalRole::Vrm)
        .collect();
    let sink_specs: Vec<&DcIrTerminalSpec> = terminals
        .iter()
        .filter(|t| t.role == DcIrTerminalRole::Sink && t.current_a > 1e-6)
        .collect();

    if vrm_specs.is_empty() {
        return Err(CommandError::new(
            "DCIR_NO_VRM",
            "Assign at least one VRM voltage source component before solving.",
            "Assign at least one VRM voltage source component before solving.",
        ));
    }
    if sink_specs.is_empty() {
        return Err(CommandError::new(
            "DCIR_NO_SINK",
            "Assign at least one Sink load component with current > 0 A before solving.",
            "Assign at least one Sink load component with current > 0 A before solving.",
        ));
    }

    let n_layers = geom.layers.len();
    let net_bbox = compute_net_bbox(geom);
    let span_x = (net_bbox[2] - net_bbox[0]).max(1.0);
    let span_y = (net_bbox[3] - net_bbox[1]).max(1.0);
    let max_span = span_x.max(span_y);
    let pitch_mm = (max_span / (target_max_dim.max(24) as f64)).clamp(0.04, 2.0);
    let nx = ((span_x / pitch_mm).ceil() as usize).clamp(12, 320);
    let ny = ((span_y / pitch_mm).ceil() as usize).clamp(12, 320);
    let origin_x = net_bbox[0];
    let origin_y = net_bbox[1];
    let n_grid = nx * ny;

    // 1. Rasterize copper mask per layer
    let mut masks: Vec<Vec<u8>> = vec![vec![0u8; n_grid]; n_layers];
    for shp in &geom.shapes {
        if shp.layer_index < n_layers {
            rasterize_polygon(
                shp,
                origin_x,
                origin_y,
                pitch_mm,
                nx,
                ny,
                &mut masks[shp.layer_index],
            );
        }
    }
    for tr in &geom.traces {
        if tr.layer_index < n_layers {
            rasterize_trace(
                tr.x1,
                tr.y1,
                tr.x2,
                tr.y2,
                tr.width_mm,
                origin_x,
                origin_y,
                pitch_mm,
                nx,
                ny,
                &mut masks[tr.layer_index],
            );
        }
    }

    // Track which layers each via actually couples to copper (and rasterize via pads on layers that already have copper or at ends)
    let mut via_layer_cells: Vec<Vec<Vec<(usize, usize)>>> =
        vec![vec![Vec::new(); n_layers]; geom.vias.len()];

    for (vi, via) in geom.vias.iter().enumerate() {
        let s = via.start_layer.min(n_layers - 1);
        let e = via.end_layer.min(n_layers - 1).max(s);
        let pad_r = (via.pad_mm * 0.5).max(via.drill_mm * 0.65).max(pitch_mm * 0.75);
        for l in s..=e {
            // Always rasterize via pads at its own start & end layers so stacked/staggered
            // HDI microvias (e.g. L1-L2 + L2-L3 + L3-L10) form exact continuous inter-layer bridges.
            // On intermediate traversed layers, couple only if existing copper is present.
            let is_endpoint = l == s || l == e;
            let mut touches_copper = is_endpoint;
            if !touches_copper {
                let ix_c =
                    (((via.x_mm - origin_x) / pitch_mm).floor() as isize).clamp(0, nx as isize - 1)
                        as usize;
                let iy_c =
                    (((via.y_mm - origin_y) / pitch_mm).floor() as isize).clamp(0, ny as isize - 1)
                        as usize;
                let search_r = ((pad_r / pitch_mm).ceil() as isize).max(1);
                'probe: for dy in -search_r..=search_r {
                    let yy = iy_c as isize + dy;
                    if yy < 0 || yy >= ny as isize {
                        continue;
                    }
                    for dx in -search_r..=search_r {
                        let xx = ix_c as isize + dx;
                        if xx < 0 || xx >= nx as isize {
                            continue;
                        }
                        if masks[l][yy as usize * nx + xx as usize] == 1 {
                            touches_copper = true;
                            break 'probe;
                        }
                    }
                }
            }
            if touches_copper {
                let cells = rasterize_disc(
                    via.x_mm,
                    via.y_mm,
                    pad_r,
                    origin_x,
                    origin_y,
                    pitch_mm,
                    nx,
                    ny,
                    &mut masks[l],
                );
                via_layer_cells[vi][l] = cells;
            }
        }
    }

    // Rasterize terminal pins and record cell sets per terminal
    let pin_map = pins_by_refdes(geom);
    let mut terminal_cells: Vec<Vec<(usize, usize, usize)>> = vec![Vec::new(); terminals.len()];
    let mut through_pin_bridges: Vec<(usize, usize, Vec<(usize, usize)>)> = Vec::new();

    for (ti, term) in terminals.iter().enumerate() {
        if term.role == DcIrTerminalRole::Passive {
            continue;
        }
        let Some(pins) = pin_map.get(&term.refdes) else {
            continue;
        };
        let mut seen_key = HashMap::<(usize, usize, usize), ()>::new();
        for p in pins {
            let s = p.start_layer.min(n_layers - 1);
            let e = p.end_layer.min(n_layers - 1).max(s);
            let mut pin_layer_cells_top = Vec::new();
            for l in s..=e {
                let cells = if p.shape.eq_ignore_ascii_case("circle") {
                    rasterize_disc(
                        p.x_mm,
                        p.y_mm,
                        (p.width_mm.max(p.height_mm) * 0.5).max(pitch_mm * 0.6),
                        origin_x,
                        origin_y,
                        pitch_mm,
                        nx,
                        ny,
                        &mut masks[l],
                    )
                } else {
                    rasterize_rect_pad(
                        p.x_mm,
                        p.y_mm,
                        p.width_mm,
                        p.height_mm,
                        origin_x,
                        origin_y,
                        pitch_mm,
                        nx,
                        ny,
                        &mut masks[l],
                    )
                };
                if l == s {
                    pin_layer_cells_top = cells.clone();
                }
                for &(ix, iy) in &cells {
                    if seen_key.insert((l, ix, iy), ()).is_none() {
                        terminal_cells[ti].push((l, ix, iy));
                    }
                }
            }
            if p.is_through && e > s && !pin_layer_cells_top.is_empty() {
                through_pin_bridges.push((s, e, pin_layer_cells_top));
            }
        }
    }

    // 2. Connectivity BFS from all VRM cells (prevents floating island singular matrices!)
    let mut reachable: Vec<Vec<bool>> = vec![vec![false; n_grid]; n_layers];
    let mut queue: VecDeque<(usize, usize, usize)> = VecDeque::new();

    for (ti, term) in terminals.iter().enumerate() {
        if term.role == DcIrTerminalRole::Vrm {
            for &(l, ix, iy) in &terminal_cells[ti] {
                let idx = iy * nx + ix;
                if masks[l][idx] == 1 && !reachable[l][idx] {
                    reachable[l][idx] = true;
                    queue.push_back((l, ix, iy));
                }
            }
        }
    }

    // Map each grid cell to incident vias for fast 3D BFS traversal
    let mut cell_to_vias: Vec<HashMap<usize, Vec<usize>>> =
        (0..n_layers).map(|_| HashMap::new()).collect();
    for (vi, per_layer) in via_layer_cells.iter().enumerate() {
        let active_layer_count = per_layer.iter().filter(|c| !c.is_empty()).count();
        if active_layer_count >= 2 {
            for (l, cells) in per_layer.iter().enumerate() {
                for &(ix, iy) in cells {
                    cell_to_vias[l].entry(iy * nx + ix).or_default().push(vi);
                }
            }
        }
    }
    let mut visited_via = vec![false; geom.vias.len()];

    while let Some((l, ix, iy)) = queue.pop_front() {
        let idx = iy * nx + ix;
        // 4 planar neighbors
        if ix > 0 && masks[l][idx - 1] == 1 && !reachable[l][idx - 1] {
            reachable[l][idx - 1] = true;
            queue.push_back((l, ix - 1, iy));
        }
        if ix + 1 < nx && masks[l][idx + 1] == 1 && !reachable[l][idx + 1] {
            reachable[l][idx + 1] = true;
            queue.push_back((l, ix + 1, iy));
        }
        if iy > 0 && masks[l][idx - nx] == 1 && !reachable[l][idx - nx] {
            reachable[l][idx - nx] = true;
            queue.push_back((l, ix, iy - 1));
        }
        if iy + 1 < ny && masks[l][idx + nx] == 1 && !reachable[l][idx + nx] {
            reachable[l][idx + nx] = true;
            queue.push_back((l, ix, iy + 1));
        }
        // Jump across vias
        if let Some(vlist) = cell_to_vias[l].get(&idx) {
            for &vi in vlist {
                if visited_via[vi] {
                    continue;
                }
                visited_via[vi] = true;
                for (nl, cells) in via_layer_cells[vi].iter().enumerate() {
                    for &(nix, niy) in cells {
                        let nidx = niy * nx + nix;
                        if masks[nl][nidx] == 1 && !reachable[nl][nidx] {
                            reachable[nl][nidx] = true;
                            queue.push_back((nl, nix, niy));
                        }
                    }
                }
            }
        }
    }

    // Fail-closed open-circuit check for every Sink!
    for (ti, term) in terminals.iter().enumerate() {
        if term.role == DcIrTerminalRole::Sink && term.current_a > 1e-6 {
            let connected = terminal_cells[ti]
                .iter()
                .any(|&(l, ix, iy)| reachable[l][iy * nx + ix]);
            if !connected {
                let vrm_names: Vec<&str> = vrm_specs.iter().map(|v| v.refdes.as_str()).collect();
                let msg = format!(
                    "Net '{}' open-circuit: load '{}' ({:.2} A) has no continuous copper/via path to VRM [{}]. Check unrouted ratsnest, blind/buried via transitions, or set disconnected loads to Ignore.",
                    geom.net_name,
                    term.refdes,
                    term.current_a,
                    vrm_names.join(", ")
                );
                return Err(CommandError::new("DCIR_OPEN_CIRCUIT", msg.clone(), msg));
            }
        }
    }

    // Mark unreachable islands as mask = 2 and build compact cell node indices
    let mut cell_node_id: Vec<Vec<i32>> = vec![vec![-1; n_grid]; n_layers];
    let mut node_coords: Vec<(usize, usize, usize)> = Vec::new();
    let mut disconnected_island_cells = 0usize;

    for l in 0..n_layers {
        for iy in 0..ny {
            let row_off = iy * nx;
            for ix in 0..nx {
                let idx = row_off + ix;
                if masks[l][idx] == 1 {
                    if reachable[l][idx] {
                        cell_node_id[l][idx] = node_coords.len() as i32;
                        node_coords.push((l, ix, iy));
                    } else {
                        masks[l][idx] = 2;
                        disconnected_island_cells += 1;
                    }
                }
            }
        }
    }

    let n_cell_nodes = node_coords.len();
    if n_cell_nodes == 0 {
        return Err(CommandError::new(
            "DCIR_EMPTY_COPPER",
            "No connected copper cells found for this net.",
            "No connected copper cells found for this net.",
        ));
    }

    // Assign dedicated barrel nodes for every active via spanning >= 2 layers
    struct ActiveViaModel {
        via_idx: usize,
        start_layer: usize,
        end_layer: usize,
        /// For each layer in `start_layer..=end_layer`: (global_node_id, coupled_cell_nodes)
        layer_nodes: Vec<(usize, usize, Vec<usize>)>,
        area_m2: f64,
        pad_r_m: f64,
        drill_r_m: f64,
    }

    let mut active_vias: Vec<ActiveViaModel> = Vec::new();
    let mut next_node_id = n_cell_nodes;

    for (vi, via) in geom.vias.iter().enumerate() {
        let s = via.start_layer.min(n_layers - 1);
        let e = via.end_layer.min(n_layers - 1).max(s);
        let mut coupled_per_layer: Vec<(usize, Vec<usize>)> = Vec::new();
        let mut connected_layers = 0usize;
        for l in s..=e {
            let mut cnodes = Vec::new();
            for &(ix, iy) in &via_layer_cells[vi][l] {
                let nid = cell_node_id[l][iy * nx + ix];
                if nid >= 0 {
                    cnodes.push(nid as usize);
                }
            }
            if !cnodes.is_empty() {
                connected_layers += 1;
            }
            coupled_per_layer.push((l, cnodes));
        }
        if connected_layers >= 2 {
            let mut layer_nodes = Vec::with_capacity(coupled_per_layer.len());
            for (l, cnodes) in coupled_per_layer {
                let nid = next_node_id;
                next_node_id += 1;
                layer_nodes.push((l, nid, cnodes));
            }
            let area_m2 = via_copper_area_m2(
                via.drill_mm,
                options.via_plating_um,
                options.solid_filled_vias,
            );
            active_vias.push(ActiveViaModel {
                via_idx: vi,
                start_layer: s,
                end_layer: e,
                layer_nodes,
                area_m2,
                pad_r_m: (via.pad_mm * 0.5).max(via.drill_mm * 0.65) * 1e-3,
                drill_r_m: (via.drill_mm * 0.5).max(0.05) * 1e-3,
            });
        }
    }

    // Exact Dirichlet map for VRM terminals (or series-resistance VRM bus node)
    let mut dirichlet_v: Vec<Option<f64>> = vec![None; next_node_id];
    let mut vrm_node_groups: Vec<(usize, f64, Vec<usize>)> = Vec::new(); // (terminal_idx, voltage_v, cell_nodes)
    let mut sink_node_groups: Vec<(usize, f64, Vec<usize>)> = Vec::new(); // (terminal_idx, current_a, cell_nodes)

    // If a VRM has contact_mohm > 0, we connect an ideal Dirichlet voltage node via G_contact to a bus node
    let mut vrm_series_links: Vec<(usize, f64, f64, Vec<usize>)> = Vec::new(); // (bus_node, v_ideal, g_contact, cell_nodes)

    for (ti, term) in terminals.iter().enumerate() {
        if term.role == DcIrTerminalRole::Vrm {
            let mut nodes = Vec::new();
            for &(l, ix, iy) in &terminal_cells[ti] {
                let nid = cell_node_id[l][iy * nx + ix];
                if nid >= 0 {
                    nodes.push(nid as usize);
                }
            }
            if nodes.is_empty() {
                continue;
            }
            if term.contact_mohm > 1e-4 {
                let bus_nid = next_node_id;
                next_node_id += 1;
                dirichlet_v.push(None);
                let g_contact = 1000.0 / term.contact_mohm;
                vrm_series_links.push((bus_nid, term.voltage_v, g_contact, nodes.clone()));
            } else {
                for &nid in &nodes {
                    dirichlet_v[nid] = Some(term.voltage_v);
                }
            }
            vrm_node_groups.push((ti, term.voltage_v, nodes));
        } else if term.role == DcIrTerminalRole::Sink && term.current_a > 1e-6 {
            let mut nodes = Vec::new();
            for &(l, ix, iy) in &terminal_cells[ti] {
                let nid = cell_node_id[l][iy * nx + ix];
                if nid >= 0 {
                    nodes.push(nid as usize);
                }
            }
            if !nodes.is_empty() {
                sink_node_groups.push((ti, term.current_a, nodes));
            }
        }
    }

    let total_nodes = next_node_id;
    let nominal_v = vrm_node_groups
        .first()
        .map(|g| g.1)
        .unwrap_or(geom.nominal_voltage_v);

    // Build free-DOF mapping (excluding exact Dirichlet nodes)
    let mut node_to_dof: Vec<i32> = vec![-1; total_nodes];
    let mut dof_to_node: Vec<usize> = Vec::with_capacity(total_nodes);
    for nid in 0..total_nodes {
        if dirichlet_v[nid].is_none() {
            node_to_dof[nid] = dof_to_node.len() as i32;
            dof_to_node.push(nid);
        }
    }
    let n_dof = dof_to_node.len();

    // Per-layer copper thickness in meters (scaled for corner analysis when requested)
    let layer_thk_m: Vec<f64> = geom
        .layers
        .iter()
        .map(|l| (l.thickness_mm.max(0.005) * copper_thickness_scale) * 1e-3)
        .collect();
    let layer_z_m: Vec<f64> = geom.layers.iter().map(|l| l.z_mm * 1e-3).collect();
    let total_stackup_height_mm = geom
        .layers
        .last()
        .map(|l| l.z_mm + l.thickness_mm * 0.5)
        .unwrap_or(1.6)
        .max(0.2);

    // Initialize node temperatures & voltage solution
    let ambient_c = options.ambient_temp_c;
    let mut node_temp_c = vec![ambient_c; total_nodes];
    let mut node_v = vec![nominal_v; total_nodes];
    for nid in 0..total_nodes {
        if let Some(v) = dirichlet_v[nid] {
            node_v[nid] = v;
        }
    }
    let mut x_dof = vec![nominal_v; n_dof];

    let max_thermal_passes = if options.thermal_coupling { 3 } else { 1 };
    let mut final_pcg_iters = 0usize;
    let mut final_residual = 0.0;
    let mut thermal_iters_run = 0usize;

    let h_m = pitch_mm * 1e-3;
    let cell_area_m2 = h_m * h_m;
    let mut node_power_w = vec![0.0; total_nodes];

    // Helper: compute inter-layer vertical distance between layer l and l+1 (meters)
    let span_z_m = |l1: usize, l2: usize| -> f64 {
        let dz = (layer_z_m[l2] - layer_z_m[l1]).abs();
        if dz > 1e-5 {
            dz
        } else {
            0.2e-3
        }
    };

    for t_pass in 0..max_thermal_passes {
        thermal_iters_run = t_pass + 1;

        // Assemble SPD conductance matrix over free DOFs
        let mut adj: Vec<Vec<(usize, f64)>> = vec![Vec::with_capacity(6); n_dof];
        let mut diag_acc = vec![0.0; n_dof];
        let mut rhs = vec![0.0; n_dof];

        let mut add_resistor = |u: usize, v: usize, g: f64| {
            if g <= 0.0 {
                return;
            }
            let du = node_to_dof[u];
            let dv = node_to_dof[v];
            match (du >= 0, dv >= 0) {
                (true, true) => {
                    let iu = du as usize;
                    let iv = dv as usize;
                    diag_acc[iu] += g;
                    diag_acc[iv] += g;
                    adj[iu].push((iv, -g));
                    adj[iv].push((iu, -g));
                }
                (true, false) => {
                    let iu = du as usize;
                    let vv = dirichlet_v[v].unwrap_or(nominal_v);
                    diag_acc[iu] += g;
                    rhs[iu] += g * vv;
                }
                (false, true) => {
                    let iv = dv as usize;
                    let vu = dirichlet_v[u].unwrap_or(nominal_v);
                    diag_acc[iv] += g;
                    rhs[iv] += g * vu;
                }
                (false, false) => {}
            }
        };

        // Planar FVM conductance edges (East & North)
        for nid in 0..n_cell_nodes {
            let (l, ix, iy) = node_coords[nid];
            let sig_i = copper_sigma(options.copper_conductivity_s_m, node_temp_c[nid]);
            let thk = layer_thk_m[l];
            let idx = iy * nx + ix;
            if ix + 1 < nx {
                let nb = cell_node_id[l][idx + 1];
                if nb >= 0 {
                    let nb_u = nb as usize;
                    let sig_j = copper_sigma(options.copper_conductivity_s_m, node_temp_c[nb_u]);
                    let sig_h = (2.0 * sig_i * sig_j) / (sig_i + sig_j);
                    add_resistor(nid, nb_u, sig_h * thk);
                }
            }
            if iy + 1 < ny {
                let nb = cell_node_id[l][idx + nx];
                if nb >= 0 {
                    let nb_u = nb as usize;
                    let sig_j = copper_sigma(options.copper_conductivity_s_m, node_temp_c[nb_u]);
                    let sig_h = (2.0 * sig_i * sig_j) / (sig_i + sig_j);
                    add_resistor(nid, nb_u, sig_h * thk);
                }
            }
        }

        // Distributed 3D via barrel + radial ring coupling
        for av in &active_vias {
            // Vertical barrel segments
            for seg_i in 0..av.layer_nodes.len().saturating_sub(1) {
                let (l1, n1, _) = av.layer_nodes[seg_i];
                let (l2, n2, _) = av.layer_nodes[seg_i + 1];
                let dz = span_z_m(l1, l2);
                let t_avg = 0.5 * (node_temp_c[n1] + node_temp_c[n2]);
                let sig = copper_sigma(options.copper_conductivity_s_m, t_avg);
                let g_seg = sig * av.area_m2 / dz;
                add_resistor(n1, n2, g_seg);
            }
            // Radial coupling on each connected layer
            for (l, vn, cnodes) in &av.layer_nodes {
                if cnodes.is_empty() {
                    continue;
                }
                let thk = layer_thk_m[*l];
                let ratio = (av.pad_r_m / av.drill_r_m).max(1.35);
                let sig_v = copper_sigma(options.copper_conductivity_s_m, node_temp_c[*vn]);
                let g_ring_total = (std::f64::consts::TAU * sig_v * thk) / ratio.ln();
                let g_each = g_ring_total / (cnodes.len() as f64);
                for &cn in cnodes {
                    add_resistor(*vn, cn, g_each);
                }
            }
        }

        // Optional through-pin vertical bridges
        for (s, e, cells) in &through_pin_bridges {
            let dz = span_z_m(*s, *e);
            let g_pin = options.copper_conductivity_s_m * 0.25e-6 / dz;
            for &(ix, iy) in cells {
                let n1 = cell_node_id[*s][iy * nx + ix];
                let n2 = cell_node_id[*e][iy * nx + ix];
                if n1 >= 0 && n2 >= 0 {
                    add_resistor(n1 as usize, n2 as usize, g_pin / (cells.len() as f64));
                }
            }
        }

        // Optional series-resistance VRM links (connect spread first, then drop closure before mutating diag_acc/rhs)
        for (bus_nid, _, _, cnodes) in &vrm_series_links {
            let g_spread = 1e5 / (cnodes.len() as f64);
            for &cn in cnodes {
                add_resistor(*bus_nid, cn, g_spread);
            }
        }
        drop(add_resistor);
        for (bus_nid, v_ideal, g_contact, _) in &vrm_series_links {
            let db = node_to_dof[*bus_nid] as usize;
            diag_acc[db] += *g_contact;
            rhs[db] += *g_contact * *v_ideal;
        }

        // Sink load current injections (Neumann)
        for (_, current_a, cnodes) in &sink_node_groups {
            let i_each = *current_a / (cnodes.len() as f64);
            for &cn in cnodes {
                let d = node_to_dof[cn];
                if d >= 0 {
                    rhs[d as usize] -= i_each;
                }
            }
        }

        for i in 0..n_dof {
            adj[i].push((i, diag_acc[i]));
        }

        let mat = CsrMatrix::from_adj(n_dof, adj);
        let (iters, rel_res) = solve_pcg_ssor(&mat, &rhs, &mut x_dof, 1e-10, 4000);
        final_pcg_iters = iters;
        final_residual = rel_res;

        for (dof_i, &nid) in dof_to_node.iter().enumerate() {
            node_v[nid] = x_dof[dof_i];
        }

        // Compute per-node Joule heating power (W)
        node_power_w.fill(0.0);
        for nid in 0..n_cell_nodes {
            let (l, ix, iy) = node_coords[nid];
            let sig_i = copper_sigma(options.copper_conductivity_s_m, node_temp_c[nid]);
            let thk = layer_thk_m[l];
            let idx = iy * nx + ix;
            if ix + 1 < nx {
                let nb = cell_node_id[l][idx + 1];
                if nb >= 0 {
                    let nb_u = nb as usize;
                    let sig_j = copper_sigma(options.copper_conductivity_s_m, node_temp_c[nb_u]);
                    let g = ((2.0 * sig_i * sig_j) / (sig_i + sig_j)) * thk;
                    let dv = node_v[nid] - node_v[nb_u];
                    let p = g * dv * dv;
                    node_power_w[nid] += 0.5 * p;
                    node_power_w[nb_u] += 0.5 * p;
                }
            }
            if iy + 1 < ny {
                let nb = cell_node_id[l][idx + nx];
                if nb >= 0 {
                    let nb_u = nb as usize;
                    let sig_j = copper_sigma(options.copper_conductivity_s_m, node_temp_c[nb_u]);
                    let g = ((2.0 * sig_i * sig_j) / (sig_i + sig_j)) * thk;
                    let dv = node_v[nid] - node_v[nb_u];
                    let p = g * dv * dv;
                    node_power_w[nid] += 0.5 * p;
                    node_power_w[nb_u] += 0.5 * p;
                }
            }
        }
        for av in &active_vias {
            for seg_i in 0..av.layer_nodes.len().saturating_sub(1) {
                let (l1, n1, _) = av.layer_nodes[seg_i];
                let (l2, n2, _) = av.layer_nodes[seg_i + 1];
                let dz = span_z_m(l1, l2);
                let sig = copper_sigma(
                    options.copper_conductivity_s_m,
                    0.5 * (node_temp_c[n1] + node_temp_c[n2]),
                );
                let g_seg = sig * av.area_m2 / dz;
                let dv = node_v[n1] - node_v[n2];
                let p = g_seg * dv * dv;
                node_power_w[n1] += 0.5 * p;
                node_power_w[n2] += 0.5 * p;
            }
            for (l, vn, cnodes) in &av.layer_nodes {
                if cnodes.is_empty() {
                    continue;
                }
                let thk = layer_thk_m[*l];
                let ratio = (av.pad_r_m / av.drill_r_m).max(1.35);
                let sig_v = copper_sigma(options.copper_conductivity_s_m, node_temp_c[*vn]);
                let g_each = ((std::f64::consts::TAU * sig_v * thk) / ratio.ln())
                    / (cnodes.len() as f64);
                for &cn in cnodes {
                    let dv = node_v[*vn] - node_v[cn];
                    let p = g_each * dv * dv;
                    node_power_w[*vn] += 0.5 * p;
                    node_power_w[cn] += 0.5 * p;
                }
            }
        }

        if !options.thermal_coupling {
            break;
        }

        // Solve 2.5D steady-state thermal diffusion K * dT = Q over all active electrical nodes
        let mut t_adj: Vec<Vec<(usize, f64)>> = vec![Vec::with_capacity(8); total_nodes];
        let mut t_diag = vec![0.0; total_nodes];
        let mut add_thermal = |u: usize, v: usize, k: f64| {
            if k <= 0.0 {
                return;
            }
            t_diag[u] += k;
            t_diag[v] += k;
            t_adj[u].push((v, -k));
            t_adj[v].push((u, -k));
        };

        // In-plane copper conduction + FR4 inter-layer conduction + via thermal conduction
        for nid in 0..n_cell_nodes {
            let (l, ix, iy) = node_coords[nid];
            let thk = layer_thk_m[l];
            let idx = iy * nx + ix;
            if ix + 1 < nx {
                let nb = cell_node_id[l][idx + 1];
                if nb >= 0 {
                    add_thermal(nid, nb as usize, COPPER_K_W_MK * thk);
                }
            }
            if iy + 1 < ny {
                let nb = cell_node_id[l][idx + nx];
                if nb >= 0 {
                    add_thermal(nid, nb as usize, COPPER_K_W_MK * thk);
                }
            }
            if l + 1 < n_layers {
                let below = cell_node_id[l + 1][idx];
                if below >= 0 {
                    let dz = span_z_m(l, l + 1);
                    add_thermal(nid, below as usize, FR4_K_W_MK * cell_area_m2 / dz);
                }
            }
        }
        for av in &active_vias {
            for seg_i in 0..av.layer_nodes.len().saturating_sub(1) {
                let (l1, n1, _) = av.layer_nodes[seg_i];
                let (l2, n2, _) = av.layer_nodes[seg_i + 1];
                let dz = span_z_m(l1, l2);
                add_thermal(n1, n2, COPPER_K_W_MK * av.area_m2 / dz);
            }
            for (l, vn, cnodes) in &av.layer_nodes {
                if !cnodes.is_empty() {
                    let thk = layer_thk_m[*l];
                    let ratio = (av.pad_r_m / av.drill_r_m).max(1.35);
                    let k_each = ((std::f64::consts::TAU * COPPER_K_W_MK * thk) / ratio.ln())
                        / (cnodes.len() as f64);
                    for &cn in cnodes {
                        add_thermal(*vn, cn, k_each);
                    }
                }
            }
        }
        drop(add_thermal);

        // Surface convection + FR4-to-surface boundary thermal conductance on diagonal
        for nid in 0..n_cell_nodes {
            let (l, ix, iy) = node_coords[nid];
            let idx = iy * nx + ix;
            let is_outer = l == 0 || l + 1 == n_layers;
            let h_eff = if is_outer {
                OUTER_H_CONV_W_M2K + INNER_H_SPREAD_W_M2K
            } else {
                INNER_H_SPREAD_W_M2K
            };
            t_diag[nid] += h_eff * cell_area_m2;
            if l + 1 < n_layers && cell_node_id[l + 1][idx] < 0 {
                let dz_to_surface = (total_stackup_height_mm * 0.5e-3).max(0.2e-3);
                let r_th = (dz_to_surface / FR4_K_W_MK) + (1.0 / OUTER_H_CONV_W_M2K);
                t_diag[nid] += cell_area_m2 / r_th;
            }
        }
        for av in &active_vias {
            for (_, vn, _) in &av.layer_nodes {
                t_diag[*vn] += 1e-4;
            }
        }
        for (bus_nid, _, _, _) in &vrm_series_links {
            t_diag[*bus_nid] += 1.0;
        }
        for i in 0..total_nodes {
            if t_diag[i] < 1e-9 {
                t_diag[i] = 1e-4;
            }
            t_adj[i].push((i, t_diag[i]));
        }

        let t_mat = CsrMatrix::from_adj(total_nodes, t_adj);
        let mut dt_vec: Vec<f64> = node_temp_c.iter().map(|&t| (t - ambient_c).max(0.0)).collect();
        let _ = solve_pcg_ssor(&t_mat, &node_power_w, &mut dt_vec, 1e-6, 400);

        let mut max_delta_c = 0.0f64;
        for i in 0..total_nodes {
            let new_t = ambient_c + dt_vec[i].clamp(0.0, 220.0);
            let diff = (new_t - node_temp_c[i]).abs();
            if diff > max_delta_c {
                max_delta_c = diff;
            }
            node_temp_c[i] = new_t;
        }
        if max_delta_c < 0.08 {
            break;
        }
    }

    // 3. Post-processing: exact KCL supply currents, power balance, per-layer fields, vias, hotspots
    let mut total_vrm_current_a = 0.0;
    let mut total_vrm_power_w = 0.0;
    let mut vrm_terminal_currents: HashMap<usize, f64> = HashMap::new();

    // Calculate current exiting exact Dirichlet nodes into non-Dirichlet neighbors
    let mut dirichlet_owner: HashMap<usize, usize> = HashMap::new();
    for (ti, _, nodes) in &vrm_node_groups {
        for &n in nodes {
            if dirichlet_v[n].is_some() {
                dirichlet_owner.insert(n, *ti);
            }
        }
    }

    // Planar current leaving Dirichlet nodes
    for nid in 0..n_cell_nodes {
        let (l, ix, iy) = node_coords[nid];
        let sig_i = copper_sigma(options.copper_conductivity_s_m, node_temp_c[nid]);
        let thk = layer_thk_m[l];
        let idx = iy * nx + ix;
        let check_edge = |u: usize, v: usize, g: f64, owner: &HashMap<usize, usize>, acc: &mut HashMap<usize, f64>| {
            let du = dirichlet_v[u].is_some();
            let dv = dirichlet_v[v].is_some();
            if du && !dv {
                let i_flow = g * (node_v[u] - node_v[v]);
                if let Some(&ti) = owner.get(&u) {
                    *acc.entry(ti).or_insert(0.0) += i_flow;
                }
            } else if !du && dv {
                let i_flow = g * (node_v[v] - node_v[u]);
                if let Some(&ti) = owner.get(&v) {
                    *acc.entry(ti).or_insert(0.0) += i_flow;
                }
            }
        };
        if ix + 1 < nx {
            let nb = cell_node_id[l][idx + 1];
            if nb >= 0 {
                let nb_u = nb as usize;
                let sig_j = copper_sigma(options.copper_conductivity_s_m, node_temp_c[nb_u]);
                let g = ((2.0 * sig_i * sig_j) / (sig_i + sig_j)) * thk;
                check_edge(nid, nb_u, g, &dirichlet_owner, &mut vrm_terminal_currents);
            }
        }
        if iy + 1 < ny {
            let nb = cell_node_id[l][idx + nx];
            if nb >= 0 {
                let nb_u = nb as usize;
                let sig_j = copper_sigma(options.copper_conductivity_s_m, node_temp_c[nb_u]);
                let g = ((2.0 * sig_i * sig_j) / (sig_i + sig_j)) * thk;
                check_edge(nid, nb_u, g, &dirichlet_owner, &mut vrm_terminal_currents);
            }
        }
    }
    // Via radial current leaving Dirichlet nodes
    for av in &active_vias {
        for (l, vn, cnodes) in &av.layer_nodes {
            if cnodes.is_empty() {
                continue;
            }
            let thk = layer_thk_m[*l];
            let ratio = (av.pad_r_m / av.drill_r_m).max(1.35);
            let sig_v = copper_sigma(options.copper_conductivity_s_m, node_temp_c[*vn]);
            let g_each = ((std::f64::consts::TAU * sig_v * thk) / ratio.ln()) / (cnodes.len() as f64);
            for &cn in cnodes {
                if dirichlet_v[cn].is_some() {
                    let i_flow = g_each * (node_v[cn] - node_v[*vn]);
                    if let Some(&ti) = dirichlet_owner.get(&cn) {
                        *vrm_terminal_currents.entry(ti).or_insert(0.0) += i_flow;
                    }
                }
            }
        }
    }
    // Series VRM links
    for (idx_link, (bus_nid, v_ideal, g_contact, _)) in vrm_series_links.iter().enumerate() {
        let i_flow = *g_contact * (*v_ideal - node_v[*bus_nid]);
        if let Some((ti, _, _)) = vrm_node_groups
            .iter()
            .filter(|(ti, _, _)| terminals[*ti].contact_mohm > 1e-4)
            .nth(idx_link)
        {
            *vrm_terminal_currents.entry(*ti).or_insert(0.0) += i_flow;
        }
    }

    for (ti, v_set, _) in &vrm_node_groups {
        let iv = *vrm_terminal_currents.get(ti).unwrap_or(&0.0);
        total_vrm_current_a += iv;
        total_vrm_power_w += iv * *v_set;
    }

    let mut total_sink_current_a = 0.0;
    let mut total_sink_power_w = 0.0;
    for (_, cur_a, cnodes) in &sink_node_groups {
        total_sink_current_a += *cur_a;
        let i_each = *cur_a / (cnodes.len() as f64);
        for &cn in cnodes {
            total_sink_power_w += i_each * node_v[cn];
        }
    }

    let total_copper_loss_w: f64 = node_power_w[0..n_cell_nodes].iter().sum();
    let total_via_loss_w: f64 = node_power_w[n_cell_nodes..].iter().sum();
    let total_loss_w = total_copper_loss_w + total_via_loss_w;

    let kcl_error_pct = if total_sink_current_a > 1e-9 {
        ((total_vrm_current_a - total_sink_current_a).abs() / total_sink_current_a) * 100.0
    } else {
        0.0
    };
    let power_balance_error_pct = if total_vrm_power_w.abs() > 1e-9 {
        ((total_vrm_power_w - (total_sink_power_w + total_loss_w)).abs() / total_vrm_power_w.abs())
            * 100.0
    } else {
        0.0
    };

    // Per-layer fields & current density vectors
    let mut layer_results: Vec<DcIrLayerFieldResult> = Vec::with_capacity(n_layers);
    let mut global_min_v = f64::INFINITY;
    let mut global_max_v = f64::NEG_INFINITY;
    let mut global_max_j = 0.0f64;
    let mut global_max_dt = 0.0f64;

    // Keep Jx/Jy per layer for streamline tracing if emitting fields
    let mut all_jx: Vec<Vec<f32>> = Vec::with_capacity(n_layers);
    let mut all_jy: Vec<Vec<f32>> = Vec::with_capacity(n_layers);
    let mut all_jmag: Vec<Vec<f32>> = Vec::with_capacity(n_layers);
    let mut top_j_spots: Vec<(f64, usize, usize, usize)> = Vec::new();
    let mut top_t_spots: Vec<(f64, usize, usize, usize)> = Vec::new();

    for l in 0..n_layers {
        let thk_m = layer_thk_m[l];
        let thk_mm = thk_m * 1e3;
        let cell_cross_section_mm2 = (pitch_mm * thk_mm).max(1e-6);

        let mut v_arr = if emit_fields {
            vec![f32::NAN; n_grid]
        } else {
            Vec::new()
        };
        let mut drop_arr = if emit_fields {
            vec![0.0f32; n_grid]
        } else {
            Vec::new()
        };
        let mut jmag_arr = if emit_fields {
            vec![0.0f32; n_grid]
        } else {
            Vec::new()
        };
        let mut jx_arr = if emit_fields {
            vec![0.0f32; n_grid]
        } else {
            Vec::new()
        };
        let mut jy_arr = if emit_fields {
            vec![0.0f32; n_grid]
        } else {
            Vec::new()
        };
        let mut dt_arr = if emit_fields {
            vec![0.0f32; n_grid]
        } else {
            Vec::new()
        };

        let mut l_min_v = f64::INFINITY;
        let mut l_max_v = f64::NEG_INFINITY;
        let mut l_max_j = 0.0f64;
        let mut l_max_dt = 0.0f64;
        let mut l_power_w = 0.0f64;
        let mut l_active = 0usize;

        for iy in 0..ny {
            let row_off = iy * nx;
            for ix in 0..nx {
                let idx = row_off + ix;
                let nid = cell_node_id[l][idx];
                if nid < 0 {
                    continue;
                }
                let u = nid as usize;
                l_active += 1;
                let v = node_v[u];
                let dt = (node_temp_c[u] - ambient_c).max(0.0);
                l_power_w += node_power_w[u];

                if v < l_min_v {
                    l_min_v = v;
                }
                if v > l_max_v {
                    l_max_v = v;
                }
                if dt > l_max_dt {
                    l_max_dt = dt;
                }

                // Planar FVM current density (A/mm^2)
                let sig_i = copper_sigma(options.copper_conductivity_s_m, node_temp_c[u]);
                let mut ix_sum = 0.0;
                let mut ix_cnt = 0.0;
                if ix + 1 < nx && cell_node_id[l][idx + 1] >= 0 {
                    let nb = cell_node_id[l][idx + 1] as usize;
                    let sig_j = copper_sigma(options.copper_conductivity_s_m, node_temp_c[nb]);
                    let g = ((2.0 * sig_i * sig_j) / (sig_i + sig_j)) * thk_m;
                    ix_sum += g * (v - node_v[nb]);
                    ix_cnt += 1.0;
                }
                if ix > 0 && cell_node_id[l][idx - 1] >= 0 {
                    let nb = cell_node_id[l][idx - 1] as usize;
                    let sig_j = copper_sigma(options.copper_conductivity_s_m, node_temp_c[nb]);
                    let g = ((2.0 * sig_i * sig_j) / (sig_i + sig_j)) * thk_m;
                    ix_sum += g * (node_v[nb] - v);
                    ix_cnt += 1.0;
                }
                let i_x = if ix_cnt > 0.0 { ix_sum / ix_cnt } else { 0.0 };

                let mut iy_sum = 0.0;
                let mut iy_cnt = 0.0;
                if iy + 1 < ny && cell_node_id[l][idx + nx] >= 0 {
                    let nb = cell_node_id[l][idx + nx] as usize;
                    let sig_j = copper_sigma(options.copper_conductivity_s_m, node_temp_c[nb]);
                    let g = ((2.0 * sig_i * sig_j) / (sig_i + sig_j)) * thk_m;
                    iy_sum += g * (v - node_v[nb]);
                    iy_cnt += 1.0;
                }
                if iy > 0 && cell_node_id[l][idx - nx] >= 0 {
                    let nb = cell_node_id[l][idx - nx] as usize;
                    let sig_j = copper_sigma(options.copper_conductivity_s_m, node_temp_c[nb]);
                    let g = ((2.0 * sig_i * sig_j) / (sig_i + sig_j)) * thk_m;
                    iy_sum += g * (node_v[nb] - v);
                    iy_cnt += 1.0;
                }
                let i_y = if iy_cnt > 0.0 { iy_sum / iy_cnt } else { 0.0 };

                let jx = i_x / cell_cross_section_mm2;
                let jy = i_y / cell_cross_section_mm2;
                let jmag = (jx * jx + jy * jy).sqrt();
                if jmag > l_max_j {
                    l_max_j = jmag;
                }

                if emit_fields {
                    v_arr[idx] = v as f32;
                    drop_arr[idx] = ((nominal_v - v).max(0.0) * 1000.0) as f32;
                    jmag_arr[idx] = jmag as f32;
                    jx_arr[idx] = jx as f32;
                    jy_arr[idx] = jy as f32;
                    dt_arr[idx] = dt as f32;

                    if jmag > options.max_j_a_per_mm2_limit * 0.65 {
                        top_j_spots.push((jmag, l, ix, iy));
                    }
                    if dt > 8.0 {
                        top_t_spots.push((dt, l, ix, iy));
                    }
                }
            }
        }

        if l_active > 0 {
            if l_min_v < global_min_v {
                global_min_v = l_min_v;
            }
            if l_max_v > global_max_v {
                global_max_v = l_max_v;
            }
            if l_max_j > global_max_j {
                global_max_j = l_max_j;
            }
            if l_max_dt > global_max_dt {
                global_max_dt = l_max_dt;
            }
        }

        if emit_fields {
            let l_spec = &geom.layers[l];

            // Build exact true-vector CAD geometry for this layer (decoupled from FVM grid!)
            let mut mesh_xy: Vec<f32> = Vec::new();
            let mut wall_seg: Vec<f32> = Vec::new();
            let pin_rects: Vec<f32> = Vec::new();
            let mut vector_shapes: Vec<super::DcIrPolygon> = Vec::new();
            let mut vector_traces: Vec<super::DcIrTrace> = Vec::new();

            for shp in &geom.shapes {
                if shp.layer_index == l {
                    super::triangulate::triangulate_polygon_with_holes(
                        shp,
                        &mut mesh_xy,
                        &mut wall_seg,
                    );
                    vector_shapes.push(shp.clone());
                }
            }
            for tr in &geom.traces {
                if tr.layer_index == l {
                    super::triangulate::emit_trace_capsule(tr, &mut mesh_xy, &mut wall_seg);
                    vector_traces.push(tr.clone());
                }
            }
            for pin in &geom.pins {
                let ps = pin.start_layer.min(n_layers - 1);
                let pe = pin.end_layer.min(n_layers - 1).max(ps);
                if l >= ps && l <= pe {
                    super::triangulate::emit_pin_pad(pin, &mut mesh_xy, &mut wall_seg);
                    let ring = super::triangulate::pin_outline_ring(pin);
                    if ring.len() >= 3 {
                        vector_shapes.push(super::DcIrPolygon {
                            layer_index: l,
                            outer: ring,
                            holes: Vec::new(),
                        });
                    }
                }
            }
            for (vi, via) in geom.vias.iter().enumerate() {
                if !via_layer_cells[vi][l].is_empty() {
                    super::triangulate::emit_via_pad(via, &mut mesh_xy, &mut wall_seg);
                }
            }

            // Gently bisect only overly large triangles so 3D Relief stays smooth on big flat pours
            let max_tri_edge = (max_span as f32 / 14.0).clamp(2.2, 6.0);
            super::triangulate::subdivide_large_triangles(&mut mesh_xy, max_tri_edge, 3);

            // Extrapolate solved physical fields 4 cells outward into empty border space so
            // GPU bilinear `gl.LINEAR` sampling never bleeds zero/NaN across razor-sharp vector edges
            let (pad_v, pad_active) =
                super::triangulate::extrapolate_field_padding(&v_arr, &masks[l], nx, ny, 4);
            let (pad_drop, _) =
                super::triangulate::extrapolate_field_padding(&drop_arr, &masks[l], nx, ny, 4);
            let (pad_j, _) =
                super::triangulate::extrapolate_field_padding(&jmag_arr, &masks[l], nx, ny, 4);
            let (pad_dt, _) =
                super::triangulate::extrapolate_field_padding(&dt_arr, &masks[l], nx, ny, 4);

            layer_results.push(DcIrLayerFieldResult {
                layer_index: l,
                layer_name: l_spec.name.clone(),
                thickness_mm: thk_mm,
                z_mm: l_spec.z_mm,
                active_cells: l_active,
                copper_area_mm2: (l_active as f64) * pitch_mm * pitch_mm,
                min_voltage_v: if l_active > 0 { l_min_v } else { nominal_v },
                max_voltage_v: if l_active > 0 { l_max_v } else { nominal_v },
                max_drop_mv: if l_active > 0 {
                    ((nominal_v - l_min_v).max(0.0)) * 1000.0
                } else {
                    0.0
                },
                max_j_a_per_mm2: l_max_j,
                max_temp_rise_c: l_max_dt,
                power_loss_mw: l_power_w * 1000.0,
                mask_b64: B64.encode(&masks[l]),
                voltage_b64: encode_f32_b64(&v_arr),
                drop_mv_b64: encode_f32_b64(&drop_arr),
                j_mag_b64: encode_f32_b64(&jmag_arr),
                jx_b64: encode_f32_b64(&jx_arr),
                jy_b64: encode_f32_b64(&jy_arr),
                temp_rise_b64: encode_f32_b64(&dt_arr),
                mesh_xy_b64: encode_f32_b64(&mesh_xy),
                wall_seg_b64: encode_f32_b64(&wall_seg),
                pin_rects_b64: encode_f32_b64(&pin_rects),
                vector_shapes,
                vector_traces,
                padded_active_b64: B64.encode(&pad_active),
                padded_voltage_b64: encode_f32_b64(&pad_v),
                padded_drop_mv_b64: encode_f32_b64(&pad_drop),
                padded_j_mag_b64: encode_f32_b64(&pad_j),
                padded_temp_rise_b64: encode_f32_b64(&pad_dt),
            });
            all_jx.push(jx_arr);
            all_jy.push(jy_arr);
            all_jmag.push(jmag_arr);
        }
    }

    // Via metrics & IPC-2152 ratings
    let mut via_results: Vec<DcIrViaResult> = Vec::with_capacity(active_vias.len());
    let mut overloaded_vias = 0usize;
    let mut warning_vias = 0usize;

    for av in &active_vias {
        let via = &geom.vias[av.via_idx];
        let mut peak_abs_i = 0.0f64;
        let mut signed_i = 0.0f64;
        let mut total_r_ohm = 0.0f64;
        let mut total_p_w = 0.0f64;
        let mut total_dv_v = 0.0f64;
        let mut peak_dt = 0.0f64;

        for seg_i in 0..av.layer_nodes.len().saturating_sub(1) {
            let (l1, n1, _) = av.layer_nodes[seg_i];
            let (l2, n2, _) = av.layer_nodes[seg_i + 1];
            let dz = span_z_m(l1, l2);
            let t_avg = 0.5 * (node_temp_c[n1] + node_temp_c[n2]);
            let sig = copper_sigma(options.copper_conductivity_s_m, t_avg);
            let g_seg = sig * av.area_m2 / dz;
            let dv = node_v[n1] - node_v[n2];
            let i_seg = g_seg * dv;
            if i_seg.abs() > peak_abs_i {
                peak_abs_i = i_seg.abs();
                signed_i = i_seg;
            }
            total_r_ohm += 1.0 / g_seg;
            total_p_w += g_seg * dv * dv;
            total_dv_v += dv.abs();
            peak_dt = peak_dt
                .max((node_temp_c[n1] - ambient_c).max(0.0))
                .max((node_temp_c[n2] - ambient_c).max(0.0));
        }

        let ipc_lim = ipc2152_via_limit_a(
            via.drill_mm,
            options.via_plating_um,
            options.solid_filled_vias,
            options.via_temp_rise_limit_c,
        );
        let util_pct = if ipc_lim > 1e-6 {
            (peak_abs_i / ipc_lim) * 100.0
        } else {
            0.0
        };
        let status = if util_pct >= 100.0 {
            overloaded_vias += 1;
            "fail"
        } else if util_pct >= 75.0 {
            warning_vias += 1;
            "warn"
        } else {
            "pass"
        };

        if peak_dt > global_max_dt {
            global_max_dt = peak_dt;
        }

        via_results.push(DcIrViaResult {
            id: via.id.clone(),
            padstack: via.padstack.clone(),
            x_mm: via.x_mm,
            y_mm: via.y_mm,
            drill_mm: via.drill_mm,
            pad_mm: via.pad_mm,
            start_layer: av.start_layer,
            end_layer: av.end_layer,
            start_layer_name: geom.layers[av.start_layer].name.clone(),
            end_layer_name: geom.layers[av.end_layer].name.clone(),
            z_start_mm: geom.layers[av.start_layer].z_mm,
            z_end_mm: geom.layers[av.end_layer].z_mm,
            current_a: peak_abs_i,
            signed_current_a: signed_i,
            resistance_mohm: total_r_ohm * 1000.0,
            voltage_drop_mv: total_dv_v * 1000.0,
            power_mw: total_p_w * 1000.0,
            ipc_limit_a: ipc_lim,
            utilization_pct: util_pct,
            temp_rise_c: peak_dt,
            status: status.to_string(),
        });
    }
    via_results.sort_by(|a, b| {
        b.utilization_pct
            .partial_cmp(&a.utilization_pct)
            .unwrap_or(std::cmp::Ordering::Equal)
    });

    // Terminal voltage/IR-drop table
    let mut terminal_results: Vec<DcIrTerminalResult> = Vec::new();
    let comp_lookup: HashMap<&str, &super::DcIrComponentGroup> = geom
        .components
        .iter()
        .map(|c| (c.refdes.as_str(), c))
        .collect();

    for (ti, term) in terminals.iter().enumerate() {
        if term.role == DcIrTerminalRole::Passive {
            continue;
        }
        let mut sum_v = 0.0;
        let mut min_v = f64::INFINITY;
        let mut cnt = 0usize;
        for &(l, ix, iy) in &terminal_cells[ti] {
            let nid = cell_node_id[l][iy * nx + ix];
            if nid >= 0 {
                let v = node_v[nid as usize];
                sum_v += v;
                if v < min_v {
                    min_v = v;
                }
                cnt += 1;
            }
        }
        if cnt == 0 {
            continue;
        }
        let avg_v = sum_v / (cnt as f64);
        let drop_mv = ((nominal_v - min_v).max(0.0)) * 1000.0;
        let drop_pct = if nominal_v.abs() > 1e-6 {
            ((nominal_v - min_v).max(0.0) / nominal_v) * 100.0
        } else {
            0.0
        };
        let cur_a = match term.role {
            DcIrTerminalRole::Vrm => *vrm_terminal_currents.get(&ti).unwrap_or(&0.0),
            DcIrTerminalRole::Sink => -term.current_a,
            DcIrTerminalRole::Passive => 0.0,
        };
        let status = if term.role == DcIrTerminalRole::Sink {
            if drop_pct > options.max_drop_pct_limit {
                "fail"
            } else if drop_pct > options.max_drop_pct_limit * 0.75 {
                "warn"
            } else {
                "pass"
            }
        } else {
            "pass"
        };
        let comp = comp_lookup.get(term.refdes.as_str());
        let p_layer = comp.map(|c| c.primary_layer.min(n_layers - 1)).unwrap_or(0);
        terminal_results.push(DcIrTerminalResult {
            refdes: term.refdes.clone(),
            role: term.role,
            center_x_mm: comp.map(|c| c.center_x_mm).unwrap_or(origin_x),
            center_y_mm: comp.map(|c| c.center_y_mm).unwrap_or(origin_y),
            primary_layer: p_layer,
            primary_layer_name: geom.layers[p_layer].name.clone(),
            target_voltage_v: nominal_v,
            actual_avg_voltage_v: avg_v,
            actual_min_voltage_v: min_v,
            ir_drop_mv: drop_mv,
            ir_drop_pct: drop_pct,
            current_a: cur_a,
            status: status.to_string(),
        });
    }

    // Build Hotspots with actionable PCB engineering suggestions
    let mut hotspots: Vec<DcIrHotspot> = Vec::new();
    if emit_fields {
        for v in via_results.iter().take(6) {
            if v.utilization_pct >= 75.0 {
                let extra_vias = ((v.current_a / (v.ipc_limit_a * 0.75)).ceil() as isize - 1).max(1);
                hotspots.push(DcIrHotspot {
                    id: format!("via_{}", v.id),
                    kind: "via_overload".to_string(),
                    label: format!("Via {} ({}→{})", v.id, v.start_layer_name, v.end_layer_name),
                    layer_index: v.start_layer,
                    layer_name: v.start_layer_name.clone(),
                    x_mm: v.x_mm,
                    y_mm: v.y_mm,
                    z_mm: 0.5 * (v.z_start_mm + v.z_end_mm),
                    value: v.current_a,
                    unit: format!("A ({:.0}% IPC)", v.utilization_pct),
                    severity: v.status.clone(),
                    suggestion: format!(
                        "Add at least {} parallel {:.2}mm stitching via(s) near ({:.1}, {:.1}) mm to reduce single-via load below 75% IPC-2152.",
                        extra_vias, v.drill_mm, v.x_mm, v.y_mm
                    ),
                });
            }
        }

        // Spatial non-maximum suppression for top copper current density bottlenecks
        top_j_spots.sort_by(|a, b| b.0.partial_cmp(&a.0).unwrap_or(std::cmp::Ordering::Equal));
        let mut picked_j: Vec<(usize, f64, f64)> = Vec::new();
        for (jmag, l, ix, iy) in top_j_spots {
            if picked_j.len() >= 5 {
                break;
            }
            let x = origin_x + (ix as f64 + 0.5) * pitch_mm;
            let y = origin_y + (iy as f64 + 0.5) * pitch_mm;
            if picked_j
                .iter()
                .any(|&(pl, px, py)| pl == l && (px - x).hypot(py - y) < 3.5)
            {
                continue;
            }
            picked_j.push((l, x, y));
            let sev = if jmag >= options.max_j_a_per_mm2_limit {
                "fail"
            } else {
                "warn"
            };
            hotspots.push(DcIrHotspot {
                id: format!("j_{}_{}", l, picked_j.len()),
                kind: "current_density".to_string(),
                label: format!("Copper Bottleneck @ {}", geom.layers[l].name),
                layer_index: l,
                layer_name: geom.layers[l].name.clone(),
                x_mm: x,
                y_mm: y,
                z_mm: geom.layers[l].z_mm,
                value: jmag,
                unit: "A/mm²".to_string(),
                severity: sev.to_string(),
                suggestion: format!(
                    "Widen copper neck or relieve antipad perforation on {} near ({:.1}, {:.1}) mm (or increase copper weight).",
                    geom.layers[l].name, x, y
                ),
            });
        }

        // Worst Sink IR Drop hotspots
        for tr in &terminal_results {
            if tr.role == DcIrTerminalRole::Sink && tr.status != "pass" {
                hotspots.push(DcIrHotspot {
                    id: format!("drop_{}", tr.refdes),
                    kind: "voltage_drop".to_string(),
                    label: format!("Load {} IR Drop", tr.refdes),
                    layer_index: tr.primary_layer,
                    layer_name: tr.primary_layer_name.clone(),
                    x_mm: tr.center_x_mm,
                    y_mm: tr.center_y_mm,
                    z_mm: geom.layers[tr.primary_layer].z_mm,
                    value: tr.ir_drop_mv,
                    unit: format!("mV ({:.2}%)", tr.ir_drop_pct),
                    severity: tr.status.clone(),
                    suggestion: format!(
                        "Reduce upstream plane constriction or add parallel plane copper feeding {} ({:.2} A load).",
                        tr.refdes,
                        tr.current_a.abs()
                    ),
                });
            }
        }

        // Top thermal hotspot if ΔT > 12 C
        top_t_spots.sort_by(|a, b| b.0.partial_cmp(&a.0).unwrap_or(std::cmp::Ordering::Equal));
        if let Some(&(dt, l, ix, iy)) = top_t_spots.first() {
            if dt >= 12.0 {
                let x = origin_x + (ix as f64 + 0.5) * pitch_mm;
                let y = origin_y + (iy as f64 + 0.5) * pitch_mm;
                hotspots.push(DcIrHotspot {
                    id: format!("temp_{l}"),
                    kind: "temperature".to_string(),
                    label: format!("Thermal Peak @ {}", geom.layers[l].name),
                    layer_index: l,
                    layer_name: geom.layers[l].name.clone(),
                    x_mm: x,
                    y_mm: y,
                    z_mm: geom.layers[l].z_mm,
                    value: dt,
                    unit: format!("°C ΔT ({:.1}°C)", ambient_c + dt),
                    severity: if dt >= 30.0 { "fail" } else { "warn" }.to_string(),
                    suggestion: "Add thermal stitching vias or widen local copper pour to spread Joule heat.".to_string(),
                });
            }
        }
    }

    // 4. Trace physical RK2 current streamlines per active layer
    let streamlines = if emit_fields {
        trace_streamlines(
            n_layers,
            nx,
            ny,
            origin_x,
            origin_y,
            pitch_mm,
            &masks,
            &all_jx,
            &all_jy,
            &all_jmag,
            global_max_j,
        )
    } else {
        Vec::new()
    };

    let max_ir_drop_mv = if global_min_v.is_finite() {
        ((nominal_v - global_min_v).max(0.0)) * 1000.0
    } else {
        0.0
    };
    let max_ir_drop_pct = if nominal_v.abs() > 1e-6 {
        (max_ir_drop_mv / 1000.0 / nominal_v) * 100.0
    } else {
        0.0
    };
    let eff_r_mohm = if total_sink_current_a > 1e-6 {
        (total_loss_w / (total_sink_current_a * total_sink_current_a)) * 1000.0
    } else {
        0.0
    };

    let overall_status = if max_ir_drop_pct > options.max_drop_pct_limit
        || overloaded_vias > 0
        || global_max_j > options.max_j_a_per_mm2_limit * 1.25
    {
        "fail"
    } else if max_ir_drop_pct > options.max_drop_pct_limit * 0.75
        || warning_vias > 0
        || global_max_j > options.max_j_a_per_mm2_limit
    {
        "warn"
    } else {
        "pass"
    };

    let mut warnings = geom.notes.clone();
    if disconnected_island_cells > 0 {
        let island_area = (disconnected_island_cells as f64) * pitch_mm * pitch_mm;
        warnings.push(format!(
            "Excluded {} disconnected copper island cell(s) ({:.2} mm²) with no path to any VRM.",
            disconnected_island_cells, island_area
        ));
    }
    if final_residual > 1e-5 {
        warnings.push(format!(
            "Linear solver residual ({:.2e}) exceeded 1e-5 after {} iterations; inspect geometry continuity.",
            final_residual, final_pcg_iters
        ));
    }
    if kcl_error_pct > 0.25 {
        warnings.push(format!(
            "KCL current conservation discrepancy detected ({:.3}%); review overlapping VRM/Sink terminals.",
            kcl_error_pct
        ));
    }

    let summary = DcIrSummaryStats {
        nominal_voltage_v: nominal_v,
        min_voltage_v: if global_min_v.is_finite() {
            global_min_v
        } else {
            nominal_v
        },
        max_voltage_v: if global_max_v.is_finite() {
            global_max_v
        } else {
            nominal_v
        },
        max_ir_drop_mv,
        max_ir_drop_pct,
        effective_path_resistance_mohm: eff_r_mohm,
        total_vrm_current_a,
        total_sink_current_a,
        total_copper_loss_mw: total_copper_loss_w * 1000.0,
        total_via_loss_mw: total_via_loss_w * 1000.0,
        total_power_loss_mw: total_loss_w * 1000.0,
        max_j_a_per_mm2: global_max_j,
        max_temp_rise_c: global_max_dt,
        peak_board_temp_c: ambient_c + global_max_dt,
        overloaded_via_count: overloaded_vias,
        warning_via_count: warning_vias,
        total_via_count: via_results.len(),
        total_active_cells: n_cell_nodes,
        total_dof: n_dof,
        solve_ms: started.elapsed().as_millis() as u64,
        overall_status: overall_status.to_string(),
    };

    Ok(CoreSolveOutput {
        origin_x,
        origin_y,
        pitch_mm,
        nx,
        ny,
        total_stackup_height_mm,
        layer_results,
        via_results,
        terminal_results,
        hotspots,
        streamlines,
        summary,
        kcl_error_pct,
        power_balance_error_pct,
        linear_residual: final_residual,
        pcg_iterations: final_pcg_iters,
        thermal_iterations: thermal_iters_run,
        disconnected_island_cells,
        warnings,
    })
}

fn trace_streamlines(
    n_layers: usize,
    nx: usize,
    ny: usize,
    origin_x: f64,
    origin_y: f64,
    pitch_mm: f64,
    masks: &[Vec<u8>],
    all_jx: &[Vec<f32>],
    all_jy: &[Vec<f32>],
    all_jmag: &[Vec<f32>],
    global_max_j: f64,
) -> Vec<DcIrStreamline> {
    if global_max_j < 1e-4 {
        return Vec::new();
    }
    let min_j_thresh = (global_max_j * 0.04) as f32;
    let mut lines = Vec::new();

    let sample_field = |l: usize, x_mm: f64, y_mm: f64| -> Option<(f64, f64, f64)> {
        let fx = (x_mm - origin_x) / pitch_mm - 0.5;
        let fy = (y_mm - origin_y) / pitch_mm - 0.5;
        if fx < 0.0 || fy < 0.0 || fx >= (nx as f64 - 1.0) || fy >= (ny as f64 - 1.0) {
            return None;
        }
        let ix = fx.floor() as usize;
        let iy = fy.floor() as usize;
        let idx = iy * nx + ix;
        if masks[l][idx] != 1 {
            return None;
        }
        let tx = fx - ix as f64;
        let ty = fy - iy as f64;
        let mut w_sum = 0.0;
        let mut jx = 0.0;
        let mut jy = 0.0;
        let mut jm = 0.0;
        for (ox, wx) in [(0usize, 1.0 - tx), (1usize, tx)] {
            for (oy, wy) in [(0usize, 1.0 - ty), (1usize, ty)] {
                let k = (iy + oy) * nx + (ix + ox);
                if masks[l][k] == 1 {
                    let w = wx * wy;
                    w_sum += w;
                    jx += (all_jx[l][k] as f64) * w;
                    jy += (all_jy[l][k] as f64) * w;
                    jm += (all_jmag[l][k] as f64) * w;
                }
            }
        }
        if w_sum < 1e-6 {
            return None;
        }
        Some((jx / w_sum, jy / w_sum, jm / w_sum))
    };

    for l in 0..n_layers {
        // Pick evenly distributed seed cells on active high-current copper
        let stride = ((nx.max(ny) / 14).max(3)) as usize;
        let mut seeds: Vec<(f32, usize, usize)> = Vec::new();
        for iy in (1..ny.saturating_sub(1)).step_by(stride) {
            for ix in (1..nx.saturating_sub(1)).step_by(stride) {
                let idx = iy * nx + ix;
                if masks[l][idx] == 1 && all_jmag[l][idx] >= min_j_thresh {
                    seeds.push((all_jmag[l][idx], ix, iy));
                }
            }
        }
        seeds.sort_by(|a, b| b.0.partial_cmp(&a.0).unwrap_or(std::cmp::Ordering::Equal));
        seeds.truncate(28);

        let step = pitch_mm * 0.9;
        for (_, sx, sy) in seeds {
            let start_x = origin_x + (sx as f64 + 0.5) * pitch_mm;
            let start_y = origin_y + (sy as f64 + 0.5) * pitch_mm;

            let trace_dir = |dir: f64| -> Vec<DcIrStreamlinePoint> {
                let mut pts = Vec::new();
                let mut cx = start_x;
                let mut cy = start_y;
                for _ in 0..48 {
                    let Some((jx1, jy1, jm1)) = sample_field(l, cx, cy) else {
                        break;
                    };
                    if jm1 < (min_j_thresh as f64) * 0.5 {
                        break;
                    }
                    let inv1 = dir / jm1.max(1e-9);
                    let mx = cx + 0.5 * step * jx1 * inv1;
                    let my = cy + 0.5 * step * jy1 * inv1;
                    let Some((jx2, jy2, jm2)) = sample_field(l, mx, my) else {
                        break;
                    };
                    if jm2 < (min_j_thresh as f64) * 0.5 {
                        break;
                    }
                    let inv2 = dir / jm2.max(1e-9);
                    cx += step * jx2 * inv2;
                    cy += step * jy2 * inv2;
                    if let Some((_, _, jm_next)) = sample_field(l, cx, cy) {
                        pts.push(DcIrStreamlinePoint {
                            x_mm: cx,
                            y_mm: cy,
                            layer_index: l,
                            j_a_per_mm2: jm_next,
                        });
                    } else {
                        break;
                    }
                }
                pts
            };

            let mut back = trace_dir(-1.0);
            back.reverse();
            let fwd = trace_dir(1.0);
            let mut full = Vec::with_capacity(back.len() + 1 + fwd.len());
            full.extend(back);
            if let Some((_, _, jm0)) = sample_field(l, start_x, start_y) {
                full.push(DcIrStreamlinePoint {
                    x_mm: start_x,
                    y_mm: start_y,
                    layer_index: l,
                    j_a_per_mm2: jm0,
                });
            }
            full.extend(fwd);
            if full.len() >= 6 {
                lines.push(DcIrStreamline {
                    layer_index: l,
                    points: full,
                });
            }
        }
    }

    lines
}

// =============================================================================
// Public Top-Level Solve Pipeline (Primary + Dual-Mesh Convergence + Corner)
// =============================================================================

pub fn solve_dc_ir(
    geom: &DcIrNetGeometry,
    terminals: &[DcIrTerminalSpec],
    options: &DcIrSolverOptions,
) -> CommandResult<DcIrSolveResult> {
    let total_started = Instant::now();
    let base_target_dim = match options.mesh_quality {
        DcIrMeshQuality::Fast => 96,
        DcIrMeshQuality::Standard => 148,
        DcIrMeshQuality::Fine => 210,
    };
    // Scale per-layer resolution gently on high-layer-count dense nets (e.g. 12L full-board GND)
    // so total DOF stays fast & responsive while keeping 2-6 layer rails at full resolution.
    let mut active_copper_layers = std::collections::HashSet::<usize>::new();
    for s in &geom.shapes {
        active_copper_layers.insert(s.layer_index);
    }
    for tr in &geom.traces {
        active_copper_layers.insert(tr.layer_index);
    }
    let layer_count_eff = active_copper_layers.len().max(1);
    let target_dim = if layer_count_eff > 5 {
        let scale = (4.0 / (layer_count_eff as f64)).sqrt().clamp(0.58, 1.0);
        ((base_target_dim as f64) * scale).round().max(64.0) as usize
    } else {
        base_target_dim
    };

    let primary = run_core_solve(geom, terminals, options, target_dim, 1.0, true)?;

    // 1. Runtime Dual-Mesh Convergence Verification (secondary coarser mesh comparison)
    let mut mesh_convergence_diff_pct = None;
    let mut drop_uncertainty_mv = None;
    let mut convergence_status = "unverified".to_string();
    let mut warnings = primary.warnings.clone();

    if options.run_convergence_check {
        let coarse_dim = ((target_dim as f64) * 0.66).round().max(48.0) as usize;
        if let Ok(coarse) = run_core_solve(geom, terminals, options, coarse_dim, 1.0, false) {
            let d_fine = primary.summary.max_ir_drop_mv;
            let d_coarse = coarse.summary.max_ir_drop_mv;
            let diff_mv = (d_fine - d_coarse).abs();
            let diff_pct = if d_fine > 1e-4 {
                (diff_mv / d_fine) * 100.0
            } else {
                0.0
            };
            mesh_convergence_diff_pct = Some(diff_pct);
            // Richardson-style conservative discretization error bound
            drop_uncertainty_mv = Some((diff_mv * 0.85).max(0.05));
            convergence_status = if diff_pct <= 3.5 {
                "verified".to_string()
            } else if diff_pct <= 8.0 {
                warnings.push(format!(
                    "Mesh convergence difference is {:.1}%; consider switching to 'Fine' mesh for tight bottlenecks.",
                    diff_pct
                ));
                "marginal".to_string()
            } else {
                warnings.push(format!(
                    "High mesh sensitivity ({:.1}% between coarse/fine grids); local copper necks or narrow traces are near grid resolution limit. Use 'Fine' mesh.",
                    diff_pct
                ));
                "marginal".to_string()
            };
        }
    }

    // 2. Worst-Case Manufacturing Process Corner Analysis
    // (Copper weight -10% etch tolerance, 18um via plating, ambient +25C hot case)
    let mut corner_worst_drop_mv = None;
    let mut corner_worst_via_util_pct = None;
    let mut corner_worst_temp_rise_c = None;

    if options.run_corner_analysis {
        let mut corner_opts = options.clone();
        corner_opts.via_plating_um = options.via_plating_um.min(18.0);
        corner_opts.ambient_temp_c = options.ambient_temp_c + 25.0;
        let corner_dim = ((target_dim as f64) * 0.72).round().max(56.0) as usize;
        if let Ok(corner) = run_core_solve(geom, terminals, &corner_opts, corner_dim, 0.90, false) {
            corner_worst_drop_mv = Some(corner.summary.max_ir_drop_mv);
            corner_worst_via_util_pct = corner
                .via_results
                .first()
                .map(|v| v.utilization_pct)
                .or(Some(0.0));
            corner_worst_temp_rise_c = Some(corner.summary.max_temp_rise_c);
        }
    }

    // Optional analytical coupon comparison
    let (analytical_drop_mv, analytical_error_pct) = match geom.analytical_drop_mv {
        Some(target_mv) if target_mv > 1e-6 => {
            // Adjust reference for total sink current vs 5A coupon baseline if user edited current
            let scale = primary.summary.total_sink_current_a / 5.0;
            let temp_factor =
                1.0 + COPPER_ALPHA_PER_C * (options.ambient_temp_c - 20.0);
            let adj_ref = target_mv * scale * temp_factor;
            let err = ((primary.summary.max_ir_drop_mv - adj_ref).abs() / adj_ref) * 100.0;
            (Some(adj_ref), Some(err))
        }
        _ => (None, None),
    };

    let mut summary = primary.summary;
    summary.solve_ms = total_started.elapsed().as_millis() as u64;

    let verification = DcIrVerificationReport {
        kcl_error_pct: primary.kcl_error_pct,
        power_balance_error_pct: primary.power_balance_error_pct,
        linear_residual: primary.linear_residual,
        pcg_iterations: primary.pcg_iterations,
        thermal_iterations: primary.thermal_iterations,
        convergence_checked: mesh_convergence_diff_pct.is_some(),
        mesh_convergence_diff_pct,
        drop_uncertainty_mv,
        convergence_status,
        corner_worst_drop_mv,
        corner_worst_via_util_pct,
        corner_worst_temp_rise_c,
        analytical_drop_mv,
        analytical_error_pct,
        disconnected_island_cells: primary.disconnected_island_cells,
        warnings,
    };

    Ok(DcIrSolveResult {
        design_name: geom.design_name.clone(),
        net_name: geom.net_name.clone(),
        is_demo: geom.is_demo,
        board_bbox_mm: geom.board_bbox_mm,
        origin_x_mm: primary.origin_x,
        origin_y_mm: primary.origin_y,
        pitch_mm: primary.pitch_mm,
        nx: primary.nx,
        ny: primary.ny,
        total_stackup_height_mm: primary.total_stackup_height_mm,
        summary,
        verification,
        layers: primary.layer_results,
        vias: primary.via_results,
        terminals: primary.terminal_results,
        hotspots: primary.hotspots,
        streamlines: primary.streamlines,
    })
}

// =============================================================================
// Scientific Verification Unit Tests (Analytical Benchmarks & Conservation)
// =============================================================================

#[cfg(test)]
mod tests {
    use super::*;
    use crate::dc_ir::{demos, DcIrLayerSpec, DcIrPin, DcIrPolygon, DcIrVia};

    #[test]
    fn analytical_rectangular_copper_strip_matches_ohms_law() {
        let geom = demos::build_demo_geometry("analytical_strip_5a").unwrap();
        let terminals = vec![
            DcIrTerminalSpec {
                refdes: "J_SRC".to_string(),
                role: DcIrTerminalRole::Vrm,
                voltage_v: 3.3,
                current_a: 0.0,
                contact_mohm: 0.0,
            },
            DcIrTerminalSpec {
                refdes: "U_LOAD".to_string(),
                role: DcIrTerminalRole::Sink,
                voltage_v: 0.0,
                current_a: 5.0,
                contact_mohm: 0.0,
            },
        ];
        let opts = DcIrSolverOptions {
            mesh_quality: DcIrMeshQuality::Fine,
            copper_conductivity_s_m: 5.8e7,
            ambient_temp_c: 20.0,
            thermal_coupling: false,
            run_convergence_check: true,
            run_corner_analysis: false,
            ..Default::default()
        };

        let res = solve_dc_ir(&geom, &terminals, &opts).expect("analytical strip solve");
        // Effective span between edge bars (x=2.3..21.7 ~= 19.55mm) -> ~4.82..4.93 mV
        let expected_mv = 4.9261;
        let rel_err = ((res.summary.max_ir_drop_mv - expected_mv).abs() / expected_mv) * 100.0;
        assert!(
            rel_err < 3.0,
            "Analytical strip drop {:.4} mV deviated {:.2}% from {:.4} mV",
            res.summary.max_ir_drop_mv,
            rel_err,
            expected_mv
        );
        assert!(
            res.verification.kcl_error_pct < 0.001,
            "KCL error too high: {:.6}%",
            res.verification.kcl_error_pct
        );
        assert!(
            res.verification.power_balance_error_pct < 0.02,
            "Power balance error too high: {:.6}%",
            res.verification.power_balance_error_pct
        );
    }

    #[test]
    fn symmetric_parallel_vias_split_current_equally_and_conserve_kcl() {
        let layers = vec![
            DcIrLayerSpec {
                index: 0,
                name: "TOP".to_string(),
                thickness_mm: 0.035,
                z_mm: 0.0175,
                dielectric_below_mm: 1.53,
                is_plane: false,
                is_negative: false,
                estimated_thickness: false,
            },
            DcIrLayerSpec {
                index: 1,
                name: "BOTTOM".to_string(),
                thickness_mm: 0.035,
                z_mm: 1.5825,
                dielectric_below_mm: 0.0,
                is_plane: false,
                is_negative: false,
                estimated_thickness: false,
            },
        ];
        let shapes = vec![
            DcIrPolygon {
                layer_index: 0,
                outer: vec![[0.0, 0.0], [16.0, 0.0], [16.0, 12.0], [0.0, 12.0]],
                holes: vec![],
            },
            DcIrPolygon {
                layer_index: 1,
                outer: vec![[0.0, 0.0], [16.0, 0.0], [16.0, 12.0], [0.0, 12.0]],
                holes: vec![],
            },
        ];
        // Two symmetric vias at y=4 and y=8
        let vias = vec![
            DcIrVia {
                id: "V1".to_string(),
                padstack: "VIA12".to_string(),
                x_mm: 8.0,
                y_mm: 4.0,
                drill_mm: 0.3,
                pad_mm: 0.6,
                start_layer: 0,
                end_layer: 1,
                estimated_drill: false,
            },
            DcIrVia {
                id: "V2".to_string(),
                padstack: "VIA12".to_string(),
                x_mm: 8.0,
                y_mm: 8.0,
                drill_mm: 0.3,
                pad_mm: 0.6,
                start_layer: 0,
                end_layer: 1,
                estimated_drill: false,
            },
        ];
        let pins = vec![
            DcIrPin {
                refdes: "VRM1".to_string(),
                pin_number: "1".to_string(),
                comp_value: "3V3".to_string(),
                package_name: "PAD".to_string(),
                x_mm: 2.0,
                y_mm: 6.0,
                width_mm: 2.0,
                height_mm: 8.0,
                start_layer: 0,
                end_layer: 0,
                is_through: false,
                shape: "rect".to_string(),
                rotation_deg: 0.0,
                outline: vec![],
            },
            DcIrPin {
                refdes: "LOAD1".to_string(),
                pin_number: "1".to_string(),
                comp_value: "IC".to_string(),
                package_name: "PAD".to_string(),
                x_mm: 14.0,
                y_mm: 6.0,
                width_mm: 2.0,
                height_mm: 8.0,
                start_layer: 1,
                end_layer: 1,
                is_through: false,
                shape: "rect".to_string(),
                rotation_deg: 0.0,
                outline: vec![],
            },
        ];
        let components = crate::dc_ir::group_pins_into_components(&pins);
        let geom = DcIrNetGeometry {
            source_id: "test:parallel_vias".to_string(),
            is_demo: true,
            design_name: "test".to_string(),
            design_path: String::new(),
            net_name: "VDD".to_string(),
            nominal_voltage_v: 3.3,
            board_bbox_mm: [0.0, 0.0, 16.0, 12.0],
            layers,
            shapes,
            traces: vec![],
            vias,
            pins,
            shape_count: 2,
            trace_count: 0,
            via_count: 2,
            pin_count: 2,
            components,
            notes: vec![],
            analytical_drop_mv: None,
        };
        let terminals = vec![
            DcIrTerminalSpec {
                refdes: "VRM1".to_string(),
                role: DcIrTerminalRole::Vrm,
                voltage_v: 3.3,
                current_a: 0.0,
                contact_mohm: 0.0,
            },
            DcIrTerminalSpec {
                refdes: "LOAD1".to_string(),
                role: DcIrTerminalRole::Sink,
                voltage_v: 0.0,
                current_a: 4.0,
                contact_mohm: 0.0,
            },
        ];
        let opts = DcIrSolverOptions {
            mesh_quality: DcIrMeshQuality::Standard,
            thermal_coupling: false,
            run_convergence_check: false,
            run_corner_analysis: false,
            ..Default::default()
        };

        let res = solve_dc_ir(&geom, &terminals, &opts).expect("parallel via solve");
        assert_eq!(res.vias.len(), 2);
        let i1 = res.vias[0].current_a;
        let i2 = res.vias[1].current_a;
        // Total current through both vias must equal 4.0 A, and split 50/50 -> 2.0 A each!
        assert!(
            ((i1 + i2) - 4.0).abs() < 0.02,
            "Sum of via currents {:.4} A != 4.0 A",
            i1 + i2
        );
        assert!(
            (i1 - i2).abs() < 0.05,
            "Symmetric vias did not split equally: {:.4} A vs {:.4} A",
            i1,
            i2
        );
        assert!(res.verification.kcl_error_pct < 0.01);
    }

    #[test]
    fn thermal_coupling_increases_voltage_drop_monotonically() {
        let geom = demos::build_demo_geometry("buck_4l_3v3_8a").unwrap();
        let terminals: Vec<DcIrTerminalSpec> = geom
            .components
            .iter()
            .map(|c| DcIrTerminalSpec {
                refdes: c.refdes.clone(),
                role: c.guessed_role,
                voltage_v: 3.3,
                current_a: c.suggested_current_a,
                contact_mohm: 0.0,
            })
            .collect();

        let cold_opts = DcIrSolverOptions {
            mesh_quality: DcIrMeshQuality::Fast,
            thermal_coupling: false,
            run_convergence_check: false,
            run_corner_analysis: false,
            ..Default::default()
        };
        let hot_opts = DcIrSolverOptions {
            thermal_coupling: true,
            ..cold_opts.clone()
        };

        let cold = solve_dc_ir(&geom, &terminals, &cold_opts).expect("cold solve");
        let hot = solve_dc_ir(&geom, &terminals, &hot_opts).expect("hot solve");

        assert!(
            hot.summary.max_ir_drop_mv > cold.summary.max_ir_drop_mv,
            "Thermal coupling should raise IR drop ({:.3} vs {:.3} mV)",
            hot.summary.max_ir_drop_mv,
            cold.summary.max_ir_drop_mv
        );
        assert!(hot.summary.max_temp_rise_c > 0.5);
        assert!(hot.verification.kcl_error_pct < 0.05);
    }

    #[test]
    fn open_circuit_sink_triggers_fail_closed_error() {
        let mut geom = demos::build_demo_geometry("analytical_strip_5a").unwrap();
        // Cut copper in half so U_LOAD is disconnected from J_SRC
        geom.shapes[0].outer = vec![[2.0, 5.0], [10.0, 5.0], [10.0, 15.0], [2.0, 15.0]];
        let terminals = vec![
            DcIrTerminalSpec {
                refdes: "J_SRC".to_string(),
                role: DcIrTerminalRole::Vrm,
                voltage_v: 3.3,
                current_a: 0.0,
                contact_mohm: 0.0,
            },
            DcIrTerminalSpec {
                refdes: "U_LOAD".to_string(),
                role: DcIrTerminalRole::Sink,
                voltage_v: 0.0,
                current_a: 5.0,
                contact_mohm: 0.0,
            },
        ];
        let err = solve_dc_ir(&geom, &terminals, &DcIrSolverOptions::default())
            .expect_err("must fail-closed on open circuit");
        assert_eq!(err.code, "DCIR_OPEN_CIRCUIT");
    }

    #[test]
    fn all_builtin_demos_solve_cleanly_with_conservation_and_corner() {
        for demo in demos::list_demos() {
            let geom = demos::build_demo_geometry(&demo.id).expect("demo exists");
            let terminals: Vec<DcIrTerminalSpec> = geom
                .components
                .iter()
                .map(|c| DcIrTerminalSpec {
                    refdes: c.refdes.clone(),
                    role: c.guessed_role,
                    voltage_v: geom.nominal_voltage_v,
                    current_a: c.suggested_current_a,
                    contact_mohm: 0.0,
                })
                .collect();
            let res = solve_dc_ir(&geom, &terminals, &DcIrSolverOptions::default())
                .unwrap_or_else(|e| panic!("demo {} failed: {}", demo.id, e.message));
            eprintln!(
                "[DEMO {}] drop={:.2} mV ({:.2}%), maxJ={:.1} A/mm2, dT=+{:.1} C, vias={}/{}, KCL={:.4}%, PowerErr={:.4}%, ConvDiff={:?}%, CornerDrop={:?} mV, streamlines={}, time={}ms",
                demo.id,
                res.summary.max_ir_drop_mv,
                res.summary.max_ir_drop_pct,
                res.summary.max_j_a_per_mm2,
                res.summary.max_temp_rise_c,
                res.summary.overloaded_via_count,
                res.summary.total_via_count,
                res.verification.kcl_error_pct,
                res.verification.power_balance_error_pct,
                res.verification.mesh_convergence_diff_pct,
                res.verification.corner_worst_drop_mv,
                res.streamlines.len(),
                res.summary.solve_ms
            );
            assert!(res.verification.kcl_error_pct < 0.05);
            assert!(res.verification.power_balance_error_pct < 0.1);
            assert!(res.verification.convergence_checked);
            assert!(res.verification.corner_worst_drop_mv.is_some());
            assert!(!res.layers.is_empty());
        }
    }
}
