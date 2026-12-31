use std::collections::{BTreeMap, BTreeSet, HashMap, HashSet};

#[derive(Debug, Clone, Default)]
pub struct StepCleanReport {
    #[allow(dead_code)]
    pub total_solids: usize,
    /// Number of logo solid bodies or merged logo glyph islands removed.
    pub removed_bodies: usize,
    /// Number of merged B-Rep logo faces removed (when logo was merged into the main solid).
    #[allow(dead_code)]
    pub removed_faces: usize,
    pub modified: bool,
}

#[derive(Debug, Clone)]
struct SolidMetrics {
    id: u64,
    name: String,
    size: [f64; 3],
    point_count: usize,
    face_count: usize,
    /// Canonical unit normal along which this solid has minimum thickness.
    plane_normal: [f64; 3],
    /// Midpoint projection `0.5 * (d_min + d_max)` along `plane_normal`.
    plane_mid: f64,
    /// True oriented thickness `d_max - d_min` along `plane_normal` (accounts for tilted planes & circles).
    thin_thickness: f64,
    /// Smaller in-plane oriented extent perpendicular to `plane_normal`.
    in_plane_mid: f64,
    /// Larger in-plane oriented extent perpendicular to `plane_normal`.
    in_plane_max: f64,
    /// Oriented bounding-box volume (`thin_thickness * in_plane_mid * in_plane_max`).
    oriented_volume: f64,
}

/// Byte-safe wrapper around [`clean_lceda_logo_from_step`] that handles both UTF-8
/// and legacy GBK / ISO-8859-1 encoded STEP files (common in SolidWorks / EasyEDA exports)
/// without losing or corrupting any non-ASCII header/entity name bytes.
pub fn clean_lceda_logo_from_step_bytes(raw: &[u8]) -> (Vec<u8>, StepCleanReport) {
    if let Ok(utf8) = std::str::from_utf8(raw) {
        let (cleaned, report) = clean_lceda_logo_from_step(utf8);
        return (cleaned.into_bytes(), report);
    }
    let latin1: String = raw.iter().map(|&b| b as char).collect();
    let (cleaned, report) = clean_lceda_logo_from_step(&latin1);
    if !report.modified {
        return (raw.to_vec(), report);
    }
    let out_bytes: Vec<u8> = cleaned.chars().map(|c| c as u8).collect();
    (out_bytes, report)
}

/// Conservatively removes paper-thin LCEDA / EasyEDA 3D logo extrusions from ISO-10303-21
/// STEP files while keeping all real mechanical/electrical solid bodies, pins, Pin-1 dimples,
/// and B-Rep topology 100% watertight and intact.
///
/// Handles BOTH real-world EasyEDA/SolidWorks STEP logo representations:
/// 1. **Separate solid bodies** (`Merge result = OFF`, e.g. C165948, C2913202):
///    Coplanar clusters (`>= 4`) of paper-thin (`<= 0.025 mm`) glyph-sized (`<= 4.5 mm`)
///    `MANIFOLD_SOLID_BREP` bodies, or explicit `LCEDA`/`EasyEDA`-named thin bodies (`<= 0.06 mm`).
/// 2. **Merged B-Rep boss extrusions** (`Merge result = ON`, e.g. C207642, C125897):
///    Connected face islands attached to inner `FACE_BOUND`s of a planar host `ADVANCED_FACE`
///    forming a cluster (`>= 6` glyphs, including complex glyphs with `>= 15` faces) of uniform
///    paper-thin (`<= 0.025 mm`) extrusions. Surgically heals the host face by removing only the
///    logo `FACE_BOUND`s and removes the island faces from `CLOSED_SHELL`, leaving a 100%
///    watertight B-Rep solid.
pub fn clean_lceda_logo_from_step(step_text: &str) -> (String, StepCleanReport) {
    let Some((header_part, data_body, footer_part)) = split_step_sections(step_text) else {
        return (step_text.to_string(), StepCleanReport::default());
    };

    let statements = parse_step_statements(data_body);
    let mut entity_map: HashMap<u64, &str> = HashMap::with_capacity(statements.len());
    let mut msb_ids: Vec<(u64, String)> = Vec::new();

    for stmt in &statements {
        if let Some((id, rhs)) = split_entity_def(stmt) {
            entity_map.insert(id, rhs);
            if rhs.starts_with("MANIFOLD_SOLID_BREP") {
                msb_ids.push((id, extract_first_quoted(rhs).unwrap_or_default()));
            }
        }
    }

    let total_solids = msb_ids.len();
    if total_solids == 0 {
        return (step_text.to_string(), StepCleanReport::default());
    }

    // Pass 1: Detect separate paper-thin LCEDA logo MANIFOLD_SOLID_BREP bodies
    let removed_solids = if total_solids > 1 {
        detect_separate_logo_solids(&msb_ids, &entity_map)
    } else {
        BTreeSet::new()
    };

    // Pass 2: Detect merged LCEDA logo boss-extrusion islands inside surviving CLOSED_SHELLs
    let (host_removed_bounds, removed_faces, removed_merged_islands) =
        detect_merged_logo_islands(&entity_map);

    if removed_solids.is_empty() && removed_faces.is_empty() {
        return (
            step_text.to_string(),
            StepCleanReport {
                total_solids,
                removed_bodies: 0,
                removed_faces: 0,
                modified: false,
            },
        );
    }

    // Collect every directly removed geometric entity id for STYLED_ITEM / layer cleanup
    let mut all_removed_geom: BTreeSet<u64> = BTreeSet::new();
    all_removed_geom.extend(removed_solids.iter().copied());
    all_removed_geom.extend(removed_faces.iter().copied());

    // Identify STYLED_ITEMs that style any removed solid or face
    let mut removed_styled_items: BTreeSet<u64> = BTreeSet::new();
    for stmt in &statements {
        if let Some((id, rhs)) = split_entity_def(stmt) {
            if rhs.starts_with("STYLED_ITEM") || rhs.starts_with("OVER_RIDING_STYLED_ITEM") {
                if extract_refs(rhs).iter().any(|r| all_removed_geom.contains(r)) {
                    removed_styled_items.insert(id);
                }
            }
        }
    }

    // Rebuild DATA section safely & watertightly
    let mut out = String::with_capacity(step_text.len());
    out.push_str(header_part);
    out.push('\n');

    for stmt in &statements {
        if let Some((id, rhs)) = split_entity_def(stmt) {
            if removed_styled_items.contains(&id) || removed_solids.contains(&id) {
                continue;
            }
            // Heal planar host ADVANCED_FACE by stripping only the logo FACE_BOUNDs
            if let Some(bounds_to_strip) = host_removed_bounds.get(&id) {
                let rewritten = strip_refs_from_stmt(stmt, bounds_to_strip);
                out.push_str(&rewritten);
                out.push('\n');
                continue;
            }
            // Remove merged logo island faces from CLOSED_SHELL
            if rhs.starts_with("CLOSED_SHELL") && !removed_faces.is_empty() {
                let rewritten = strip_refs_from_stmt(stmt, &removed_faces);
                out.push_str(&rewritten);
                out.push('\n');
                continue;
            }
            // Remove separate logo solids (and any removed faces) from shape/layer representations
            if (rhs.starts_with("ADVANCED_BREP_SHAPE_REPRESENTATION")
                || rhs.starts_with("MANIFOLD_SURFACE_SHAPE_REPRESENTATION")
                || rhs.starts_with("SHAPE_REPRESENTATION")
                || rhs.starts_with("PRESENTATION_LAYER_ASSIGNMENT"))
                && !all_removed_geom.is_empty()
            {
                let rewritten = strip_refs_from_stmt(stmt, &all_removed_geom);
                out.push_str(&rewritten);
                out.push('\n');
                continue;
            }
            // Strip dropped STYLED_ITEMs from presentation representations
            if rhs.starts_with("MECHANICAL_DESIGN_GEOMETRIC_PRESENTATION_REPRESENTATION")
                && !removed_styled_items.is_empty()
            {
                let rewritten = strip_refs_from_stmt(stmt, &removed_styled_items);
                out.push_str(&rewritten);
                out.push('\n');
                continue;
            }
        }
        out.push_str(stmt);
        out.push('\n');
    }

    out.push_str(footer_part);

    // Post-clean structural integrity self-check (never deliver a broken STEP file)
    if !verify_cleaned_step_integrity(
        &out,
        &removed_solids,
        &removed_styled_items,
        &host_removed_bounds,
    ) {
        return (
            step_text.to_string(),
            StepCleanReport {
                total_solids,
                removed_bodies: 0,
                removed_faces: 0,
                modified: false,
            },
        );
    }

    let removed_bodies = removed_solids.len() + removed_merged_islands;
    let removed_faces_count = removed_faces.len();
    (
        out,
        StepCleanReport {
            total_solids,
            removed_bodies,
            removed_faces: removed_faces_count,
            modified: true,
        },
    )
}

