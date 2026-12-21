//! Semantic + Geometric OrCAD Schematic Diff Engine.
//!
//! Combines:
//! - `agni/core/diff` two-pass net diff + calibrated near-match rename detection (`RenameEvidence`)
//! - `N00xxx` auto-generated net drift suppression
//! - Electrical/BOM vs cosmetic-layout change stratification
//! - Page alignment & per-page wire/graphic multiset diff.

use std::{
    collections::{BTreeMap, BTreeSet, HashMap, HashSet},
    time::Instant,
};

use super::{dsn::natural_cmp, model::*};

// Calibrated near-match rename thresholds (from agni/core/diff/rename.go)
const MIN_OLD_COV: f64 = 0.70;
const MIN_OLD_COV_SIG: f64 = 0.80;
const MIN_NEW_COV: f64 = 0.35;
const MIN_NEW_COV_SIG: f64 = 0.60;
const MAX_ADDED_SIG_FLOOR: usize = 2;
const MIN_SIG_ENDPOINTS: usize = 2;

/// Movement tolerance in Capture 10-mil units (2.5 units = 25 mil).
const MOVE_TOL_UNITS: f32 = 2.5;

/// Properties excluded from generic property diff because they are either compared explicitly
/// or are internal Capture bookkeeping noise.
fn is_ignored_prop(key: &str) -> bool {
    let up = key.trim().to_ascii_uppercase();
    matches!(
        up.as_str(),
        "PART REFERENCE"
            | "REFERENCE"
            | "VALUE"
            | "PCB FOOTPRINT"
            | "SOURCE PACKAGE"
            | "SOURCE LIBRARY"
            | "IMPLEMENTATION"
            | "IMPLEMENTATION TYPE"
            | "IMPLEMENTATION PATH"
            | "GRAPHIC"
            | "COLOR"
            | "PACK_SHORT"
            | "PART_NUMBER_ID"
            | "ID"
    )
}

fn is_generated_n_net(name: &str) -> bool {
    let b = name.as_bytes();
    b.len() >= 6 && (b[0] == b'N' || b[0] == b'n') && b[1..].iter().all(|c| c.is_ascii_digit())
}

fn is_test_point_ref(refdes: &str) -> bool {
    let up = refdes.trim().to_ascii_uppercase();
    if let Some(rest) = up.strip_prefix("TP") {
        return !rest.is_empty() && rest.bytes().all(|b| b.is_ascii_digit() || b == b'_');
    }
    if up.starts_with("TEST") || up.starts_with("FID") {
        return true;
    }
    false
}

fn norm_page_stem(name: &str) -> String {
    let s = name.trim().to_ascii_uppercase();
    let trimmed = s.trim_start_matches(|c: char| c.is_ascii_digit() || c == '_' || c == '-' || c == '.' || c == ' ');
    if trimmed.is_empty() {
        s
    } else {
        trimmed.to_string()
    }
}

fn merge_bbox(a: Option<[f32; 4]>, b: Option<[f32; 4]>) -> Option<[f32; 4]> {
    match (a, b) {
        (Some(x), Some(y)) => Some([
            x[0].min(y[0]),
            x[1].min(y[1]),
            x[2].max(y[2]),
            x[3].max(y[3]),
        ]),
        (Some(x), None) => Some(x),
        (None, Some(y)) => Some(y),
        (None, None) => None,
    }
}

fn q(v: f32) -> i32 {
    (v * 2.0).round() as i32
}

fn wire_sig(w: &SchWire) -> String {
    let (x1, y1, x2, y2) = (q(w.x1), q(w.y1), q(w.x2), q(w.y2));
    let kind = if w.bus { "B" } else { "W" };
    if (x1, y1) <= (x2, y2) {
        format!("{kind}:{x1}:{y1}:{x2}:{y2}")
    } else {
        format!("{kind}:{x2}:{y2}:{x1}:{y1}")
    }
}

fn prim_sig(p: &SchPrimitive) -> String {
    match p {
        SchPrimitive::Line { x1, y1, x2, y2 } => {
            let (a, b) = ((q(*x1), q(*y1)), (q(*x2), q(*y2)));
            if a <= b {
                format!("L:{}:{}:{}:{}", a.0, a.1, b.0, b.1)
            } else {
                format!("L:{}:{}:{}:{}", b.0, b.1, a.0, a.1)
            }
        }
        SchPrimitive::Rect { x1, y1, x2, y2, filled } => {
            format!(
                "R:{}:{}:{}:{}:{}",
                q(x1.min(*x2)),
                q(y1.min(*y2)),
                q(x1.max(*x2)),
                q(y1.max(*y2)),
                *filled as u8
            )
        }
        SchPrimitive::Ellipse { x1, y1, x2, y2, filled } => {
            format!(
                "E:{}:{}:{}:{}:{}",
                q(x1.min(*x2)),
                q(y1.min(*y2)),
                q(x1.max(*x2)),
                q(y1.max(*y2)),
                *filled as u8
            )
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
            format!(
                "A:{}:{}:{}:{}:{}:{}:{}:{}",
                q(*x1),
                q(*y1),
                q(*x2),
                q(*y2),
                q(*start_x),
                q(*start_y),
                q(*end_x),
                q(*end_y)
            )
        }
        SchPrimitive::Polygon { points, filled } => {
            let pts: Vec<String> = points.iter().map(|[x, y]| format!("{},{}", q(*x), q(*y))).collect();
            format!("PG:{}:{}", *filled as u8, pts.join(";"))
        }
        SchPrimitive::Polyline { points } => {
            let pts: Vec<String> = points.iter().map(|[x, y]| format!("{},{}", q(*x), q(*y))).collect();
            format!("PL:{}", pts.join(";"))
        }
        SchPrimitive::Bezier { points } => {
            let pts: Vec<String> = points.iter().map(|[x, y]| format!("{},{}", q(*x), q(*y))).collect();
            format!("BZ:{}", pts.join(";"))
        }
        SchPrimitive::Text {
            x,
            y,
            text,
            rotation,
            ..
        } => format!("T:{}:{}:{}:{}", q(*x), q(*y), rotation, text.trim()),
    }
}

