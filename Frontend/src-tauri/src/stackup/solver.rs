//! High-precision 2D Boundary Element Method (BEM / Method of Moments) Electrostatic
//! Field Solver for PCB transmission lines (Quasi-TEM), using the same mathematical
//! formulation as Polar Si9000 (Wei-Harrington-Mautz-Sarkar equivalent-charge BEM).
//!
//! Key numerical features:
//! - Exact closed-form Green's functions for single ground plane (`y = 0`) and
//!   dual parallel ground planes (`y = 0`, `y = B`) — zero far-field truncation walls!
//! - Exact analytical line-panel integrals for direct and nearest image `ln(r)` / `atan`
//!   singularities + 4-point Gauss-Legendre quadrature on smooth remainders.
//! - Exact continuous polygonal geometry (zero staircase approximation on trapezoidal
//!   etched copper or conformal `C1/C2/C3` solder mask shoulders).
//! - Cosine-graded panel clustering near sharp conductor corners to resolve edge
//!   field singularities to `< 0.1%` precision in ~1-3 ms per solve.
//!
//! Supported geometries (both Single-Ended and Edge-Coupled Differential):
//! - Uncoated Microstrip (arbitrary multi-slab lower dielectrics)
//! - Solder-Mask Coated Microstrip (Polar Si9000 C1 / C2 / C3 conformal model)
//! - Symmetric & Asymmetric Multi-Dielectric Stripline (arbitrary H1/H2, Er1/Er2...)
//! - Embedded Microstrip (dielectric cover above trace without upper reference plane)
//! - Surface & Stripline Coplanar Waveguide with Ground (CPWG)
//! - Rectangular & Trapezoidal Etched Copper cross-sections

use std::f64::consts::PI;

use super::{
    ImpedanceRuleConfig, ImpedanceSolvedCell, ImpedanceTargetMode, ImpedanceTopology,
    LayerPhysicalClass, LayerTopologyOverride, SolverOptions, StackupLayer, StackupLayerRole,
};

const EPS0: f64 = 8.854_187_817e-12; // F/m
const C0: f64 = 2.997_924_58e8; // m/s
pub const MM_PER_MIL: f64 = 0.0254;
pub const MIL_PER_MM: f64 = 1.0 / MM_PER_MIL;

// 4-point Gauss-Legendre nodes & weights on [-1, 1]
const GL4_X: [f64; 4] = [
    -0.861_136_311_594_052_6,
    -0.339_981_043_584_856_3,
    0.339_981_043_584_856_3,
    0.861_136_311_594_052_6,
];
const GL4_W: [f64; 4] = [
    0.347_854_845_137_453_85,
    0.652_145_154_862_546_1,
    0.652_145_154_862_546_1,
    0.347_854_845_137_453_85,
];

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
    /// Optional dielectrics from the top of the trace up to the upper reference plane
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

impl LayerGeometry {
    /// Classifies this signal layer's physical position in the stackup.
    pub fn layer_class(&self) -> LayerPhysicalClass {
        if self.is_outer_top || self.is_outer_bottom {
            LayerPhysicalClass::Outer
        } else if self.has_upper_ref && self.has_lower_ref {
            LayerPhysicalClass::InnerStripline
        } else {
            LayerPhysicalClass::InnerEmbedded
        }
    }
}