fn detect_separate_logo_solids(
    msb_ids: &[(u64, String)],
    entity_map: &HashMap<u64, &str>,
) -> BTreeSet<u64> {
    let total_solids = msb_ids.len();
    let mut metrics: Vec<SolidMetrics> = Vec::with_capacity(total_solids);
    for (id, name) in msb_ids {
        if let Some(m) = compute_solid_metrics(*id, name.clone(), entity_map) {
            metrics.push(m);
        }
    }

    let mut substantial_count = 0usize;
    let mut largest_volume = 0.0f64;
    let mut largest_id = 0u64;
    for m in &metrics {
        let vol = if m.point_count >= 4 && m.in_plane_mid > 1e-6 && m.oriented_volume > 1e-9 {
            m.oriented_volume
        } else {
            m.size[0] * m.size[1] * m.size[2]
        };
        if vol > largest_volume {
            largest_volume = vol;
            largest_id = m.id;
        }
        if m.thin_thickness > 0.03 {
            substantial_count += 1;
        }
    }

    if substantial_count == 0 {
        return BTreeSet::new();
    }

    let mut to_remove: BTreeSet<u64> = BTreeSet::new();

    // Strategy 1: Explicit LCEDA / EasyEDA logo name on a thin solid body (works on arbitrary tilted planes)
    for m in &metrics {
        if m.id == largest_id {
            continue;
        }
        let lower = m.name.to_ascii_lowercase();
        if (lower.contains("lceda") || lower.contains("easyeda")) && m.thin_thickness <= 0.06 {
            to_remove.insert(m.id);
        }
    }

    // Strategy 2: Coplanar cluster (>= 4) of paper-thin glyph-sized solid bodies on ANY plane orientation
    // (handles both axis-aligned faces and sloped/beveled faces such as C2836609 shield clip).
    let mut candidates: Vec<&SolidMetrics> = Vec::new();
    for m in &metrics {
        if m.id == largest_id || m.point_count < 6 {
            continue;
        }
        if m.thin_thickness > 1e-6
            && m.thin_thickness <= 0.025
            && m.in_plane_mid <= 4.5
            && m.in_plane_max <= 4.5
            && m.in_plane_max >= 0.015
        {
            candidates.push(m);
        }
    }

    // Tolerance-based coplanar clustering against cluster representative (no quantization knife-edge,
    // no sign-flip glitches near 0, and supports arbitrarily tilted 3D planes).
    struct PlaneCluster<'a> {
        rep_normal: [f64; 3],
        rep_mid: f64,
        members: Vec<&'a SolidMetrics>,
    }

    let mut clusters: Vec<PlaneCluster<'_>> = Vec::new();
    for m in candidates {
        let mut matched = false;
        for cl in &mut clusters {
            let dot = dot3(cl.rep_normal, m.plane_normal);
            if dot.abs() >= 0.999 {
                let aligned_mid = if dot < 0.0 {
                    -m.plane_mid
                } else {
                    m.plane_mid
                };
                if (cl.rep_mid - aligned_mid).abs() <= 0.05 {
                    cl.members.push(m);
                    matched = true;
                    break;
                }
            }
        }
        if !matched {
            clusters.push(PlaneCluster {
                rep_normal: m.plane_normal,
                rep_mid: m.plane_mid,
                members: vec![m],
            });
        }
    }

    for cl in clusters {
        if cl.members.len() >= 4 {
            // Guard against clusters of simple flat rectangular (6-face) or circular (3-face) pads
            // when real B-Rep faces are present; real LCEDA glyph clusters always have >= 14 faces.
            let has_brep_faces = cl.members.iter().any(|m| m.face_count > 0);
            let max_faces = cl.members.iter().map(|m| m.face_count).max().unwrap_or(0);
            if has_brep_faces && max_faces < 8 {
                continue;
            }
            for m in cl.members {
                to_remove.insert(m.id);
            }
        }
    }

    // Safety guard: never strip all solids
    if to_remove.len() >= total_solids {
        return BTreeSet::new();
    }
    to_remove
}

/// Detects merged paper-thin boss-extruded logo glyph islands on planar `ADVANCED_FACE`s.
/// Returns:
/// - `host_removed_bounds`: map of `host_face_id -> BTreeSet<bound_id>` to heal on host faces
/// - `removed_faces`: set of island `ADVANCED_FACE` ids to strip from `CLOSED_SHELL`
/// - `island_count`: total number of removed logo glyph islands
fn detect_merged_logo_islands(
    entity_map: &HashMap<u64, &str>,
) -> (BTreeMap<u64, BTreeSet<u64>>, BTreeSet<u64>, usize) {
    // Quick pre-check: only build edge-face graphs if at least one planar ADVANCED_FACE has >= 5 FACE_BOUNDs
    // (covers both 13-glyph top logos "cloud+LCEDA+EasyEDA" and 5-glyph bottom logos "LCEDA")
    let mut candidate_hosts: Vec<(u64, Vec<u64>, [f64; 3], f64)> = Vec::new();
    for (&fid, &rhs) in entity_map {
        if !rhs.starts_with("ADVANCED_FACE") {
            continue;
        }
        let refs = extract_refs(rhs);
        let Some(&surf_id) = refs.last() else {
            continue;
        };
        let Some(&surf_rhs) = entity_map.get(&surf_id) else {
            continue;
        };
        if !surf_rhs.starts_with("PLANE") {
            continue;
        }
        let inner_bounds: Vec<u64> = refs
            .iter()
            .copied()
            .filter(|r| {
                entity_map
                    .get(r)
                    .map(|s| s.starts_with("FACE_BOUND"))
                    .unwrap_or(false)
            })
            .collect();
        if inner_bounds.len() < 5 {
            continue;
        }
        if let Some((normal, plane_d)) = extract_plane_frame(surf_rhs, entity_map) {
            candidate_hosts.push((fid, inner_bounds, normal, plane_d));
        }
    }

    if candidate_hosts.is_empty() {
        return (BTreeMap::new(), BTreeSet::new(), 0);
    }

    // Build exact B-Rep bound -> edges, face -> edges, and edge -> faces maps
    let mut bound_edges: HashMap<u64, Vec<u64>> = HashMap::new();
    for (&bid, &rhs) in entity_map {
        if !(rhs.starts_with("FACE_BOUND") || rhs.starts_with("FACE_OUTER_BOUND")) {
            continue;
        }
        let Some(&loop_id) = extract_refs(rhs).first() else {
            continue;
        };
        let Some(&loop_rhs) = entity_map.get(&loop_id) else {
            continue;
        };
        let mut edges = Vec::new();
        for oe_id in extract_refs(loop_rhs) {
            if let Some(&oe_rhs) = entity_map.get(&oe_id) {
                for ec_id in extract_refs(oe_rhs) {
                    if entity_map
                        .get(&ec_id)
                        .map(|s| s.starts_with("EDGE_CURVE"))
                        .unwrap_or(false)
                    {
                        edges.push(ec_id);
                    }
                }
            }
        }
        bound_edges.insert(bid, edges);
    }

    let mut face_edges: HashMap<u64, Vec<u64>> = HashMap::new();
    let mut edge_faces: HashMap<u64, Vec<u64>> = HashMap::new();
    for (&fid, &rhs) in entity_map {
        if !rhs.starts_with("ADVANCED_FACE") {
            continue;
        }
        let mut edges = Vec::new();
        for r in extract_refs(rhs) {
            if let Some(be) = bound_edges.get(&r) {
                for &ec in be {
                    edges.push(ec);
                    edge_faces.entry(ec).or_default().push(fid);
                }
            }
        }
        face_edges.insert(fid, edges);
    }

    // Lazy cache of CARTESIAN_POINTs per EDGE_CURVE
    let mut edge_pts_cache: HashMap<u64, Vec<[f64; 3]>> = HashMap::new();

    let mut host_removed_bounds: BTreeMap<u64, BTreeSet<u64>> = BTreeMap::new();
    let mut removed_faces: BTreeSet<u64> = BTreeSet::new();
    let mut total_islands = 0usize;

    struct IslandCandidate {
        bound_id: u64,
        faces: Vec<u64>,
        /// +1 protruding boss, -1 recessed engraving, 0 flush coplanar split-face patch
        side: i8,
        thickness: f64,
        complexity: usize,
    }

    for (host_fid, inner_bounds, normal, host_d) in candidate_hosts {
        let mut islands: Vec<IslandCandidate> = Vec::new();

        for bid in &inner_bounds {
            let Some(seed_edges) = bound_edges.get(bid) else {
                continue;
            };
            let mut visited: HashSet<u64> = HashSet::new();
            visited.insert(host_fid);
            let mut queue: Vec<u64> = Vec::new();
            for &ec in seed_edges {
                if let Some(adj) = edge_faces.get(&ec) {
                    for &nf in adj {
                        if visited.insert(nf) {
                            queue.push(nf);
                        }
                    }
                }
            }

            let mut comp_faces: Vec<u64> = Vec::new();
            let mut too_large = false;
            while let Some(cur) = queue.pop() {
                comp_faces.push(cur);
                if comp_faces.len() > 120 {
                    too_large = true;
                    break;
                }
                if let Some(edges) = face_edges.get(&cur) {
                    for &ec in edges {
                        if let Some(adj) = edge_faces.get(&ec) {
                            for &nf in adj {
                                if visited.insert(nf) {
                                    queue.push(nf);
                                }
                            }
                        }
                    }
                }
            }

            if too_large || comp_faces.is_empty() {
                continue;
            }

            // Compute island bounds along host normal and in 3D XYZ
            let mut d_min = f64::MAX;
            let mut d_max = f64::MIN;
            let mut xyz_min = [f64::MAX; 3];
            let mut xyz_max = [f64::MIN; 3];
            let mut pt_count = 0usize;

            for &cf in &comp_faces {
                if let Some(edges) = face_edges.get(&cf) {
                    for &ec in edges {
                        let pts = edge_pts_cache
                            .entry(ec)
                            .or_insert_with(|| collect_edge_points(ec, entity_map));
                        for &p in pts.iter() {
                            let d = p[0] * normal[0] + p[1] * normal[1] + p[2] * normal[2];
                            d_min = d_min.min(d);
                            d_max = d_max.max(d);
                            for axis in 0..3 {
                                xyz_min[axis] = xyz_min[axis].min(p[axis]);
                                xyz_max[axis] = xyz_max[axis].max(p[axis]);
                            }
                            pt_count += 1;
                        }
                    }
                }
            }

            if pt_count < 6 || d_min > d_max {
                continue;
            }

            let max_extent = (xyz_max[0] - xyz_min[0])
                .max(xyz_max[1] - xyz_min[1])
                .max(xyz_max[2] - xyz_min[2]);
            if max_extent > 4.5 || max_extent < 0.015 {
                continue;
            }

            let thickness = d_max - d_min;

            // Case A: Flush coplanar split-face logo patch (0-height surface-colored letters)
            if comp_faces.len() == 1
                && thickness <= 0.0002
                && (d_min - host_d).abs() <= 0.002
                && max_extent <= 2.5
                && seed_edges.len() >= 8
            {
                islands.push(IslandCandidate {
                    bound_id: *bid,
                    faces: comp_faces,
                    side: 0,
                    thickness: 0.0,
                    complexity: seed_edges.len(),
                });
                continue;
            }

            // Case B: Paper-thin boss extrusion (+1) or engraving (-1) sitting flush on host_d
            // Skip simple circular dimples (<6 faces, e.g. Pin-1 dot has 3 faces) & rectangular pads (5 faces).
            // Supports ultra-thin 0.0001mm SolidWorks logo extrusions (e.g. C55381750) up to 0.025mm.
            if comp_faces.len() < 6 {
                continue;
            }
            if !(0.00005..=0.025).contains(&thickness) {
                continue;
            }

            let d_min_err = (d_min - host_d).abs();
            let d_max_err = (d_max - host_d).abs();
            let side = if d_min_err <= 0.002 && d_min_err < d_max_err && d_max > host_d + 0.00004 {
                1i8
            } else if d_max_err <= 0.002 && d_max_err < d_min_err && d_min < host_d - 0.00004 {
                -1i8
            } else {
                continue;
            };

            islands.push(IslandCandidate {
                bound_id: *bid,
                faces: comp_faces.clone(),
                side,
                thickness,
                complexity: comp_faces.len(),
            });
        }

        // Group islands by side with tolerance-based thickness clustering (<= 0.002mm),
        // avoiding round-boundary splits at 0.001mm on tilted planes.
        // Covers BOTH 13-glyph top logos ("cloud+LCEDA+EasyEDA") and 5-glyph bottom logos ("LCEDA"),
        // plus flush coplanar surface-printed logos (side == 0, >= 8 edges/glyph, max >= 14 edges).
        let mut by_side: BTreeMap<i8, Vec<usize>> = BTreeMap::new();
        for (idx, isl) in islands.iter().enumerate() {
            by_side.entry(isl.side).or_default().push(idx);
        }

        let mut host_bounds_to_drop: BTreeSet<u64> = BTreeSet::new();
        let mut host_faces_to_drop: BTreeSet<u64> = BTreeSet::new();
        for (side, mut side_indices) in by_side {
            side_indices.sort_by(|&a, &b| islands[a].thickness.total_cmp(&islands[b].thickness));
            let mut thickness_groups: Vec<(f64, Vec<usize>)> = Vec::new();
            for idx in side_indices {
                let t = islands[idx].thickness;
                if let Some((rep_t, group)) = thickness_groups.last_mut() {
                    if (t - *rep_t).abs() <= 0.002 {
                        group.push(idx);
                        continue;
                    }
                }
                thickness_groups.push((t, vec![idx]));
            }

            for (_rep_t, indices) in thickness_groups {
                if indices.len() < 5 {
                    continue;
                }
                let max_complexity = indices
                    .iter()
                    .map(|&i| islands[i].complexity)
                    .max()
                    .unwrap_or(0);
                let min_required_complexity = if side == 0 { 14 } else { 15 };
                if max_complexity < min_required_complexity {
                    continue;
                }
                for i in indices {
                    host_bounds_to_drop.insert(islands[i].bound_id);
                    host_faces_to_drop.extend(islands[i].faces.iter().copied());
                    total_islands += 1;
                }
            }
        }

        if !host_bounds_to_drop.is_empty() {
            // Also drop any secondary inner FACE_BOUND on host_fid touching a dropped island face
            for &bid in &inner_bounds {
                if host_bounds_to_drop.contains(&bid) {
                    continue;
                }
                if let Some(edges) = bound_edges.get(&bid) {
                    let touches_dropped = edges.iter().any(|ec| {
                        edge_faces
                            .get(ec)
                            .map(|fs| fs.iter().any(|f| host_faces_to_drop.contains(f)))
                            .unwrap_or(false)
                    });
                    if touches_dropped {
                        host_bounds_to_drop.insert(bid);
                    }
                }
            }

            host_removed_bounds.insert(host_fid, host_bounds_to_drop);
            removed_faces.extend(host_faces_to_drop);
        }
    }

    (host_removed_bounds, removed_faces, total_islands)
}