fn diff_multiset(a: &[String], b: &[String]) -> (u32, u32) {
    let mut map: HashMap<&str, i32> = HashMap::new();
    for s in a {
        *map.entry(s.as_str()).or_insert(0) += 1;
    }
    let mut added = 0u32;
    for s in b {
        if let Some(cnt) = map.get_mut(s.as_str()) {
            if *cnt > 0 {
                *cnt -= 1;
                continue;
            }
        }
        added += 1;
    }
    let removed: u32 = map.values().filter(|&&v| v > 0).map(|&v| v as u32).sum();
    (added, removed)
}

// =============================================================================
// Page Alignment
// =============================================================================

struct PagePair {
    key: String,
    label: String,
    short_label: String,
    page_a_idx: Option<usize>,
    page_b_idx: Option<usize>,
}

fn align_pages(a: &SchDesignDocument, b: &SchDesignDocument) -> (Vec<PagePair>, HashMap<String, String>, HashMap<String, String>) {
    let mut used_b = vec![false; b.pages.len()];
    let mut pairs = Vec::<PagePair>::new();
    let mut map_a: HashMap<String, String> = HashMap::new();
    let mut map_b: HashMap<String, String> = HashMap::new();

    // Pass 1: exact (schematic, name) match (case-insensitive)
    let mut a_matched = vec![None; a.pages.len()];
    for (ai, pa) in a.pages.iter().enumerate() {
        if let Some(bi) = b.pages.iter().enumerate().find_map(|(bi, pb)| {
            if !used_b[bi]
                && pa.schematic.eq_ignore_ascii_case(&pb.schematic)
                && pa.name.eq_ignore_ascii_case(&pb.name)
            {
                Some(bi)
            } else {
                None
            }
        }) {
            a_matched[ai] = Some(bi);
            used_b[bi] = true;
        }
    }

    // Pass 2: exact page name match (ignoring schematic folder rename)
    for (ai, pa) in a.pages.iter().enumerate() {
        if a_matched[ai].is_some() {
            continue;
        }
        if let Some(bi) = b.pages.iter().enumerate().find_map(|(bi, pb)| {
            if !used_b[bi] && pa.name.eq_ignore_ascii_case(&pb.name) {
                Some(bi)
            } else {
                None
            }
        }) {
            a_matched[ai] = Some(bi);
            used_b[bi] = true;
        }
    }

    // Pass 3: unique normalized stem match (e.g. "01_POWER" <-> "02_POWER")
    let mut norm_b_counts: HashMap<String, usize> = HashMap::new();
    for (bi, pb) in b.pages.iter().enumerate() {
        if !used_b[bi] {
            *norm_b_counts.entry(norm_page_stem(&pb.name)).or_insert(0) += 1;
        }
    }
    let mut norm_a_counts: HashMap<String, usize> = HashMap::new();
    for (ai, pa) in a.pages.iter().enumerate() {
        if a_matched[ai].is_none() {
            *norm_a_counts.entry(norm_page_stem(&pa.name)).or_insert(0) += 1;
        }
    }
    for (ai, pa) in a.pages.iter().enumerate() {
        if a_matched[ai].is_some() {
            continue;
        }
        let stem = norm_page_stem(&pa.name);
        if norm_a_counts.get(&stem).copied().unwrap_or(0) == 1
            && norm_b_counts.get(&stem).copied().unwrap_or(0) == 1
        {
            if let Some(bi) = b.pages.iter().enumerate().find_map(|(bi, pb)| {
                if !used_b[bi] && norm_page_stem(&pb.name) == stem {
                    Some(bi)
                } else {
                    None
                }
            }) {
                a_matched[ai] = Some(bi);
                used_b[bi] = true;
            }
        }
    }

    let mut used_keys = HashSet::<String>::new();
    let mut make_key = |base: &str| -> String {
        let mut k = base.to_string();
        let mut n = 2usize;
        while !used_keys.insert(k.clone()) {
            k = format!("{base}#{n}");
            n += 1;
        }
        k
    };

    for (ai, pa) in a.pages.iter().enumerate() {
        if let Some(bi) = a_matched[ai] {
            let pb = &b.pages[bi];
            let key = make_key(&pb.id);
            let label = if pa.name.eq_ignore_ascii_case(&pb.name) {
                pb.name.clone()
            } else {
                format!("{} → {}", pa.name, pb.name)
            };
            map_a.insert(pa.id.clone(), key.clone());
            map_b.insert(pb.id.clone(), key.clone());
            pairs.push(PagePair {
                key,
                label,
                short_label: pb.name.clone(),
                page_a_idx: Some(ai),
                page_b_idx: Some(bi),
            });
        } else {
            let key = make_key(&format!("A:{}", pa.id));
            map_a.insert(pa.id.clone(), key.clone());
            pairs.push(PagePair {
                key,
                label: pa.name.clone(),
                short_label: pa.name.clone(),
                page_a_idx: Some(ai),
                page_b_idx: None,
            });
        }
    }

    for (bi, pb) in b.pages.iter().enumerate() {
        if used_b[bi] {
            continue;
        }
        let key = make_key(&format!("B:{}", pb.id));
        map_b.insert(pb.id.clone(), key.clone());
        pairs.push(PagePair {
            key,
            label: pb.name.clone(),
            short_label: pb.name.clone(),
            page_a_idx: None,
            page_b_idx: Some(bi),
        });
    }

    (pairs, map_a, map_b)
}

