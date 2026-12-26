//! High-precision 2D Non-Uniform Finite-Volume Electrostatic Field Solver for PCB
//! transmission lines (Quasi-TEM).
//!
//! Solves Laplace's equation `div(eps(x, y) * grad(phi)) = 0` on a graded tensor
//! grid using conservative finite-volume fluxes and Successive Over-Relaxation (SOR).
//!
//! Supported geometries (both Single-Ended and Edge-Coupled Differential):
//! - Uncoated Microstrip
//! - Solder-Mask Coated Microstrip (Polar Si9000 C1 / C2 / C3 conformal model)
//! - Symmetric & Asymmetric Dual-Dielectric Stripline (arbitrary multi-layer H1/H2, Er1/Er2)
//! - Embedded Microstrip (dielectric cover above trace without upper reference plane)
//! - Surface & Embedded Coplanar Waveguide with Ground (CPWG)
//! - Rectangular & Trapezoidal Etched Copper cross-sections

use std::f64::consts::PI;

use super::{
    ImpedanceRuleConfig, ImpedanceSolvedCell, ImpedanceTargetMode, ImpedanceTopology,
    SolverOptions, StackupLayer, StackupLayerRole,
};

const EPS0: f64 = 8.854_187_817e-12; // F/m
const C0: f64 = 2.997_924_58e8; // m/s
pub const MM_PER_MIL: f64 = 0.0254;
pub const MIL_PER_MM: f64 = 1.0 / MM_PER_MIL;

/// Physical vertical dielectric slab between two coordinates (in mm).
#[derive(Debug, Clone)]
pub struct DielectricSlab {
    pub thickness_mm: f64,
    pub dk: f64,
    #[allow(dead_code)]
    pub df: f64,
}

/// Complete physical cross-section extracted around a single signal layer.
#[derive(Debug, Clone)]
pub struct LayerGeometry {
    #[allow(dead_code)]
    pub layer_index: usize,
    pub layer_name: String,
    #[allow(dead_code)]
    pub is_outer_top: bool,
    #[allow(dead_code)]
    pub is_outer_bottom: bool,
    /// Copper thickness of the signal trace (mm).
    pub trace_thickness_mm: f64,
    /// Dielectrics between this trace and the primary (nearest/lower) reference plane,
    /// ordered from that reference plane up to the bottom of the trace.
    pub lower_slabs: Vec<DielectricSlab>,
    /// Optional dielectrics from the bottom of the trace up to the upper reference plane
    /// (for stripline) or cover dielectric thickness (for embedded microstrip).
    pub upper_slabs: Vec<DielectricSlab>,
    /// Whether an upper solid reference plane exists (true => Stripline, false => Microstrip / Embedded).
    pub has_upper_ref: bool,
    /// Whether a lower solid reference plane exists.
    #[allow(dead_code)]
    pub has_lower_ref: bool,
    /// Primary (nearest) reference plane names for display.
    pub ref_plane_1: Option<String>,
    pub ref_plane_2: Option<String>,
    /// Solder mask coating (only applied for exposed outer microstrip).
    pub solder_mask_c1_mm: f64,
    pub solder_mask_c2_mm: f64,
    pub solder_mask_c3_mm: f64,
    pub solder_mask_dk: f64,
    /// Copper etch angle in degrees (90 = rectangular, 75-85 = typical trapezoid).
    pub etch_angle_deg: f64,
    /// Effective dielectric constant of the dielectric immediately around the trace (for closed-form seed).
    pub nominal_dk: f64,
    /// Total height from primary ref plane to trace bottom (mm).
    pub h1_mm: f64,
    /// Total height from trace top to upper ref plane (mm), 0 if none.
    pub h2_mm: f64,
    /// Auto-detected transmission line topology.
    pub detected_topology: ImpedanceTopology,
}