fn extract_plane_frame(
    plane_rhs: &str,
    entity_map: &HashMap<u64, &str>,
) -> Option<([f64; 3], f64)> {
    // PLANE('NONE', #axis2_placement_3d)
    // AXIS2_PLACEMENT_3D('NONE', #origin_point, #normal_direction, #ref_direction)
    let axis_id = *extract_refs(plane_rhs).first()?;
    let axis_rhs = *entity_map.get(&axis_id)?;
    if !axis_rhs.starts_with("AXIS2_PLACEMENT_3D") {
        return None;
    }
    let axis_refs = extract_refs(axis_rhs);
    if axis_refs.len() < 2 {
        return None;
    }
    let origin = parse_vec3(entity_map.get(&axis_refs[0])?)?;
    let raw_n = parse_vec3(entity_map.get(&axis_refs[1])?)?;
    let nlen = (raw_n[0] * raw_n[0] + raw_n[1] * raw_n[1] + raw_n[2] * raw_n[2]).sqrt();
    if nlen < 1e-9 {
        return None;
    }
    let n = [raw_n[0] / nlen, raw_n[1] / nlen, raw_n[2] / nlen];
    let d = origin[0] * n[0] + origin[1] * n[1] + origin[2] * n[2];
    Some((n, d))
}

fn collect_edge_points(ec_id: u64, entity_map: &HashMap<u64, &str>) -> Vec<[f64; 3]> {
    let mut pts = Vec::new();
    let mut visited: HashSet<u64> = HashSet::new();
    let mut stack: Vec<u64> = vec![ec_id];
    visited.insert(ec_id);

    while let Some(cur) = stack.pop() {
        let Some(&rhs) = entity_map.get(&cur) else {
            continue;
        };
        if rhs.starts_with("CARTESIAN_POINT") {
            if let Some(p) = parse_vec3(rhs) {
                pts.push(p);
            }
            continue;
        }
        if rhs.starts_with("DIRECTION")
            || rhs.starts_with("VECTOR")
            || rhs.starts_with("AXIS2_PLACEMENT_3D")
            || rhs.starts_with("AXIS1_PLACEMENT")
        {
            continue;
        }
        for rid in extract_refs(rhs) {
            if visited.insert(rid) {
                stack.push(rid);
            }
        }
    }
    pts
}

fn split_step_sections(text: &str) -> Option<(&str, &str, &str)> {
    let data_pos = text.find("DATA;")?;
    let data_start = data_pos + "DATA;".len();
    let endsec_rel = text[data_start..].find("ENDSEC;")?;
    let data_end = data_start + endsec_rel;
    Some((&text[..data_start], &text[data_start..data_end], &text[data_end..]))
}

fn parse_step_statements(data_body: &str) -> Vec<String> {
    let mut out = Vec::new();
    let mut buf = String::new();
    let mut in_quote = false;

    for raw_line in data_body.lines() {
        let trimmed = raw_line.trim();
        if trimmed.is_empty() {
            continue;
        }
        if !buf.is_empty() {
            buf.push(' ');
        }
        for ch in trimmed.chars() {
            buf.push(ch);
            if ch == '\'' {
                in_quote = !in_quote;
            } else if ch == ';' && !in_quote {
                let stmt = buf.trim().to_string();
                if !stmt.is_empty() {
                    out.push(stmt);
                }
                buf.clear();
            }
        }
    }
    let rem = buf.trim();
    if !rem.is_empty() {
        out.push(rem.to_string());
    }
    out
}

fn split_entity_def(stmt: &str) -> Option<(u64, &str)> {
    let rest = stmt.strip_prefix('#')?;
    let eq = rest.find('=')?;
    let id = rest[..eq].trim().parse::<u64>().ok()?;
    let rhs = rest[eq + 1..].trim();
    Some((id, rhs))
}