// =============================================================================
// Two-Pass + Near-Match Net Diff
// =============================================================================

struct IndexedNet<'a> {
    net: &'a SchNet,
    conns: BTreeSet<String>,
    sig_conns: BTreeSet<String>,
    sig_key: String,
    page_keys: Vec<String>,
    focus_bbox: Option<[f32; 4]>,
}

fn index_nets<'a>(
    design: &'a SchDesignDocument,
    page_key_map: &HashMap<String, String>,
) -> HashMap<String, IndexedNet<'a>> {
    let mut out = HashMap::with_capacity(design.nets.len());
    for net in &design.nets {
        let mut conns = BTreeSet::new();
        let mut sig_conns = BTreeSet::new();
        let mut page_keys_set = BTreeSet::new();
        let mut bbox: Option<[f32; 4]> = None;

        for p in &net.pins {
            if p.refdes.starts_with('#') || p.refdes.is_empty() {
                continue;
            }
            let ep = format!("{}.{}", p.refdes, p.pin);
            conns.insert(ep.clone());
            if !is_test_point_ref(&p.refdes) {
                sig_conns.insert(ep);
            }
            let pk = page_key_map
                .get(&p.page_id)
                .cloned()
                .unwrap_or_else(|| p.page_id.clone());
            page_keys_set.insert(pk);
            let pb = [p.x - 15.0, p.y - 15.0, p.x + 15.0, p.y + 15.0];
            bbox = merge_bbox(bbox, Some(pb));
        }

        let sig_key: String = conns.iter().cloned().collect::<Vec<_>>().join(",");
        let mut page_keys: Vec<String> = page_keys_set.into_iter().collect();
        page_keys.sort_by(|a, b| natural_cmp(a, b));

        out.insert(
            net.name.to_ascii_uppercase(),
            IndexedNet {
                net,
                conns,
                sig_conns,
                sig_key,
                page_keys,
                focus_bbox: bbox,
            },
        );
    }
    out
}

#[derive(Clone, Copy, PartialEq)]
struct RenameScore {
    old_cov_sig: f64,
    old_cov: f64,
    new_cov_sig: f64,
    overlap_sig: usize,
    overlap: usize,
    size_delta: i32,
}

impl RenameScore {
    fn cmp_desc(&self, other: &Self) -> std::cmp::Ordering {
        other
            .old_cov_sig
            .total_cmp(&self.old_cov_sig)
            .then_with(|| other.old_cov.total_cmp(&self.old_cov))
            .then_with(|| other.new_cov_sig.total_cmp(&self.new_cov_sig))
            .then_with(|| other.overlap_sig.cmp(&self.overlap_sig))
            .then_with(|| other.overlap.cmp(&self.overlap))
            .then_with(|| other.size_delta.cmp(&self.size_delta))
    }
}

fn score_near_rename(a: &IndexedNet<'_>, b: &IndexedNet<'_>) -> Option<(RenameScore, SchRenameEvidence)> {
    if a.conns.is_empty() || b.conns.is_empty() || a.sig_conns.len() < MIN_SIG_ENDPOINTS {
        return None;
    }
    let overlap_sig = a.sig_conns.intersection(&b.sig_conns).count();
    if overlap_sig < MIN_SIG_ENDPOINTS {
        return None;
    }
    let overlap = a.conns.intersection(&b.conns).count();
    let old_cov = overlap as f64 / a.conns.len() as f64;
    let old_cov_sig = overlap_sig as f64 / a.sig_conns.len() as f64;
    let new_cov = overlap as f64 / b.conns.len() as f64;
    let new_cov_sig = if b.sig_conns.is_empty() {
        0.0
    } else {
        overlap_sig as f64 / b.sig_conns.len() as f64
    };

    if old_cov_sig < MIN_OLD_COV_SIG
        || old_cov < MIN_OLD_COV
        || new_cov < MIN_NEW_COV
        || new_cov_sig < MIN_NEW_COV_SIG
    {
        return None;
    }
    let max_added = MAX_ADDED_SIG_FLOOR.max(a.sig_conns.len() / 2);
    if b.sig_conns.len().saturating_sub(overlap_sig) > max_added {
        return None;
    }

    let delta = (b.conns.len() as i32 - a.conns.len() as i32).abs();
    let score = RenameScore {
        old_cov_sig,
        old_cov,
        new_cov_sig,
        overlap_sig,
        overlap,
        size_delta: -delta,
    };
    let ev = SchRenameEvidence {
        old_coverage: old_cov,
        old_coverage_significant: old_cov_sig,
        new_coverage_significant: new_cov_sig,
        overlap: overlap as u32,
        overlap_significant: overlap_sig as u32,
        old_endpoints: a.conns.len() as u32,
        new_endpoints: b.conns.len() as u32,
        old_significant: a.sig_conns.len() as u32,
        new_significant: b.sig_conns.len() as u32,
    };
    Some((score, ev))
}