/// Checks whether a Polar Si9000 transmission-line topology is physically realizable
/// on a given PCB signal layer class and target mode (Single-Ended vs Differential).
pub fn is_topology_compatible(
    class: LayerPhysicalClass,
    mode: ImpedanceTargetMode,
    topo: ImpedanceTopology,
) -> bool {
    let is_broadside = matches!(
        topo,
        ImpedanceTopology::BroadsideStripline | ImpedanceTopology::BroadsideMicrostrip
    );
    if is_broadside && mode != ImpedanceTargetMode::Differential {
        return false;
    }
    match class {
        LayerPhysicalClass::Outer => matches!(
            topo,
            ImpedanceTopology::Microstrip
                | ImpedanceTopology::CoatedMicrostrip
                | ImpedanceTopology::CoplanarMicrostrip
                | ImpedanceTopology::CoplanarWaveguide
                | ImpedanceTopology::BroadsideMicrostrip
        ),
        LayerPhysicalClass::InnerStripline => matches!(
            topo,
            ImpedanceTopology::Stripline
                | ImpedanceTopology::AsymmetricStripline
                | ImpedanceTopology::CoplanarStripline
                | ImpedanceTopology::EmbeddedMicrostrip
                | ImpedanceTopology::EmbeddedCoplanar
                | ImpedanceTopology::BroadsideStripline
        ),
        LayerPhysicalClass::InnerEmbedded => matches!(
            topo,
            ImpedanceTopology::EmbeddedMicrostrip
                | ImpedanceTopology::EmbeddedCoplanar
                | ImpedanceTopology::CoplanarWaveguide
                | ImpedanceTopology::BroadsideMicrostrip
        ),
    }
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
    // and trace sits above y = h1. For BOTTOM outer layer, mirror vertically.
    let (
        lower_slabs,
        upper_slabs,
        has_lower_ref,
        has_upper_ref,
        ref_plane_1,
        ref_plane_2,
        detected_topology,
    ) = if is_outer_top {
        let down_idx = ref_down.or_else(|| find_ref_down(false))?;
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
        match (ref_up, ref_down) {
            (Some(up_idx), Some(down_idx)) => {
                let slabs_down = collect_slabs_between(down_idx, signal_layer_idx);
                let slabs_up = collect_slabs_between(signal_layer_idx, up_idx);
                let h_down: f64 = slabs_down.iter().map(|s| s.thickness_mm).sum();
                let h_up: f64 = slabs_up.iter().map(|s| s.thickness_mm).sum();
                let sym = (h_down - h_up).abs() <= 0.05 * h_down.max(h_up).max(1e-6);
                let topo = if sym {
                    ImpedanceTopology::Stripline
                } else {
                    ImpedanceTopology::AsymmetricStripline
                };
                // Canonicalize so `lower_slabs` always faces the closer reference plane (`ref_plane_1`),
                // keeping vertical mirror invariance for stripline AND ensuring upper-plane void overrides
                // (`EmbeddedMicrostrip` / `EmbeddedCoplanar`) reference the primary closer plane.
                if h_up < h_down {
                    let lower_from_up: Vec<DielectricSlab> =
                        slabs_up.into_iter().rev().collect();
                    let upper_from_down: Vec<DielectricSlab> =
                        slabs_down.into_iter().rev().collect();
                    (
                        lower_from_up,
                        upper_from_down,
                        true,
                        true,
                        Some(layers[up_idx].name.clone()),
                        Some(layers[down_idx].name.clone()),
                        topo,
                    )
                } else {
                    (
                        slabs_down,
                        slabs_up,
                        true,
                        true,
                        Some(layers[down_idx].name.clone()),
                        Some(layers[up_idx].name.clone()),
                        topo,
                    )
                }
            }
            (Some(up_idx), None) => {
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

// =============================================================================
// 2D Boundary Element Method (BEM / Method of Moments) Core Engine
// =============================================================================

#[derive(Debug, Clone, Copy, PartialEq)]
enum GroundConfig {
    /// Free space with no ground planes (ungrounded Surface CPW).
    None,
    /// Single lower ground plane at `y = 0` (Microstrip / Coated / Embedded / CPWG / Broadside MS).
    SinglePlane,
    /// Dual parallel ground planes at `y = 0` and `y = B` (Stripline / Asym / CPWG SL / Broadside SL).
    DualPlanes(f64),
}

#[derive(Debug, Clone, Copy)]
enum PanelKind {
    Conductor {
        voltage: f64,
        eps_out: f64,
        /// `0` = coplanar ground, `1` = primary signal trace, `2` = upper broadside trace.
        group: u8,
    },
    /// Dielectric interface with unit normal pointing strictly from `eps1` into `eps2`.
    Dielectric { eps1: f64, eps2: f64 },
}

#[derive(Debug, Clone, Copy)]
struct BemPanel {
    x1: f64,
    y1: f64,
    x2: f64,
    y2: f64,
    mx: f64,
    my: f64,
    nx: f64,
    ny: f64,
    len: f64,
    kind: PanelKind,
}

impl BemPanel {
    fn new(
        x1: f64,
        y1: f64,
        x2: f64,
        y2: f64,
        nx_hint: f64,
        ny_hint: f64,
        kind: PanelKind,
    ) -> Self {
        let dx = x2 - x1;
        let dy = y2 - y1;
        let len = dx.hypot(dy).max(1e-12);
        let tx = dx / len;
        let ty = dy / len;
        let (mut nx, mut ny) = (-ty, tx);
        if nx * nx_hint + ny * ny_hint < 0.0 {
            nx = -nx;
            ny = -ny;
        }
        Self {
            x1,
            y1,
            x2,
            y2,
            mx: 0.5 * (x1 + x2),
            my: 0.5 * (y1 + y2),
            nx,
            ny,
            len,
            kind,
        }
    }
}

/// Subdivides straight segment `(x1, y1) -> (x2, y2)` into `n` panels with optional
/// cosine clustering near endpoints (accurately capturing corner charge singularities).
#[allow(clippy::too_many_arguments)]
fn push_graded_segment(
    out: &mut Vec<BemPanel>,
    x1: f64,
    y1: f64,
    x2: f64,
    y2: f64,
    n: usize,
    cluster_a: bool,
    cluster_b: bool,
    nx_hint: f64,
    ny_hint: f64,
    kind: PanelKind,
) {
    if n == 0 || (x2 - x1).hypot(y2 - y1) < 1e-8 {
        return;
    }
    let mut prev_t = 0.0;
    for k in 1..=n {
        let u = k as f64 / n as f64;
        let t = match (cluster_a, cluster_b) {
            (true, true) => 0.5 * (1.0 - (PI * u).cos()),
            (true, false) => 1.0 - (0.5 * PI * (1.0 - u)).sin(),
            (false, true) => (0.5 * PI * u).sin(),
            (false, false) => u,
        };
        let ax = x1 + (x2 - x1) * prev_t;
        let ay = y1 + (y2 - y1) * prev_t;
        let bx = x1 + (x2 - x1) * t;
        let by = y1 + (y2 - y1) * t;
        if (bx - ax).hypot(by - ay) > 1e-9 {
            out.push(BemPanel::new(ax, ay, bx, by, nx_hint, ny_hint, kind));
        }
        prev_t = t;
    }
}

/// Exact analytical integral of the 2D free-space Laplace kernel `G_free(r, r') = -1/(2pi) ln|r - r'|`
/// and its normal electric field `(-grad_r G_free) . n` over straight segment `(ax, ay) -> (bx, by)`.
#[inline]
fn exact_log_panel_pot_and_en(
    rx: f64,
    ry: f64,
    nx: f64,
    ny: f64,
    ax: f64,
    ay: f64,
    bx: f64,
    by: f64,
) -> (f64, f64) {
    let dx = bx - ax;
    let dy = by - ay;
    let l = dx.hypot(dy);
    if l < 1e-13 {
        return (0.0, 0.0);
    }
    let tx = dx / l;
    let ty = dy / l;
    let mx = -ty;
    let my = tx;

    let rxm = rx - 0.5 * (ax + bx);
    let rym = ry - 0.5 * (ay + by);
    let xi = rxm * tx + rym * ty;
    let eta = rxm * mx + rym * my;

    let half = 0.5 * l;
    let a = xi - half;
    let b = xi + half;
    let inv_2pi = 1.0 / (2.0 * PI);

    let (pot, e_t, e_m) = if eta.abs() < 1e-12 {
        let term = |u: f64| {
            if u.abs() < 1e-14 {
                0.0
            } else {
                u * (u.abs().ln() - 1.0)
            }
        };
        let p = -inv_2pi * (term(b) - term(a));
        // Cauchy principal value for E when observation lies collinear with source panel: E_m = 0
        let et = if a.abs() < 1e-14 || b.abs() < 1e-14 {
            0.0
        } else {
            (0.5 * inv_2pi) * ((b * b) / (a * a)).ln()
        };
        (p, et, 0.0)
    } else {
        let eta2 = eta * eta;
        let r2a = a * a + eta2;
        let r2b = b * b + eta2;
        // Exact integral_a^b eta / (u^2 + eta^2) du = atan(b / eta) - atan(a / eta)
        // NOTE: Must use 1-arg atan(u / eta), NOT atan2(u, eta), to avoid +/-2pi jump when eta < 0!
        let dtheta_signed = (b / eta).atan() - (a / eta).atan();
        let int_ln = 0.5 * (b * r2b.ln() - a * r2a.ln()) - (b - a) + eta * dtheta_signed;
        let p = -inv_2pi * int_ln;
        let et = (0.5 * inv_2pi) * (r2b / r2a).ln();
        let em = inv_2pi * dtheta_signed;
        (p, et, em)
    };

    let ex = e_t * tx + e_m * mx;
    let ey = e_t * ty + e_m * my;
    (pot, ex * nx + ey * ny)
}

/// Smooth remainder of the exact dual-ground-plane stripline Green's function:
///   `G_strip(x,y; x',y') = -1/(4pi) * ln[ (cosh(a*dx) - cos(a*(y-y'))) / (cosh(a*dx) - cos(a*(y+y'))) ]`
/// where `a = pi / B`, with the 3 nearest image terms (`(sx, sy)` [+1], `(sx, -sy)` [-1],
/// `(sx, 2B - sy)` [-1]) analytically subtracted so the remainder is C^infinity smooth across
/// the entire domain `y in [0, B]` even for extreme `W / H` ratios!
#[inline]
fn green_strip_smooth_remainder(
    rx: f64,
    ry: f64,
    sx: f64,
    sy: f64,
    b_height: f64,
) -> (f64, f64, f64) {
    let alpha = PI / b_height;
    let dx = rx - sx;
    let dy_m = ry - sy;
    let dy_p = ry + sy;
    let dy_top = ry - (2.0 * b_height - sy); // = dy_p - 2*B
    let u = alpha * dx;
    let abs_u = u.abs();
    let vm = alpha * dy_m;
    let vp = alpha * dy_p;

    let inv_4pi = 1.0 / (4.0 * PI);
    let inv_2pi = 1.0 / (2.0 * PI);

    // Evaluate ln(cosh(u) - cos(v)) - |u| + ln(2) and its exact (d/du, d/dv) derivatives
    let eval_strip_term = |v: f64| -> (f64, f64, f64) {
        if abs_u > 25.0 {
            let eu = (-abs_u).exp();
            let cv = v.cos();
            let sv = v.sin();
            let sgn = if u >= 0.0 { 1.0 } else { -1.0 };
            (-2.0 * eu * cv, sgn * (1.0 + 2.0 * eu * cv), 2.0 * eu * sv)
        } else {
            let su2 = (0.5 * abs_u).sinh();
            let sv2 = (0.5 * v).sin();
            let denom = (2.0 * (su2 * su2 + sv2 * sv2)).max(1e-30);
            let ln_val = denom.ln() - abs_u + std::f64::consts::LN_2;
            (ln_val, u.sinh() / denom, v.sin() / denom)
        }
    };

    let r2_m = dx * dx + dy_m * dy_m;
    let r2_p = dx * dx + dy_p * dy_p;
    let r2_top = dx * dx + dy_top * dy_top;

    // 1. Direct term: [-1/(4pi) ln(cosh(u) - cos(vm))] - [-1/(4pi) ln(r2_m)]
    //    (Using exact analytical limit when r2_m -> 0: cosh(u)-cos(vm) = 0.5*a^2*r2_m*(1 + O(r^2)))
    let (g_m_rem, ex_m_rem, ey_m_rem) = if r2_m < 1e-22 {
        // Limit of ln((cosh(u)-cos(vm))/r2_m) - |u| + ln(2) = ln(0.5 * alpha^2) + ln(2) = ln(alpha^2)
        // Wait: to keep the `-|u| + ln(2)` cancellation symmetric with the `vp` term, include `-|u| + ln(2)`:
        // When r2_m -> 0, abs_u -> 0, so ln(cosh(u)-cos(vm)) - abs_u + ln(2) - ln(r2_m) -> ln(alpha^2).
        (-inv_4pi * (alpha * alpha).ln(), 0.0, 0.0)
    } else {
        let (lm, dum, dvm) = eval_strip_term(vm);
        let g = -inv_4pi * (lm - r2_m.ln());
        let ex = inv_4pi * alpha * dum - inv_2pi * dx / r2_m;
        let ey = inv_4pi * alpha * dvm - inv_2pi * dy_m / r2_m;
        (g, ex, ey)
    };

    // 2. Ground images term: [+1/(4pi) ln(cosh(u) - cos(vp))] - [+1/(4pi) ln(r2_p)] - [+1/(4pi) ln(r2_top)]
    //    Notice at ry=sy=0 -> r2_p->0; at ry=sy=B -> r2_top->0. Since conductors always have
    //    0 < y < B, r2_p > 0 and r2_top > 0 strictly, so no singularity occurs!
    let (lp, dup, dvp) = eval_strip_term(vp);
    let g_p_rem = inv_4pi * (lp - r2_p.max(1e-28).ln() - r2_top.max(1e-28).ln());
    let ex_p_rem = -inv_4pi * alpha * dup
        + inv_2pi * dx / r2_p.max(1e-28)
        + inv_2pi * dx / r2_top.max(1e-28);
    let ey_p_rem = -inv_4pi * alpha * dvp
        + inv_2pi * dy_p / r2_p.max(1e-28)
        + inv_2pi * dy_top / r2_top.max(1e-28);

    // Wait: we subtracted an EXTRA `-1/(4pi) * (-ln(r2_top))` which is `+1/(4pi)*ln(r2_top)` -> wait!
    // Check sign carefully:
    // G_strip = -1/(4pi)*lm + 1/(4pi)*lp.
    // We handle analytically:
    //   G_anal = G_free(sx, sy) - G_free(sx, -sy) - G_free(sx, 2B - sy)
    //          = -1/(4pi)*ln(r2_m) + 1/(4pi)*ln(r2_p) + 1/(4pi)*ln(r2_top).
    // Therefore:
    //   G_rem = G_strip - G_anal
    //         = -1/(4pi)*(lm - ln(r2_m)) + 1/(4pi)*(lp - ln(r2_p) - ln(r2_top)).
    // Check derivative E = -grad_r(G_rem):
    //   -grad_r(-1/(4pi)*lm) = +1/(4pi)*grad(lm)
    //   -grad_r(+1/(4pi)*ln(r2_m)) = -1/(2pi)*r_m/r2_m   (matches ex_m_rem, ey_m_rem!)
    //   -grad_r(+1/(4pi)*lp) = -1/(4pi)*grad(lp)
    //   -grad_r(-1/(4pi)*ln(r2_p)) = +1/(2pi)*r_p/r2_p
    //   -grad_r(-1/(4pi)*ln(r2_top)) = +1/(2pi)*r_top/r2_top  (matches ex_p_rem, ey_p_rem!)
    // And note the `-|u| + ln(2)` constants in `lm` and `lp`:
    //   -1/(4pi)*(-|u|+ln2) + 1/(4pi)*(-|u|+ln2) = 0 -> cancels identically!
    (g_m_rem + g_p_rem, ex_m_rem + ex_p_rem, ey_m_rem + ey_p_rem)
}

/// Evaluates panel integral `(P_ij, K_ij)` between observation panel `obs` and source panel `src`
/// including ground plane(s) and `x = 0` symmetry (`sym = +1.0` Neumann, `-1.0` Dirichlet).
fn panel_interaction(obs: &BemPanel, src: &BemPanel, ground: GroundConfig, sym: f64) -> (f64, f64) {
    // Direct free-space source + x = 0 symmetry image
    let (p0, k0) = exact_log_panel_pot_and_en(
        obs.mx, obs.my, obs.nx, obs.ny, src.x1, src.y1, src.x2, src.y2,
    );
    let (ps, ks) = exact_log_panel_pot_and_en(
        obs.mx, obs.my, obs.nx, obs.ny, -src.x2, src.y2, -src.x1, src.y1,
    );

    if matches!(ground, GroundConfig::None) {
        return (p0 + sym * ps, k0 + sym * ks);
    }

    // Subtract lower ground plane image (y = 0)
    let (pi, ki) = exact_log_panel_pot_and_en(
        obs.mx, obs.my, obs.nx, obs.ny, src.x1, -src.y1, src.x2, -src.y2,
    );
    let (psi, ksi) = exact_log_panel_pot_and_en(
        obs.mx, obs.my, obs.nx, obs.ny, -src.x2, -src.y2, -src.x1, -src.y1,
    );

    let mut p = (p0 - pi) + sym * (ps - psi);
    let mut k = (k0 - ki) + sym * (ks - ksi);

    if let GroundConfig::DualPlanes(b_height) = ground {
        // Also include upper ground plane image (y = 2B - y') analytically for both direct & x=0 symmetry
        let two_b = 2.0 * b_height;
        let (pt, kt) = exact_log_panel_pot_and_en(
            obs.mx,
            obs.my,
            obs.nx,
            obs.ny,
            src.x1,
            two_b - src.y1,
            src.x2,
            two_b - src.y2,
        );
        let (pst, kst) = exact_log_panel_pot_and_en(
            obs.mx,
            obs.my,
            obs.nx,
            obs.ny,
            -src.x2,
            two_b - src.y2,
            -src.x1,
            two_b - src.y1,
        );
        p -= pt + sym * pst;
        k -= kt + sym * kst;

        // Integrate the ultra-smooth periodic remainder with 4-point Gauss-Legendre
        for q in 0..4 {
            let s = 0.5 * (GL4_X[q] + 1.0);
            let w = 0.5 * GL4_W[q] * src.len;
            let sx = src.x1 + (src.x2 - src.x1) * s;
            let sy = src.y1 + (src.y2 - src.y1) * s;

            let (gd, exd, eyd) = green_strip_smooth_remainder(obs.mx, obs.my, sx, sy, b_height);
            p += w * gd;
            k += w * (exd * obs.nx + eyd * obs.ny);

            let (gs, exs, eys) = green_strip_smooth_remainder(obs.mx, obs.my, -sx, sy, b_height);
            p += sym * w * gs;
            k += sym * w * (exs * obs.nx + eys * obs.ny);
        }
    }

    (p, k)
}

/// Dense multi-RHS linear system solver via Gaussian elimination with partial pivoting.
/// Factors `a` (`n x n`) in place and replaces every vector in `rhs_list` with its solution `x`.
fn solve_dense_linear_multi(mut a: Vec<f64>, rhs_list: &mut [Vec<f64>], n: usize) -> Option<()> {
    if n == 0 || rhs_list.is_empty() {
        return None;
    }
    for col in 0..n {
        let mut pivot_row = col;
        let mut max_val = a[col * n + col].abs();
        for row in (col + 1)..n {
            let v = a[row * n + col].abs();
            if v > max_val {
                max_val = v;
                pivot_row = row;
            }
        }
        if !max_val.is_finite() || max_val < 1e-18 {
            return None;
        }
        if pivot_row != col {
            for k in col..n {
                a.swap(col * n + k, pivot_row * n + k);
            }
            for b in rhs_list.iter_mut() {
                b.swap(col, pivot_row);
            }
        }
        let inv_piv = 1.0 / a[col * n + col];
        let c_off = col * n;
        for row in (col + 1)..n {
            let r_off = row * n;
            let factor = a[r_off + col] * inv_piv;
            if factor == 0.0 {
                continue;
            }
            for k in (col + 1)..n {
                a[r_off + k] -= factor * a[c_off + k];
            }
            for b in rhs_list.iter_mut() {
                b[row] -= factor * b[col];
            }
        }
    }

    for b in rhs_list.iter_mut() {
        let mut x = vec![0.0; n];
        for i in (0..n).rev() {
            let r_off = i * n;
            let mut sum = b[i];
            for j in (i + 1)..n {
                sum -= a[r_off + j] * x[j];
            }
            let val = sum / a[r_off + i];
            if !val.is_finite() {
                return None;
            }
            x[i] = val;
        }
        *b = x;
    }
    Some(())
}

/// Solves equivalent surface charge density and returns signal-trace half-domain capacitance (F/m).
/// For ungrounded `GroundConfig::None` with `sym > 0`, enforces exact global charge neutrality
/// (`sum sigma_j * len_j = 0`) via a floating potential gauge `phi_0` so the far-field `ln(r)`
/// term vanishes identically.
fn solve_bem_cap_half(panels: &[BemPanel], ground: GroundConfig, sym: f64) -> Option<f64> {
    let n = panels.len();
    let needs_gauge = matches!(ground, GroundConfig::None) && sym > 0.0;
    let dim = if needs_gauge { n + 1 } else { n };
    let mut a = vec![0.0; dim * dim];
    let mut b = vec![0.0; dim];

    for i in 0..n {
        let obs = &panels[i];
        let row_off = i * dim;
        match obs.kind {
            PanelKind::Conductor { voltage, .. } => {
                b[i] = voltage;
                for j in 0..n {
                    let (pij, _) = panel_interaction(obs, &panels[j], ground, sym);
                    a[row_off + j] = pij;
                }
                if needs_gauge {
                    a[row_off + n] = 1.0;
                }
            }
            PanelKind::Dielectric { eps1, eps2 } => {
                b[i] = 0.0;
                let avg_eps = 0.5 * (eps1 + eps2);
                let diff_eps = eps2 - eps1;
                for j in 0..n {
                    let (_, kij) = panel_interaction(obs, &panels[j], ground, sym);
                    a[row_off + j] = diff_eps * kij + if i == j { avg_eps } else { 0.0 };
                }
            }
        }
    }

    if needs_gauge {
        let total_len: f64 = panels.iter().map(|p| p.len).sum::<f64>().max(1e-9);
        let scale = (n as f64) / total_len;
        let last_off = n * dim;
        for j in 0..n {
            a[last_off + j] = panels[j].len * scale;
        }
        a[last_off + n] = 0.0;
        b[n] = 0.0;
    }

    let mut rhs = [b];
    solve_dense_linear_multi(a, &mut rhs, dim)?;
    let sigma = &rhs[0];

    let mut q_free_norm = 0.0;
    for (i, p) in panels.iter().enumerate() {
        if let PanelKind::Conductor {
            eps_out,
            group: 1,
            ..
        } = p.kind
        {
            q_free_norm += eps_out * sigma[i] * p.len;
        }
    }
    if q_free_norm > 0.0 && q_free_norm.is_finite() {
        Some(q_free_norm * EPS0)
    } else {
        None
    }
}

/// Solves exact 2x2 Maxwell capacitance matrix `[[C11, C12], [C21, C22]]` for vertically stacked
/// broadside-coupled differential pairs (group 1 = lower trace, group 2 = upper trace) in a single
/// matrix factorization, returning `(C_diff, C_comm)` (F/m, full-domain including `x = 0` symmetry).
fn solve_bem_broadside_2x2(panels: &[BemPanel], ground: GroundConfig) -> Option<(f64, f64)> {
    let n = panels.len();
    let mut a = vec![0.0; n * n];
    let mut b1 = vec![0.0; n];
    let mut b2 = vec![0.0; n];

    for i in 0..n {
        let obs = &panels[i];
        let row_off = i * n;
        match obs.kind {
            PanelKind::Conductor { group, .. } => {
                b1[i] = if group == 1 { 1.0 } else { 0.0 };
                b2[i] = if group == 2 { 1.0 } else { 0.0 };
                for j in 0..n {
                    let (pij, _) = panel_interaction(obs, &panels[j], ground, 1.0);
                    a[row_off + j] = pij;
                }
            }
            PanelKind::Dielectric { eps1, eps2 } => {
                let avg_eps = 0.5 * (eps1 + eps2);
                let diff_eps = eps2 - eps1;
                for j in 0..n {
                    let (_, kij) = panel_interaction(obs, &panels[j], ground, 1.0);
                    a[row_off + j] = diff_eps * kij + if i == j { avg_eps } else { 0.0 };
                }
            }
        }
    }

    let mut rhs = [b1, b2];
    solve_dense_linear_multi(a, &mut rhs, n)?;

    let integrate_group = |sigma: &[f64], target_group: u8| -> f64 {
        let mut q = 0.0;
        for (i, p) in panels.iter().enumerate() {
            if let PanelKind::Conductor { eps_out, group, .. } = p.kind {
                if group == target_group {
                    q += eps_out * sigma[i] * p.len;
                }
            }
        }
        2.0 * q * EPS0 // Full domain (symmetric across x = 0)
    };

    let c11 = integrate_group(&rhs[0], 1);
    let c21 = integrate_group(&rhs[0], 2);
    let c12 = integrate_group(&rhs[1], 1);
    let c22 = integrate_group(&rhs[1], 2);
    let cm = 0.5 * (c12 + c21);

    let c_comm = c11 + c22 + 2.0 * cm;
    let det = c11 * c22 - cm * cm;
    if c11 <= 0.0 || c22 <= 0.0 || c_comm <= 0.0 || det <= 0.0 {
        return None;
    }
    let c_diff = det / c_comm;
    if c_diff > 0.0 && c_diff.is_finite() && c_comm.is_finite() {
        Some((c_diff, c_comm))
    } else {
        None
    }
}

/// Helper: adds a horizontal dielectric interface along `y = y_level` over `[0, far_x]`,
/// graded finely near trace/CPWG horizontal landmarks.
#[allow(clippy::too_many_arguments)]
fn push_horizontal_interface_full(
    out: &mut Vec<BemPanel>,
    y_level: f64,
    x_break: f64,
    char_scale: f64,
    far_x: f64,
    eps_below: f64,
    eps_above: f64,
) {
    if (eps_below - eps_above).abs() <= 1e-4 {
        return;
    }
    let kind = PanelKind::Dielectric {
        eps1: eps_below,
        eps2: eps_above,
    };
    let mid_x = (x_break + 1.8 * char_scale).min(far_x);
    if x_break > 1e-6 {
        push_graded_segment(out, 0.0, y_level, x_break, y_level, 8, false, true, 0.0, 1.0, kind);
    }
    if mid_x > x_break + 1e-6 {
        push_graded_segment(
            out, x_break, y_level, mid_x, y_level, 12, true, false, 0.0, 1.0, kind,
        );
    }
    if far_x > mid_x + 1e-6 {
        push_graded_segment(
            out, mid_x, y_level, far_x, y_level, 12, true, false, 0.0, 1.0, kind,
        );
    }
}

/// Builds exact continuous boundary panels for both real multi-dielectric geometry (`panels_real`)
/// and vacuum reference geometry (`panels_vac`, conductors only) for all planar Polar Si9000 models
/// (Microstrip, Coated, Embedded, CPW without ground, CPWG, Embedded CPWG, Stripline, Asym Stripline, CPWG Stripline).
#[allow(clippy::too_many_arguments)]
fn build_bem_panels(
    geom: &LayerGeometry,
    topo: ImpedanceTopology,
    is_diff: bool,
    w_bot: f64,
    w_top: f64,
    s: f64,
    use_cpwg: bool,
    cpw_gap: f64,
    use_solder_mask: bool,
) -> (Vec<BemPanel>, Vec<BemPanel>, GroundConfig) {
    let lower_last_dk = geom.lower_slabs.last().map(|sl| sl.dk).unwrap_or(4.2);
    let lower_first_dk = geom.lower_slabs.first().map(|sl| sl.dk).unwrap_or(lower_last_dk);

    let is_stripline_topo = matches!(
        topo,
        ImpedanceTopology::Stripline
            | ImpedanceTopology::AsymmetricStripline
            | ImpedanceTopology::CoplanarStripline
    );
    let is_embedded_topo = matches!(
        topo,
        ImpedanceTopology::EmbeddedMicrostrip | ImpedanceTopology::EmbeddedCoplanar
    );
    let is_ungrounded_cpw = topo == ImpedanceTopology::CoplanarWaveguide;

    // Synthesize effective upper slabs when user explicitly picks Stripline/Embedded on an outer layer
    let eff_upper_slabs: Vec<DielectricSlab> = if is_stripline_topo {
        if !geom.upper_slabs.is_empty() {
            geom.upper_slabs.clone()
        } else {
            let h2_fallback = if topo == ImpedanceTopology::AsymmetricStripline {
                (geom.h1_mm * 1.6).max(0.02)
            } else {
                geom.h1_mm.max(0.01)
            };
            vec![DielectricSlab {
                thickness_mm: h2_fallback,
                dk: lower_last_dk,
                df: 0.02,
            }]
        }
    } else if is_embedded_topo {
        if !geom.upper_slabs.is_empty() {
            geom.upper_slabs.clone()
        } else {
            vec![DielectricSlab {
                thickness_mm: geom.h1_mm.min(0.10).max(0.03),
                dk: lower_last_dk,
                df: 0.02,
            }]
        }
    } else {
        Vec::new()
    };

    let upper_side_dk = if is_stripline_topo || is_embedded_topo {
        eff_upper_slabs
            .first()
            .map(|sl| sl.dk)
            .unwrap_or(lower_last_dk)
    } else if use_solder_mask {
        geom.solder_mask_dk
    } else {
        1.0
    };

    let is_zero_thick =
        geom.trace_thickness_mm < 1e-6 && (lower_last_dk - upper_side_dk).abs() < 1e-4;
    let t = if is_zero_thick {
        0.0
    } else {
        geom.trace_thickness_mm.max(0.0002)
    };
    let h1 = geom.h1_mm.max(0.01);
    let y_bot = h1;
    let y_top = y_bot + t;
    let h2_eff: f64 = eff_upper_slabs.iter().map(|sl| sl.thickness_mm).sum();

    let ground = if is_ungrounded_cpw {
        GroundConfig::None
    } else if is_stripline_topo {
        GroundConfig::DualPlanes(y_top + h2_eff.max(0.01))
    } else {
        GroundConfig::SinglePlane
    };

    let (xl_b, xr_b, xl_t, xr_t) = if is_diff {
        let d = 0.5 * (w_bot - w_top);
        (0.5 * s, 0.5 * s + w_bot, 0.5 * s + d, 0.5 * s + w_bot - d)
    } else {
        (0.0, 0.5 * w_bot, 0.0, 0.5 * w_top)
    };

    let char_scale = h1
        .max(w_bot)
        .max(if is_stripline_topo { h2_eff } else { 0.0 })
        .max(if is_ungrounded_cpw { cpw_gap * 2.5 } else { 0.0 });
    let x_cpw_start = xr_b + cpw_gap;
    let x_cpw_end = if is_ungrounded_cpw {
        x_cpw_start + (8.0 * w_bot.max(cpw_gap)).max(3.5 * char_scale).max(2.5)
    } else {
        x_cpw_start + (6.0 * char_scale).max(1.5)
    };
    let far_x = if use_cpwg {
        x_cpw_end + (6.0 * char_scale).max(1.5)
    } else if let GroundConfig::DualPlanes(b_h) = ground {
        xr_b + (7.0 * b_h).max(2.0)
    } else {
        xr_b + (12.0 * char_scale).max(2.5)
    };

    // Adaptive panel density on conductor faces so even wide traces (W >> H) stay accurate to < 0.1%
    let h_min = if is_stripline_topo {
        h1.min(h2_eff.max(0.01))
    } else if is_ungrounded_cpw {
        cpw_gap.max(0.025)
    } else {
        h1
    };
    let trace_span = xr_b - xl_b;
    let n_horiz = ((trace_span / (0.35 * h_min)).ceil() as usize).clamp(12, 24);
    let n_side = ((t / (0.25 * h_min)).ceil() as usize).clamp(5, 10);

    let mut panels_real = Vec::with_capacity(160);
    let mut panels_vac = Vec::with_capacity(80);

    // 1. Signal trace conductor polygon (trapezoidal, rectangular, or zero-thickness strip limit)
    let add_signal_trace = |out: &mut Vec<BemPanel>, eps_bot: f64, eps_side_top: f64| {
        if is_zero_thick {
            let cs = PanelKind::Conductor {
                voltage: 1.0,
                eps_out: eps_bot,
                group: 1,
            };
            push_graded_segment(
                out, xl_b, y_bot, xr_b, y_bot, n_horiz.max(16), is_diff, true, 0.0, 1.0, cs,
            );
            return;
        }
        let cb = PanelKind::Conductor {
            voltage: 1.0,
            eps_out: eps_bot,
            group: 1,
        };
        let ct = PanelKind::Conductor {
            voltage: 1.0,
            eps_out: eps_side_top,
            group: 1,
        };
        // Bottom face (normal -y)
        push_graded_segment(out, xl_b, y_bot, xr_b, y_bot, n_horiz, is_diff, true, 0.0, -1.0, cb);
        // Right sidewall (normal outward right/+y for undercut trapezoid)
        push_graded_segment(out, xr_b, y_bot, xr_t, y_top, n_side, true, true, 1.0, 0.0, ct);
        // Top face (normal +y)
        push_graded_segment(out, xr_t, y_top, xl_t, y_top, n_horiz, true, is_diff, 0.0, 1.0, ct);
        // Left sidewall (only for differential pair where trace does not cross x = 0)
        if is_diff {
            push_graded_segment(out, xl_t, y_top, xl_b, y_bot, n_side, true, true, -1.0, 0.0, ct);
        }
    };
    add_signal_trace(&mut panels_real, lower_last_dk, upper_side_dk);
    add_signal_trace(&mut panels_vac, 1.0, 1.0);

    // 2. Optional Coplanar Ground (CPW / CPWG) conductor polygon at voltage = 0
    if use_cpwg {
        let add_cpw_gnd = |out: &mut Vec<BemPanel>, eps_bot: f64, eps_side_top: f64| {
            let gb = PanelKind::Conductor {
                voltage: 0.0,
                eps_out: eps_bot,
                group: 0,
            };
            let gt = PanelKind::Conductor {
                voltage: 0.0,
                eps_out: eps_side_top,
                group: 0,
            };
            let x_mid = (x_cpw_start + 1.5 * char_scale).min(x_cpw_end);
            // Left wall facing signal trace (highest current density!)
            push_graded_segment(
                out, x_cpw_start, y_bot, x_cpw_start, y_top, n_side, true, true, -1.0, 0.0, gt,
            );
            // Bottom & top faces clustered near gap edge
            push_graded_segment(
                out, x_cpw_start, y_bot, x_mid, y_bot, 12, true, false, 0.0, -1.0, gb,
            );
            push_graded_segment(
                out, x_cpw_start, y_top, x_mid, y_top, 12, true, false, 0.0, 1.0, gt,
            );
            if x_cpw_end > x_mid + 1e-6 {
                push_graded_segment(
                    out, x_mid, y_bot, x_cpw_end, y_bot, 10, true, false, 0.0, -1.0, gb,
                );
                push_graded_segment(
                    out, x_mid, y_top, x_cpw_end, y_top, 10, true, false, 0.0, 1.0, gt,
                );
            }
            push_graded_segment(
                out, x_cpw_end, y_bot, x_cpw_end, y_top, 2, false, false, 1.0, 0.0, gt,
            );
        };
        add_cpw_gnd(&mut panels_real, lower_last_dk, upper_side_dk);
        add_cpw_gnd(&mut panels_vac, 1.0, 1.0);
    }

    // 2b. For ungrounded Surface CPW (no lower ground plane), y = 0 is the substrate-to-air boundary!
    if is_ungrounded_cpw && (lower_first_dk - 1.0).abs() > 1e-4 {
        push_horizontal_interface_full(
            &mut panels_real,
            0.0,
            x_cpw_start,
            char_scale,
            far_x,
            1.0,
            lower_first_dk,
        );
    }

    // 3. Lower multi-slab internal dielectric interfaces (strictly below y_bot)
    let mut y_acc = 0.0;
    for pair in geom.lower_slabs.windows(2) {
        y_acc += pair[0].thickness_mm;
        push_horizontal_interface_full(
            &mut panels_real,
            y_acc,
            xr_b,
            char_scale,
            far_x,
            pair[0].dk,
            pair[1].dk,
        );
    }

    // 4. Primary substrate interface at y = y_bot (outside signal trace & outside CPW ground)
    if (lower_last_dk - upper_side_dk).abs() > 1e-4 {
        let iface = PanelKind::Dielectric {
            eps1: lower_last_dk,
            eps2: upper_side_dk,
        };
        if is_diff && xl_b > 1e-6 {
            push_graded_segment(&mut panels_real, 0.0, y_bot, xl_b, y_bot, 8, false, true, 0.0, 1.0, iface);
        }
        if use_cpwg {
            // Gap between signal trace right edge and coplanar ground left edge
            push_graded_segment(
                &mut panels_real, xr_b, y_bot, x_cpw_start, y_bot, 12, true, true, 0.0, 1.0, iface,
            );
            // Far field beyond CPW ground outer edge
            if far_x > x_cpw_end + 1e-6 {
                push_graded_segment(
                    &mut panels_real, x_cpw_end, y_bot, far_x, y_bot, 10, true, false, 0.0, 1.0, iface,
                );
            }
        } else {
            let mid_x = (xr_b + 1.5 * char_scale).min(far_x);
            push_graded_segment(
                &mut panels_real, xr_b, y_bot, mid_x, y_bot, 14, true, false, 0.0, 1.0, iface,
            );
            if far_x > mid_x + 1e-6 {
                push_graded_segment(
                    &mut panels_real, mid_x, y_bot, far_x, y_bot, 14, true, false, 0.0, 1.0, iface,
                );
            }
        }
    }

    // 5. Upper region interfaces: Stripline / Embedded slabs OR Conformal Solder Mask
    if is_stripline_topo || is_embedded_topo {
        let mut yu = y_top;
        for (idx, slab) in eff_upper_slabs.iter().enumerate() {
            yu += slab.thickness_mm;
            let next_dk = if idx + 1 < eff_upper_slabs.len() {
                eff_upper_slabs[idx + 1].dk
            } else if !is_stripline_topo {
                1.0 // Embedded microstrip / embedded CPWG top boundary to air
            } else {
                continue; // Upper reference ground plane at y = B is handled by exact Green's function!
            };
            push_horizontal_interface_full(
                &mut panels_real,
                yu,
                xr_b,
                char_scale,
                far_x,
                slab.dk,
                next_dk,
            );
        }
    } else if use_solder_mask && (geom.solder_mask_dk - 1.0).abs() > 1e-4 {
        // Polar Si9000 conformal C1 / C2 / C3 solder mask contour (eps1 = sm_dk -> eps2 = 1.0 air)
        let sm_air = PanelKind::Dielectric {
            eps1: geom.solder_mask_dk,
            eps2: 1.0,
        };
        let c1 = geom.solder_mask_c1_mm.max(0.002);
        let c2 = geom.solder_mask_c2_mm.max(0.002);
        let c3 = geom.solder_mask_c3_mm.max(0.004);
        let y_sub = y_bot + c1;
        let y_cap = (y_top + c2).max(y_sub);

        if (y_cap - y_sub).abs() < 1e-5 {
            // Flat thick solder mask burying trace completely
            push_horizontal_interface_full(
                &mut panels_real,
                y_cap,
                xr_b,
                char_scale,
                far_x,
                geom.solder_mask_dk,
                1.0,
            );
        } else {
            // Build piecewise-linear conformal mask contour from x = 0 to far_x
            let mut contour: Vec<(f64, f64)> = Vec::with_capacity(10);
            if !is_diff {
                contour.push((0.0, y_cap));
                contour.push((xr_t, y_cap));
            } else {
                let x_in_foot = xl_b - c3;
                if x_in_foot > 1e-5 {
                    contour.push((0.0, y_sub));
                    contour.push((x_in_foot, y_sub));
                    contour.push((xl_t, y_cap));
                } else {
                    // Tight differential pair: solder mask bridges across the gap at x = 0
                    let span = (xl_t).max(1e-5);
                    let frac = (span / (c3 + (xl_t - xl_b).max(0.0)).max(1e-5)).clamp(0.0, 1.0);
                    let y_mid = y_cap + frac * (y_sub - y_cap);
                    contour.push((0.0, y_mid));
                    contour.push((xl_t, y_cap));
                }
                contour.push((xr_t, y_cap));
            }

            if use_cpwg {
                let x_out_foot = xr_b + c3;
                let x_cpw_foot = x_cpw_start - c3;
                if x_cpw_foot > x_out_foot + 1e-5 {
                    contour.push((x_out_foot, y_sub));
                    contour.push((x_cpw_foot, y_sub));
                } else {
                    // Tight CPWG gap: mask bridges partially between trace and coplanar ground
                    let mid_gap = 0.5 * (xr_t + x_cpw_start);
                    let half_gap = (mid_gap - xr_t).max(0.0);
                    let frac = (half_gap / c3).clamp(0.0, 1.0);
                    let y_valley = y_cap + frac * (y_sub - y_cap);
                    contour.push((mid_gap, y_valley));
                }
                contour.push((x_cpw_start, y_cap));
                contour.push((x_cpw_end, y_cap));
                contour.push((x_cpw_end + c3, y_sub));
                contour.push((far_x, y_sub));
            } else {
                let x_out_foot = xr_b + c3;
                contour.push((x_out_foot, y_sub));
                let mid_x = (x_out_foot + 1.5 * char_scale).min(far_x);
                if mid_x > x_out_foot + 1e-5 {
                    contour.push((mid_x, y_sub));
                }
                if far_x > mid_x + 1e-5 {
                    contour.push((far_x, y_sub));
                }
            }

            for (seg_idx, w) in contour.windows(2).enumerate() {
                let ((ax, ay), (bx, by)) = (w[0], w[1]);
                let seg_len = (bx - ax).hypot(by - ay);
                if seg_len < 1e-7 {
                    continue;
                }
                let is_far_seg = seg_idx + 2 >= contour.len();
                let is_sloped = (by - ay).abs() > 1e-6;
                let n_seg = if is_sloped {
                    7
                } else if is_far_seg {
                    12
                } else {
                    9
                };
                // Outward normal into air always has ny > 0 (and for slanted ramp, points outward & up)
                let nx_h = if (by - ay) < -1e-6 {
                    1.0
                } else if (by - ay) > 1e-6 {
                    -1.0
                } else {
                    0.0
                };
                push_graded_segment(
                    &mut panels_real,
                    ax,
                    ay,
                    bx,
                    by,
                    n_seg,
                    seg_idx > 0,
                    !is_far_seg,
                    nx_h,
                    1.0,
                    sm_air,
                );
            }
        }
    }

    (panels_real, panels_vac, ground)
}

/// Builds exact 2D BEM panels for vertically stacked Broadside-Coupled differential pairs
/// (Polar Si9000 `Broadside-Coupled Stripline` & `Broadside-Coupled Microstrip`).
/// Trace 1 (`group = 1`) sits at `y in [h1, h1 + t]`; Trace 2 (`group = 2`) sits vertically
/// above at `y in [h1 + t + s_v, h1 + 2t + s_v]`, both centered at `x = 0`.
fn build_broadside_panels(
    geom: &LayerGeometry,
    is_stripline: bool,
    w_bot: f64,
    w_top: f64,
    s_v: f64,
    use_solder_mask: bool,
) -> (Vec<BemPanel>, Vec<BemPanel>, GroundConfig) {
    let lower_last_dk = geom.lower_slabs.last().map(|sl| sl.dk).unwrap_or(4.2);
    let mid_dk = geom
        .upper_slabs
        .first()
        .map(|sl| sl.dk)
        .unwrap_or(lower_last_dk);
    let upper_dk = if is_stripline {
        geom.upper_slabs.last().map(|sl| sl.dk).unwrap_or(mid_dk)
    } else if use_solder_mask {
        geom.solder_mask_dk
    } else {
        1.0
    };

    let t = geom.trace_thickness_mm.max(0.0002);
    let h1 = geom.h1_mm.max(0.01);
    let sv = s_v.max(0.01);
    let y1_bot = h1;
    let y1_top = y1_bot + t;
    let y2_bot = y1_top + sv;
    let y2_top = y2_bot + t;

    let h2_eff = if is_stripline {
        if geom.has_upper_ref {
            geom.h2_mm.max(0.01)
        } else {
            h1
        }
    } else {
        0.0
    };
    let ground = if is_stripline {
        GroundConfig::DualPlanes(y2_top + h2_eff)
    } else {
        GroundConfig::SinglePlane
    };

    let xr_b = 0.5 * w_bot;
    let xr_t = 0.5 * w_top;
    let char_scale = h1.max(sv).max(w_bot).max(h2_eff);
    let far_x = if let GroundConfig::DualPlanes(b_h) = ground {
        xr_b + (7.0 * b_h).max(2.0)
    } else {
        xr_b + (12.0 * char_scale).max(2.5)
    };

    let h_min = h1.min(sv).min(if is_stripline { h2_eff } else { h1 });
    let n_horiz = ((xr_b / (0.35 * h_min)).ceil() as usize).clamp(12, 22);
    let n_side = ((t / (0.25 * h_min)).ceil() as usize).clamp(5, 8);

    let mut panels_real = Vec::with_capacity(140);
    let mut panels_vac = Vec::with_capacity(80);

    let add_centered_trace = |out: &mut Vec<BemPanel>,
                              yb: f64,
                              yt: f64,
                              eps_bot: f64,
                              eps_side_top: f64,
                              group: u8| {
        let cb = PanelKind::Conductor {
            voltage: 0.0,
            eps_out: eps_bot,
            group,
        };
        let ct = PanelKind::Conductor {
            voltage: 0.0,
            eps_out: eps_side_top,
            group,
        };
        push_graded_segment(out, 0.0, yb, xr_b, yb, n_horiz, false, true, 0.0, -1.0, cb);
        push_graded_segment(out, xr_b, yb, xr_t, yt, n_side, true, true, 1.0, 0.0, ct);
        push_graded_segment(out, xr_t, yt, 0.0, yt, n_horiz, true, false, 0.0, 1.0, ct);
    };

    // Lower trace (group 1) & Upper trace (group 2)
    add_centered_trace(&mut panels_real, y1_bot, y1_top, lower_last_dk, mid_dk, 1);
    add_centered_trace(&mut panels_real, y2_bot, y2_top, mid_dk, upper_dk, 2);
    add_centered_trace(&mut panels_vac, y1_bot, y1_top, 1.0, 1.0, 1);
    add_centered_trace(&mut panels_vac, y2_bot, y2_top, 1.0, 1.0, 2);

    // Lower internal slab interfaces
    let mut y_acc = 0.0;
    for pair in geom.lower_slabs.windows(2) {
        y_acc += pair[0].thickness_mm;
        push_horizontal_interface_full(
            &mut panels_real,
            y_acc,
            xr_b,
            char_scale,
            far_x,
            pair[0].dk,
            pair[1].dk,
        );
    }

    // Interface at y = y1_bot (outside Trace 1)
    if (lower_last_dk - mid_dk).abs() > 1e-4 {
        let iface = PanelKind::Dielectric {
            eps1: lower_last_dk,
            eps2: mid_dk,
        };
        let mid_x = (xr_b + 1.5 * char_scale).min(far_x);
        push_graded_segment(&mut panels_real, xr_b, y1_bot, mid_x, y1_bot, 12, true, false, 0.0, 1.0, iface);
        if far_x > mid_x + 1e-6 {
            push_graded_segment(&mut panels_real, mid_x, y1_bot, far_x, y1_bot, 12, true, false, 0.0, 1.0, iface);
        }
    }

    // Interface at y = y2_bot (outside Trace 2)
    if (mid_dk - upper_dk).abs() > 1e-4 {
        let iface = PanelKind::Dielectric {
            eps1: mid_dk,
            eps2: upper_dk,
        };
        let mid_x = (xr_b + 1.5 * char_scale).min(far_x);
        push_graded_segment(&mut panels_real, xr_b, y2_bot, mid_x, y2_bot, 14, true, false, 0.0, 1.0, iface);
        if far_x > mid_x + 1e-6 {
            push_graded_segment(&mut panels_real, mid_x, y2_bot, far_x, y2_bot, 12, true, false, 0.0, 1.0, iface);
        }
    }

    // Optional conformal solder mask over upper trace in Broadside Microstrip
    if !is_stripline && use_solder_mask && (geom.solder_mask_dk - 1.0).abs() > 1e-4 {
        let sm_air = PanelKind::Dielectric {
            eps1: geom.solder_mask_dk,
            eps2: 1.0,
        };
        let c1 = geom.solder_mask_c1_mm.max(0.002);
        let c2 = geom.solder_mask_c2_mm.max(0.002);
        let c3 = geom.solder_mask_c3_mm.max(0.004);
        let y_sub = y2_bot + c1;
        let y_cap = (y2_top + c2).max(y_sub);
        let x_out_foot = xr_b + c3;
        let mid_x = (x_out_foot + 1.5 * char_scale).min(far_x);
        push_graded_segment(&mut panels_real, 0.0, y_cap, xr_t, y_cap, 9, false, true, 0.0, 1.0, sm_air);
        push_graded_segment(&mut panels_real, xr_t, y_cap, x_out_foot, y_sub, 7, true, true, 1.0, 1.0, sm_air);
        push_graded_segment(&mut panels_real, x_out_foot, y_sub, mid_x, y_sub, 10, true, false, 0.0, 1.0, sm_air);
        if far_x > mid_x + 1e-6 {
            push_graded_segment(&mut panels_real, mid_x, y_sub, far_x, y_sub, 10, true, false, 0.0, 1.0, sm_air);
        }
    }

    (panels_real, panels_vac, ground)
}

/// Evaluates forward EM parameters for any Polar Si9000 structure (Single-Ended, Edge-Coupled Diff,
/// Coplanar CPW / CPWG, Embedded, or Broadside-Coupled 2-Layer Diff) using the 2D BEM engine.
pub fn solve_forward_2d(
    geom: &LayerGeometry,
    mode: ImpedanceTargetMode,
    width_mm: f64,
    spacing_mm: f64,
    coplanar_gap_mm: Option<f64>,
    override_topology: Option<ImpedanceTopology>,
) -> EmSolveMetrics {
    let w_bot = width_mm.max(0.01);
    let t = geom.trace_thickness_mm.max(0.0002);
    let topo = override_topology.unwrap_or(geom.detected_topology);
    let is_broadside = matches!(
        topo,
        ImpedanceTopology::BroadsideStripline | ImpedanceTopology::BroadsideMicrostrip
    );
    let is_diff = is_broadside || mode == ImpedanceTargetMode::Differential;
    let s = if is_diff { spacing_mm.max(0.01) } else { 0.0 };

    // Compute trapezoidal top width from etch angle.
    let etch_rad = geom.etch_angle_deg.clamp(55.0, 90.0).to_radians();
    let undercut_per_side = if geom.etch_angle_deg >= 89.9 {
        0.0
    } else {
        t / etch_rad.tan()
    };
    let w_top = (w_bot - 2.0 * undercut_per_side).max(0.25 * w_bot);

    // Broadside-Coupled 2-Layer Differential Pair (exact 2x2 Maxwell capacitance matrix)
    if is_broadside {
        let is_sl = topo == ImpedanceTopology::BroadsideStripline;
        let use_sm = !is_sl && geom.solder_mask_c1_mm > 1e-5;
        let (panels_real, panels_vac, ground) =
            build_broadside_panels(geom, is_sl, w_bot, w_top, s, use_sm);
        if let (Some((c_diff_real, c_comm_real)), Some((c_diff_vac, c_comm_vac))) = (
            solve_bem_broadside_2x2(&panels_real, ground),
            solve_bem_broadside_2x2(&panels_vac, ground),
        ) {
            let er_odd = (c_diff_real / c_diff_vac).max(1.0);
            let er_even = (c_comm_real / c_comm_vac).max(1.0);
            let z_diff = 1.0 / (C0 * (c_diff_real * c_diff_vac).sqrt());
            let z_odd = 0.5 * z_diff;
            let z_comm = 1.0 / (C0 * (c_comm_real * c_comm_vac).sqrt());
            let z_even = 2.0 * z_comm;
            let z0_est = (z_odd * z_even).sqrt();
            let coupling =
                ((z_even - z_odd) / (z_even + z_odd).max(1e-9)).clamp(0.0, 1.0) * 100.0;
            let c_odd_per_line = 2.0 * c_diff_real;
            let c_odd_vac_per_line = 2.0 * c_diff_vac;
            let l_odd = 1.0 / (C0 * C0 * c_odd_vac_per_line);
            let delay_odd = er_odd.sqrt() / C0;

            return EmSolveMetrics {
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
                c_pf_per_in: c_odd_per_line * 0.0254 * 1e12,
                converged: true,
            };
        }
    }

    let use_cpwg = matches!(
        topo,
        ImpedanceTopology::CoplanarWaveguide
            | ImpedanceTopology::CoplanarMicrostrip
            | ImpedanceTopology::EmbeddedCoplanar
            | ImpedanceTopology::CoplanarStripline
    ) || coplanar_gap_mm.map(|g| g > 1e-4).unwrap_or(false);
    let cpw_gap = if use_cpwg {
        coplanar_gap_mm.unwrap_or(6.0 * MM_PER_MIL).max(0.025)
    } else {
        0.0
    };
    let use_solder_mask = matches!(
        topo,
        ImpedanceTopology::CoatedMicrostrip
            | ImpedanceTopology::CoplanarMicrostrip
            | ImpedanceTopology::CoplanarWaveguide
    ) && geom.solder_mask_c1_mm > 1e-5;

    let (panels_real, panels_vac, ground) = build_bem_panels(
        geom,
        topo,
        is_diff,
        w_bot,
        w_top,
        s,
        use_cpwg,
        cpw_gap,
        use_solder_mask,
    );

    if !is_diff {
        let cap_r = solve_bem_cap_half(&panels_real, ground, 1.0);
        let cap_v = solve_bem_cap_half(&panels_vac, ground, 1.0);
        if let (Some(cr_h), Some(cv_h)) = (cap_r, cap_v) {
            let c_real = (2.0 * cr_h).max(1e-18);
            let c_vac = (2.0 * cv_h).max(1e-18);
            let er_eff = (c_real / c_vac).max(1.0);
            let z0 = 1.0 / (C0 * (c_real * c_vac).sqrt());
            let l_h_per_m = 1.0 / (C0 * C0 * c_vac);
            let delay_s_per_m = er_eff.sqrt() / C0;

            return EmSolveMetrics {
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
                converged: true,
            };
        }
    } else {
        let c_or = solve_bem_cap_half(&panels_real, ground, -1.0);
        let c_ov = solve_bem_cap_half(&panels_vac, ground, -1.0);
        let c_er = solve_bem_cap_half(&panels_real, ground, 1.0);
        let c_ev = solve_bem_cap_half(&panels_vac, ground, 1.0);
        if let (Some(c_odd_real), Some(c_odd_vac), Some(c_even_real), Some(c_even_vac)) =
            (c_or, c_ov, c_er, c_ev)
        {
            let c_odd_real = c_odd_real.max(1e-18);
            let c_odd_vac = c_odd_vac.max(1e-18);
            let c_even_real = c_even_real.max(1e-18);
            let c_even_vac = c_even_vac.max(1e-18);

            let er_odd = (c_odd_real / c_odd_vac).max(1.0);
            let er_even = (c_even_real / c_even_vac).max(1.0);
            let z_odd = 1.0 / (C0 * (c_odd_real * c_odd_vac).sqrt());
            let z_even = 1.0 / (C0 * (c_even_real * c_even_vac).sqrt());
            let z_diff = 2.0 * z_odd;
            let z_comm = 0.5 * z_even;
            let z0_est = (z_odd * z_even).sqrt();
            let coupling =
                ((z_even - z_odd) / (z_even + z_odd).max(1e-9)).clamp(0.0, 1.0) * 100.0;

            let l_odd = 1.0 / (C0 * C0 * c_odd_vac);
            let delay_odd = er_odd.sqrt() / C0;

            return EmSolveMetrics {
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
                converged: true,
            };
        }
    }

    // Degenerate safety fallback (should never be reached for valid PCB geometries)
    EmSolveMetrics {
        z0_ohm: 50.0,
        zdiff_ohm: 100.0,
        zodd_ohm: 50.0,
        zeven_ohm: 50.0,
        zcomm_ohm: 25.0,
        er_eff: geom.nominal_dk,
        er_eff_odd: geom.nominal_dk,
        converged: false,
        ..Default::default()
    }
}

/// Fast analytical initial guess for trace width `W` (mm) to seed the 2D BEM solver.
fn analytical_width_seed_mm(geom: &LayerGeometry, target_z0_single: f64) -> f64 {
    let er = geom.nominal_dk.max(1.0);
    let h = geom.h1_mm.max(0.02);
    let t = geom.trace_thickness_mm.max(0.0002);

    let est = if geom.has_upper_ref {
        let b = (geom.h1_mm + geom.h2_mm + t).max(2.0 * h);
        let arg = (target_z0_single * er.sqrt() / 60.0).clamp(0.2, 5.0);
        let denom = 0.67 * PI * arg.exp();
        ((4.0 * b / denom) - t) / 0.8
    } else {
        let er_eff = 0.5 * (er + 1.0) + 0.5 * (er - 1.0) * 0.5;
        let a = (target_z0_single / 60.0) * er_eff.sqrt();
        let w_over_h = if a < 1.52 {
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

fn find_layer_override<'a>(
    rule: &'a ImpedanceRuleConfig,
    layer_name: &str,
) -> Option<&'a LayerTopologyOverride> {
    rule.layer_overrides.get(layer_name).or_else(|| {
        rule.layer_overrides
            .iter()
            .find(|(k, _)| k.eq_ignore_ascii_case(layer_name))
            .map(|(_, v)| v)
    })
}

/// Automatically solves the trace width `W` (and spacing `S` if auto-coupled) for a target impedance rule
/// on a specific signal layer, respecting fab minimum trace width / spacing & grid snapping.
///
/// When `enforce_layer_compat` is `true` (Impedance Matrix mode), any topology override is checked
/// against the layer's physical stackup class (`Outer` / `InnerStripline` / `InnerEmbedded`) so an
/// outer layer is never forced into a stripline and an inner layer is never forced into a bare
/// surface microstrip. In Sandbox what-if mode (`false`), any Polar Si9000 model may be evaluated.
pub fn synthesize_rule_for_layer(
    geom: &LayerGeometry,
    rule: &ImpedanceRuleConfig,
    options: &SolverOptions,
    manual_w_mm: Option<f64>,
    manual_s_mm: Option<f64>,
    enforce_layer_compat: bool,
) -> ImpedanceSolvedCell {
    let min_w = options.min_trace_width_mm.max(0.025);
    let min_s = options.min_trace_space_mm.max(0.025);
    let max_w = (geom.h1_mm * 12.0).max(3.5).min(6.0);
    let layer_class = geom.layer_class();

    // Per-layer override takes precedence over legacy rule-wide override
    let layer_ov = find_layer_override(rule, &geom.layer_name);
    let requested_topo = layer_ov.map(|o| o.topology).or(rule.topology_override);
    let raw_topo = match requested_topo {
        Some(t) if !enforce_layer_compat || is_topology_compatible(layer_class, rule.mode, t) => t,
        _ => geom.detected_topology,
    };

    let is_cpw_topo = matches!(
        raw_topo,
        ImpedanceTopology::CoplanarWaveguide
            | ImpedanceTopology::CoplanarMicrostrip
            | ImpedanceTopology::EmbeddedCoplanar
            | ImpedanceTopology::CoplanarStripline
    );
    let requested_cpw_gap = layer_ov
        .and_then(|o| o.coplanar_gap_mm)
        .or(rule.coplanar_gap_mm);
    let cpw_gap = if is_cpw_topo {
        Some(requested_cpw_gap.unwrap_or(6.0 * MM_PER_MIL).max(min_s))
    } else if !enforce_layer_compat {
        requested_cpw_gap.filter(|&g| g > 1e-4)
    } else {
        None
    };
    let eff_topology = if cpw_gap.is_some() && !is_cpw_topo {
        if geom.has_upper_ref {
            ImpedanceTopology::CoplanarStripline
        } else if !geom.upper_slabs.is_empty() {
            ImpedanceTopology::EmbeddedCoplanar
        } else {
            ImpedanceTopology::CoplanarMicrostrip
        }
    } else {
        raw_topo
    };
    let is_broadside = matches!(
        eff_topology,
        ImpedanceTopology::BroadsideStripline | ImpedanceTopology::BroadsideMicrostrip
    );
    let eff_mode = if is_broadside {
        ImpedanceTargetMode::Differential
    } else {
        rule.mode
    };
    let is_diff = eff_mode == ImpedanceTargetMode::Differential;

    let mut solved_s = if is_diff {
        manual_s_mm
            .or(rule.preferred_spacing_mm)
            .unwrap_or_else(|| (min_s * 1.5).max(0.127))
            .max(min_s)
    } else {
        0.0
    };

    let target_z = rule.target_ohm.clamp(10.0, 250.0);

    if let Some(w_override) = manual_w_mm {
        let w = w_override.max(0.01);
        let m = solve_forward_2d(geom, eff_mode, w, solved_s, cpw_gap, Some(eff_topology));
        let achieved = if is_diff { m.zdiff_ohm } else { m.z0_ohm };
        let err_pct = ((achieved - target_z) / target_z) * 100.0;
        let warning = build_cell_warning(
            w,
            solved_s,
            is_diff,
            min_w,
            min_s,
            err_pct,
            options.tolerance_pct,
        );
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

    let eval_f = |w: f64, s: f64| -> (f64, EmSolveMetrics) {
        let m = solve_forward_2d(geom, eff_mode, w, s, cpw_gap, Some(eff_topology));
        let z = if is_diff { m.zdiff_ohm } else { m.z0_ohm };
        (z - target_z, m)
    };

    let single_equiv = if is_diff { target_z * 0.55 } else { target_z };
    let w_seed = analytical_width_seed_mm(geom, single_equiv).clamp(min_w, max_w);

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

    let (mut f_lo, mut m_lo) = eval_f(min_w, s_for_w(min_w));
    if f_lo <= 0.0 {
        let mut best_w = min_w;
        let mut best_s = s_for_w(min_w);
        let mut best_m = m_lo;
        if is_diff && manual_s_mm.is_none() {
            let s_hi_limit = (geom.h1_mm * 4.5).max(0.40).min(0.75);
            if best_s < s_hi_limit {
                let (f_s_hi, m_s_hi) = eval_f(min_w, s_hi_limit);
                if f_s_hi >= 0.0 {
                    let mut sa = best_s;
                    let mut sb = s_hi_limit;
                    for _ in 0..9 {
                        let sm = 0.5 * (sa + sb);
                        let (fm, mm) = eval_f(min_w, sm);
                        best_s = sm;
                        best_m = mm;
                        if fm.abs() < 0.10 {
                            break;
                        }
                        if fm < 0.0 {
                            sa = sm;
                        } else {
                            sb = sm;
                        }
                    }
                } else {
                    best_s = s_hi_limit;
                    best_m = m_s_hi;
                }
            }
        }
        best_w = snap_to_grid_mm(best_w, options.grid_step_mil, false).max(min_w);
        if is_diff {
            best_s = snap_to_grid_mm(best_s, options.grid_step_mil, false).max(min_s);
        }
        let m_final = solve_forward_2d(geom, eff_mode, best_w, best_s, cpw_gap, Some(eff_topology));
        let achieved = if is_diff {
            m_final.zdiff_ohm
        } else {
            m_final.z0_ohm
        };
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
        let w_snapped = snap_to_grid_mm(w_hi, options.grid_step_mil, false);
        let s_snapped = if is_diff {
            snap_to_grid_mm(s_for_w(w_snapped), options.grid_step_mil, false).max(min_s)
        } else {
            0.0
        };
        let m_final =
            solve_forward_2d(geom, eff_mode, w_snapped, s_snapped, cpw_gap, Some(eff_topology));
        let achieved = if is_diff {
            m_final.zdiff_ohm
        } else {
            m_final.z0_ohm
        };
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

    // Refine root in [w_lo, w_hi] using hybrid Secant / Bisection
    let mut best_w = w_seed.clamp(w_lo, w_hi);
    for iter in 0..10 {
        let interp = if (f_lo - f_hi).abs() > 1e-9 && iter % 3 != 2 {
            let candidate = w_lo + (w_hi - w_lo) * (f_lo / (f_lo - f_hi));
            let margin = 0.1 * (w_hi - w_lo);
            candidate.clamp(w_lo + margin, w_hi - margin)
        } else {
            0.5 * (w_lo + w_hi)
        };

        let (fm, _) = eval_f(interp, s_for_w(interp));
        best_w = interp;
        if fm.abs() < 0.05 || (w_hi - w_lo) < 0.0005 {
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

    let m_final =
        solve_forward_2d(geom, eff_mode, w_snapped, solved_s, cpw_gap, Some(eff_topology));
    let achieved = if is_diff {
        m_final.zdiff_ohm
    } else {
        m_final.z0_ohm
    };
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
    let is_broadside = matches!(
        topology,
        ImpedanceTopology::BroadsideStripline | ImpedanceTopology::BroadsideMicrostrip
    );
    let eff_mode = if is_broadside {
        ImpedanceTargetMode::Differential
    } else {
        rule.mode
    };
    let ref_plane_1 = if topology == ImpedanceTopology::CoplanarWaveguide {
        None
    } else {
        geom.ref_plane_1.clone()
    };
    let ref_plane_2 = if matches!(
        topology,
        ImpedanceTopology::Stripline
            | ImpedanceTopology::AsymmetricStripline
            | ImpedanceTopology::CoplanarStripline
            | ImpedanceTopology::BroadsideStripline
    ) {
        geom.ref_plane_2.clone()
    } else {
        None
    };

    ImpedanceSolvedCell {
        rule_id: rule.id.clone(),
        rule_name: rule.name.clone(),
        layer_name: geom.layer_name.clone(),
        layer_class: geom.layer_class(),
        detected_topology: geom.detected_topology,
        mode: eff_mode,
        topology,
        ref_plane_1,
        ref_plane_2,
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
        er_eff: if eff_mode == ImpedanceTargetMode::Differential {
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

    /// Exact complete elliptic integral K(k) via AGM (15-digit precision) for Cohn benchmarks.
    fn elliptic_k(k: f64) -> f64 {
        let mut a = 1.0;
        let mut b = (1.0 - k * k).max(0.0).sqrt();
        for _ in 0..25 {
            let an = 0.5 * (a + b);
            let bn = (a * b).sqrt();
            if (an - bn).abs() < 1e-15 {
                return PI / (2.0 * an);
            }
            a = an;
            b = bn;
        }
        PI / (2.0 * a)
    }

    #[test]
    fn test_exact_cohn_symmetric_stripline_se_and_diff() {
        // Exact Cohn (1955) elliptic-integral verification for symmetric stripline (t -> 0):
        // B = 10 mil, W = 4 mil, S = 4 mil, Er = 4.2
        let b_mm = 10.0 * MM_PER_MIL;
        let w_mm = 4.0 * MM_PER_MIL;
        let s_mm = 4.0 * MM_PER_MIL;
        let er: f64 = 4.2;

        let k_se = (PI * w_mm / (2.0 * b_mm)).tanh();
        let exact_se = (30.0 * PI / er.sqrt())
            * (elliptic_k((1.0 - k_se * k_se).sqrt()) / elliptic_k(k_se));

        let th_w = (PI * w_mm / (2.0 * b_mm)).tanh();
        let th_ws = (PI * (w_mm + s_mm) / (2.0 * b_mm)).tanh();
        let ke = th_w * th_ws;
        let ko = th_w / th_ws;
        let exact_zeven =
            (30.0 * PI / er.sqrt()) * (elliptic_k((1.0 - ke * ke).sqrt()) / elliptic_k(ke));
        let exact_zdiff =
            2.0 * (30.0 * PI / er.sqrt()) * (elliptic_k((1.0 - ko * ko).sqrt()) / elliptic_k(ko));

        // Exact zero-thickness (t = 0) homogeneous stripline verification against 15-digit Cohn elliptic formula
        let geom = LayerGeometry {
            layer_index: 2,
            layer_name: "L3".into(),
            is_outer_top: false,
            is_outer_bottom: false,
            trace_thickness_mm: 0.0,
            lower_slabs: vec![DielectricSlab {
                thickness_mm: 0.5 * b_mm,
                dk: er,
                df: 0.02,
            }],
            upper_slabs: vec![DielectricSlab {
                thickness_mm: 0.5 * b_mm,
                dk: er,
                df: 0.02,
            }],
            has_upper_ref: true,
            has_lower_ref: true,
            ref_plane_1: Some("GND1".into()),
            ref_plane_2: Some("GND2".into()),
            solder_mask_c1_mm: 0.0,
            solder_mask_c2_mm: 0.0,
            solder_mask_c3_mm: 0.0,
            solder_mask_dk: 3.8,
            etch_angle_deg: 90.0,
            nominal_dk: er,
            h1_mm: 0.5 * b_mm,
            h2_mm: 0.5 * b_mm,
            detected_topology: ImpedanceTopology::Stripline,
        };
        let m_se = solve_forward_2d(&geom, ImpedanceTargetMode::SingleEnded, w_mm, 0.0, None, None);
        let m_diff =
            solve_forward_2d(&geom, ImpedanceTargetMode::Differential, w_mm, s_mm, None, None);
        println!(
            "[BEM Cohn Exact] SE: {:.4} vs {:.4} ({:+.4}%) | Zdiff: {:.4} vs {:.4} ({:+.4}%) | Zeven: {:.4} vs {:.4} ({:+.4}%)",
            m_se.z0_ohm,
            exact_se,
            (m_se.z0_ohm - exact_se) / exact_se * 100.0,
            m_diff.zdiff_ohm,
            exact_zdiff,
            (m_diff.zdiff_ohm - exact_zdiff) / exact_zdiff * 100.0,
            m_diff.zeven_ohm,
            exact_zeven,
            (m_diff.zeven_ohm - exact_zeven) / exact_zeven * 100.0,
        );

        assert!(
            ((m_se.z0_ohm - exact_se) / exact_se).abs() < 0.001,
            "Exact Cohn stripline SE: expected {:.4}, got {:.4}",
            exact_se,
            m_se.z0_ohm
        );
        assert!(
            ((m_diff.zdiff_ohm - exact_zdiff) / exact_zdiff).abs() < 0.0025,
            "Exact Cohn stripline Zdiff: expected {:.4}, got {:.4}",
            exact_zdiff,
            m_diff.zdiff_ohm
        );
        assert!(
            ((m_diff.zeven_ohm - exact_zeven) / exact_zeven).abs() < 0.0025,
            "Exact Cohn stripline Zeven: expected {:.4}, got {:.4}",
            exact_zeven,
            m_diff.zeven_ohm
        );
        assert!(m_se.converged && m_diff.converged);
    }

    #[test]
    fn test_wide_trace_stripline_cohn_and_cpwg_stripline() {
        // Extreme wide-trace stripline (W/B = 2.0, i.e., W = 20 mil, B = 10 mil -> W/H = 4.0)
        // Stress-tests dual-plane Green's function remainder and adaptive horizontal panel density.
        let b_mm = 10.0 * MM_PER_MIL;
        let w_wide = 20.0 * MM_PER_MIL;
        let er: f64 = 3.8;
        let k_wide = (PI * w_wide / (2.0 * b_mm)).tanh();
        let exact_wide = (30.0 * PI / er.sqrt())
            * (elliptic_k((1.0 - k_wide * k_wide).sqrt()) / elliptic_k(k_wide));

        let geom_thin = LayerGeometry {
            layer_index: 2,
            layer_name: "L3".into(),
            is_outer_top: false,
            is_outer_bottom: false,
            trace_thickness_mm: 0.0,
            lower_slabs: vec![DielectricSlab {
                thickness_mm: 0.5 * b_mm,
                dk: er,
                df: 0.02,
            }],
            upper_slabs: vec![DielectricSlab {
                thickness_mm: 0.5 * b_mm,
                dk: er,
                df: 0.02,
            }],
            has_upper_ref: true,
            has_lower_ref: true,
            ref_plane_1: Some("GND1".into()),
            ref_plane_2: Some("GND2".into()),
            solder_mask_c1_mm: 0.0,
            solder_mask_c2_mm: 0.0,
            solder_mask_c3_mm: 0.0,
            solder_mask_dk: 3.8,
            etch_angle_deg: 90.0,
            nominal_dk: er,
            h1_mm: 0.5 * b_mm,
            h2_mm: 0.5 * b_mm,
            detected_topology: ImpedanceTopology::Stripline,
        };
        let m_wide = solve_forward_2d(
            &geom_thin,
            ImpedanceTargetMode::SingleEnded,
            w_wide,
            0.0,
            None,
            None,
        );
        println!(
            "[BEM Cohn Wide W/B=2] {:.4} vs {:.4} ({:+.4}%)",
            m_wide.z0_ohm,
            exact_wide,
            (m_wide.z0_ohm - exact_wide) / exact_wide * 100.0
        );
        assert!(
            ((m_wide.z0_ohm - exact_wide) / exact_wide).abs() < 0.001,
            "Wide stripline (W/B=2) Cohn check: expected {:.4} ohm, got {:.4} ohm ({:+.4}%)",
            exact_wide,
            m_wide.z0_ohm,
            (m_wide.z0_ohm - exact_wide) / exact_wide * 100.0
        );

        // Coplanar Stripline (CPWG Stripline) check with realistic 0.5 oz copper
        let mut geom_sl = geom_thin;
        geom_sl.trace_thickness_mm = 0.7 * MM_PER_MIL;
        geom_sl.h1_mm = 5.0 * MM_PER_MIL;
        geom_sl.h2_mm = 5.0 * MM_PER_MIL;
        geom_sl.lower_slabs[0].thickness_mm = 5.0 * MM_PER_MIL;
        geom_sl.upper_slabs[0].thickness_mm = 5.0 * MM_PER_MIL;
        let w = 4.5 * MM_PER_MIL;
        let m_sl = solve_forward_2d(&geom_sl, ImpedanceTargetMode::SingleEnded, w, 0.0, None, None);
        let m_cpw_tight = solve_forward_2d(
            &geom_sl,
            ImpedanceTargetMode::SingleEnded,
            w,
            0.0,
            Some(3.5 * MM_PER_MIL),
            Some(ImpedanceTopology::CoplanarStripline),
        );
        let m_cpw_wide = solve_forward_2d(
            &geom_sl,
            ImpedanceTargetMode::SingleEnded,
            w,
            0.0,
            Some(35.0 * MM_PER_MIL),
            Some(ImpedanceTopology::CoplanarStripline),
        );
        assert!(
            m_cpw_tight.z0_ohm < m_sl.z0_ohm - 2.0,
            "Tight CPWG stripline must lower Z0: sl={:.3}, cpw_tight={:.3}",
            m_sl.z0_ohm,
            m_cpw_tight.z0_ohm
        );
        assert!(
            (m_cpw_wide.z0_ohm - m_sl.z0_ohm).abs() < 0.3,
            "Wide CPWG stripline must converge to stripline: sl={:.3}, cpw_wide={:.3}",
            m_sl.z0_ohm,
            m_cpw_wide.z0_ohm
        );
    }

    #[test]
    fn test_uncoated_microstrip_50ohm_reference() {
        // Hammerstad-Jensen / Polar Si9000 thick 1oz microstrip reference:
        // H = 4.0 mil, Er = 4.2, T = 1.4 mil, W = 7.4 mil (rect) -> Z0 ≈ 48.0 - 48.2 ohm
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
        assert!(
            (m.z0_ohm - 48.10).abs() < 0.4,
            "Expected ~48.10 ohm uncoated microstrip (Polar Si9000 BEM), got {:.3} ohm (er_eff={:.4})",
            m.z0_ohm,
            m.er_eff
        );
        assert!(m.converged);
    }

    #[test]
    fn test_solder_mask_unity_and_dielectric_invariance() {
        // Coated microstrip with solder_mask_dk == 1.0 MUST match uncoated microstrip to < 0.05%!
        let base = LayerGeometry {
            layer_index: 1,
            layer_name: "TOP".into(),
            is_outer_top: true,
            is_outer_bottom: false,
            trace_thickness_mm: 0.035,
            lower_slabs: vec![DielectricSlab {
                thickness_mm: 0.0994,
                dk: 4.05,
                df: 0.02,
            }],
            upper_slabs: vec![],
            has_upper_ref: false,
            has_lower_ref: true,
            ref_plane_1: Some("GND".into()),
            ref_plane_2: None,
            solder_mask_c1_mm: 0.020,
            solder_mask_c2_mm: 0.015,
            solder_mask_c3_mm: 0.015,
            solder_mask_dk: 1.0,
            etch_angle_deg: 80.0,
            nominal_dk: 4.05,
            h1_mm: 0.0994,
            h2_mm: 0.0,
            detected_topology: ImpedanceTopology::CoatedMicrostrip,
        };
        let w = 6.0 * MM_PER_MIL;
        let m_unc = solve_forward_2d(
            &base,
            ImpedanceTargetMode::SingleEnded,
            w,
            0.0,
            None,
            Some(ImpedanceTopology::Microstrip),
        );
        let m_c1 = solve_forward_2d(
            &base,
            ImpedanceTargetMode::SingleEnded,
            w,
            0.0,
            None,
            Some(ImpedanceTopology::CoatedMicrostrip),
        );
        assert!(
            ((m_c1.z0_ohm - m_unc.z0_ohm) / m_unc.z0_ohm).abs() < 0.001,
            "Coated(Dk=1) must match Uncoated: {:.4} vs {:.4}",
            m_c1.z0_ohm,
            m_unc.z0_ohm
        );

        let mut coated = base.clone();
        coated.solder_mask_dk = 3.8;
        let m_coated = solve_forward_2d(&coated, ImpedanceTargetMode::SingleEnded, w, 0.0, None, None);
        assert!(
            m_coated.z0_ohm < m_unc.z0_ohm - 1.5 && m_coated.z0_ohm > m_unc.z0_ohm - 4.5,
            "Solder mask (Dk=3.8) should reduce Z0 by ~2-3.5 ohm: unc={:.3}, coated={:.3}",
            m_unc.z0_ohm,
            m_coated.z0_ohm
        );
    }

    #[test]
    fn test_coated_microstrip_rk3588s_real_board_benchmark() {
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
        assert!(
            (m_cohn.z0_ohm - 43.0).abs() < 0.8,
            "Asymmetric stripline Cohn check (expected ~43.0 ohm): got {:.3} ohm",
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
    fn test_cpwg_and_embedded_microstrip_physics() {
        let geom = LayerGeometry {
            layer_index: 1,
            layer_name: "TOP".into(),
            is_outer_top: true,
            is_outer_bottom: false,
            trace_thickness_mm: 0.035,
            lower_slabs: vec![DielectricSlab {
                thickness_mm: 0.15,
                dk: 4.2,
                df: 0.02,
            }],
            upper_slabs: vec![],
            has_upper_ref: false,
            has_lower_ref: true,
            ref_plane_1: Some("GND".into()),
            ref_plane_2: None,
            solder_mask_c1_mm: 0.020,
            solder_mask_c2_mm: 0.015,
            solder_mask_c3_mm: 0.015,
            solder_mask_dk: 3.8,
            etch_angle_deg: 80.0,
            nominal_dk: 4.2,
            h1_mm: 0.15,
            h2_mm: 0.0,
            detected_topology: ImpedanceTopology::CoatedMicrostrip,
        };
        let w = 8.0 * MM_PER_MIL;
        let m_ms = solve_forward_2d(&geom, ImpedanceTargetMode::SingleEnded, w, 0.0, None, None);
        let m_cpw_tight = solve_forward_2d(
            &geom,
            ImpedanceTargetMode::SingleEnded,
            w,
            0.0,
            Some(4.0 * MM_PER_MIL),
            Some(ImpedanceTopology::CoplanarMicrostrip),
        );
        let m_cpw_wide = solve_forward_2d(
            &geom,
            ImpedanceTargetMode::SingleEnded,
            w,
            0.0,
            Some(40.0 * MM_PER_MIL),
            Some(ImpedanceTopology::CoplanarMicrostrip),
        );
        assert!(
            m_cpw_tight.z0_ohm < m_ms.z0_ohm - 2.0,
            "Tight CPWG must reduce Z0 significantly: ms={:.2}, cpw_4mil={:.2}",
            m_ms.z0_ohm,
            m_cpw_tight.z0_ohm
        );
        assert!(
            (m_cpw_wide.z0_ohm - m_ms.z0_ohm).abs() < 1.0,
            "Wide CPWG (40mil gap) must converge toward microstrip: ms={:.2}, cpw_40mil={:.2}",
            m_ms.z0_ohm,
            m_cpw_wide.z0_ohm
        );

        // Embedded microstrip check: adding FR-4 cover lowers Z0 relative to uncoated microstrip
        let mut emb = geom.clone();
        emb.upper_slabs = vec![DielectricSlab {
            thickness_mm: 0.12,
            dk: 4.2,
            df: 0.02,
        }];
        emb.detected_topology = ImpedanceTopology::EmbeddedMicrostrip;
        let m_unc = solve_forward_2d(
            &geom,
            ImpedanceTargetMode::SingleEnded,
            w,
            0.0,
            None,
            Some(ImpedanceTopology::Microstrip),
        );
        let m_emb = solve_forward_2d(&emb, ImpedanceTargetMode::SingleEnded, w, 0.0, None, None);
        assert!(
            m_emb.z0_ohm < m_unc.z0_ohm - 4.0 && m_emb.er_eff > m_unc.er_eff + 0.5,
            "Embedded microstrip must have higher er_eff & lower Z0: unc={:.2} (er={:.2}), emb={:.2} (er={:.2})",
            m_unc.z0_ohm,
            m_unc.er_eff,
            m_emb.z0_ohm,
            m_emb.er_eff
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
            layer_overrides: std::collections::HashMap::new(),
            enabled: true,
            create_spacing_cset: false,
            spacing_multiplier: 3.0,
            description: String::new(),
        };
        let cell50 = synthesize_rule_for_layer(&geom, &rule_50, &opts, None, None, true);
        assert!(
            cell50.error_pct.abs() < 1.0,
            "JLC 4L-3313 TOP 50ohm synthesis error too high: W={:.2} mil, Z={:.2} ohm ({:+.2}%)",
            cell50.width_mil,
            cell50.achieved_ohm,
            cell50.error_pct
        );
        assert!(
            cell50.width_mil > 5.5 && cell50.width_mil < 7.5,
            "JLC 4L-3313 TOP 50ohm width expected ~6.4 mil, got {:.2} mil",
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
            layer_overrides: std::collections::HashMap::new(),
            enabled: true,
            create_spacing_cset: false,
            spacing_multiplier: 3.0,
            description: String::new(),
        };
        let cell90 = synthesize_rule_for_layer(&geom, &rule_90, &opts, None, None, true);
        assert!(
            cell90.error_pct.abs() < 1.5,
            "JLC 4L-3313 TOP 90ohm diff synthesis: W={:.2}, S={:.2}, Z={:.2} ({:+.2}%)",
            cell90.width_mil,
            cell90.spacing_mil,
            cell90.achieved_ohm,
            cell90.error_pct
        );

        // Multi-PP stacked dielectric test (stacking 2x 3313 between TOP and GND):
        // Reference plane MUST stay GND (not the second PP!) and 50ohm width MUST increase significantly!
        let mut stacked_layers = p.layers.clone();
        let pp2_extra = stacked_layers[2].clone();
        stacked_layers.insert(3, pp2_extra);
        let geom_2pp = extract_layer_geometry(&stacked_layers, 1, &opts).expect("2xPP TOP geom");
        assert_eq!(geom_2pp.ref_plane_1.as_deref(), Some("GND"));
        assert_eq!(geom_2pp.lower_slabs.len(), 2);
        let cell50_2pp = synthesize_rule_for_layer(&geom_2pp, &rule_50, &opts, None, None, true);
        assert!(
            cell50_2pp.width_mil > cell50.width_mil + 4.0,
            "Doubling PP thickness must significantly widen 50ohm trace: 1xPP={:.2} mil, 2xPP={:.2} mil",
            cell50.width_mil,
            cell50_2pp.width_mil
        );
    }

    #[test]
    fn test_si9000_cpw_no_ground_embedded_cpwg_and_broadside_models() {
        // 1. Ungrounded Surface Coplanar Waveguide (CPW, no lower ground plane) vs Wen (1969) elliptic exact
        // Thick substrate H = 100 mil, W = 10 mil, G = 5 mil, Er = 4.2, thin copper T = 0.02 mil
        let w = 10.0 * MM_PER_MIL;
        let g = 5.0 * MM_PER_MIL;
        let er: f64 = 4.2;
        let k = w / (w + 2.0 * g);
        let er_eff_wen = 0.5 * (er + 1.0);
        let exact_cpw = (30.0 * PI / er_eff_wen.sqrt())
            * (elliptic_k((1.0 - k * k).sqrt()) / elliptic_k(k));

        let geom_cpw = LayerGeometry {
            layer_index: 1,
            layer_name: "TOP".into(),
            is_outer_top: true,
            is_outer_bottom: false,
            trace_thickness_mm: 0.0005,
            lower_slabs: vec![DielectricSlab {
                thickness_mm: 100.0 * MM_PER_MIL,
                dk: er,
                df: 0.02,
            }],
            upper_slabs: vec![],
            has_upper_ref: false,
            has_lower_ref: false,
            ref_plane_1: None,
            ref_plane_2: None,
            solder_mask_c1_mm: 0.0,
            solder_mask_c2_mm: 0.0,
            solder_mask_c3_mm: 0.0,
            solder_mask_dk: 3.8,
            etch_angle_deg: 90.0,
            nominal_dk: er,
            h1_mm: 100.0 * MM_PER_MIL,
            h2_mm: 0.0,
            detected_topology: ImpedanceTopology::CoplanarWaveguide,
        };
        let m_cpw = solve_forward_2d(
            &geom_cpw,
            ImpedanceTargetMode::SingleEnded,
            w,
            0.0,
            Some(g),
            Some(ImpedanceTopology::CoplanarWaveguide),
        );
        println!(
            "[BEM Wen Exact CPW (No GND)] {:.4} vs {:.4} ({:+.3}%)",
            m_cpw.z0_ohm,
            exact_cpw,
            (m_cpw.z0_ohm - exact_cpw) / exact_cpw * 100.0
        );
        assert!(
            ((m_cpw.z0_ohm - exact_cpw) / exact_cpw).abs() < 0.015,
            "Ungrounded CPW vs Wen exact: expected {:.4}, got {:.4}",
            exact_cpw,
            m_cpw.z0_ohm
        );

        let m_cpw_diff = solve_forward_2d(
            &geom_cpw,
            ImpedanceTargetMode::Differential,
            6.0 * MM_PER_MIL,
            5.0 * MM_PER_MIL,
            Some(6.0 * MM_PER_MIL),
            Some(ImpedanceTopology::CoplanarWaveguide),
        );
        assert!(
            m_cpw_diff.converged && m_cpw_diff.zdiff_ohm > 60.0 && m_cpw_diff.zdiff_ohm < 220.0,
            "Ungrounded Diff CPW sanity: got {:.2} ohm",
            m_cpw_diff.zdiff_ohm
        );

        // 2. Embedded Coplanar Waveguide with Ground (Embedded CPWG)
        let geom_emb = LayerGeometry {
            layer_index: 1,
            layer_name: "SIG1".into(),
            is_outer_top: false,
            is_outer_bottom: false,
            trace_thickness_mm: 0.035,
            lower_slabs: vec![DielectricSlab {
                thickness_mm: 0.15,
                dk: 4.2,
                df: 0.02,
            }],
            upper_slabs: vec![DielectricSlab {
                thickness_mm: 0.12,
                dk: 4.2,
                df: 0.02,
            }],
            has_upper_ref: false,
            has_lower_ref: true,
            ref_plane_1: Some("GND".into()),
            ref_plane_2: None,
            solder_mask_c1_mm: 0.0,
            solder_mask_c2_mm: 0.0,
            solder_mask_c3_mm: 0.0,
            solder_mask_dk: 3.8,
            etch_angle_deg: 80.0,
            nominal_dk: 4.2,
            h1_mm: 0.15,
            h2_mm: 0.0,
            detected_topology: ImpedanceTopology::EmbeddedMicrostrip,
        };
        let m_emb = solve_forward_2d(
            &geom_emb,
            ImpedanceTargetMode::SingleEnded,
            6.0 * MM_PER_MIL,
            0.0,
            None,
            Some(ImpedanceTopology::EmbeddedMicrostrip),
        );
        let m_emb_cpw = solve_forward_2d(
            &geom_emb,
            ImpedanceTargetMode::SingleEnded,
            6.0 * MM_PER_MIL,
            0.0,
            Some(4.0 * MM_PER_MIL),
            Some(ImpedanceTopology::EmbeddedCoplanar),
        );
        assert!(
            m_emb_cpw.converged && m_emb_cpw.z0_ohm < m_emb.z0_ohm - 1.5,
            "Embedded CPWG must lower Z0 relative to Embedded MS: emb={:.2}, emb_cpw={:.2}",
            m_emb.z0_ohm,
            m_emb_cpw.z0_ohm
        );

        // 3. Broadside-Coupled Stripline & Broadside-Coupled Microstrip (exact 2x2 Maxwell matrix)
        let geom_bs = LayerGeometry {
            layer_index: 2,
            layer_name: "SIG1".into(),
            is_outer_top: false,
            is_outer_bottom: false,
            trace_thickness_mm: 0.7 * MM_PER_MIL,
            lower_slabs: vec![DielectricSlab {
                thickness_mm: 5.0 * MM_PER_MIL,
                dk: 4.2,
                df: 0.02,
            }],
            upper_slabs: vec![DielectricSlab {
                thickness_mm: 5.0 * MM_PER_MIL,
                dk: 4.2,
                df: 0.02,
            }],
            has_upper_ref: true,
            has_lower_ref: true,
            ref_plane_1: Some("GND1".into()),
            ref_plane_2: Some("GND2".into()),
            solder_mask_c1_mm: 0.02,
            solder_mask_c2_mm: 0.015,
            solder_mask_c3_mm: 0.015,
            solder_mask_dk: 3.8,
            etch_angle_deg: 80.0,
            nominal_dk: 4.2,
            h1_mm: 5.0 * MM_PER_MIL,
            h2_mm: 5.0 * MM_PER_MIL,
            detected_topology: ImpedanceTopology::Stripline,
        };
        let bs_tight = solve_forward_2d(
            &geom_bs,
            ImpedanceTargetMode::Differential,
            5.0 * MM_PER_MIL,
            3.0 * MM_PER_MIL,
            None,
            Some(ImpedanceTopology::BroadsideStripline),
        );
        let bs_loose = solve_forward_2d(
            &geom_bs,
            ImpedanceTargetMode::Differential,
            5.0 * MM_PER_MIL,
            7.0 * MM_PER_MIL,
            None,
            Some(ImpedanceTopology::BroadsideStripline),
        );
        println!(
            "[BEM Broadside Stripline] tight(Sv=3mil): Zdiff={:.2} ohm (k={:.1}%) | loose(Sv=7mil): Zdiff={:.2} ohm (k={:.1}%)",
            bs_tight.zdiff_ohm, bs_tight.coupling_pct, bs_loose.zdiff_ohm, bs_loose.coupling_pct
        );
        assert!(
            bs_tight.converged && bs_loose.converged && bs_loose.zdiff_ohm > bs_tight.zdiff_ohm + 15.0,
            "Broadside stripline Zdiff must increase strongly with vertical separation: tight={:.2}, loose={:.2}",
            bs_tight.zdiff_ohm,
            bs_loose.zdiff_ohm
        );
        assert!(
            bs_tight.coupling_pct > 25.0 && bs_tight.coupling_pct > bs_loose.coupling_pct,
            "Broadside stripline must have strong vertical coupling: tight={:.1}%, loose={:.1}%",
            bs_tight.coupling_pct,
            bs_loose.coupling_pct
        );

        let bs_ms = solve_forward_2d(
            &geom_bs,
            ImpedanceTargetMode::Differential,
            5.0 * MM_PER_MIL,
            4.0 * MM_PER_MIL,
            None,
            Some(ImpedanceTopology::BroadsideMicrostrip),
        );
        println!(
            "[BEM Broadside Microstrip] Zdiff={:.2} ohm, Zcomm={:.2} ohm, k={:.1}%, Er={:.3}",
            bs_ms.zdiff_ohm, bs_ms.zcomm_ohm, bs_ms.coupling_pct, bs_ms.er_eff
        );
        assert!(
            bs_ms.converged && bs_ms.zdiff_ohm > bs_tight.zdiff_ohm && bs_ms.zcomm_ohm > 20.0,
            "Broadside microstrip sanity: Zdiff={:.2}, Zcomm={:.2}",
            bs_ms.zdiff_ohm,
            bs_ms.zcomm_ohm
        );
    }

    #[test]
    fn test_per_layer_overrides_and_physical_compatibility() {
        let presets = get_builtin_presets();
        let p6 = presets
            .iter()
            .find(|p| p.layer_count == 6)
            .expect("6-layer preset exists");
        let opts = SolverOptions::default();

        // Collect all signal layer geometries on the 6-layer board (TOP, SIG1/L3, BOTTOM)
        let sig_geoms: Vec<LayerGeometry> = p6
            .layers
            .iter()
            .enumerate()
            .filter(|(_, l)| l.role == StackupLayerRole::Signal)
            .filter_map(|(i, _)| extract_layer_geometry(&p6.layers, i, &opts))
            .collect();
        assert!(sig_geoms.len() >= 3, "6L preset must have >= 3 signal layers");

        let top_g = &sig_geoms[0];
        let inner_g = sig_geoms
            .iter()
            .find(|g| g.layer_class() == LayerPhysicalClass::InnerStripline)
            .expect("6L preset must have an inner stripline layer");
        let bot_g = sig_geoms.last().unwrap();

        assert_eq!(top_g.layer_class(), LayerPhysicalClass::Outer);
        assert_eq!(bot_g.layer_class(), LayerPhysicalClass::Outer);

        // 1. Per-layer overrides: TOP = Uncoated Microstrip, Inner = Coplanar Stripline (G=5mil), BOTTOM = Auto (Coated Microstrip)
        let mut overrides = std::collections::HashMap::new();
        overrides.insert(
            top_g.layer_name.clone(),
            LayerTopologyOverride {
                topology: ImpedanceTopology::Microstrip,
                coplanar_gap_mm: None,
            },
        );
        overrides.insert(
            inner_g.layer_name.clone(),
            LayerTopologyOverride {
                topology: ImpedanceTopology::CoplanarStripline,
                coplanar_gap_mm: Some(5.0 * MM_PER_MIL),
            },
        );

        let rule = ImpedanceRuleConfig {
            id: "r50".into(),
            name: "50OHM".into(),
            mode: ImpedanceTargetMode::SingleEnded,
            target_ohm: 50.0,
            preferred_spacing_mm: None,
            spacing_ratio: None,
            coplanar_gap_mm: None,
            topology_override: None,
            layer_overrides: overrides,
            enabled: true,
            create_spacing_cset: false,
            spacing_multiplier: 3.0,
            description: String::new(),
        };

        let c_top = synthesize_rule_for_layer(top_g, &rule, &opts, None, None, true);
        let c_inner = synthesize_rule_for_layer(inner_g, &rule, &opts, None, None, true);
        let c_bot = synthesize_rule_for_layer(bot_g, &rule, &opts, None, None, true);

        assert_eq!(c_top.topology, ImpedanceTopology::Microstrip);
        assert_eq!(c_inner.topology, ImpedanceTopology::CoplanarStripline);
        assert!(c_inner.coplanar_gap_mm.is_some());
        assert_eq!(c_bot.topology, ImpedanceTopology::CoatedMicrostrip);
        assert!(c_bot.coplanar_gap_mm.is_none());

        // 2. Physical compatibility guard: forcing bare Microstrip rule-wide must NOT corrupt inner stripline layers!
        let mut bad_rule = rule.clone();
        bad_rule.layer_overrides.clear();
        bad_rule.topology_override = Some(ImpedanceTopology::Microstrip);
        let c_top_bad = synthesize_rule_for_layer(top_g, &bad_rule, &opts, None, None, true);
        let c_inner_bad = synthesize_rule_for_layer(inner_g, &bad_rule, &opts, None, None, true);
        assert_eq!(c_top_bad.topology, ImpedanceTopology::Microstrip);
        assert_eq!(
            c_inner_bad.topology, inner_g.detected_topology,
            "Inner layer must ignore incompatible outer Microstrip override"
        );
    }
}