fn extract_first_quoted(rhs: &str) -> Option<String> {
    let start = rhs.find('\'')? + 1;
    let end = rhs[start..].find('\'')?;
    Some(rhs[start..start + end].to_string())
}

fn extract_refs(text: &str) -> Vec<u64> {
    let mut refs = Vec::new();
    let bytes = text.as_bytes();
    let mut i = 0;
    let mut in_quote = false;
    while i < bytes.len() {
        if bytes[i] == b'\'' {
            in_quote = !in_quote;
            i += 1;
            continue;
        }
        if !in_quote && bytes[i] == b'#' {
            i += 1;
            let start = i;
            while i < bytes.len() && bytes[i].is_ascii_digit() {
                i += 1;
            }
            if i > start {
                if let Ok(num) = text[start..i].parse::<u64>() {
                    refs.push(num);
                }
            }
            continue;
        }
        i += 1;
    }
    refs
}

fn parse_vec3(rhs: &str) -> Option<[f64; 3]> {
    // CARTESIAN_POINT ( 'NONE', ( x, y, z ) ) ; or DIRECTION ( 'NONE', ( x, y, z ) ) ;
    let inner_start = rhs.rfind('(')?;
    let inner_end = rhs[inner_start + 1..].find(')')?;
    let coords = &rhs[inner_start + 1..inner_start + 1 + inner_end];
    let mut it = coords.split(',');
    let x = it.next()?.trim().parse::<f64>().ok()?;
    let y = it.next()?.trim().parse::<f64>().ok()?;
    let z = it.next()?.trim().parse::<f64>().ok()?;
    if x.is_finite() && y.is_finite() && z.is_finite() {
        Some([x, y, z])
    } else {
        None
    }
}

fn dot3(a: [f64; 3], b: [f64; 3]) -> f64 {
    a[0] * b[0] + a[1] * b[1] + a[2] * b[2]
}

fn cross3(a: [f64; 3], b: [f64; 3]) -> [f64; 3] {
    [
        a[1] * b[2] - a[2] * b[1],
        a[2] * b[0] - a[0] * b[2],
        a[0] * b[1] - a[1] * b[0],
    ]
}

fn normalize3(v: [f64; 3]) -> Option<[f64; 3]> {
    let len = dot3(v, v).sqrt();
    if len < 1e-12 || !len.is_finite() {
        return None;
    }
    Some([v[0] / len, v[1] / len, v[2] / len])
}

/// Extracts `(center, unit_axis, radius)` from `CIRCLE ( 'NONE', #axis2_placement_3d, radius ) ;`.
fn extract_circle_spec(
    circle_rhs: &str,
    entity_map: &HashMap<u64, &str>,
) -> Option<([f64; 3], [f64; 3], f64)> {
    let axis_id = *extract_refs(circle_rhs).first()?;
    let axis_rhs = *entity_map.get(&axis_id)?;
    if !axis_rhs.starts_with("AXIS2_PLACEMENT_3D") {
        return None;
    }
    let axis_refs = extract_refs(axis_rhs);
    if axis_refs.len() < 2 {
        return None;
    }
    let center = parse_vec3(entity_map.get(&axis_refs[0])?)?;
    let axis = normalize3(parse_vec3(entity_map.get(&axis_refs[1])?)?)?;
    let close_paren = circle_rhs.rfind(')')?;
    let comma = circle_rhs[..close_paren].rfind(',')?;
    let radius = circle_rhs[comma + 1..close_paren].trim().parse::<f64>().ok()?;
    if radius.is_finite() && radius > 0.0 {
        Some((center, axis, radius))
    } else {
        None
    }
}

/// Computes the unit eigenvector corresponding to the smallest eigenvalue of the 3x3
/// vertex covariance matrix via Jacobi diagonalization. Used only as a fallback when a
/// solid has no `PLANE` entities (e.g., B-spline caps or simplified point-only geometry).
fn smallest_pca_normal(points: &[[f64; 3]]) -> Option<[f64; 3]> {
    if points.len() < 3 {
        return None;
    }
    let n = points.len() as f64;
    let mut mean = [0.0f64; 3];
    for p in points {
        mean[0] += p[0];
        mean[1] += p[1];
        mean[2] += p[2];
    }
    mean[0] /= n;
    mean[1] /= n;
    mean[2] /= n;

    let mut a = [[0.0f64; 3]; 3];
    for p in points {
        let d = [p[0] - mean[0], p[1] - mean[1], p[2] - mean[2]];
        for r in 0..3 {
            for c in 0..3 {
                a[r][c] += d[r] * d[c];
            }
        }
    }

    let mut v = [[1.0, 0.0, 0.0], [0.0, 1.0, 0.0], [0.0, 0.0, 1.0]];
    for _ in 0..24 {
        let mut p = 0;
        let mut q = 1;
        let mut max_off = a[0][1].abs();
        if a[0][2].abs() > max_off {
            max_off = a[0][2].abs();
            p = 0;
            q = 2;
        }
        if a[1][2].abs() > max_off {
            max_off = a[1][2].abs();
            p = 1;
            q = 2;
        }
        if max_off < 1e-18 {
            break;
        }
        let app = a[p][p];
        let aqq = a[q][q];
        let apq = a[p][q];
        let theta = 0.5 * (2.0 * apq).atan2(aqq - app);
        let c = theta.cos();
        let s = theta.sin();

        let new_app = c * c * app - 2.0 * s * c * apq + s * s * aqq;
        let new_aqq = s * s * app + 2.0 * s * c * apq + c * c * aqq;
        a[p][p] = new_app;
        a[q][q] = new_aqq;
        a[p][q] = 0.0;
        a[q][p] = 0.0;
        for r in 0..3 {
            if r != p && r != q {
                let arp = a[r][p];
                let arq = a[r][q];
                a[r][p] = c * arp - s * arq;
                a[p][r] = a[r][p];
                a[r][q] = s * arp + c * arq;
                a[q][r] = a[r][q];
            }
        }
        for r in 0..3 {
            let vrp = v[r][p];
            let vrq = v[r][q];
            v[r][p] = c * vrp - s * vrq;
            v[r][q] = s * vrp + c * vrq;
        }
    }

    let mut min_col = 0usize;
    if a[1][1] < a[min_col][min_col] {
        min_col = 1;
    }
    if a[2][2] < a[min_col][min_col] {
        min_col = 2;
    }
    normalize3([v[0][min_col], v[1][min_col], v[2][min_col]])
}

fn project_extent(
    points: &[[f64; 3]],
    circles: &[([f64; 3], [f64; 3], f64)],
    dir: [f64; 3],
) -> (f64, f64) {
    let mut d_min = f64::MAX;
    let mut d_max = f64::MIN;
    for &p in points {
        let d = dot3(p, dir);
        if d < d_min {
            d_min = d;
        }
        if d > d_max {
            d_max = d;
        }
    }
    for &(center, axis, radius) in circles {
        let cos_t = dot3(axis, dir);
        let sin_t = (1.0 - cos_t * cos_t).max(0.0).sqrt();
        if sin_t > 1e-4 {
            let cd = dot3(center, dir);
            let ext = radius * sin_t;
            d_min = d_min.min(cd - ext);
            d_max = d_max.max(cd + ext);
        }
    }
    (d_min, d_max)
}