fn diff_nets(
    design_a: &SchDesignDocument,
    design_b: &SchDesignDocument,
    map_a: &HashMap<String, String>,
    map_b: &HashMap<String, String>,
    enable_near_rename: bool,
) -> (Vec<SchNetDiff>, HashMap<(String, String), bool>) {
    let idx_a = index_nets(design_a, map_a);
    let idx_b = index_nets(design_b, map_b);

    let mut out = Vec::<SchNetDiff>::new();
    // Maps (old_net_upper, new_net_upper) -> is_n_drift for exact signature renames
    let mut exact_renames = HashMap::<(String, String), bool>::new();

    // Pass 1: Same-name nets
    let mut deleted_keys = Vec::<String>::new();
    let mut added_keys = Vec::<String>::new();

    for (k, na) in &idx_a {
        if let Some(nb) = idx_b.get(k) {
            let added_pins: Vec<String> = nb.conns.difference(&na.conns).cloned().collect();
            let removed_pins: Vec<String> = na.conns.difference(&nb.conns).cloned().collect();
            let status = if added_pins.is_empty() && removed_pins.is_empty() {
                "unchanged"
            } else {
                "modified"
            };
            let mut page_keys: Vec<String> = na
                .page_keys
                .iter()
                .chain(nb.page_keys.iter())
                .cloned()
                .collect::<BTreeSet<_>>()
                .into_iter()
                .collect();
            page_keys.sort_by(|x, y| natural_cmp(x, y));
            let primary_page_key = page_keys.first().cloned().unwrap_or_default();
            out.push(SchNetDiff {
                name: nb.net.name.clone(),
                old_name: String::new(),
                status: status.to_string(),
                is_global: na.net.is_global || nb.net.is_global,
                pin_count_a: na.conns.len() as u32,
                pin_count_b: nb.conns.len() as u32,
                added_pins,
                removed_pins,
                page_keys,
                primary_page_key,
                focus_bbox: merge_bbox(na.focus_bbox, nb.focus_bbox),
                rename_evidence: None,
            });
        } else {
            deleted_keys.push(k.clone());
        }
    }
    for k in idx_b.keys() {
        if !idx_a.contains_key(k) {
            added_keys.push(k.clone());
        }
    }

    // Pass 2: Exact signature match rename detection (unique non-empty sig on both sides)
    let unique_by_sig = |keys: &[String], idx: &HashMap<String, IndexedNet<'_>>| -> HashMap<String, String> {
        let mut counts: HashMap<&str, usize> = HashMap::new();
        for k in keys {
            let sig = idx[k].sig_key.as_str();
            if !sig.is_empty() {
                *counts.entry(sig).or_insert(0) += 1;
            }
        }
        let mut res = HashMap::new();
        for k in keys {
            let sig = idx[k].sig_key.as_str();
            if !sig.is_empty() && counts.get(sig).copied().unwrap_or(0) == 1 {
                res.insert(sig.to_string(), k.clone());
            }
        }
        res
    };

    let del_by_sig = unique_by_sig(&deleted_keys, &idx_a);
    let add_by_sig = unique_by_sig(&added_keys, &idx_b);
    let mut used_del = HashSet::<String>::new();
    let mut used_add = HashSet::<String>::new();

    for (sig, dk) in &del_by_sig {
        if let Some(ak) = add_by_sig.get(sig) {
            let na = &idx_a[dk];
            let nb = &idx_b[ak];
            let is_drift = (na.net.is_generated || is_generated_n_net(&na.net.name))
                && (nb.net.is_generated || is_generated_n_net(&nb.net.name));
            exact_renames.insert((dk.clone(), ak.clone()), is_drift);
            used_del.insert(dk.clone());
            used_add.insert(ak.clone());

            let mut page_keys: Vec<String> = na
                .page_keys
                .iter()
                .chain(nb.page_keys.iter())
                .cloned()
                .collect::<BTreeSet<_>>()
                .into_iter()
                .collect();
            page_keys.sort_by(|x, y| natural_cmp(x, y));
            let primary_page_key = page_keys.first().cloned().unwrap_or_default();

            out.push(SchNetDiff {
                name: nb.net.name.clone(),
                old_name: na.net.name.clone(),
                status: if is_drift { "n-drift" } else { "renamed" }.to_string(),
                is_global: na.net.is_global || nb.net.is_global,
                pin_count_a: na.conns.len() as u32,
                pin_count_b: nb.conns.len() as u32,
                added_pins: Vec::new(),
                removed_pins: Vec::new(),
                page_keys,
                primary_page_key,
                focus_bbox: merge_bbox(na.focus_bbox, nb.focus_bbox),
                rename_evidence: None,
            });
        }
    }

    // Pass 3: Calibrated Near-Match Rename Detection
    if enable_near_rename {
        let left_del: Vec<&String> = deleted_keys.iter().filter(|k| !used_del.contains(*k)).collect();
        let left_add: Vec<&String> = added_keys.iter().filter(|k| !used_add.contains(*k)).collect();

        // Inverted index of significant endpoints -> added net keys
        let mut by_ep: HashMap<&str, Vec<&String>> = HashMap::new();
        for ak in &left_add {
            for ep in &idx_b[*ak].sig_conns {
                by_ep.entry(ep.as_str()).or_default().push(*ak);
            }
        }

        let mut cands: Vec<(RenameScore, SchRenameEvidence, String, String)> = Vec::new();
        for dk in &left_del {
            let na = &idx_a[*dk];
            if na.sig_conns.len() < MIN_SIG_ENDPOINTS {
                continue;
            }
            let req = ((na.sig_conns.len() as f64 * MIN_OLD_COV_SIG).ceil() as usize).max(MIN_SIG_ENDPOINTS);
            let mut overlap_map: HashMap<&str, usize> = HashMap::new();
            for ep in &na.sig_conns {
                if let Some(list) = by_ep.get(ep.as_str()) {
                    for ak in list {
                        *overlap_map.entry(ak.as_str()).or_insert(0) += 1;
                    }
                }
            }
            for (ak_str, cnt) in overlap_map {
                if cnt < req {
                    continue;
                }
                let nb = &idx_b[ak_str];
                if let Some((sc, ev)) = score_near_rename(na, nb) {
                    cands.push((sc, ev, (*dk).clone(), ak_str.to_string()));
                }
            }
        }

        cands.sort_by(|x, y| {
            x.0.cmp_desc(&y.0)
                .then_with(|| x.2.cmp(&y.2))
                .then_with(|| x.3.cmp(&y.3))
        });

        for (_sc, ev, dk, ak) in cands {
            if used_del.contains(&dk) || used_add.contains(&ak) {
                continue;
            }
            used_del.insert(dk.clone());
            used_add.insert(ak.clone());
            let na = &idx_a[&dk];
            let nb = &idx_b[&ak];
            let added_pins: Vec<String> = nb.conns.difference(&na.conns).cloned().collect();
            let removed_pins: Vec<String> = na.conns.difference(&nb.conns).cloned().collect();
            let mut page_keys: Vec<String> = na
                .page_keys
                .iter()
                .chain(nb.page_keys.iter())
                .cloned()
                .collect::<BTreeSet<_>>()
                .into_iter()
                .collect();
            page_keys.sort_by(|x, y| natural_cmp(x, y));
            let primary_page_key = page_keys.first().cloned().unwrap_or_default();

            out.push(SchNetDiff {
                name: nb.net.name.clone(),
                old_name: na.net.name.clone(),
                status: "renamed-approx".to_string(),
                is_global: na.net.is_global || nb.net.is_global,
                pin_count_a: na.conns.len() as u32,
                pin_count_b: nb.conns.len() as u32,
                added_pins,
                removed_pins,
                page_keys,
                primary_page_key,
                focus_bbox: merge_bbox(na.focus_bbox, nb.focus_bbox),
                rename_evidence: Some(ev),
            });
        }
    }

    // Remaining deleted & added nets
    for dk in deleted_keys {
        if used_del.contains(&dk) {
            continue;
        }
        let na = &idx_a[&dk];
        let primary_page_key = na.page_keys.first().cloned().unwrap_or_default();
        out.push(SchNetDiff {
            name: na.net.name.clone(),
            old_name: String::new(),
            status: "removed".to_string(),
            is_global: na.net.is_global,
            pin_count_a: na.conns.len() as u32,
            pin_count_b: 0,
            added_pins: Vec::new(),
            removed_pins: na.conns.iter().cloned().collect(),
            page_keys: na.page_keys.clone(),
            primary_page_key,
            focus_bbox: na.focus_bbox,
            rename_evidence: None,
        });
    }
    for ak in added_keys {
        if used_add.contains(&ak) {
            continue;
        }
        let nb = &idx_b[&ak];
        let primary_page_key = nb.page_keys.first().cloned().unwrap_or_default();
        out.push(SchNetDiff {
            name: nb.net.name.clone(),
            old_name: String::new(),
            status: "added".to_string(),
            is_global: nb.net.is_global,
            pin_count_a: 0,
            pin_count_b: nb.conns.len() as u32,
            added_pins: nb.conns.iter().cloned().collect(),
            removed_pins: Vec::new(),
            page_keys: nb.page_keys.clone(),
            primary_page_key,
            focus_bbox: nb.focus_bbox,
            rename_evidence: None,
        });
    }

    // Sort: changed first (modified -> added -> removed -> renamed-approx -> renamed -> n-drift -> unchanged)
    let rank = |st: &str| -> u8 {
        match st {
            "modified" => 0,
            "added" => 1,
            "removed" => 2,
            "renamed-approx" => 3,
            "renamed" => 4,
            "n-drift" => 5,
            _ => 6,
        }
    };
    out.sort_by(|a, b| rank(&a.status).cmp(&rank(&b.status)).then_with(|| natural_cmp(&a.name, &b.name)));

    (out, exact_renames)
}