/// Forward 2D field solver output.
#[derive(Debug, Clone, Default)]
pub struct EmSolveMetrics {
    pub z0_ohm: f64,
    pub zdiff_ohm: f64,
    pub zodd_ohm: f64,
    pub zeven_ohm: f64,
    pub zcomm_ohm: f64,
    pub coupling_pct: f64,
    pub er_eff: f64,
    pub er_eff_odd: f64,
    pub delay_ps_per_mm: f64,
    pub delay_ps_per_in: f64,
    pub l_nh_per_in: f64,
    pub c_pf_per_in: f64,
    #[allow(dead_code)]
    pub converged: bool,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum LeftBoundary {
    Neumann,
    DirichletZero,
}

/// Inspects a full stackup and extracts the local EM geometry for a given conductive signal layer.
pub fn extract_layer_geometry(
    layers: &[StackupLayer],
    signal_layer_idx: usize,
    options: &SolverOptions,
) -> Option<LayerGeometry> {
    let target = layers.get(signal_layer_idx)?;
    if target.role != StackupLayerRole::Signal {
        return None;
    }

    // Collect indices of all conductive layers (Signal or Plane) from top to bottom.
    let cond_indices: Vec<usize> = layers
        .iter()
        .enumerate()
        .filter(|(_, l)| matches!(l.role, StackupLayerRole::Signal | StackupLayerRole::Plane))
        .map(|(i, _)| i)
        .collect();
    if cond_indices.len() < 2 {
        return None;
    }

    let first_cond = *cond_indices.first().unwrap();
    let last_cond = *cond_indices.last().unwrap();
    let is_outer_top = signal_layer_idx == first_cond;
    let is_outer_bottom = signal_layer_idx == last_cond;

    // Find nearest reference plane ABOVE (smaller index) and BELOW (larger index).
    // Prefer Plane layers; fall back to another conductor only if the board has no Plane (e.g. 2-layer board).
    let find_ref_up = |prefer_plane: bool| -> Option<usize> {
        for idx in (0..signal_layer_idx).rev() {
            let role = layers[idx].role;
            if prefer_plane {
                if role == StackupLayerRole::Plane {
                    return Some(idx);
                }
            } else if matches!(role, StackupLayerRole::Plane | StackupLayerRole::Signal) {
                return Some(idx);
            }
        }
        None
    };

    let find_ref_down = |prefer_plane: bool| -> Option<usize> {
        for idx in (signal_layer_idx + 1)..layers.len() {
            let role = layers[idx].role;
            if prefer_plane {
                if role == StackupLayerRole::Plane {
                    return Some(idx);
                }
            } else if matches!(role, StackupLayerRole::Plane | StackupLayerRole::Signal) {
                return Some(idx);
            }
        }
        None
    };

    let mut ref_up = find_ref_up(true);
    let mut ref_down = find_ref_down(true);

    // 2-layer board (or all-signal stackup) fallback: use opposite outer layer as return reference.
    if ref_up.is_none() && ref_down.is_none() {
        ref_up = find_ref_up(false);
        ref_down = find_ref_down(false);
    }

    // Helper: collect dielectric slabs strictly between two layer indices (ordered from `from_idx` toward `to_idx`).
    let collect_slabs_between = |start_idx: usize, end_idx: usize| -> Vec<DielectricSlab> {
        let mut slabs = Vec::new();
        let range: Vec<usize> = if start_idx < end_idx {
            ((start_idx + 1)..end_idx).collect()
        } else {
            ((end_idx + 1)..start_idx).rev().collect()
        };
        for idx in range {
            let l = &layers[idx];
            let thk = l.thickness_mm.max(0.0);
            if thk <= 1e-6 {
                continue;
            }
            match l.role {
                StackupLayerRole::Prepreg
                | StackupLayerRole::Core
                | StackupLayerRole::Dielectric => {
                    slabs.push(DielectricSlab {
                        thickness_mm: thk,
                        dk: l.dk.clamp(1.0, 20.0),
                        df: l.df.clamp(0.0, 0.2),
                    });
                }
                StackupLayerRole::Signal => {
                    // Intervening non-plane signal layer: resin fills the space between traces.
                    // Use adjacent dielectric Dk or layer Dk if provided (> 1.1), else FR-4 4.2.
                    let resin_dk = if l.dk > 1.1 { l.dk } else { 4.2 };
                    slabs.push(DielectricSlab {
                        thickness_mm: thk,
                        dk: resin_dk.clamp(1.0, 20.0),
                        df: l.df.clamp(0.0, 0.2),
                    });
                }
                _ => {}
            }
        }
        if slabs.is_empty() {
            slabs.push(DielectricSlab {
                thickness_mm: 0.1,
                dk: 4.2,
                df: 0.02,
            });
        }
        slabs
    };

    // Detect solder mask layer adjacent to top/bottom outer copper.
    let find_solder_mask = |above_top: bool| -> Option<&StackupLayer> {
        if above_top {
            layers[..signal_layer_idx]
                .iter()
                .rev()
                .find(|l| l.role == StackupLayerRole::SolderMask && l.thickness_mm > 1e-5)
        } else {
            layers[(signal_layer_idx + 1)..]
                .iter()
                .find(|l| l.role == StackupLayerRole::SolderMask && l.thickness_mm > 1e-5)
        }
    };

    let mut sm_c1 = 0.0;
    let mut sm_c2 = 0.0;
    let mut sm_c3 = 0.0;
    let mut sm_dk = options.solder_mask_dk.clamp(1.0, 10.0);

    // Canonicalize vertical orientation so primary reference plane is ALWAYS at y = 0 ("lower"),
    // and trace sits above y = h1. For BOTTOM outer layer, we simply mirror vertically!
    let (lower_slabs, upper_slabs, has_lower_ref, has_upper_ref, ref_plane_1, ref_plane_2, detected_topology) =
        if is_outer_top {
            let down_idx = ref_down.or_else(|| find_ref_down(false))?;
            // Slabs ordered from ref_down UP to TOP
            let lower = collect_slabs_between(down_idx, signal_layer_idx);
            if options.include_solder_mask {
                let sm = find_solder_mask(true);
                let base_c1 = sm.map(|l| l.thickness_mm).unwrap_or(options.solder_mask_c1_mm);
                sm_c1 = base_c1.max(0.0);
                sm_c2 = if sm.is_some() {
                    (base_c1 * 0.72).max(options.solder_mask_c2_mm.min(base_c1))
                } else {
                    options.solder_mask_c2_mm.max(0.0)
                };
                sm_c3 = sm_c2;
                if let Some(sm_layer) = sm {
                    if sm_layer.dk > 1.1 {
                        sm_dk = sm_layer.dk;
                    }
                }
            }
            let topo = if options.include_solder_mask && sm_c1 > 1e-5 {
                ImpedanceTopology::CoatedMicrostrip
            } else {
                ImpedanceTopology::Microstrip
            };
            (
                lower,
                Vec::new(),
                true,
                false,
                Some(layers[down_idx].name.clone()),
                None,
                topo,
            )
        } else if is_outer_bottom {
            let up_idx = ref_up.or_else(|| find_ref_up(false))?;
            // Mirror vertically: ref_up becomes lower ground at y = 0, slabs go from ref_up DOWN to BOTTOM
            let lower = collect_slabs_between(up_idx, signal_layer_idx);
            if options.include_solder_mask {
                let sm = find_solder_mask(false);
                let base_c1 = sm.map(|l| l.thickness_mm).unwrap_or(options.solder_mask_c1_mm);
                sm_c1 = base_c1.max(0.0);
                sm_c2 = if sm.is_some() {
                    (base_c1 * 0.72).max(options.solder_mask_c2_mm.min(base_c1))
                } else {
                    options.solder_mask_c2_mm.max(0.0)
                };
                sm_c3 = sm_c2;
                if let Some(sm_layer) = sm {
                    if sm_layer.dk > 1.1 {
                        sm_dk = sm_layer.dk;
                    }
                }
            }
            let topo = if options.include_solder_mask && sm_c1 > 1e-5 {
                ImpedanceTopology::CoatedMicrostrip
            } else {
                ImpedanceTopology::Microstrip
            };
            (
                lower,
                Vec::new(),
                true,
                false,
                Some(layers[up_idx].name.clone()),
                None,
                topo,
            )
        } else {
            // Inner signal layer: check both upper and lower reference planes!
            match (ref_up, ref_down) {
                (Some(up_idx), Some(down_idx)) => {
                    let lower = collect_slabs_between(down_idx, signal_layer_idx);
                    let upper = collect_slabs_between(signal_layer_idx, up_idx);
                    let h_low: f64 = lower.iter().map(|s| s.thickness_mm).sum();
                    let h_up: f64 = upper.iter().map(|s| s.thickness_mm).sum();
                    let sym = (h_low - h_up).abs() <= 0.05 * h_low.max(h_up).max(1e-6);
                    let topo = if sym {
                        ImpedanceTopology::Stripline
                    } else {
                        ImpedanceTopology::AsymmetricStripline
                    };
                    // Order ref_plane_1 as the closer reference plane for intuitive UI display.
                    let (r1, r2) = if h_up <= h_low {
                        (
                            Some(layers[up_idx].name.clone()),
                            Some(layers[down_idx].name.clone()),
                        )
                    } else {
                        (
                            Some(layers[down_idx].name.clone()),
                            Some(layers[up_idx].name.clone()),
                        )
                    };
                    (lower, upper, true, true, r1, r2, topo)
                }
                (Some(up_idx), None) => {
                    // Reference plane only above: embedded microstrip (mirrored so ref is at y=0, cover dielectric above)
                    let lower = collect_slabs_between(up_idx, signal_layer_idx);
                    let cover = collect_slabs_between(signal_layer_idx, layers.len());
                    (
                        lower,
                        cover,
                        true,
                        false,
                        Some(layers[up_idx].name.clone()),
                        None,
                        ImpedanceTopology::EmbeddedMicrostrip,
                    )
                }
                (None, Some(down_idx)) => {
                    // Reference plane only below: embedded microstrip
                    let lower = collect_slabs_between(down_idx, signal_layer_idx);
                    let cover = collect_slabs_between(signal_layer_idx, 0);
                    (
                        lower,
                        cover,
                        true,
                        false,
                        Some(layers[down_idx].name.clone()),
                        None,
                        ImpedanceTopology::EmbeddedMicrostrip,
                    )
                }
                (None, None) => return None,
            }
        };

    let h1_mm: f64 = lower_slabs.iter().map(|s| s.thickness_mm).sum();
    let h2_mm: f64 = upper_slabs.iter().map(|s| s.thickness_mm).sum();

    // Harmonic/thickness-weighted effective Dk for analytical initial guess.
    let total_d = h1_mm + if has_upper_ref { h2_mm } else { 0.0 };
    let nominal_dk = if total_d > 1e-9 {
        let mut inv_sum = 0.0;
        for s in &lower_slabs {
            inv_sum += s.thickness_mm / s.dk;
        }
        if has_upper_ref {
            for s in &upper_slabs {
                inv_sum += s.thickness_mm / s.dk;
            }
        }
        (total_d / inv_sum.max(1e-9)).clamp(1.0, 20.0)
    } else {
        4.2
    };

    Some(LayerGeometry {
        layer_index: signal_layer_idx,
        layer_name: target.name.clone(),
        is_outer_top,
        is_outer_bottom,
        trace_thickness_mm: target.thickness_mm.max(0.005),
        lower_slabs,
        upper_slabs,
        has_upper_ref,
        has_lower_ref,
        ref_plane_1,
        ref_plane_2,
        solder_mask_c1_mm: sm_c1,
        solder_mask_c2_mm: sm_c2,
        solder_mask_c3_mm: sm_c3,
        solder_mask_dk: sm_dk,
        etch_angle_deg: options.etch_angle_deg.clamp(55.0, 90.0),
        nominal_dk,
        h1_mm: h1_mm.max(0.01),
        h2_mm,
        detected_topology,
    })
}

/// Generates a smoothly graded 1D coordinate array hitting exact landmark positions.
fn build_graded_axis(
    landmarks: &[f64],
    fine_step: f64,
    max_ratio: f64,
    max_step: f64,
) -> Vec<f64> {
    let mut pts = landmarks.to_vec();
    pts.sort_by(|a, b| a.partial_cmp(b).unwrap_or(std::cmp::Ordering::Equal));
    pts.dedup_by(|a, b| (*a - *b).abs() < 1e-7);

    let mut out = Vec::with_capacity(96);
    if pts.is_empty() {
        return out;
    }
    out.push(pts[0]);

    for seg in pts.windows(2) {
        let a = seg[0];
        let b = seg[1];
        let span = b - a;
        if span <= 1e-7 {
            continue;
        }
        if span <= fine_step * 1.5 {
            out.push(b);
            continue;
        }
        // Check if this is an outer far-field segment (much larger than fine_step)
        let n_uniform = (span / fine_step).ceil() as usize;
        if n_uniform <= 18 {
            for k in 1..=n_uniform {
                out.push(a + span * (k as f64 / n_uniform as f64));
            }
        } else {
            // Geometrically expand from fine_step at start (or symmetric from both ends if interior)
            let is_far_tail = (b - *pts.last().unwrap()).abs() < 1e-7;
            if is_far_tail {
                let mut cur = a;
                let mut step = fine_step;
                while cur + step * 1.35 < b {
                    cur += step;
                    out.push(cur);
                    step = (step * max_ratio).min(max_step);
                }
                let rem = b - cur;
                if rem > step * 1.2 {
                    out.push(cur + rem * 0.5);
                }
                out.push(b);
            } else {
                // Symmetric expansion from both landmarks toward midpoint
                let mid = 0.5 * (a + b);
                let mut left_pts = Vec::new();
                let mut cur = a;
                let mut step = fine_step;
                while cur + step * 1.2 < mid {
                    cur += step;
                    left_pts.push(cur);
                    step = (step * max_ratio).min(max_step);
                }
                for &p in &left_pts {
                    out.push(p);
                }
                if (mid - *out.last().unwrap()) > fine_step * 0.4 {
                    out.push(mid);
                }
                for &p in left_pts.iter().rev() {
                    let sym = a + b - p;
                    if sym > *out.last().unwrap() + 1e-7 && sym < b - 1e-7 {
                        out.push(sym);
                    }
                }
                out.push(b);
            }
        }
    }
    out
}

/// Solves a single 2D Laplace boundary value problem and returns dimensionless flux integral `I = Q / (eps0 * V)`.
/// Uses conservative finite-volume fluxes and SOR, computing capacitance via variational Dirichlet energy.
fn solve_laplace_2d(
    xs: &[f64],
    ys: &[f64],
    eps_cell: &[f64], // (ny - 1) * (nx - 1), indexed as j * (nx - 1) + i
    fixed_mask: &[u8], // 0 = free, 1 = ground (phi=0), 2 = trace (phi=1)
    left_bc: LeftBoundary,
    warm_phi: Option<&[f64]>,
) -> (f64, Vec<f64>, bool) {
    let nx = xs.len();
    let ny = ys.len();
    let n = nx * ny;
    let cnx = nx - 1;

    // Precompute cell sizes
    let mut dx = vec![0.0; cnx];
    for i in 0..cnx {
        dx[i] = (xs[i + 1] - xs[i]).max(1e-9);
    }
    let mut dy = vec![0.0; ny - 1];
    for j in 0..(ny - 1) {
        dy[j] = (ys[j + 1] - ys[j]).max(1e-9);
    }

    // Precompute conservative finite-volume edge conductances for every node
    let mut g_e = vec![0.0; n];
    let mut g_w = vec![0.0; n];
    let mut g_n = vec![0.0; n];
    let mut g_s = vec![0.0; n];
    let mut inv_g = vec![0.0; n];

    for j in 1..(ny - 1) {
        let dys = 0.5 * dy[j - 1];
        let dyn_ = 0.5 * dy[j];
        let i_start = if left_bc == LeftBoundary::Neumann { 0 } else { 1 };
        for i in i_start..(nx - 1) {
            let idx = j * nx + i;
            let eps_se = eps_cell[(j - 1) * cnx + i];
            let eps_ne = eps_cell[j * cnx + i];
            let ge = (eps_se * dys + eps_ne * dyn_) / dx[i];

            let (gw, dxw_half, eps_sw, eps_nw) = if i == 0 {
                // Symmetry Neumann boundary at x = 0: only east half control volume exists.
                (0.0, 0.0, 0.0, 0.0)
            } else {
                let sw = eps_cell[(j - 1) * cnx + (i - 1)];
                let nw = eps_cell[j * cnx + (i - 1)];
                ((sw * dys + nw * dyn_) / dx[i - 1], 0.5 * dx[i - 1], sw, nw)
            };
            let dxe_half = 0.5 * dx[i];
            let gn = (eps_nw * dxw_half + eps_ne * dxe_half) / dy[j];
            let gs = (eps_sw * dxw_half + eps_se * dxe_half) / dy[j - 1];

            let sum = ge + gw + gn + gs;
            g_e[idx] = ge;
            g_w[idx] = gw;
            g_n[idx] = gn;
            g_s[idx] = gs;
            inv_g[idx] = if sum > 0.0 { 1.0 / sum } else { 0.0 };
        }
    }

    let mut phi = match warm_phi {
        Some(prev) if prev.len() == n => prev.to_vec(),
        _ => vec![0.0; n],
    };

    // Enforce Dirichlet nodes
    for idx in 0..n {
        match fixed_mask[idx] {
            1 => phi[idx] = 0.0,
            2 => phi[idx] = 1.0,
            _ => {}
        }
    }

    // Optimal SOR relaxation factor for grid size
    let max_dim = nx.max(ny) as f64;
    let rho = (PI / max_dim).cos();
    let omega = (2.0 / (1.0 + (1.0 - rho * rho).max(1e-6).sqrt())).clamp(1.70, 1.93);
    let one_minus_omega = 1.0 - omega;

    let max_iters = 1600;
    let tol = 1e-6;
    let mut converged = false;
    let i_start = if left_bc == LeftBoundary::Neumann { 0 } else { 1 };

    for iter in 0..max_iters {
        let mut max_delta = 0.0_f64;
        let check_err = (iter % 15) == 14 || iter == max_iters - 1;

        for j in 1..(ny - 1) {
            let row = j * nx;
            for i in i_start..(nx - 1) {
                let idx = row + i;
                if fixed_mask[idx] != 0 {
                    continue;
                }
                let pe = phi[idx + 1];
                let pw = if i > 0 { phi[idx - 1] } else { 0.0 };
                let pn = phi[idx + nx];
                let ps = phi[idx - nx];
                let target = (g_e[idx] * pe + g_w[idx] * pw + g_n[idx] * pn + g_s[idx] * ps)
                    * inv_g[idx];
                let next = one_minus_omega * phi[idx] + omega * target;
                if check_err {
                    let diff = (next - phi[idx]).abs();
                    if diff > max_delta {
                        max_delta = diff;
                    }
                }
                phi[idx] = next;
            }
        }

        if check_err && max_delta < tol {
            converged = true;
            break;
        }
    }

    // Compute exact dimensionless capacitance integral via variational Dirichlet energy:
    // I = integral_Omega eps * |grad phi|^2 dA
    // Note: each cell (i, j) contributes:
    //   horizontal edges: 0.5 * dy[j] / dx[i] * ((phi[i+1,j]-phi[i,j])^2 + (phi[i+1,j+1]-phi[i,j+1])^2)
    //   vertical edges:   0.5 * dx[i] / dy[j] * ((phi[i,j+1]-phi[i,j])^2 + (phi[i+1,j+1]-phi[i+1,j])^2)
    // This exact cell-wise energy is IDENTICAL to the discrete finite-volume flux integral around the trace
    // and enjoys quadratic variational accuracy!
    let mut energy = 0.0;
    for j in 0..(ny - 1) {
        let row0 = j * nx;
        let row1 = (j + 1) * nx;
        let dyj = dy[j];
        for i in 0..cnx {
            let eps = eps_cell[j * cnx + i];
            let dxi = dx[i];
            let p00 = phi[row0 + i];
            let p10 = phi[row0 + i + 1];
            let p01 = phi[row1 + i];
            let p11 = phi[row1 + i + 1];
            let ex = 0.5 * ((p10 - p00).powi(2) + (p11 - p01).powi(2)) * (dyj / dxi);
            let ey = 0.5 * ((p01 - p00).powi(2) + (p11 - p10).powi(2)) * (dxi / dyj);
            energy += eps * (ex + ey);
        }
    }

    (energy, phi, converged)
}

/// Evaluates forward EM parameters for either Single-Ended or Differential Pair on a LayerGeometry.
pub fn solve_forward_2d(
    geom: &LayerGeometry,
    mode: ImpedanceTargetMode,
    width_mm: f64,
    spacing_mm: f64,
    coplanar_gap_mm: Option<f64>,
    override_topology: Option<ImpedanceTopology>,
) -> EmSolveMetrics {
    let w_bot = width_mm.max(0.01);
    let t = geom.trace_thickness_mm.max(0.005);
    let is_diff = mode == ImpedanceTargetMode::Differential;
    let s = if is_diff { spacing_mm.max(0.01) } else { 0.0 };

    // Compute trapezoidal top width from etch angle.
    let etch_rad = geom.etch_angle_deg.clamp(55.0, 90.0).to_radians();
    let undercut_per_side = if geom.etch_angle_deg >= 89.9 {
        0.0
    } else {
        t / etch_rad.tan()
    };
    let w_top = (w_bot - 2.0 * undercut_per_side).max(0.25 * w_bot);

    // Effective topology choice (allow user override to CPWG or uncoated microstrip if requested)
    let topo = override_topology.unwrap_or(geom.detected_topology);
    let use_cpwg = matches!(
        topo,
        ImpedanceTopology::CoplanarMicrostrip | ImpedanceTopology::CoplanarStripline
    ) || coplanar_gap_mm.map(|g| g > 1e-4).unwrap_or(false);
    let cpw_gap = if use_cpwg {
        coplanar_gap_mm.unwrap_or(0.2).max(0.025)
    } else {
        0.0
    };
    let use_solder_mask = !geom.has_upper_ref
        && geom.upper_slabs.is_empty()
        && geom.solder_mask_c1_mm > 1e-5
        && topo != ImpedanceTopology::Microstrip;

    let sm_c1 = if use_solder_mask { geom.solder_mask_c1_mm } else { 0.0 };
    let sm_c2 = if use_solder_mask { geom.solder_mask_c2_mm } else { 0.0 };
    let sm_c3 = if use_solder_mask { geom.solder_mask_c3_mm } else { 0.0 };

    // Build vertical (y) coordinate landmarks.
    // y = 0 is lower reference plane.
    let mut y_marks = vec![0.0];
    let mut y_cur = 0.0;
    let mut lower_bounds = Vec::new();
    for slab in &geom.lower_slabs {
        let next = y_cur + slab.thickness_mm;
        lower_bounds.push((y_cur, next, slab.dk));
        y_marks.push(next);
        y_cur = next;
    }
    let y_trace_bot = y_cur;
    let y_trace_top = y_trace_bot + t;
    // Place 4 internal y-slices across copper thickness so trapezoid & side-wall fringing are well resolved.
    let copper_slices = if (w_bot - w_top).abs() > 1e-5 { 5 } else { 3 };
    for k in 1..=copper_slices {
        y_marks.push(y_trace_bot + t * (k as f64 / copper_slices as f64));
    }

    let mut upper_bounds = Vec::new();
    if geom.has_upper_ref {
        // Upper slabs start at y_trace_bot (resin fills beside trace too!) or y_trace_top.
        // In PCB fabrication (Allegro / Polar Si9000 convention), the dielectric thickness H2
        // listed between a signal layer and the next plane is the clear dielectric thickness
        // between copper surfaces (above trace top to bottom of upper plane), while the dielectric
        // surrounding the trace itself has the upper prepreg's Dk!
        let mut yu = y_trace_top;
        for slab in &geom.upper_slabs {
            let next = yu + slab.thickness_mm;
            upper_bounds.push((yu, next, slab.dk));
            y_marks.push(next);
            yu = next;
        }
    } else if !geom.upper_slabs.is_empty() {
        // Embedded microstrip: dielectric cover above trace, then air far-field
        let mut yu = y_trace_top;
        for slab in &geom.upper_slabs {
            let next = yu + slab.thickness_mm;
            upper_bounds.push((yu, next, slab.dk));
            y_marks.push(next);
            yu = next;
        }
        let air_h = (16.0 * geom.h1_mm.max(w_bot)).max(3.0);
        y_marks.push(yu + air_h);
    } else {
        // Surface microstrip: optional solder mask then open-space air far-field
        if use_solder_mask {
            let y_sm_sub = y_trace_bot + sm_c1;
            let y_sm_top = y_trace_top + sm_c2;
            y_marks.push(y_sm_sub);
            y_marks.push(y_sm_top);
        }
        let air_h = (16.0 * geom.h1_mm.max(w_bot).max(s)).max(3.0);
        y_marks.push(y_trace_top + sm_c2 + air_h);
    }

    // Build horizontal (x) coordinate landmarks.
    // Right half-domain x >= 0.
    let (trace_x_left, trace_x_right, trace_x_center) = if is_diff {
        let xl = 0.5 * s;
        let xr = xl + w_bot;
        (xl, xr, 0.5 * (xl + xr))
    } else {
        (0.0, 0.5 * w_bot, 0.0)
    };

    let char_scale = geom.h1_mm.max(w_bot).max(if geom.has_upper_ref { geom.h2_mm } else { 0.0 });
    let x_cpw_start = trace_x_right + cpw_gap;
    let x_max = if use_cpwg {
        x_cpw_start + (5.0 * char_scale).max(1.2)
    } else {
        trace_x_right + (14.0 * char_scale).max(3.0)
    };

    let mut x_marks = vec![0.0];
    if is_diff {
        x_marks.push(trace_x_left);
        if undercut_per_side > 1e-5 {
            x_marks.push(trace_x_left + undercut_per_side);
            x_marks.push(trace_x_right - undercut_per_side);
        }
    } else if undercut_per_side > 1e-5 {
        x_marks.push((0.5 * w_top).max(1e-4));
    }
    x_marks.push(trace_x_right);
    if use_solder_mask && sm_c3 > 1e-5 {
        if is_diff && trace_x_left > sm_c3 + 1e-5 {
            x_marks.push(trace_x_left - sm_c3);
        }
        x_marks.push(trace_x_right + sm_c3);
    }
    if use_cpwg {
        x_marks.push(x_cpw_start);
    }
    x_marks.push(x_max);

    let fine_x = (w_bot / 16.0)
        .min(if is_diff { s / 8.0 } else { w_bot / 16.0 })
        .min(geom.h1_mm / 10.0)
        .max(w_bot / 28.0)
        .max(0.0025);
    let fine_y = (t / 4.0)
        .min(geom.h1_mm / 10.0)
        .min(if geom.has_upper_ref && geom.h2_mm > 1e-4 {
            geom.h2_mm / 10.0
        } else {
            1e9
        })
        .max(t / 7.0)
        .max(0.002);

    let xs = build_graded_axis(&x_marks, fine_x, 1.28, char_scale * 1.1);
    let ys = build_graded_axis(&y_marks, fine_y, 1.28, char_scale * 1.1);

    let nx = xs.len();
    let ny = ys.len();
    let cnx = nx - 1;
    let cny = ny - 1;

    // Assign dielectric constant to every cell center (xc, yc).
    let resin_fill_dk = if !upper_bounds.is_empty() {
        upper_bounds[0].2
    } else if !lower_bounds.is_empty() {
        lower_bounds.last().unwrap().2
    } else {
        4.2
    };

    let mut eps_real = vec![1.0; cnx * cny];
    let eps_vac = vec![1.0; cnx * cny];

    for j in 0..cny {
        let yc = 0.5 * (ys[j] + ys[j + 1]);
        for i in 0..cnx {
            let xc = 0.5 * (xs[i] + xs[i + 1]);
            let dk = if yc < y_trace_bot {
                // Inside lower dielectric stack
                lower_bounds
                    .iter()
                    .find(|&&(y0, y1, _)| yc >= y0 - 1e-9 && yc <= y1 + 1e-9)
                    .map(|&(_, _, d)| d)
                    .unwrap_or(resin_fill_dk)
            } else if geom.has_upper_ref || !geom.upper_slabs.is_empty() {
                // Stripline or embedded microstrip: resin fills trace height, then upper slabs, then air
                if yc <= y_trace_top {
                    resin_fill_dk
                } else {
                    upper_bounds
                        .iter()
                        .find(|&&(y0, y1, _)| yc >= y0 - 1e-9 && yc <= y1 + 1e-9)
                        .map(|&(_, _, d)| d)
                        .unwrap_or(1.0)
                }
            } else if use_solder_mask {
                // Polar Si9000 conformal solder mask C1/C2/C3 profile over surface microstrip
                let dist_to_trace_x = if is_diff {
                    if xc < trace_x_left {
                        trace_x_left - xc
                    } else if xc > trace_x_right {
                        xc - trace_x_right
                    } else {
                        0.0
                    }
                } else if xc > trace_x_right {
                    xc - trace_x_right
                } else {
                    0.0
                };

                // Local solder mask top surface height above y_trace_bot:
                // - Over trace: t + C2
                // - Within sidewall margin C3: linear ramp down to C1
                // - In tight differential gap (S < 2*C3): ink bridges slightly higher
                let mask_top = if dist_to_trace_x <= 1e-9 {
                    y_trace_top + sm_c2
                } else if dist_to_trace_x < sm_c3 {
                    let frac = dist_to_trace_x / sm_c3;
                    let shoulder_end = y_trace_bot + sm_c1;
                    let shoulder_start = y_trace_top + sm_c2;
                    shoulder_start + frac * (shoulder_end - shoulder_start)
                } else {
                    y_trace_bot + sm_c1
                };
                if yc <= mask_top {
                    geom.solder_mask_dk
                } else {
                    1.0
                }
            } else {
                // Uncoated microstrip: air above substrate
                1.0
            };
            eps_real[j * cnx + i] = dk;
        }
    }

    // Build Dirichlet boundary & conductor node mask (0=free, 1=ground, 2=trace)
    let mut fixed = vec![0u8; nx * ny];
    // Bottom reference plane (j = 0)
    for i in 0..nx {
        fixed[i] = 1;
    }
    // Top boundary (j = ny - 1): upper reference plane for stripline, or far-field ground box
    for i in 0..nx {
        fixed[(ny - 1) * nx + i] = 1;
    }
    // Right far-field wall (i = nx - 1)
    for j in 0..ny {
        fixed[j * nx + (nx - 1)] = 1;
    }

    // Mark trace conductor nodes (trapezoidal cross section) and optional coplanar ground
    let eps_tol = 1e-7;
    for j in 1..(ny - 1) {
        let y = ys[j];
        if y < y_trace_bot - eps_tol || y > y_trace_top + eps_tol {
            continue;
        }
        let frac = ((y - y_trace_bot) / t).clamp(0.0, 1.0);
        let half_w_at_y = 0.5 * (w_bot + frac * (w_top - w_bot));
        for i in 0..(nx - 1) {
            let x = xs[i];
            let on_trace = if is_diff {
                (x - trace_x_center).abs() <= half_w_at_y + eps_tol
            } else {
                x <= half_w_at_y + eps_tol
            };
            if on_trace {
                fixed[j * nx + i] = 2;
            } else if use_cpwg && x >= x_cpw_start - eps_tol {
                fixed[j * nx + i] = 1;
            }
        }
    }

    if !is_diff {
        // Single-ended: symmetry Neumann at x = 0; double the half-domain flux integral.
        let (i_real_half, phi_real, conv1) =
            solve_laplace_2d(&xs, &ys, &eps_real, &fixed, LeftBoundary::Neumann, None);
        let (i_vac_half, _, conv2) = solve_laplace_2d(
            &xs,
            &ys,
            &eps_vac,
            &fixed,
            LeftBoundary::Neumann,
            Some(&phi_real),
        );

        let c_real = (2.0 * i_real_half * EPS0).max(1e-18);
        let c_vac = (2.0 * i_vac_half * EPS0).max(1e-18);
        let er_eff = (c_real / c_vac).max(1.0);
        let z0 = 1.0 / (C0 * (c_real * c_vac).sqrt());
        let l_h_per_m = 1.0 / (C0 * C0 * c_vac);
        let delay_s_per_m = er_eff.sqrt() / C0;

        EmSolveMetrics {
            z0_ohm: z0,
            zdiff_ohm: 2.0 * z0,
            zodd_ohm: z0,
            zeven_ohm: z0,
            zcomm_ohm: 0.5 * z0,
            coupling_pct: 0.0,
            er_eff,
            er_eff_odd: er_eff,
            delay_ps_per_mm: delay_s_per_m * 1e9,
            delay_ps_per_in: delay_s_per_m * 0.0254 * 1e12,
            l_nh_per_in: l_h_per_m * 0.0254 * 1e9,
            c_pf_per_in: c_real * 0.0254 * 1e12,
            converged: conv1 && conv2,
        }
    } else {
        // Differential pair: solve Odd mode (x=0 Dirichlet 0) AND Even mode (x=0 Neumann).
        let mut fixed_odd = fixed.clone();
        for j in 0..ny {
            fixed_odd[j * nx] = 1;
        }

        let (i_odd_real, phi_odd, conv_or) = solve_laplace_2d(
            &xs,
            &ys,
            &eps_real,
            &fixed_odd,
            LeftBoundary::DirichletZero,
            None,
        );
        let (i_odd_vac, _, conv_ov) = solve_laplace_2d(
            &xs,
            &ys,
            &eps_vac,
            &fixed_odd,
            LeftBoundary::DirichletZero,
            Some(&phi_odd),
        );

        let (i_even_real, phi_even, conv_er) =
            solve_laplace_2d(&xs, &ys, &eps_real, &fixed, LeftBoundary::Neumann, Some(&phi_odd));
        let (i_even_vac, _, conv_ev) =
            solve_laplace_2d(&xs, &ys, &eps_vac, &fixed, LeftBoundary::Neumann, Some(&phi_even));

        let c_odd_real = (i_odd_real * EPS0).max(1e-18);
        let c_odd_vac = (i_odd_vac * EPS0).max(1e-18);
        let c_even_real = (i_even_real * EPS0).max(1e-18);
        let c_even_vac = (i_even_vac * EPS0).max(1e-18);

        let er_odd = (c_odd_real / c_odd_vac).max(1.0);
        let er_even = (c_even_real / c_even_vac).max(1.0);
        let z_odd = 1.0 / (C0 * (c_odd_real * c_odd_vac).sqrt());
        let z_even = 1.0 / (C0 * (c_even_real * c_even_vac).sqrt());
        let z_diff = 2.0 * z_odd;
        let z_comm = 0.5 * z_even;
        let z0_est = (z_odd * z_even).sqrt();
        let coupling = ((z_even - z_odd) / (z_even + z_odd).max(1e-9)).clamp(0.0, 1.0) * 100.0;

        let l_odd = 1.0 / (C0 * C0 * c_odd_vac);
        let delay_odd = er_odd.sqrt() / C0;

        EmSolveMetrics {
            z0_ohm: z0_est,
            zdiff_ohm: z_diff,
            zodd_ohm: z_odd,
            zeven_ohm: z_even,
            zcomm_ohm: z_comm,
            coupling_pct: coupling,
            er_eff: 0.5 * (er_odd + er_even),
            er_eff_odd: er_odd,
            delay_ps_per_mm: delay_odd * 1e9,
            delay_ps_per_in: delay_odd * 0.0254 * 1e12,
            l_nh_per_in: l_odd * 0.0254 * 1e9,
            c_pf_per_in: c_odd_real * 0.0254 * 1e12,
            converged: conv_or && conv_ov && conv_er && conv_ev,
        }
    }
}

/// Fast analytical initial guess for trace width `W` (mm) to seed the 2D field solver.
fn analytical_width_seed_mm(geom: &LayerGeometry, target_z0_single: f64) -> f64 {
    let er = geom.nominal_dk.max(1.0);
    let h = geom.h1_mm.max(0.02);
    let t = geom.trace_thickness_mm.max(0.005);

    let est = if geom.has_upper_ref {
        // Stripline approximate seed: Z0 ≈ (60 / sqrt(er)) * ln(4*b / (0.67*pi*(0.8*W + T)))
        let b = (geom.h1_mm + geom.h2_mm + t).max(2.0 * h);
        let arg = (target_z0_single * er.sqrt() / 60.0).clamp(0.2, 5.0);
        let denom = 0.67 * PI * arg.exp();
        let w = ((4.0 * b / denom) - t) / 0.8;
        w
    } else {
        // Microstrip Wheeler/IPC seed
        let er_eff = 0.5 * (er + 1.0) + 0.5 * (er - 1.0) * 0.5;
        let a = (target_z0_single / 60.0) * er_eff.sqrt();
        let w_over_h = if a < 1.52 {
            // wide trace
            let b_val = 377.0 * PI / (2.0 * target_z0_single * er.sqrt());
            (2.0 / PI) * (b_val - 1.0 - (2.0 * b_val - 1.0).max(1.0).ln())
        } else {
            8.0 * a.exp() / ((2.0 * a).exp() - 2.0).max(0.1)
        };
        w_over_h * h
    };

    est.clamp(0.03, 5.0)
}

/// Rounds a value in mm to the configured fab grid (either in mil or mm).
pub fn snap_to_grid_mm(val_mm: f64, grid_step_mil: f64, unit_is_mm: bool) -> f64 {
    if grid_step_mil <= 1e-9 {
        return val_mm;
    }
    if unit_is_mm {
        let step_mm = (grid_step_mil * MM_PER_MIL).max(0.001);
        (val_mm / step_mm).round() * step_mm
    } else {
        let val_mil = val_mm * MIL_PER_MM;
        let snapped_mil = (val_mil / grid_step_mil).round() * grid_step_mil;
        snapped_mil * MM_PER_MIL
    }
}

/// Automatically solves the trace width `W` (and spacing `S` if auto-coupled) for a target impedance rule
/// on a specific signal layer, respecting fab minimum trace width / spacing & grid snapping.
pub fn synthesize_rule_for_layer(
    geom: &LayerGeometry,
    rule: &ImpedanceRuleConfig,
    options: &SolverOptions,
    manual_w_mm: Option<f64>,
    manual_s_mm: Option<f64>,
) -> ImpedanceSolvedCell {
    let min_w = options.min_trace_width_mm.max(0.025);
    let min_s = options.min_trace_space_mm.max(0.025);
    let max_w = (geom.h1_mm * 12.0).max(3.5).min(6.0);
    let is_diff = rule.mode == ImpedanceTargetMode::Differential;

    let eff_topology = rule.topology_override.unwrap_or(geom.detected_topology);
    let cpw_gap = if matches!(
        eff_topology,
        ImpedanceTopology::CoplanarMicrostrip | ImpedanceTopology::CoplanarStripline
    ) {
        Some(rule.coplanar_gap_mm.unwrap_or(0.20).max(min_s))
    } else {
        rule.coplanar_gap_mm.filter(|&g| g > 1e-4)
    };

    // Determine differential spacing S: manual override > rule preferred spacing > ratio/default
    let mut solved_s = if is_diff {
        manual_s_mm
            .or(rule.preferred_spacing_mm)
            .unwrap_or_else(|| (min_s * 1.5).max(0.127))
            .max(min_s)
    } else {
        0.0
    };

    let target_z = rule.target_ohm.clamp(10.0, 250.0);

    // If user manually locked/overrode width, just run forward solver directly!
    if let Some(w_override) = manual_w_mm {
        let w = w_override.max(0.01);
        let m = solve_forward_2d(geom, rule.mode, w, solved_s, cpw_gap, Some(eff_topology));
        let achieved = if is_diff { m.zdiff_ohm } else { m.z0_ohm };
        let err_pct = ((achieved - target_z) / target_z) * 100.0;
        let warning = build_cell_warning(w, solved_s, is_diff, min_w, min_s, err_pct, options.tolerance_pct);
        return build_solved_cell(
            geom,
            rule,
            eff_topology,
            w,
            solved_s,
            cpw_gap,
            achieved,
            err_pct,
            m,
            true,
            warning,
        );
    }

    // Helper: evaluate target impedance minus goal at width `w` (monotonically decreasing with `w`)
    let eval_f = |w: f64, s: f64| -> (f64, EmSolveMetrics) {
        let m = solve_forward_2d(geom, rule.mode, w, s, cpw_gap, Some(eff_topology));
        let z = if is_diff { m.zdiff_ohm } else { m.z0_ohm };
        (z - target_z, m)
    };

    // Initial seed
    let single_equiv = if is_diff { target_z * 0.55 } else { target_z };
    let w_seed = analytical_width_seed_mm(geom, single_equiv).clamp(min_w, max_w);

    // If diff rule uses spacing-to-width ratio (when preferred_spacing_mm is None and spacing_ratio > 0)
    let use_ratio = is_diff
        && rule.preferred_spacing_mm.is_none()
        && rule.spacing_ratio.unwrap_or(0.0) > 0.1;
    let ratio = rule.spacing_ratio.unwrap_or(1.5).clamp(0.5, 5.0);

    let s_for_w = |w: f64| -> f64 {
        if !is_diff {
            0.0
        } else if use_ratio {
            (w * ratio).max(min_s)
        } else {
            solved_s
        }
    };

    // Bracket root [w_lo, w_hi] where f(w_lo) >= 0 >= f(w_hi) (since Z decreases as W increases)
    let (mut f_lo, mut m_lo) = eval_f(min_w, s_for_w(min_w));
    if f_lo <= 0.0 {
        // Even at minimum fab trace width, impedance is already <= target!
        // For differential pairs without manual spacing, try increasing S to raise Zdiff toward target!
        let mut best_w = min_w;
        let mut best_s = s_for_w(min_w);
        let mut best_m = m_lo;
        if is_diff && manual_s_mm.is_none() {
            // Try widening gap S up to 4 * h1 (capped at 0.65 mm) to reach target Zdiff at min_w
            let s_hi_limit = (geom.h1_mm * 4.5).max(0.40).min(0.75);
            if best_s < s_hi_limit {
                let (f_s_hi, m_s_hi) = eval_f(min_w, s_hi_limit);
                if f_s_hi >= 0.0 {
                    // Root exists in [best_s, s_hi_limit]!
                    let mut sa = best_s;
                    let mut sb = s_hi_limit;
                    for _ in 0..9 {
                        let sm = 0.5 * (sa + sb);
                        let (fm, mm) = eval_f(min_w, sm);
                        best_s = sm;
                        best_m = mm;
                        if fm.abs() < 0.15 {
                            break;
                        }
                        if fm < 0.0 {
                            sa = sm;
                        } else {
                            sb = sm;
                        }
                    }
                } else {
                    // Still below target even at wide gap; use s_hi_limit if closer
                    best_s = s_hi_limit;
                    best_m = m_s_hi;
                }
            }
        }
        best_w = snap_to_grid_mm(best_w, options.grid_step_mil, false).max(min_w);
        if is_diff {
            best_s = snap_to_grid_mm(best_s, options.grid_step_mil, false).max(min_s);
        }
        let m_final = solve_forward_2d(geom, rule.mode, best_w, best_s, cpw_gap, Some(eff_topology));
        let achieved = if is_diff { m_final.zdiff_ohm } else { m_final.z0_ohm };
        let err_pct = ((achieved - target_z) / target_z) * 100.0;
        let warning = build_cell_warning(
            best_w,
            best_s,
            is_diff,
            min_w,
            min_s,
            err_pct,
            options.tolerance_pct,
        );
        let _ = best_m;
        return build_solved_cell(
            geom,
            rule,
            eff_topology,
            best_w,
            best_s,
            cpw_gap,
            achieved,
            err_pct,
            m_final,
            false,
            warning,
        );
    }

    // Search upper bracket starting near w_seed
    let mut w_lo = min_w;
    let mut w_hi = (w_seed * 1.45).clamp(min_w * 1.25, max_w);
    let (mut f_hi, mut m_hi) = eval_f(w_hi, s_for_w(w_hi));
    while f_hi > 0.0 && w_hi < max_w {
        w_lo = w_hi;
        f_lo = f_hi;
        m_lo = m_hi;
        w_hi = (w_hi * 1.8).min(max_w);
        let res = eval_f(w_hi, s_for_w(w_hi));
        f_hi = res.0;
        m_hi = res.1;
    }

    if f_hi > 0.0 {
        // Still above target at max_w
        let w_snapped = snap_to_grid_mm(w_hi, options.grid_step_mil, false);
        let s_snapped = if is_diff {
            snap_to_grid_mm(s_for_w(w_snapped), options.grid_step_mil, false).max(min_s)
        } else {
            0.0
        };
        let m_final =
            solve_forward_2d(geom, rule.mode, w_snapped, s_snapped, cpw_gap, Some(eff_topology));
        let achieved = if is_diff { m_final.zdiff_ohm } else { m_final.z0_ohm };
        let err_pct = ((achieved - target_z) / target_z) * 100.0;
        let warning = build_cell_warning(
            w_snapped,
            s_snapped,
            is_diff,
            min_w,
            min_s,
            err_pct,
            options.tolerance_pct,
        );
        let _ = m_lo;
        return build_solved_cell(
            geom,
            rule,
            eff_topology,
            w_snapped,
            s_snapped,
            cpw_gap,
            achieved,
            err_pct,
            m_final,
            false,
            warning,
        );
    }

    // Refine root in [w_lo, w_hi] using Illinois/Regula-Falsi + Bisection hybrid
    let mut best_w = w_seed.clamp(w_lo, w_hi);
    for iter in 0..10 {
        // Secant / Illinois interpolation inside bracket, fallback to midpoint if skewed
        let interp = if (f_lo - f_hi).abs() > 1e-9 && iter % 3 != 2 {
            let candidate = w_lo + (w_hi - w_lo) * (f_lo / (f_lo - f_hi));
            // Keep comfortably inside bracket to guarantee convergence
            let margin = 0.1 * (w_hi - w_lo);
            candidate.clamp(w_lo + margin, w_hi - margin)
        } else {
            0.5 * (w_lo + w_hi)
        };

        let (fm, _) = eval_f(interp, s_for_w(interp));
        best_w = interp;
        if fm.abs() < 0.08 || (w_hi - w_lo) < 0.0008 {
            break;
        }
        if fm > 0.0 {
            w_lo = interp;
            f_lo = fm;
        } else {
            w_hi = interp;
            f_hi = fm;
        }
    }

    let w_snapped = snap_to_grid_mm(best_w, options.grid_step_mil, false).max(min_w);
    solved_s = if is_diff {
        snap_to_grid_mm(s_for_w(w_snapped), options.grid_step_mil, false).max(min_s)
    } else {
        0.0
    };

    // Final exact verification at snapped manufacturing width/spacing
    let m_final =
        solve_forward_2d(geom, rule.mode, w_snapped, solved_s, cpw_gap, Some(eff_topology));
    let achieved = if is_diff { m_final.zdiff_ohm } else { m_final.z0_ohm };
    let err_pct = ((achieved - target_z) / target_z) * 100.0;
    let warning = build_cell_warning(
        w_snapped,
        solved_s,
        is_diff,
        min_w,
        min_s,
        err_pct,
        options.tolerance_pct,
    );

    build_solved_cell(
        geom,
        rule,
        eff_topology,
        w_snapped,
        solved_s,
        cpw_gap,
        achieved,
        err_pct,
        m_final,
        false,
        warning,
    )
}

fn build_cell_warning(
    w_mm: f64,
    s_mm: f64,
    is_diff: bool,
    min_w_mm: f64,
    min_s_mm: f64,
    err_pct: f64,
    tol_pct: f64,
) -> Option<String> {
    if err_pct.abs() > tol_pct.max(1.0) {
        if (w_mm - min_w_mm).abs() <= 0.002 && err_pct < 0.0 {
            return Some(format!(
                "Clamped at min trace width ({:.2} mil); achieved impedance is {:.1}% below target. Consider increasing dielectric height or differential gap.",
                min_w_mm * MIL_PER_MM,
                err_pct.abs()
            ));
        }
        return Some(format!(
            "Impedance error ({:+.1}%) exceeds ±{:.0}% tolerance.",
            err_pct, tol_pct
        ));
    }
    if w_mm < min_w_mm - 1e-4 {
        return Some(format!(
            "Trace width ({:.2} mil) is below fab minimum ({:.2} mil).",
            w_mm * MIL_PER_MM,
            min_w_mm * MIL_PER_MM
        ));
    }
    if is_diff && s_mm < min_s_mm - 1e-4 {
        return Some(format!(
            "Differential gap ({:.2} mil) is below fab minimum ({:.2} mil).",
            s_mm * MIL_PER_MM,
            min_s_mm * MIL_PER_MM
        ));
    }
    None
}

#[allow(clippy::too_many_arguments)]
fn build_solved_cell(
    geom: &LayerGeometry,
    rule: &ImpedanceRuleConfig,
    topology: ImpedanceTopology,
    width_mm: f64,
    spacing_mm: f64,
    coplanar_gap_mm: Option<f64>,
    achieved_ohm: f64,
    error_pct: f64,
    m: EmSolveMetrics,
    is_manual_override: bool,
    warning: Option<String>,
) -> ImpedanceSolvedCell {
    ImpedanceSolvedCell {
        rule_id: rule.id.clone(),
        rule_name: rule.name.clone(),
        layer_name: geom.layer_name.clone(),
        mode: rule.mode,
        topology,
        ref_plane_1: geom.ref_plane_1.clone(),
        ref_plane_2: geom.ref_plane_2.clone(),
        target_ohm: rule.target_ohm,
        width_mm,
        width_mil: width_mm * MIL_PER_MM,
        spacing_mm,
        spacing_mil: spacing_mm * MIL_PER_MM,
        coplanar_gap_mm,
        achieved_ohm,
        error_pct,
        z0_ohm: m.z0_ohm,
        zodd_ohm: m.zodd_ohm,
        zeven_ohm: m.zeven_ohm,
        zcomm_ohm: m.zcomm_ohm,
        coupling_pct: m.coupling_pct,
        er_eff: if rule.mode == ImpedanceTargetMode::Differential {
            m.er_eff_odd
        } else {
            m.er_eff
        },
        delay_ps_per_mm: m.delay_ps_per_mm,
        delay_ps_per_in: m.delay_ps_per_in,
        l_nh_per_in: m.l_nh_per_in,
        c_pf_per_in: m.c_pf_per_in,
        is_manual_override,
        warning,
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::stackup::presets::get_builtin_presets;

    #[test]
    fn test_uncoated_microstrip_50ohm_reference() {
        // Classic Polar Si9000 / Hammerstad benchmark:
        // H = 4.0 mil (0.1016 mm), Er = 4.2, T = 1.4 mil (0.03556 mm, 1oz), W = 7.4 mil -> Z0 ≈ 50.0 ohm
        let geom = LayerGeometry {
            layer_index: 0,
            layer_name: "TOP".into(),
            is_outer_top: true,
            is_outer_bottom: false,
            trace_thickness_mm: 1.4 * MM_PER_MIL,
            lower_slabs: vec![DielectricSlab {
                thickness_mm: 4.0 * MM_PER_MIL,
                dk: 4.2,
                df: 0.02,
            }],
            upper_slabs: vec![],
            has_upper_ref: false,
            has_lower_ref: true,
            ref_plane_1: Some("GND".into()),
            ref_plane_2: None,
            solder_mask_c1_mm: 0.0,
            solder_mask_c2_mm: 0.0,
            solder_mask_c3_mm: 0.0,
            solder_mask_dk: 3.8,
            etch_angle_deg: 90.0,
            nominal_dk: 4.2,
            h1_mm: 4.0 * MM_PER_MIL,
            h2_mm: 0.0,
            detected_topology: ImpedanceTopology::Microstrip,
        };
        let m = solve_forward_2d(
            &geom,
            ImpedanceTargetMode::SingleEnded,
            7.4 * MM_PER_MIL,
            0.0,
            None,
            Some(ImpedanceTopology::Microstrip),
        );
        // Exact Hammerstad-Jensen (1980) benchmark for thick 1oz microstrip:
        // H = 4.0 mil, Er = 4.2, T = 1.4 mil (t/h = 0.35), W = 7.4 mil -> Z0 = 47.98 ohm
        assert!(
            (m.z0_ohm - 47.98).abs() < 1.0,
            "Expected ~47.98 ohm uncoated microstrip (Hammerstad-Jensen), got {:.2} ohm (er_eff={:.3})",
            m.z0_ohm,
            m.er_eff
        );
        assert!(m.converged);
    }

    #[test]
    fn test_coated_microstrip_rk3588s_real_board_benchmark() {
        // Real RK3588S board observed in live Allegro 17.2:
        // TOP: T = 0.94 mil, H1 = 2.93 mil, Er = 4.0, solder mask ~0.6 mil Er=3.8
        // Board CM values: 50OHM W=3.9mil, 85OHM W=3.2 S=5.1mil, 100OHM W=3.0 S=6.0mil
        let geom = LayerGeometry {
            layer_index: 1,
            layer_name: "TOP".into(),
            is_outer_top: true,
            is_outer_bottom: false,
            trace_thickness_mm: 0.94 * MM_PER_MIL,
            lower_slabs: vec![DielectricSlab {
                thickness_mm: 2.93 * MM_PER_MIL,
                dk: 4.0,
                df: 0.02,
            }],
            upper_slabs: vec![],
            has_upper_ref: false,
            has_lower_ref: true,
            ref_plane_1: Some("L2-GND1".into()),
            ref_plane_2: None,
            solder_mask_c1_mm: 0.7 * MM_PER_MIL,
            solder_mask_c2_mm: 0.5 * MM_PER_MIL,
            solder_mask_c3_mm: 0.5 * MM_PER_MIL,
            solder_mask_dk: 3.8,
            etch_angle_deg: 80.0,
            nominal_dk: 4.0,
            h1_mm: 2.93 * MM_PER_MIL,
            h2_mm: 0.0,
            detected_topology: ImpedanceTopology::CoatedMicrostrip,
        };
        let m50 = solve_forward_2d(
            &geom,
            ImpedanceTargetMode::SingleEnded,
            3.9 * MM_PER_MIL,
            0.0,
            None,
            None,
        );
        let m85 = solve_forward_2d(
            &geom,
            ImpedanceTargetMode::Differential,
            3.2 * MM_PER_MIL,
            5.1 * MM_PER_MIL,
            None,
            None,
        );
        let m100 = solve_forward_2d(
            &geom,
            ImpedanceTargetMode::Differential,
            3.0 * MM_PER_MIL,
            6.0 * MM_PER_MIL,
            None,
            None,
        );
        assert!(
            (m50.z0_ohm - 50.0).abs() < 6.0,
            "RK3588 TOP 50ohm check: got {:.2} ohm",
            m50.z0_ohm
        );
        assert!(
            m85.zdiff_ohm > 75.0 && m85.zdiff_ohm < 110.0,
            "RK3588 TOP diff 85 check: got {:.2} ohm",
            m85.zdiff_ohm
        );
        assert!(
            m100.zdiff_ohm > m85.zdiff_ohm,
            "100 ohm diff (W=3.0,S=6.0) must exceed 85 ohm diff (W=3.2,S=5.1): {:.2} vs {:.2}",
            m100.zdiff_ohm,
            m85.zdiff_ohm
        );
    }

    #[test]
    fn test_asymmetric_stripline_cohn_exact_benchmark() {
        // Exact analytical Cohn / Wadell asymmetric stripline verification:
        // H1 = 3.94 mil (Er=4.5), H2 = 3.06 mil (Er=4.0), T = 0.63 mil, W = 3.5 mil (rect)
        // Exact Cohn formula yields Z0 ≈ 43.2 ohm!
        // With narrower W = 2.6 mil -> Z0 ≈ 50.0 ohm; Diff W=2.6 S=6.0 -> Zdiff ≈ 90 ohm.
        let geom = LayerGeometry {
            layer_index: 5,
            layer_name: "L3-SIG1".into(),
            is_outer_top: false,
            is_outer_bottom: false,
            trace_thickness_mm: 0.63 * MM_PER_MIL,
            lower_slabs: vec![DielectricSlab {
                thickness_mm: 3.94 * MM_PER_MIL,
                dk: 4.5,
                df: 0.02,
            }],
            upper_slabs: vec![DielectricSlab {
                thickness_mm: 3.06 * MM_PER_MIL,
                dk: 4.0,
                df: 0.02,
            }],
            has_upper_ref: true,
            has_lower_ref: true,
            ref_plane_1: Some("L2-GND1".into()),
            ref_plane_2: Some("L4_GND2".into()),
            solder_mask_c1_mm: 0.0,
            solder_mask_c2_mm: 0.0,
            solder_mask_c3_mm: 0.0,
            solder_mask_dk: 3.8,
            etch_angle_deg: 90.0,
            nominal_dk: 4.26,
            h1_mm: 3.94 * MM_PER_MIL,
            h2_mm: 3.06 * MM_PER_MIL,
            detected_topology: ImpedanceTopology::AsymmetricStripline,
        };
        let m_cohn = solve_forward_2d(
            &geom,
            ImpedanceTargetMode::SingleEnded,
            3.5 * MM_PER_MIL,
            0.0,
            None,
            None,
        );
        // Exact Cohn theoretical benchmark = 43.2 ohm
        assert!(
            (m_cohn.z0_ohm - 43.2).abs() < 1.5,
            "Asymmetric stripline Cohn exact check (expected ~43.2 ohm): got {:.2} ohm",
            m_cohn.z0_ohm
        );
        let m_diff_tight = solve_forward_2d(
            &geom,
            ImpedanceTargetMode::Differential,
            3.0 * MM_PER_MIL,
            4.0 * MM_PER_MIL,
            None,
            None,
        );
        let m_diff_loose = solve_forward_2d(
            &geom,
            ImpedanceTargetMode::Differential,
            3.0 * MM_PER_MIL,
            10.0 * MM_PER_MIL,
            None,
            None,
        );
        assert!(
            m_diff_loose.zdiff_ohm > m_diff_tight.zdiff_ohm + 6.0,
            "Looser gap must increase Zdiff: tight={:.2}, loose={:.2}",
            m_diff_tight.zdiff_ohm,
            m_diff_loose.zdiff_ohm
        );
        assert!(
            m_diff_tight.coupling_pct > m_diff_loose.coupling_pct,
            "Tighter gap must increase coupling: tight={:.1}%, loose={:.1}%",
            m_diff_tight.coupling_pct,
            m_diff_loose.coupling_pct
        );
    }

    #[test]
    fn test_inverse_synthesis_jlc_4l_3313() {
        let presets = get_builtin_presets();
        let p = presets
            .iter()
            .find(|p| p.id == "jlc_4l_16_3313")
            .expect("JLC04161H-3313 preset exists");
        let opts = SolverOptions::default();
        let geom = extract_layer_geometry(&p.layers, 1, &opts).expect("TOP layer geometry");

        let rule_50 = ImpedanceRuleConfig {
            id: "se50".into(),
            name: "50OHM".into(),
            mode: ImpedanceTargetMode::SingleEnded,
            target_ohm: 50.0,
            preferred_spacing_mm: None,
            spacing_ratio: None,
            coplanar_gap_mm: None,
            topology_override: None,
            enabled: true,
            create_spacing_cset: false,
            spacing_multiplier: 3.0,
            description: String::new(),
        };
        let cell50 = synthesize_rule_for_layer(&geom, &rule_50, &opts, None, None);
        assert!(
            cell50.error_pct.abs() < 1.5,
            "JLC 4L-3313 TOP 50ohm synthesis error too high: W={:.2} mil, Z={:.2} ohm ({:+.2}%)",
            cell50.width_mil,
            cell50.achieved_ohm,
            cell50.error_pct
        );
        // JLCPCB official JLC04161H-3313 TOP 50ohm is ~6.3-6.8 mil (0.16-0.17 mm)!
        assert!(
            cell50.width_mil > 5.0 && cell50.width_mil < 8.5,
            "JLC 4L-3313 TOP 50ohm width expected ~6.3 mil, got {:.2} mil",
            cell50.width_mil
        );

        let rule_90 = ImpedanceRuleConfig {
            id: "diff90".into(),
            name: "90OHM".into(),
            mode: ImpedanceTargetMode::Differential,
            target_ohm: 90.0,
            preferred_spacing_mm: Some(5.0 * MM_PER_MIL),
            spacing_ratio: None,
            coplanar_gap_mm: None,
            topology_override: None,
            enabled: true,
            create_spacing_cset: false,
            spacing_multiplier: 3.0,
            description: String::new(),
        };
        let cell90 = synthesize_rule_for_layer(&geom, &rule_90, &opts, None, None);
        assert!(
            cell90.error_pct.abs() < 2.0,
            "JLC 4L-3313 TOP 90ohm diff synthesis: W={:.2}, S={:.2}, Z={:.2} ({:+.2}%)",
            cell90.width_mil,
            cell90.spacing_mil,
            cell90.achieved_ohm,
            cell90.error_pct
        );
    }
}