fn compute_solid_metrics(
    root_id: u64,
    name: String,
    entity_map: &HashMap<u64, &str>,
) -> Option<SolidMetrics> {
    let mut visited: HashSet<u64> = HashSet::new();
    let mut stack: Vec<u64> = vec![root_id];
    visited.insert(root_id);

    let mut min = [f64::MAX; 3];
    let mut max = [f64::MIN; 3];
    let mut points: Vec<[f64; 3]> = Vec::new();
    let mut plane_normals: Vec<[f64; 3]> = Vec::new();
    let mut circles: Vec<([f64; 3], [f64; 3], f64)> = Vec::new();
    let mut face_count = 0usize;

    while let Some(cur) = stack.pop() {
        let Some(&rhs) = entity_map.get(&cur) else {
            continue;
        };
        if rhs.starts_with("ADVANCED_FACE") {
            face_count += 1;
        }
        if rhs.starts_with("PLANE") {
            if let Some((n, _)) = extract_plane_frame(rhs, entity_map) {
                if !plane_normals.iter().any(|&ex| dot3(ex, n).abs() > 0.9999) {
                    plane_normals.push(n);
                }
            }
            continue;
        }
        if rhs.starts_with("CIRCLE") {
            if let Some(spec) = extract_circle_spec(rhs, entity_map) {
                circles.push(spec);
            }
            continue;
        }
        if rhs.starts_with("CARTESIAN_POINT") {
            if let Some(p) = parse_vec3(rhs) {
                for axis in 0..3 {
                    min[axis] = min[axis].min(p[axis]);
                    max[axis] = max[axis].max(p[axis]);
                }
                points.push(p);
            }
            continue;
        }
        // Skip orientation/axis definitions so origin & unit vectors don't pollute solid bounds
        if rhs.starts_with("DIRECTION")
            || rhs.starts_with("VECTOR")
            || rhs.starts_with("AXIS2_PLACEMENT_3D")
            || rhs.starts_with("AXIS1_PLACEMENT")
        {
            continue;
        }
        for rid in extract_refs(rhs) {
            if visited.insert(rid) {
                stack.push(rid);
            }
        }
    }

    if points.is_empty() || min[0] > max[0] {
        return None;
    }

    // Build candidate unit normals: cardinal axes + exact CAD PLANE normals (+ PCA fallback if no planes)
    let mut candidate_normals: Vec<[f64; 3]> =
        vec![[1.0, 0.0, 0.0], [0.0, 1.0, 0.0], [0.0, 0.0, 1.0]];
    for n in &plane_normals {
        if !candidate_normals.iter().any(|&ex| dot3(ex, *n).abs() > 0.9999) {
            candidate_normals.push(*n);
        }
    }
    if plane_normals.is_empty() && points.len() >= 6 {
        if let Some(pca_n) = smallest_pca_normal(&points) {
            if !candidate_normals
                .iter()
                .any(|&ex| dot3(ex, pca_n).abs() > 0.9999)
            {
                candidate_normals.push(pca_n);
            }
        }
    }

    let mut best_n = [0.0, 0.0, 1.0];
    let mut best_d_min = 0.0f64;
    let mut best_d_max = f64::MAX;
    let mut best_thickness = f64::MAX;
    for n in candidate_normals {
        let (d_min, d_max) = project_extent(&points, &circles, n);
        let thick = (d_max - d_min).max(0.0);
        if thick < best_thickness {
            best_thickness = thick;
            best_n = n;
            best_d_min = d_min;
            best_d_max = d_max;
        }
    }

    // Canonicalize normal sign by its largest-magnitude coordinate for deterministic diagnostics
    let mut max_axis = 0usize;
    if best_n[1].abs() > best_n[max_axis].abs() {
        max_axis = 1;
    }
    if best_n[2].abs() > best_n[max_axis].abs() {
        max_axis = 2;
    }
    if best_n[max_axis] < 0.0 {
        best_n = [-best_n[0], -best_n[1], -best_n[2]];
        let old_min = best_d_min;
        best_d_min = -best_d_max;
        best_d_max = -old_min;
    }
    let plane_mid = 0.5 * (best_d_min + best_d_max);

    // Compute exact rotation-invariant 2D oriented bounding box in the plane perpendicular to best_n
    let helper = if best_n[0].abs() < 0.9 {
        [1.0, 0.0, 0.0]
    } else {
        [0.0, 1.0, 0.0]
    };
    let u0 = normalize3(cross3(best_n, helper)).unwrap_or([1.0, 0.0, 0.0]);
    let v0 = cross3(best_n, u0);

    let inv_n = 1.0 / points.len() as f64;
    let mut mean_u = 0.0;
    let mut mean_v = 0.0;
    for &p in &points {
        mean_u += dot3(p, u0);
        mean_v += dot3(p, v0);
    }
    mean_u *= inv_n;
    mean_v *= inv_n;

    let mut cov_uu = 0.0;
    let mut cov_uv = 0.0;
    let mut cov_vv = 0.0;
    for &p in &points {
        let du = dot3(p, u0) - mean_u;
        let dv = dot3(p, v0) - mean_v;
        cov_uu += du * du;
        cov_uv += du * dv;
        cov_vv += dv * dv;
    }
    let theta = 0.5 * (2.0 * cov_uv).atan2(cov_uu - cov_vv);
    let ct = theta.cos();
    let st = theta.sin();
    let u = [
        ct * u0[0] + st * v0[0],
        ct * u0[1] + st * v0[1],
        ct * u0[2] + st * v0[2],
    ];
    let v = [
        -st * u0[0] + ct * v0[0],
        -st * u0[1] + ct * v0[1],
        -st * u0[2] + ct * v0[2],
    ];

    let (u_min, u_max) = project_extent(&points, &circles, u);
    let (v_min, v_max) = project_extent(&points, &circles, v);
    let span_u = (u_max - u_min).max(0.0);
    let span_v = (v_max - v_min).max(0.0);
    let in_plane_mid = span_u.min(span_v);
    let in_plane_max = span_u.max(span_v);

    Some(SolidMetrics {
        id: root_id,
        name,
        size: [max[0] - min[0], max[1] - min[1], max[2] - min[2]],
        point_count: points.len(),
        face_count,
        plane_normal: best_n,
        plane_mid,
        thin_thickness: best_thickness,
        in_plane_mid,
        in_plane_max,
        oriented_volume: best_thickness * in_plane_mid * in_plane_max,
    })
}

/// Removes every `#id` present in `remove_ids` from parenthesized lists inside a STEP statement,
/// fixing commas cleanly (`( #1, #2, #3 )` -> `( #1, #3 )`).
fn strip_refs_from_stmt(stmt: &str, remove_ids: &BTreeSet<u64>) -> String {
    let mut out = String::with_capacity(stmt.len());
    let bytes = stmt.as_bytes();
    let mut i = 0;
    let mut in_quote = false;
    let mut eq_seen = false;

    while i < bytes.len() {
        let b = bytes[i];
        if b == b'\'' {
            in_quote = !in_quote;
            out.push('\'');
            i += 1;
            continue;
        }
        if !in_quote && b == b'=' {
            eq_seen = true;
            out.push('=');
            i += 1;
            continue;
        }
        if eq_seen && !in_quote && b == b'#' {
            let hash_pos = i;
            i += 1;
            let num_start = i;
            while i < bytes.len() && bytes[i].is_ascii_digit() {
                i += 1;
            }
            if i > num_start {
                if let Ok(id) = stmt[num_start..i].parse::<u64>() {
                    if remove_ids.contains(&id) {
                        // Trim preceding whitespace and comma if present, or skip following comma
                        let trimmed_len = out.trim_end().len();
                        if trimmed_len > 0 && out.as_bytes()[trimmed_len - 1] == b',' {
                            out.truncate(trimmed_len - 1);
                        } else {
                            // First element in list: consume trailing spaces and single comma + spaces if next
                            let mut j = i;
                            while j < bytes.len() && bytes[j].is_ascii_whitespace() {
                                j += 1;
                            }
                            if j < bytes.len() && bytes[j] == b',' {
                                j += 1;
                                while j < bytes.len() && bytes[j] == b' ' {
                                    j += 1;
                                }
                                i = j;
                            }
                        }
                        continue;
                    }
                }
            }
            out.push_str(&stmt[hash_pos..i]);
            continue;
        }
        if let Some(ch) = stmt[i..].chars().next() {
            out.push(ch);
            i += ch.len_utf8();
        } else {
            break;
        }
    }

    // Clean up any leftover "( ," or ", )" edge cases
    out.replace("( ,", "( ").replace("(,", "(").replace(", )", " )")
}