// =============================================================================
// Top-Level Schematic Diff Entry Point
// =============================================================================

pub fn compute_sch_diff(
    design_a: SchDesignDocument,
    design_b: SchDesignDocument,
    enable_near_rename: bool,
) -> SchDiffResult {
    let t0 = Instant::now();

    let (page_pairs, map_a, map_b) = align_pages(&design_a, &design_b);

    // 1. Semantic Net Diff (runs first so exact renames / N-drifts can inform component pin deltas)
    let (nets, exact_renames) = diff_nets(&design_a, &design_b, &map_a, &map_b, enable_near_rename);

    // 2. Index primary page placements by RefDes for geometry & orientation comparison
    let index_placements = |design: &SchDesignDocument, pmap: &HashMap<String, String>| {
        let mut by_ref: HashMap<String, (String, f32, f32, u8, bool, [f32; 4])> = HashMap::new();
        for pg in &design.pages {
            let pk = pmap.get(&pg.id).cloned().unwrap_or_else(|| pg.id.clone());
            for part in &pg.parts {
                if part.refdes.is_empty() {
                    continue;
                }
                by_ref
                    .entry(part.refdes.clone())
                    .or_insert((pk.clone(), part.loc_x, part.loc_y, part.rotation, part.mirrored, part.bbox));
            }
        }
        by_ref
    };
    let place_a = index_placements(&design_a, &map_a);
    let place_b = index_placements(&design_b, &map_b);

    let comp_a_map: HashMap<&str, &SchComponent> = design_a
        .components
        .iter()
        .map(|c| (c.refdes.as_str(), c))
        .collect();
    let comp_b_map: HashMap<&str, &SchComponent> = design_b
        .components
        .iter()
        .map(|c| (c.refdes.as_str(), c))
        .collect();

    let mut all_refs: Vec<String> = comp_a_map
        .keys()
        .chain(comp_b_map.keys())
        .copied()
        .collect::<HashSet<_>>()
        .into_iter()
        .map(String::from)
        .collect();
    all_refs.sort_by(|a, b| natural_cmp(a, b));

    let mut components = Vec::<SchComponentDiff>::with_capacity(all_refs.len());
    let mut page_comp_stats: HashMap<String, (u32, u32, u32, u32, Vec<[f32; 4]>)> = HashMap::new();

    for refdes in all_refs {
        let ca = comp_a_map.get(refdes.as_str()).copied();
        let cb = comp_b_map.get(refdes.as_str()).copied();

        let pages_a: Vec<String> = ca
            .map(|c| {
                c.page_ids
                    .iter()
                    .map(|p| map_a.get(p).cloned().unwrap_or_else(|| p.clone()))
                    .collect::<BTreeSet<_>>()
                    .into_iter()
                    .collect()
            })
            .unwrap_or_default();
        let pages_b: Vec<String> = cb
            .map(|c| {
                c.page_ids
                    .iter()
                    .map(|p| map_b.get(p).cloned().unwrap_or_else(|| p.clone()))
                    .collect::<BTreeSet<_>>()
                    .into_iter()
                    .collect()
            })
            .unwrap_or_default();

        let pa = place_a.get(&refdes);
        let pb = place_b.get(&refdes);
        let primary_page_key = pb
            .map(|x| x.0.clone())
            .or_else(|| pa.map(|x| x.0.clone()))
            .or_else(|| pages_b.first().cloned())
            .or_else(|| pages_a.first().cloned())
            .unwrap_or_default();
        let pos_a = pa.map(|x| [x.1, x.2]);
        let pos_b = pb.map(|x| [x.1, x.2]);
        let focus_bbox = merge_bbox(pa.map(|x| x.5), pb.map(|x| x.5))
            .or_else(|| cb.map(|c| c.primary_bbox))
            .or_else(|| ca.map(|c| c.primary_bbox))
            .unwrap_or([0.0, 0.0, 100.0, 100.0]);

        match (ca, cb) {
            (None, Some(b)) => {
                let entry = page_comp_stats.entry(primary_page_key.clone()).or_default();
                entry.0 += 1;
                entry.4.push(focus_bbox);
                components.push(SchComponentDiff {
                    refdes,
                    status: "added".to_string(),
                    change_kinds: Vec::new(),
                    has_electrical_change: true,
                    value_a: String::new(),
                    value_b: b.value.clone(),
                    footprint_a: String::new(),
                    footprint_b: b.footprint.clone(),
                    part_name_a: String::new(),
                    part_name_b: b.part_name.clone(),
                    is_dnp_a: false,
                    is_dnp_b: b.is_dnp,
                    pages_a,
                    pages_b,
                    primary_page_key,
                    pos_a: None,
                    pos_b,
                    move_dist_mil: 0.0,
                    focus_bbox,
                    property_changes: Vec::new(),
                    pin_net_changes: Vec::new(),
                });
            }
            (Some(a), None) => {
                let entry = page_comp_stats.entry(primary_page_key.clone()).or_default();
                entry.1 += 1;
                entry.4.push(focus_bbox);
                components.push(SchComponentDiff {
                    refdes,
                    status: "removed".to_string(),
                    change_kinds: Vec::new(),
                    has_electrical_change: true,
                    value_a: a.value.clone(),
                    value_b: String::new(),
                    footprint_a: a.footprint.clone(),
                    footprint_b: String::new(),
                    part_name_a: a.part_name.clone(),
                    part_name_b: String::new(),
                    is_dnp_a: a.is_dnp,
                    is_dnp_b: false,
                    pages_a,
                    pages_b,
                    primary_page_key,
                    pos_a,
                    pos_b: None,
                    move_dist_mil: 0.0,
                    focus_bbox,
                    property_changes: Vec::new(),
                    pin_net_changes: Vec::new(),
                });
            }
            (Some(a), Some(b)) => {
                let mut change_kinds = Vec::<String>::new();
                let mut electrical = false;

                if a.value.trim() != b.value.trim() {
                    change_kinds.push("value".to_string());
                    electrical = true;
                }
                if a.footprint.trim() != b.footprint.trim() {
                    change_kinds.push("footprint".to_string());
                    electrical = true;
                }
                if a.part_name.trim() != b.part_name.trim() {
                    change_kinds.push("partName".to_string());
                    electrical = true;
                }
                if a.is_dnp != b.is_dnp {
                    change_kinds.push("dnp".to_string());
                    electrical = true;
                }
                if pages_a != pages_b {
                    change_kinds.push("page".to_string());
                }

                // Compare extra user properties (MPN, Manufacturer, LCSC, Description, etc.)
                let mut prop_changes = Vec::<SchFieldDelta>::new();
                let mut all_prop_keys = BTreeSet::<&str>::new();
                for k in a.properties.keys() {
                    if !is_ignored_prop(k) {
                        all_prop_keys.insert(k.as_str());
                    }
                }
                for k in b.properties.keys() {
                    if !is_ignored_prop(k) {
                        all_prop_keys.insert(k.as_str());
                    }
                }
                for k in all_prop_keys {
                    let va = a.properties.get(k).map(|s| s.trim()).unwrap_or("");
                    let vb = b.properties.get(k).map(|s| s.trim()).unwrap_or("");
                    if va != vb {
                        prop_changes.push(SchFieldDelta {
                            field: k.to_string(),
                            old_val: va.to_string(),
                            new_val: vb.to_string(),
                        });
                    }
                }
                if !prop_changes.is_empty() {
                    change_kinds.push("property".to_string());
                    electrical = true;
                }

                // Compare pin-level connectivity
                let mut pins_a_map: BTreeMap<&str, (&str, &str)> = BTreeMap::new();
                for p in &a.pins {
                    pins_a_map.insert(p.pin.as_str(), (p.net.as_str(), p.name.as_str()));
                }
                let mut pins_b_map: BTreeMap<&str, (&str, &str)> = BTreeMap::new();
                for p in &b.pins {
                    pins_b_map.insert(p.pin.as_str(), (p.net.as_str(), p.name.as_str()));
                }
                let mut all_pins: Vec<&str> = pins_a_map
                    .keys()
                    .chain(pins_b_map.keys())
                    .copied()
                    .collect::<HashSet<_>>()
                    .into_iter()
                    .collect();
                all_pins.sort_by(|x, y| natural_cmp(x, y));

                let mut pin_net_changes = Vec::<SchPinNetDelta>::new();
                let mut has_real_pin_change = false;
                for pin in all_pins {
                    let (na, nm_a) = pins_a_map.get(pin).copied().unwrap_or(("", ""));
                    let (nb, nm_b) = pins_b_map.get(pin).copied().unwrap_or(("", ""));
                    if !na.eq_ignore_ascii_case(nb) {
                        let pair_key = (na.to_ascii_uppercase(), nb.to_ascii_uppercase());
                        let (is_renamed_only, is_n_drift) = match exact_renames.get(&pair_key) {
                            Some(&drift) => (true, drift),
                            None => (false, false),
                        };
                        if !is_n_drift {
                            if !is_renamed_only {
                                has_real_pin_change = true;
                            }
                            pin_net_changes.push(SchPinNetDelta {
                                pin: pin.to_string(),
                                pin_name: if !nm_b.is_empty() {
                                    nm_b.to_string()
                                } else {
                                    nm_a.to_string()
                                },
                                net_a: na.to_string(),
                                net_b: nb.to_string(),
                                is_renamed_only,
                                is_n_drift,
                            });
                        }
                    }
                }
                if has_real_pin_change {
                    change_kinds.push("pins".to_string());
                    electrical = true;
                }

                // Geometry/cosmetic deltas (only when on the same page)
                let mut move_dist_mil = 0.0f32;
                if let (Some(xa), Some(xb)) = (pa, pb) {
                    if xa.0 == xb.0 {
                        let dist_u = (xb.1 - xa.1).hypot(xb.2 - xa.2);
                        move_dist_mil = dist_u * 10.0;
                        if dist_u > MOVE_TOL_UNITS {
                            change_kinds.push("moved".to_string());
                        }
                        if xa.3 != xb.3 {
                            change_kinds.push("rotated".to_string());
                        }
                        if xa.4 != xb.4 {
                            change_kinds.push("mirrored".to_string());
                        }
                    }
                }

                let status = if electrical {
                    "modified"
                } else if !change_kinds.is_empty() {
                    "cosmetic"
                } else {
                    "unchanged"
                };

                if status == "modified" {
                    let entry = page_comp_stats.entry(primary_page_key.clone()).or_default();
                    entry.2 += 1;
                    entry.4.push(focus_bbox);
                } else if status == "cosmetic" {
                    let entry = page_comp_stats.entry(primary_page_key.clone()).or_default();
                    entry.3 += 1;
                }

                components.push(SchComponentDiff {
                    refdes,
                    status: status.to_string(),
                    change_kinds,
                    has_electrical_change: electrical,
                    value_a: a.value.clone(),
                    value_b: b.value.clone(),
                    footprint_a: a.footprint.clone(),
                    footprint_b: b.footprint.clone(),
                    part_name_a: a.part_name.clone(),
                    part_name_b: b.part_name.clone(),
                    is_dnp_a: a.is_dnp,
                    is_dnp_b: b.is_dnp,
                    pages_a,
                    pages_b,
                    primary_page_key,
                    pos_a,
                    pos_b,
                    move_dist_mil,
                    focus_bbox,
                    property_changes: prop_changes,
                    pin_net_changes,
                });
            }
            (None, None) => {}
        }
    }

    // 3. Per-Page Diff Summaries
    let mut pages = Vec::<SchPageDiff>::with_capacity(page_pairs.len());
    for pair in page_pairs {
        let pa = pair.page_a_idx.map(|i| &design_a.pages[i]);
        let pb = pair.page_b_idx.map(|i| &design_b.pages[i]);
        let (c_add, c_rem, c_mod, c_cos, bboxes) = page_comp_stats
            .remove(&pair.key)
            .unwrap_or((0, 0, 0, 0, Vec::new()));

        let (wire_added, wire_removed, graphic_added, graphic_removed) = match (pa, pb) {
            (Some(a), Some(b)) => {
                let wa: Vec<String> = a.wires.iter().map(wire_sig).collect();
                let wb: Vec<String> = b.wires.iter().map(wire_sig).collect();
                let (w_add, w_rem) = diff_multiset(&wa, &wb);
                let ga: Vec<String> = a.graphics.iter().map(prim_sig).collect();
                let gb: Vec<String> = b.graphics.iter().map(prim_sig).collect();
                let (g_add, g_rem) = diff_multiset(&ga, &gb);
                (w_add, w_rem, g_add, g_rem)
            }
            (None, Some(b)) => (b.wires.len() as u32, 0, b.graphics.len() as u32, 0),
            (Some(a), None) => (0, a.wires.len() as u32, 0, a.graphics.len() as u32),
            (None, None) => (0, 0, 0, 0),
        };

        let electrical_changes = c_add + c_rem + c_mod;
        let cosmetic_changes = c_cos + wire_added + wire_removed + graphic_added + graphic_removed;
        let status = match (pa, pb) {
            (None, Some(_)) => "added",
            (Some(_), None) => "removed",
            (Some(_), Some(_)) => {
                if electrical_changes > 0 {
                    "modified"
                } else if cosmetic_changes > 0 {
                    "cosmetic"
                } else {
                    "unchanged"
                }
            }
            (None, None) => "unchanged",
        };

        pages.push(SchPageDiff {
            key: pair.key,
            label: pair.label,
            short_label: pair.short_label,
            status: status.to_string(),
            page_id_a: pa.map(|p| p.id.clone()),
            page_id_b: pb.map(|p| p.id.clone()),
            comp_added: c_add,
            comp_removed: c_rem,
            comp_modified: c_mod,
            comp_cosmetic: c_cos,
            wire_added,
            wire_removed,
            graphic_added,
            graphic_removed,
            electrical_changes,
            cosmetic_changes,
            electrical_bboxes: bboxes,
        });
    }

    // 4. Aggregate Counts
    let mut counts = SchDiffCounts {
        pages_total: pages.len() as u32,
        ..Default::default()
    };
    for pg in &pages {
        match pg.status.as_str() {
            "added" => counts.pages_added += 1,
            "removed" => counts.pages_removed += 1,
            "modified" => counts.pages_changed_electrical += 1,
            "cosmetic" => counts.pages_changed_cosmetic += 1,
            _ => {}
        }
    }
    for c in &components {
        match c.status.as_str() {
            "added" => counts.comp_added += 1,
            "removed" => counts.comp_removed += 1,
            "modified" => counts.comp_modified += 1,
            "cosmetic" => counts.comp_cosmetic += 1,
            _ => counts.comp_unchanged += 1,
        }
    }
    for n in &nets {
        match n.status.as_str() {
            "added" => counts.net_added += 1,
            "removed" => counts.net_removed += 1,
            "modified" => counts.net_modified += 1,
            "renamed" => counts.net_renamed += 1,
            "n-drift" => counts.net_n_drift += 1,
            "renamed-approx" => counts.net_renamed_approx += 1,
            _ => counts.net_unchanged += 1,
        }
    }

    SchDiffResult {
        design_a,
        design_b,
        pages,
        components,
        nets,
        counts,
        elapsed_ms: t0.elapsed().as_secs_f64() * 1000.0,
    }
}