/// Fast structural self-check on the rewritten STEP output to guarantee:
/// - Section markers remain valid
/// - No dangling references to removed `MANIFOLD_SOLID_BREP` or `STYLED_ITEM` entities
/// - Every `ADVANCED_BREP_SHAPE_REPRESENTATION` still retains at least one surviving solid
/// - Every modified host `ADVANCED_FACE` still retains its `FACE_OUTER_BOUND`
/// - Every surviving `CLOSED_SHELL` retains >= 4 faces
fn verify_cleaned_step_integrity(
    cleaned_step: &str,
    removed_solids: &BTreeSet<u64>,
    removed_styled_items: &BTreeSet<u64>,
    host_removed_bounds: &BTreeMap<u64, BTreeSet<u64>>,
) -> bool {
    let Some((_, data_body, footer)) = split_step_sections(cleaned_step) else {
        return false;
    };
    if !footer.contains("END-ISO-10303-21;") {
        return false;
    }

    let statements = parse_step_statements(data_body);
    let mut surviving_solids: HashSet<u64> = HashSet::new();
    let mut entity_map: HashMap<u64, &str> = HashMap::with_capacity(statements.len());

    for stmt in &statements {
        if let Some((id, rhs)) = split_entity_def(stmt) {
            entity_map.insert(id, rhs);
            if rhs.starts_with("MANIFOLD_SOLID_BREP") {
                surviving_solids.insert(id);
            }
        }
    }

    if surviving_solids.is_empty() {
        return false;
    }

    // Check every modified host face still retains a FACE_OUTER_BOUND
    for &host_fid in host_removed_bounds.keys() {
        let Some(&rhs) = entity_map.get(&host_fid) else {
            return false;
        };
        let has_outer = extract_refs(rhs).iter().any(|r| {
            entity_map
                .get(r)
                .map(|s| s.starts_with("FACE_OUTER_BOUND"))
                .unwrap_or(false)
        });
        if !has_outer {
            return false;
        }
    }

    // Check representations & closed shells for valid remaining elements and zero dangling refs
    for (&_id, &rhs) in &entity_map {
        if rhs.starts_with("ADVANCED_BREP_SHAPE_REPRESENTATION") {
            let refs = extract_refs(rhs);
            if refs.iter().any(|r| removed_solids.contains(r)) {
                return false;
            }
            if !refs.iter().any(|r| surviving_solids.contains(r)) {
                return false;
            }
        } else if rhs.starts_with("MECHANICAL_DESIGN_GEOMETRIC_PRESENTATION_REPRESENTATION") {
            if extract_refs(rhs)
                .iter()
                .any(|r| removed_styled_items.contains(r))
            {
                return false;
            }
        } else if rhs.starts_with("CLOSED_SHELL") {
            let refs = extract_refs(rhs);
            if refs.len() < 4 && refs.iter().all(|r| entity_map.get(r).map(|s| s.starts_with("ADVANCED_FACE")).unwrap_or(false)) {
                return false;
            }
        }
    }

    true
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn strips_coplanar_paper_thin_logo_cluster_only() {
        let mut step = String::from("ISO-10303-21;\nHEADER;\nENDSEC;\nDATA;\n");
        // Main solid body #10 (10x8x3.25 mm)
        step.push_str("#10 = MANIFOLD_SOLID_BREP ( 'MainBody', #11 ) ;\n");
        step.push_str("#11 = CLOSED_SHELL ( '', ( #12, #13, #14, #15, #16, #17 ) ) ;\n");
        step.push_str("#12 = CARTESIAN_POINT ( '', ( 0.0, 0.0, 0.0 ) ) ;\n");
        step.push_str("#13 = CARTESIAN_POINT ( '', ( 10.0, 0.0, 0.0 ) ) ;\n");
        step.push_str("#14 = CARTESIAN_POINT ( '', ( 10.0, 8.0, 0.0 ) ) ;\n");
        step.push_str("#15 = CARTESIAN_POINT ( '', ( 0.0, 8.0, 3.25 ) ) ;\n");
        step.push_str("#16 = CARTESIAN_POINT ( '', ( 10.0, 8.0, 3.25 ) ) ;\n");
        step.push_str("#17 = CARTESIAN_POINT ( '', ( 0.0, 0.0, 3.25 ) ) ;\n");

        // 5 coplanar 0.001 mm thin LCEDA logo solids at z = 3.250..3.251
        for k in 1..=5u64 {
            let base = k * 100;
            step.push_str(&format!("#{base} = MANIFOLD_SOLID_BREP ( 'Logo[{k}]', #{} ) ;\n", base + 1));
            step.push_str(&format!(
                "#{} = CLOSED_SHELL ( '', ( #{}, #{}, #{}, #{}, #{}, #{} ) ) ;\n",
                base + 1,
                base + 2,
                base + 3,
                base + 4,
                base + 5,
                base + 6,
                base + 7
            ));
            let x0 = k as f64 * 0.5;
            step.push_str(&format!("#{} = CARTESIAN_POINT ( '', ( {x0}, 1.0, 3.250 ) ) ;\n", base + 2));
            step.push_str(&format!("#{} = CARTESIAN_POINT ( '', ( {}, 1.0, 3.250 ) ) ;\n", base + 3, x0 + 0.25));
            step.push_str(&format!("#{} = CARTESIAN_POINT ( '', ( {}, 1.3, 3.250 ) ) ;\n", base + 4, x0 + 0.25));
            step.push_str(&format!("#{} = CARTESIAN_POINT ( '', ( {x0}, 1.3, 3.251 ) ) ;\n", base + 5));
            step.push_str(&format!("#{} = CARTESIAN_POINT ( '', ( {}, 1.3, 3.251 ) ) ;\n", base + 6, x0 + 0.25));
            step.push_str(&format!("#{} = CARTESIAN_POINT ( '', ( {x0}, 1.0, 3.251 ) ) ;\n", base + 7));
            step.push_str(&format!("#{} = STYLED_ITEM ( 'NONE', ( #999 ), #{base} ) ;\n", base + 50));
        }

        step.push_str("#900 = ADVANCED_BREP_SHAPE_REPRESENTATION ( 'TypeC', ( #10, #100, #200, #300, #400, #500, #998 ), #997 ) ;\n");
        step.push_str("#910 = MECHANICAL_DESIGN_GEOMETRIC_PRESENTATION_REPRESENTATION ( '', ( #150, #250, #350, #450, #550, #950 ), #997 ) ;\n");
        step.push_str("ENDSEC;\nEND-ISO-10303-21;\n");

        let (cleaned, report) = clean_lceda_logo_from_step(&step);
        assert!(report.modified);
        assert_eq!(report.removed_bodies, 5);
        assert!(cleaned.contains("( #10, #998 )"), "cleaned={cleaned}");
        assert!(cleaned.contains("( #950 )"), "styled list cleaned={cleaned}");
        assert!(!cleaned.contains("#150 = STYLED_ITEM"));
        assert!(!cleaned.contains("#100 = MANIFOLD_SOLID_BREP"));
    }

    #[test]
    fn preserves_real_pins_with_normal_thickness() {
        let mut step = String::from("ISO-10303-21;\nHEADER;\nENDSEC;\nDATA;\n");
        step.push_str("#10 = MANIFOLD_SOLID_BREP ( 'MainBody', #11 ) ;\n");
        step.push_str("#11 = CLOSED_SHELL ( '', ( #12, #13, #14, #15, #16, #17 ) ) ;\n");
        step.push_str("#12 = CARTESIAN_POINT ( '', ( 0.0, 0.0, 0.0 ) ) ;\n");
        step.push_str("#13 = CARTESIAN_POINT ( '', ( 3.0, 0.0, 0.0 ) ) ;\n");
        step.push_str("#14 = CARTESIAN_POINT ( '', ( 3.0, 3.0, 0.0 ) ) ;\n");
        step.push_str("#15 = CARTESIAN_POINT ( '', ( 0.0, 3.0, 0.75 ) ) ;\n");
        step.push_str("#16 = CARTESIAN_POINT ( '', ( 3.0, 3.0, 0.75 ) ) ;\n");
        step.push_str("#17 = CARTESIAN_POINT ( '', ( 0.0, 0.0, 0.75 ) ) ;\n");

        // 6 coplanar real pins with 0.20 mm thickness (must NOT be removed!)
        for k in 1..=6u64 {
            let base = k * 100;
            step.push_str(&format!("#{base} = MANIFOLD_SOLID_BREP ( 'Pin[{k}]', #{} ) ;\n", base + 1));
            step.push_str(&format!(
                "#{} = CLOSED_SHELL ( '', ( #{}, #{}, #{}, #{}, #{}, #{} ) ) ;\n",
                base + 1,
                base + 2,
                base + 3,
                base + 4,
                base + 5,
                base + 6,
                base + 7
            ));
            step.push_str(&format!("#{} = CARTESIAN_POINT ( '', ( 0.0, 0.0, -0.20 ) ) ;\n", base + 2));
            step.push_str(&format!("#{} = CARTESIAN_POINT ( '', ( 0.2, 0.0, -0.20 ) ) ;\n", base + 3));
            step.push_str(&format!("#{} = CARTESIAN_POINT ( '', ( 0.2, 0.4, -0.20 ) ) ;\n", base + 4));
            step.push_str(&format!("#{} = CARTESIAN_POINT ( '', ( 0.0, 0.4, 0.00 ) ) ;\n", base + 5));
            step.push_str(&format!("#{} = CARTESIAN_POINT ( '', ( 0.2, 0.4, 0.00 ) ) ;\n", base + 6));
            step.push_str(&format!("#{} = CARTESIAN_POINT ( '', ( 0.0, 0.0, 0.00 ) ) ;\n", base + 7));
        }
        step.push_str("#900 = ADVANCED_BREP_SHAPE_REPRESENTATION ( 'QFN', ( #10, #100, #200, #300, #400, #500, #600 ), #998 ) ;\n");
        step.push_str("ENDSEC;\nEND-ISO-10303-21;\n");

        let (_cleaned, report) = clean_lceda_logo_from_step(&step);
        assert!(!report.modified);
        assert_eq!(report.removed_bodies, 0);
    }

    #[test]
    fn cleans_gbk_non_utf8_step_bytes_losslessly() {
        let mut step_bytes = Vec::new();
        step_bytes.extend_from_slice(b"ISO-10303-21;\nHEADER;\nFILE_NAME('");
        step_bytes.extend_from_slice(&[0xB2, 0xE2, 0xCA, 0xD4]);
        step_bytes.extend_from_slice(b".step','',(''),(''),'','','');\nENDSEC;\nDATA;\n");
        step_bytes.extend_from_slice(
            b"#10 = ADVANCED_BREP_SHAPE_REPRESENTATION('R', (#100, #200, #201, #202, #203), #1);\n",
        );
        step_bytes.extend_from_slice(
            b"#100 = MANIFOLD_SOLID_BREP('Body', #101);\n\
              #101 = CLOSED_SHELL('', (#102, #103));\n\
              #102 = CARTESIAN_POINT('', (0.0, 0.0, 0.0));\n\
              #103 = CARTESIAN_POINT('', (10.0, 8.0, 3.25));\n",
        );
        for i in 0..4u64 {
            let base = 200 + i;
            let pbase = 1000 + i * 10;
            let x0 = i as f64 * 0.6;
            step_bytes.extend_from_slice(
                format!(
                    "#{base} = MANIFOLD_SOLID_BREP('Logo{i}', #{pbase});\n\
                     #{pbase} = CLOSED_SHELL('', (#{p1}, #{p2}, #{p3}, #{p4}, #{p5}, #{p6}));\n\
                     #{p1} = CARTESIAN_POINT('', ({x0}, 0.0, 3.250));\n\
                     #{p2} = CARTESIAN_POINT('', ({x1}, 0.0, 3.250));\n\
                     #{p3} = CARTESIAN_POINT('', ({x1}, 0.5, 3.250));\n\
                     #{p4} = CARTESIAN_POINT('', ({x0}, 0.0, 3.251));\n\
                     #{p5} = CARTESIAN_POINT('', ({x1}, 0.5, 3.251));\n\
                     #{p6} = CARTESIAN_POINT('', ({x0}, 0.5, 3.251));\n",
                    x1 = x0 + 0.4,
                    p1 = pbase + 1,
                    p2 = pbase + 2,
                    p3 = pbase + 3,
                    p4 = pbase + 4,
                    p5 = pbase + 5,
                    p6 = pbase + 6,
                )
                .as_bytes(),
            );
        }
        step_bytes.extend_from_slice(b"ENDSEC;\nEND-ISO-10303-21;\n");

        assert!(std::str::from_utf8(&step_bytes).is_err());
        let (out_bytes, rep) = clean_lceda_logo_from_step_bytes(&step_bytes);
        assert!(rep.modified);
        assert_eq!(rep.removed_bodies, 4);
        assert!(out_bytes.windows(4).any(|w| w == [0xB2, 0xE2, 0xCA, 0xD4]));
        assert!(out_bytes.windows(b"(#100)".len()).any(|w| w == b"(#100)"));
    }

    #[test]
    fn strips_tilted_plane_logo_cluster_including_tall_cloud() {
        // Reproduces C2836609: sloped side wall with unit normal n = (0, cos(13.5°), sin(13.5°)) ≈ (0, 0.97223, 0.23401).
        // Small letters have AABB y-span ~0.020mm while the taller cloud has AABB y-span ~0.064mm,
        // even though ALL 5 solids have exact 0.001mm thickness along the sloped plane normal.
        let n = [0.0f64, 0.97223, 0.23401];
        let u = [1.0f64, 0.0, 0.0];
        let v = [0.0f64, -0.23401, 0.97223];
        let d0 = 0.4002f64;
        let thick = 0.001f64;

        let mut step = String::from("ISO-10303-21;\nHEADER;\nENDSEC;\nDATA;\n");
        step.push_str("#10 = MANIFOLD_SOLID_BREP ( 'MainBody', #11 ) ;\n");
        step.push_str("#11 = CLOSED_SHELL ( '', ( #12, #13, #14, #15, #16, #17 ) ) ;\n");
        step.push_str("#12 = CARTESIAN_POINT ( '', ( -3.25, -0.46, 0.0 ) ) ;\n");
        step.push_str("#13 = CARTESIAN_POINT ( '', ( 3.25, -0.46, 0.0 ) ) ;\n");
        step.push_str("#14 = CARTESIAN_POINT ( '', ( 3.25, 0.46, 0.0 ) ) ;\n");
        step.push_str("#15 = CARTESIAN_POINT ( '', ( -3.25, 0.46, 1.22 ) ) ;\n");
        step.push_str("#16 = CARTESIAN_POINT ( '', ( 3.25, 0.46, 1.22 ) ) ;\n");
        step.push_str("#17 = CARTESIAN_POINT ( '', ( -3.25, -0.46, 1.22 ) ) ;\n");

        // 4 small letters + 1 tall cloud (0.37 x 0.27 mm -> AABB y-span ~0.064mm > 0.025mm!)
        let glyphs: [(f64, f64, f64, f64); 5] = [
            (1.30, 0.30, 0.06, 0.08),
            (1.40, 0.30, 0.06, 0.08),
            (1.50, 0.42, 0.06, 0.08),
            (1.60, 0.42, 0.06, 0.08),
            (1.72, 0.26, 0.37, 0.27), // cloud glyph
        ];

        let mut rep_refs = vec!["#10".to_string()];
        for (idx, (u0, v0, w, h)) in glyphs.iter().enumerate() {
            let base = (idx as u64 + 1) * 100;
            rep_refs.push(format!("#{base}"));
            step.push_str(&format!("#{base} = MANIFOLD_SOLID_BREP ( 'Extrude[{idx}]', #{} ) ;\n", base + 1));
            step.push_str(&format!(
                "#{} = CLOSED_SHELL ( '', ( #{}, #{}, #{}, #{}, #{}, #{}, #{} ) ) ;\n",
                base + 1,
                base + 2,
                base + 3,
                base + 4,
                base + 5,
                base + 6,
                base + 7,
                base + 8,
            ));
            let pt = |pu: f64, pv: f64, pd: f64| -> [f64; 3] {
                [
                    pu * u[0] + pv * v[0] + pd * n[0],
                    pu * u[1] + pv * v[1] + pd * n[1],
                    pu * u[2] + pv * v[2] + pd * n[2],
                ]
            };
            let pts = [
                pt(*u0, *v0, d0),
                pt(u0 + w, *v0, d0),
                pt(u0 + w, v0 + h, d0),
                pt(*u0, v0 + h, d0 + thick),
                pt(u0 + w, v0 + h, d0 + thick),
                pt(*u0, *v0, d0 + thick),
            ];
            for (pi, p) in pts.iter().enumerate() {
                step.push_str(&format!(
                    "#{} = CARTESIAN_POINT ( '', ( {:.6}, {:.6}, {:.6} ) ) ;\n",
                    base + 2 + pi as u64,
                    p[0],
                    p[1],
                    p[2]
                ));
            }
            // Include PLANE entity with exact tilted normal
            step.push_str(&format!("#{} = PLANE ( 'NONE', #{} ) ;\n", base + 8, base + 9));
            step.push_str(&format!(
                "#{} = AXIS2_PLACEMENT_3D ( 'NONE', #{}, #{} ) ;\n",
                base + 9,
                base + 10,
                base + 11
            ));
            step.push_str(&format!(
                "#{} = CARTESIAN_POINT ( '', ( {:.6}, {:.6}, {:.6} ) ) ;\n",
                base + 10,
                pts[0][0],
                pts[0][1],
                pts[0][2]
            ));
            step.push_str(&format!(
                "#{} = DIRECTION ( 'NONE', ( {:.6}, {:.6}, {:.6} ) ) ;\n",
                base + 11,
                n[0],
                n[1],
                n[2]
            ));
        }

        step.push_str(&format!(
            "#900 = ADVANCED_BREP_SHAPE_REPRESENTATION ( 'ShieldClip', ( {}, #998 ), #997 ) ;\n",
            rep_refs.join(", ")
        ));
        step.push_str("ENDSEC;\nEND-ISO-10303-21;\n");

        let (cleaned, report) = clean_lceda_logo_from_step(&step);
        assert!(report.modified);
        assert_eq!(report.removed_bodies, 5, "all 5 tilted solids including tall cloud must be removed");
        assert!(cleaned.contains("( #10, #998 )"), "cleaned={cleaned}");
        assert!(!cleaned.contains("#500 = MANIFOLD_SOLID_BREP"), "tall cloud solid must be stripped");

        // Also verify PCA fallback works even without PLANE entities
        let step_no_planes: String = step
            .lines()
            .filter(|l| !l.contains("PLANE (") && !l.contains("AXIS2_PLACEMENT_3D") && !l.contains("DIRECTION"))
            .collect::<Vec<_>>()
            .join("\n")
            + "\n";
        let (cleaned_pca, report_pca) = clean_lceda_logo_from_step(&step_no_planes);
        assert!(report_pca.modified);
        assert_eq!(report_pca.removed_bodies, 5, "PCA fallback must also remove all 5 tilted solids");
        assert!(!cleaned_pca.contains("#500 = MANIFOLD_SOLID_BREP"));
    }

    #[test]
    fn preserves_revolved_cylindrical_solids_with_planar_seam_vertices() {
        // Revolved solids (e.g. cylindrical RF connectors / round pins) often have all CARTESIAN_POINT
        // seam vertices lying in a single symmetry plane (x = 6.0), while CIRCLE entities extend ±radius in X.
        let mut step = String::from("ISO-10303-21;\nHEADER;\nENDSEC;\nDATA;\n");
        step.push_str("#10 = MANIFOLD_SOLID_BREP ( 'MainBody', #11 ) ;\n");
        step.push_str("#11 = CLOSED_SHELL ( '', ( #12, #13, #14, #15, #16, #17 ) ) ;\n");
        step.push_str("#12 = CARTESIAN_POINT ( '', ( 0.0, 0.0, 0.0 ) ) ;\n");
        step.push_str("#13 = CARTESIAN_POINT ( '', ( 10.0, 0.0, 0.0 ) ) ;\n");
        step.push_str("#14 = CARTESIAN_POINT ( '', ( 10.0, 10.0, 0.0 ) ) ;\n");
        step.push_str("#15 = CARTESIAN_POINT ( '', ( 0.0, 10.0, 2.0 ) ) ;\n");
        step.push_str("#16 = CARTESIAN_POINT ( '', ( 10.0, 10.0, 2.0 ) ) ;\n");
        step.push_str("#17 = CARTESIAN_POINT ( '', ( 0.0, 0.0, 2.0 ) ) ;\n");

        // 5 coplanar round pins whose seam vertices all lie at x = 6.000, radius = 0.30 mm around Z axis
        let mut rep_refs = vec!["#10".to_string()];
        for k in 1..=5u64 {
            let base = k * 100;
            rep_refs.push(format!("#{base}"));
            let y0 = k as f64 * 1.0;
            step.push_str(&format!("#{base} = MANIFOLD_SOLID_BREP ( 'RoundPin[{k}]', #{} ) ;\n", base + 1));
            step.push_str(&format!(
                "#{} = CLOSED_SHELL ( '', ( #{}, #{}, #{}, #{}, #{}, #{}, #{} ) ) ;\n",
                base + 1,
                base + 2,
                base + 3,
                base + 4,
                base + 5,
                base + 6,
                base + 7,
                base + 8,
            ));
            step.push_str(&format!("#{} = CARTESIAN_POINT ( '', ( 6.0, {y0}, 0.0 ) ) ;\n", base + 2));
            step.push_str(&format!("#{} = CARTESIAN_POINT ( '', ( 6.0, {}, 0.0 ) ) ;\n", base + 3, y0 + 0.6));
            step.push_str(&format!("#{} = CARTESIAN_POINT ( '', ( 6.0, {y0}, 0.5 ) ) ;\n", base + 4));
            step.push_str(&format!("#{} = CARTESIAN_POINT ( '', ( 6.0, {}, 0.5 ) ) ;\n", base + 5, y0 + 0.6));
            step.push_str(&format!("#{} = CARTESIAN_POINT ( '', ( 6.0, {y0}, 1.0 ) ) ;\n", base + 6));
            step.push_str(&format!("#{} = CARTESIAN_POINT ( '', ( 6.0, {}, 1.0 ) ) ;\n", base + 7, y0 + 0.6));
            step.push_str(&format!("#{} = CIRCLE ( 'NONE', #{}, 0.3 ) ;\n", base + 8, base + 9));
            step.push_str(&format!("#{} = AXIS2_PLACEMENT_3D ( 'NONE', #{}, #{} ) ;\n", base + 9, base + 10, base + 11));
            step.push_str(&format!("#{} = CARTESIAN_POINT ( '', ( 6.0, {}, 0.5 ) ) ;\n", base + 10, y0 + 0.3));
            step.push_str(&format!("#{} = DIRECTION ( 'NONE', ( 0.0, 0.0, 1.0 ) ) ;\n", base + 11));
        }

        step.push_str(&format!(
            "#900 = ADVANCED_BREP_SHAPE_REPRESENTATION ( 'Pins', ( {}, #998 ), #997 ) ;\n",
            rep_refs.join(", ")
        ));
        step.push_str("ENDSEC;\nEND-ISO-10303-21;\n");

        let (_cleaned, report) = clean_lceda_logo_from_step(&step);
        assert!(!report.modified, "round revolved pins with CIRCLE radius must NOT be stripped");
        assert_eq!(report.removed_bodies, 0);
    }

    #[test]
    fn preserves_coplanar_simple_flat_rectangular_pad_solids() {
        // 6 coplanar flat 0.01mm-thick rectangular copper pad solids (6 ADVANCED_FACEs each).
        // Must NOT be mistaken for complex LCEDA glyph solids (which always have >= 14 faces).
        let mut step = String::from("ISO-10303-21;\nHEADER;\nENDSEC;\nDATA;\n");
        step.push_str("#10 = MANIFOLD_SOLID_BREP ( 'MainBody', #11 ) ;\n");
        step.push_str("#11 = CLOSED_SHELL ( '', ( #12, #13, #14, #15, #16, #17 ) ) ;\n");
        step.push_str("#12 = CARTESIAN_POINT ( '', ( 0.0, 0.0, 0.0 ) ) ;\n");
        step.push_str("#13 = CARTESIAN_POINT ( '', ( 10.0, 0.0, 0.0 ) ) ;\n");
        step.push_str("#14 = CARTESIAN_POINT ( '', ( 10.0, 10.0, 0.0 ) ) ;\n");
        step.push_str("#15 = CARTESIAN_POINT ( '', ( 0.0, 10.0, 1.6 ) ) ;\n");
        step.push_str("#16 = CARTESIAN_POINT ( '', ( 10.0, 10.0, 1.6 ) ) ;\n");
        step.push_str("#17 = CARTESIAN_POINT ( '', ( 0.0, 0.0, 1.6 ) ) ;\n");

        let mut rep_refs = vec!["#10".to_string()];
        for k in 1..=6u64 {
            let base = k * 100;
            rep_refs.push(format!("#{base}"));
            let x0 = k as f64 * 1.2;
            step.push_str(&format!("#{base} = MANIFOLD_SOLID_BREP ( 'Pad[{k}]', #{} ) ;\n", base + 1));
            step.push_str(&format!(
                "#{} = CLOSED_SHELL ( '', ( #{}, #{}, #{}, #{}, #{}, #{} ) ) ;\n",
                base + 1,
                base + 10,
                base + 11,
                base + 12,
                base + 13,
                base + 14,
                base + 15
            ));
            for f in 0..6u64 {
                step.push_str(&format!(
                    "#{} = ADVANCED_FACE ( '', ( #{} ), #996, .T. ) ;\n",
                    base + 10 + f,
                    base + 2 + f
                ));
            }
            step.push_str(&format!("#{} = CARTESIAN_POINT ( '', ( {x0}, 1.0, 0.000 ) ) ;\n", base + 2));
            step.push_str(&format!("#{} = CARTESIAN_POINT ( '', ( {}, 1.0, 0.000 ) ) ;\n", base + 3, x0 + 0.9));
            step.push_str(&format!("#{} = CARTESIAN_POINT ( '', ( {}, 1.9, 0.000 ) ) ;\n", base + 4, x0 + 0.9));
            step.push_str(&format!("#{} = CARTESIAN_POINT ( '', ( {x0}, 1.9, 0.010 ) ) ;\n", base + 5));
            step.push_str(&format!("#{} = CARTESIAN_POINT ( '', ( {}, 1.9, 0.010 ) ) ;\n", base + 6, x0 + 0.9));
            step.push_str(&format!("#{} = CARTESIAN_POINT ( '', ( {x0}, 1.0, 0.010 ) ) ;\n", base + 7));
        }

        step.push_str(&format!(
            "#900 = ADVANCED_BREP_SHAPE_REPRESENTATION ( 'Module', ( {}, #998 ), #997 ) ;\n",
            rep_refs.join(", ")
        ));
        step.push_str("ENDSEC;\nEND-ISO-10303-21;\n");

        let (_cleaned, report) = clean_lceda_logo_from_step(&step);
        assert!(!report.modified, "6-face flat rectangular copper pads must NOT be stripped");
        assert_eq!(report.removed_bodies, 0);
    }

    #[test]
    fn cleans_all_real_cached_lceda_logos_both_separate_and_merged() {
        let Ok(appdata) = std::env::var("APPDATA") else {
            return;
        };
        let cache_root = std::path::Path::new(&appdata).join(r"com.boomflow.desktop\lcsc-cache");
        for (code, expected_min_removed) in [
            ("C165948", 18usize), // 13 top separate logo bodies + 5 bottom merged "LCEDA" glyphs
            ("C2913202", 18usize), // 13 top separate logo bodies + 5 bottom merged "LCEDA" glyphs
            ("C207642", 18usize), // 13 top white logo glyphs + 5 bottom gray "LCEDA" glyphs
            ("C125897", 13usize),
            ("C2836609", 18usize), // 13 tilted side separate logo bodies (incl. cloud) + 5 bottom merged "LCEDA"
            ("C55381750", 13usize), // 13 ultra-thin (0.0001mm) merged logo islands
            ("C23922", 18usize),
            ("C2858491", 18usize),
            ("C3013946", 18usize),
            ("C46830", 18usize),
            ("C52941026", 13usize),
            ("C531031", 13usize),
            ("C55160502", 18usize),
            ("C8734", 18usize),
            ("C891005", 18usize),
        ] {
            let dir = cache_root.join(code);
            let Ok(entries) = std::fs::read_dir(&dir) else {
                continue;
            };
            for entry in entries.flatten() {
                if entry.path().extension().and_then(|e| e.to_str()) == Some("step") {
                    let raw = std::fs::read(entry.path()).unwrap();
                    let t0 = std::time::Instant::now();
                    let (cleaned, rep) = clean_lceda_logo_from_step_bytes(&raw);
                    let cleaned_str = String::from_utf8_lossy(&cleaned);
                    let remaining_solids = cleaned_str.matches("MANIFOLD_SOLID_BREP").count();
                    println!(
                        "{code} STEP cleaned in {}ms: {:?} remaining_solids={} (len {} -> {})",
                        t0.elapsed().as_millis(),
                        rep,
                        remaining_solids,
                        raw.len(),
                        cleaned.len()
                    );
                    assert!(rep.modified, "{code} must strip LCEDA logo");
                    assert!(
                        rep.removed_bodies >= expected_min_removed,
                        "{code} expected >= {expected_min_removed} removed logo bodies/islands, got {}",
                        rep.removed_bodies
                    );
                    if code == "C2836609" {
                        assert_eq!(
                            remaining_solids, 1,
                            "C2836609 must remove ALL 13 tilted logo solids including cloud, leaving only main body"
                        );
                    }
                    if code == "C3013946" {
                        assert_eq!(
                            remaining_solids, 12,
                            "C3013946 must remove 13 logo solids and preserve all 12 real solids (incl. revolved RF connector)"
                        );
                    }
                }
            }
        }
    }
}
