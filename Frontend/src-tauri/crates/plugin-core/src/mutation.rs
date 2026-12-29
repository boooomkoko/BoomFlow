//! Typed `MutationOp` v1 contracts, permission/capability metadata, and deterministic batch validation.
//!
//! Design v6 §5.2:
//! - Managed sandbox plugins propose `MutationOp[]`; they NEVER execute direct EDA writes.
//! - Unknown ops, invalid `objectKey` handles, non-finite numbers, conflicting duplicate writes,
//!   or batches exceeding `max_ops` are rejected atomically BEFORE any host mutation begins.

use std::collections::{BTreeSet, HashSet};

use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};

use crate::ir::{normalize_zero, validate_object_key, MAX_SAFE_DB_VALUE};
use crate::manifest::Diagnostic;

/// Precondition checked against the live refdes text object before applying `moveRefdes.v1`.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct MoveRefdesExpect {
    pub x_db: f64,
    pub y_db: f64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub rotation: Option<f64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub layer: Option<String>,
    pub locked: bool,
}

/// Target values applied by `moveRefdes.v1`.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct MoveRefdesSet {
    pub x_db: f64,
    pub y_db: f64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub rotation: Option<f64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub layer: Option<String>,
}

/// Explicit target scope for OrCAD Capture `setPartProp.v1` edits.
#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Hash, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum PartPropScope {
    Instance,
    Occurrence,
}

impl PartPropScope {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Instance => "instance",
            Self::Occurrence => "occurrence",
        }
    }
}

/// Versioned managed mutation operations proposed by sandbox plugins and executed by BoomFlow's host `MutationEngine`.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(tag = "op", deny_unknown_fields)]
pub enum MutationOp {
    #[serde(rename = "moveRefdes.v1")]
    MoveRefdesV1 {
        #[serde(rename = "objectKey")]
        object_key: String,
        expect: MoveRefdesExpect,
        set: MoveRefdesSet,
    },
    #[serde(rename = "createVia.v1")]
    CreateViaV1 {
        net: String,
        padstack: String,
        #[serde(rename = "xDb")]
        x_db: f64,
        #[serde(rename = "yDb")]
        y_db: f64,
        #[serde(rename = "startLayer")]
        start_layer: String,
        #[serde(rename = "endLayer")]
        end_layer: String,
    },
    #[serde(rename = "addKeepout.v1")]
    AddKeepoutV1 {
        layer: String,
        #[serde(rename = "keepoutType")]
        keepout_type: String,
        #[serde(rename = "polygonDb")]
        polygon_db: Vec<[f64; 2]>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        net: Option<String>,
    },
    #[serde(rename = "createDiffPair.v1")]
    CreateDiffPairV1 {
        name: String,
        #[serde(rename = "posNet")]
        pos_net: String,
        #[serde(rename = "negNet")]
        neg_net: String,
    },
    #[serde(rename = "setPartProp.v1")]
    SetPartPropV1 {
        #[serde(rename = "objectKey")]
        object_key: String,
        #[serde(rename = "targetScope")]
        target_scope: PartPropScope,
        #[serde(rename = "propName")]
        prop_name: String,
        #[serde(rename = "expectValue", default)]
        expect_value: Option<String>,
        #[serde(rename = "expectExists")]
        expect_exists: bool,
        #[serde(rename = "newValue", default)]
        new_value: Option<String>,
    },
    #[serde(rename = "highlightItems.v1")]
    HighlightItemsV1 {
        #[serde(rename = "objectKeys")]
        object_keys: Vec<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        color: Option<String>,
        #[serde(default)]
        zoom: bool,
    },
}

impl MutationOp {
    /// Canonical versioned operation tag.
    pub fn op_name(&self) -> &'static str {
        match self {
            Self::MoveRefdesV1 { .. } => "moveRefdes.v1",
            Self::CreateViaV1 { .. } => "createVia.v1",
            Self::AddKeepoutV1 { .. } => "addKeepout.v1",
            Self::CreateDiffPairV1 { .. } => "createDiffPair.v1",
            Self::SetPartPropV1 { .. } => "setPartProp.v1",
            Self::HighlightItemsV1 { .. } => "highlightItems.v1",
        }
    }

    /// Host write permission required to apply this operation (`None` for read-only view actions).
    pub fn required_permission(&self) -> Option<&'static str> {
        match self {
            Self::MoveRefdesV1 { .. }
            | Self::CreateViaV1 { .. }
            | Self::AddKeepoutV1 { .. }
            | Self::CreateDiffPairV1 { .. } => Some("allegro.write"),
            Self::SetPartPropV1 { .. } => Some("capture.write"),
            Self::HighlightItemsV1 { .. } => None,
        }
    }

    /// Host capability gate required before applying this operation.
    pub fn required_capability(&self) -> Option<&'static str> {
        match self {
            Self::MoveRefdesV1 { .. } => Some("ops.moveRefdes.v1"),
            Self::CreateViaV1 { .. } => Some("ops.createVia.v1"),
            Self::AddKeepoutV1 { .. } => Some("ops.addKeepout.v1"),
            Self::CreateDiffPairV1 { .. } => Some("ops.createDiffPair.v1"),
            Self::SetPartPropV1 { .. } => Some("ops.setPartProp.v1"),
            Self::HighlightItemsV1 { .. } => Some("ops.highlightItems.v1"),
        }
    }

    /// Returns `true` for operations that mutate the EDA design database.
    pub fn is_write_op(&self) -> bool {
        !matches!(self, Self::HighlightItemsV1 { .. })
    }

    /// Deterministic conflict & sorting key identifying the logical target of this operation.
    pub fn target_key(&self) -> String {
        match self {
            Self::MoveRefdesV1 { object_key, .. } => object_key.trim().to_string(),
            Self::CreateViaV1 {
                net,
                x_db,
                y_db,
                start_layer,
                end_layer,
                ..
            } => format!(
                "via:{}@{:.3},{:.3}:{}:{}",
                net.trim(),
                normalize_zero(*x_db),
                normalize_zero(*y_db),
                start_layer.trim(),
                end_layer.trim()
            ),
            Self::AddKeepoutV1 {
                layer,
                keepout_type,
                polygon_db,
                net,
            } => {
                let pts: Vec<String> = polygon_db
                    .iter()
                    .map(|p| format!("{:.3},{:.3}", normalize_zero(p[0]), normalize_zero(p[1])))
                    .collect();
                format!(
                    "keepout:{}:{}:{}:[{}]",
                    layer.trim(),
                    keepout_type.trim(),
                    net.as_deref().unwrap_or("").trim(),
                    pts.join(";")
                )
            }
            Self::CreateDiffPairV1 { name, .. } => {
                format!("diffpair:{}", name.trim().to_ascii_uppercase())
            }
            Self::SetPartPropV1 {
                object_key,
                target_scope,
                prop_name,
                ..
            } => format!(
                "{}#{}:{}",
                object_key.trim(),
                target_scope.as_str(),
                prop_name.trim()
            ),
            Self::HighlightItemsV1 { object_keys, .. } => {
                let mut sorted: Vec<&str> = object_keys.iter().map(|s| s.trim()).collect();
                sorted.sort_unstable();
                sorted.dedup();
                format!("highlight:{}", sorted.join(","))
            }
        }
    }

    fn sort_rank(&self) -> u8 {
        match self {
            Self::CreateDiffPairV1 { .. } => 1,
            Self::AddKeepoutV1 { .. } => 2,
            Self::CreateViaV1 { .. } => 3,
            Self::MoveRefdesV1 { .. } => 4,
            Self::SetPartPropV1 { .. } => 5,
            Self::HighlightItemsV1 { .. } => 9,
        }
    }

    fn normalized(&self) -> Self {
        match self {
            Self::MoveRefdesV1 {
                object_key,
                expect,
                set,
            } => Self::MoveRefdesV1 {
                object_key: object_key.trim().to_string(),
                expect: MoveRefdesExpect {
                    x_db: normalize_zero(expect.x_db),
                    y_db: normalize_zero(expect.y_db),
                    rotation: expect.rotation.map(normalize_zero),
                    layer: expect.layer.as_ref().map(|s| s.trim().to_string()),
                    locked: expect.locked,
                },
                set: MoveRefdesSet {
                    x_db: normalize_zero(set.x_db),
                    y_db: normalize_zero(set.y_db),
                    rotation: set.rotation.map(normalize_zero),
                    layer: set.layer.as_ref().map(|s| s.trim().to_string()),
                },
            },
            Self::CreateViaV1 {
                net,
                padstack,
                x_db,
                y_db,
                start_layer,
                end_layer,
            } => Self::CreateViaV1 {
                net: net.trim().to_string(),
                padstack: padstack.trim().to_string(),
                x_db: normalize_zero(*x_db),
                y_db: normalize_zero(*y_db),
                start_layer: start_layer.trim().to_string(),
                end_layer: end_layer.trim().to_string(),
            },
            Self::AddKeepoutV1 {
                layer,
                keepout_type,
                polygon_db,
                net,
            } => Self::AddKeepoutV1 {
                layer: layer.trim().to_string(),
                keepout_type: keepout_type.trim().to_string(),
                polygon_db: polygon_db
                    .iter()
                    .map(|p| [normalize_zero(p[0]), normalize_zero(p[1])])
                    .collect(),
                net: net
                    .as_ref()
                    .map(|s| s.trim().to_string())
                    .filter(|s| !s.is_empty()),
            },
            Self::CreateDiffPairV1 {
                name,
                pos_net,
                neg_net,
            } => Self::CreateDiffPairV1 {
                name: name.trim().to_string(),
                pos_net: pos_net.trim().to_string(),
                neg_net: neg_net.trim().to_string(),
            },
            Self::SetPartPropV1 {
                object_key,
                target_scope,
                prop_name,
                expect_value,
                expect_exists,
                new_value,
            } => Self::SetPartPropV1 {
                object_key: object_key.trim().to_string(),
                target_scope: *target_scope,
                prop_name: prop_name.trim().to_string(),
                expect_value: expect_value.clone(),
                expect_exists: *expect_exists,
                new_value: new_value.clone(),
            },
            Self::HighlightItemsV1 {
                object_keys,
                color,
                zoom,
            } => {
                let mut keys: Vec<String> = object_keys
                    .iter()
                    .map(|k| k.trim().to_string())
                    .collect::<BTreeSet<_>>()
                    .into_iter()
                    .collect();
                keys.sort();
                Self::HighlightItemsV1 {
                    object_keys: keys,
                    color: color
                        .as_ref()
                        .map(|c| c.trim().to_string())
                        .filter(|c| !c.is_empty()),
                    zoom: *zoom,
                }
            }
        }
    }
}

fn check_finite_coord(val: f64, label: &str, idx: usize, diags: &mut Vec<Diagnostic>) {
    if !val.is_finite() {
        diags.push(Diagnostic::error(
            "MUTATION_NON_FINITE_NUMBER",
            None,
            None,
            format!("operations[{}]: {} must be a finite number", idx, label),
            Some("Ensure all coordinates and angles are finite numbers (no NaN/Infinity).".to_string()),
            Some("mutation-ops#validation".to_string()),
        ));
    } else if val.abs() > MAX_SAFE_DB_VALUE {
        diags.push(Diagnostic::error(
            "MUTATION_COORD_OUT_OF_RANGE",
            None,
            None,
            format!(
                "operations[{}]: {}={} exceeds safe database coordinate range +/-{}",
                idx, label, val, MAX_SAFE_DB_VALUE
            ),
            None,
            Some("mutation-ops#validation".to_string()),
        ));
    }
}

/// Validate a batch of proposed `MutationOp`s and return a deterministically normalized & sorted batch.
///
/// Rejects:
/// - Batches exceeding `max_ops`
/// - Non-finite or out-of-range coordinates
/// - Invalid `objectKey` handles (empty, whitespace, traversal, `dbid:`, `ptr:`, `0x...`)
/// - Empty required fields, invalid keepout polygons (< 3 vertices), identical diff-pair nets, locked refdes moves
/// - Duplicate conflicting writes targeting the same `(op, target_key)` or reusing diff-pair nets
pub fn validate_mutation_batch(
    ops: &[MutationOp],
    max_ops: usize,
) -> Result<Vec<MutationOp>, Vec<Diagnostic>> {
    let mut diags = Vec::new();

    if ops.len() > max_ops {
        diags.push(Diagnostic::error(
            "MUTATION_BATCH_LIMIT_EXCEEDED",
            None,
            None,
            format!(
                "Mutation batch contains {} operation(s), exceeding limit of {}",
                ops.len(),
                max_ops
            ),
            Some(format!("Split or reduce proposed operations to <= {}.", max_ops)),
            Some("mutation-ops#budget".to_string()),
        ));
    }

    let mut seen_write_targets: HashSet<(String, String)> = HashSet::new();
    let mut seen_diffpair_nets: HashSet<String> = HashSet::new();

    for (idx, op) in ops.iter().enumerate() {
        match op {
            MutationOp::MoveRefdesV1 {
                object_key,
                expect,
                set,
            } => {
                if let Err(e) = validate_object_key(object_key) {
                    diags.push(Diagnostic::error(
                        "MUTATION_INVALID_OBJECT_KEY",
                        None,
                        None,
                        format!("operations[{}] moveRefdes.v1 objectKey invalid: {}", idx, e),
                        Some("Use logical objectKey from Board IR (never raw dbid/pointer).".to_string()),
                        Some("mutation-ops#moveRefdes".to_string()),
                    ));
                }
                check_finite_coord(expect.x_db, "expect.xDb", idx, &mut diags);
                check_finite_coord(expect.y_db, "expect.yDb", idx, &mut diags);
                if let Some(rot) = expect.rotation {
                    check_finite_coord(rot, "expect.rotation", idx, &mut diags);
                }
                check_finite_coord(set.x_db, "set.xDb", idx, &mut diags);
                check_finite_coord(set.y_db, "set.yDb", idx, &mut diags);
                if let Some(rot) = set.rotation {
                    check_finite_coord(rot, "set.rotation", idx, &mut diags);
                }
                if expect.locked {
                    diags.push(Diagnostic::error(
                        "MUTATION_TARGET_LOCKED",
                        None,
                        None,
                        format!(
                            "operations[{}] moveRefdes.v1 targets '{}' with expect.locked=true; locked refdes cannot be moved",
                            idx, object_key
                        ),
                        Some("Filter out locked refdes text before proposing moveRefdes.v1.".to_string()),
                        Some("mutation-ops#moveRefdes".to_string()),
                    ));
                }
                if let Some(layer) = set.layer.as_deref() {
                    if layer.trim().is_empty() {
                        diags.push(Diagnostic::error(
                            "MUTATION_EMPTY_FIELD",
                            None,
                            None,
                            format!("operations[{}] moveRefdes.v1 set.layer must not be empty", idx),
                            None,
                            Some("mutation-ops#moveRefdes".to_string()),
                        ));
                    }
                }
            }

            MutationOp::CreateViaV1 {
                net,
                padstack,
                x_db,
                y_db,
                start_layer,
                end_layer,
            } => {
                for (field, val) in [
                    ("net", net.as_str()),
                    ("padstack", padstack.as_str()),
                    ("startLayer", start_layer.as_str()),
                    ("endLayer", end_layer.as_str()),
                ] {
                    if val.trim().is_empty() {
                        diags.push(Diagnostic::error(
                            "MUTATION_EMPTY_FIELD",
                            None,
                            None,
                            format!("operations[{}] createVia.v1 '{}' must not be empty", idx, field),
                            None,
                            Some("mutation-ops#createVia".to_string()),
                        ));
                    }
                }
                check_finite_coord(*x_db, "xDb", idx, &mut diags);
                check_finite_coord(*y_db, "yDb", idx, &mut diags);
            }

            MutationOp::AddKeepoutV1 {
                layer,
                keepout_type,
                polygon_db,
                net: _,
            } => {
                if layer.trim().is_empty() {
                    diags.push(Diagnostic::error(
                        "MUTATION_EMPTY_FIELD",
                        None,
                        None,
                        format!("operations[{}] addKeepout.v1 'layer' must not be empty", idx),
                        None,
                        Some("mutation-ops#addKeepout".to_string()),
                    ));
                }
                if keepout_type.trim().is_empty() {
                    diags.push(Diagnostic::error(
                        "MUTATION_EMPTY_FIELD",
                        None,
                        None,
                        format!("operations[{}] addKeepout.v1 'keepoutType' must not be empty", idx),
                        None,
                        Some("mutation-ops#addKeepout".to_string()),
                    ));
                }
                if polygon_db.len() < 3 {
                    diags.push(Diagnostic::error(
                        "MUTATION_INVALID_POLYGON",
                        None,
                        None,
                        format!(
                            "operations[{}] addKeepout.v1 polygonDb must have at least 3 vertices (got {})",
                            idx,
                            polygon_db.len()
                        ),
                        Some("Provide a closed or open polygon ring with >= 3 [xDb, yDb] vertices.".to_string()),
                        Some("mutation-ops#addKeepout".to_string()),
                    ));
                }
                for (vi, pt) in polygon_db.iter().enumerate() {
                    check_finite_coord(pt[0], &format!("polygonDb[{}][0]", vi), idx, &mut diags);
                    check_finite_coord(pt[1], &format!("polygonDb[{}][1]", vi), idx, &mut diags);
                }
            }

            MutationOp::CreateDiffPairV1 {
                name,
                pos_net,
                neg_net,
            } => {
                for (field, val) in [
                    ("name", name.as_str()),
                    ("posNet", pos_net.as_str()),
                    ("negNet", neg_net.as_str()),
                ] {
                    if val.trim().is_empty() {
                        diags.push(Diagnostic::error(
                            "MUTATION_EMPTY_FIELD",
                            None,
                            None,
                            format!(
                                "operations[{}] createDiffPair.v1 '{}' must not be empty",
                                idx, field
                            ),
                            None,
                            Some("mutation-ops#createDiffPair".to_string()),
                        ));
                    }
                }
                let p_norm = pos_net.trim();
                let n_norm = neg_net.trim();
                if !p_norm.is_empty() && p_norm.eq_ignore_ascii_case(n_norm) {
                    diags.push(Diagnostic::error(
                        "MUTATION_DIFFPAIR_SAME_NET",
                        None,
                        None,
                        format!(
                            "operations[{}] createDiffPair.v1 posNet and negNet must be distinct (both '{}')",
                            idx, p_norm
                        ),
                        None,
                        Some("mutation-ops#createDiffPair".to_string()),
                    ));
                } else if !p_norm.is_empty() && !n_norm.is_empty() {
                    for net_upper in [p_norm.to_ascii_uppercase(), n_norm.to_ascii_uppercase()] {
                        if !seen_diffpair_nets.insert(net_upper.clone()) {
                            diags.push(Diagnostic::error(
                                "MUTATION_DUPLICATE_CONFLICT",
                                None,
                                None,
                                format!(
                                    "operations[{}] createDiffPair.v1 reuses net '{}' already claimed by another diff pair in this batch",
                                    idx, net_upper
                                ),
                                Some("Ensure each net belongs to at most one differential pair.".to_string()),
                                Some("mutation-ops#conflicts".to_string()),
                            ));
                        }
                    }
                }
            }

            MutationOp::SetPartPropV1 {
                object_key,
                prop_name,
                expect_value,
                expect_exists,
                ..
            } => {
                if let Err(e) = validate_object_key(object_key) {
                    diags.push(Diagnostic::error(
                        "MUTATION_INVALID_OBJECT_KEY",
                        None,
                        None,
                        format!("operations[{}] setPartProp.v1 objectKey invalid: {}", idx, e),
                        Some("Use logical part objectKey from Schematic IR.".to_string()),
                        Some("mutation-ops#setPartProp".to_string()),
                    ));
                }
                if prop_name.trim().is_empty() {
                    diags.push(Diagnostic::error(
                        "MUTATION_EMPTY_FIELD",
                        None,
                        None,
                        format!("operations[{}] setPartProp.v1 'propName' must not be empty", idx),
                        None,
                        Some("mutation-ops#setPartProp".to_string()),
                    ));
                }
                if !expect_exists && expect_value.is_some() {
                    diags.push(Diagnostic::error(
                        "MUTATION_PRECONDITION_INCONSISTENT",
                        None,
                        None,
                        format!(
                            "operations[{}] setPartProp.v1 sets expectExists=false yet supplies expectValue",
                            idx
                        ),
                        Some("Set expectValue=null when expectExists=false.".to_string()),
                        Some("mutation-ops#setPartProp".to_string()),
                    ));
                }
            }

            MutationOp::HighlightItemsV1 { object_keys, .. } => {
                if object_keys.is_empty() {
                    diags.push(Diagnostic::error(
                        "MUTATION_EMPTY_FIELD",
                        None,
                        None,
                        format!("operations[{}] highlightItems.v1 objectKeys must not be empty", idx),
                        None,
                        Some("mutation-ops#highlightItems".to_string()),
                    ));
                }
                for (ki, key) in object_keys.iter().enumerate() {
                    if let Err(e) = validate_object_key(key) {
                        diags.push(Diagnostic::error(
                            "MUTATION_INVALID_OBJECT_KEY",
                            None,
                            None,
                            format!(
                                "operations[{}] highlightItems.v1 objectKeys[{}] invalid: {}",
                                idx, ki, e
                            ),
                            None,
                            Some("mutation-ops#highlightItems".to_string()),
                        ));
                    }
                }
            }
        }

        if op.is_write_op() {
            let conflict_key = (op.op_name().to_string(), op.target_key());
            if !seen_write_targets.insert(conflict_key.clone()) {
                diags.push(Diagnostic::error(
                    "MUTATION_DUPLICATE_CONFLICT",
                    None,
                    None,
                    format!(
                        "operations[{}]: duplicate conflicting write for ({}, '{}')",
                        idx, conflict_key.0, conflict_key.1
                    ),
                    Some("Deduplicate mutations so each logical target is written at most once per batch.".to_string()),
                    Some("mutation-ops#conflicts".to_string()),
                ));
            }
        }
    }

    if !diags.is_empty() {
        return Err(diags);
    }

    let mut normalized: Vec<MutationOp> = ops.iter().map(MutationOp::normalized).collect();
    normalized.sort_by(|a, b| {
        a.sort_rank()
            .cmp(&b.sort_rank())
            .then_with(|| a.op_name().cmp(b.op_name()))
            .then_with(|| a.target_key().cmp(&b.target_key()))
    });

    Ok(normalized)
}

/// Compute a deterministic SHA-256 hex digest over a normalized mutation batch (for Plan freezing).
pub fn canonical_mutation_batch_digest(ops: &[MutationOp]) -> String {
    let bytes = serde_json::to_vec(ops).unwrap_or_default();
    let mut hasher = Sha256::new();
    hasher.update(&bytes);
    hex::encode(hasher.finalize())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn validates_and_sorts_diverse_mutation_batch_deterministically() {
        let ops = vec![
            MutationOp::HighlightItemsV1 {
                object_keys: vec![
                    "component_2".to_string(),
                    "component_1".to_string(),
                    "component_2".to_string(),
                ],
                color: Some("#22c55e".to_string()),
                zoom: true,
            },
            MutationOp::MoveRefdesV1 {
                object_key: "component_201/refdes_text_1".to_string(),
                expect: MoveRefdesExpect {
                    x_db: 1000.0,
                    y_db: 1200.0,
                    rotation: None,
                    layer: None,
                    locked: false,
                },
                set: MoveRefdesSet {
                    x_db: 1050.0,
                    y_db: 1200.0,
                    rotation: Some(0.0),
                    layer: None,
                },
            },
            MutationOp::CreateDiffPairV1 {
                name: "USB_DP".to_string(),
                pos_net: "USB_P".to_string(),
                neg_net: "USB_N".to_string(),
            },
            MutationOp::SetPartPropV1 {
                object_key: "part/U1#occ_1".to_string(),
                target_scope: PartPropScope::Occurrence,
                prop_name: "MPN".to_string(),
                expect_value: None,
                expect_exists: false,
                new_value: Some("STM32F405RGT6".to_string()),
            },
        ];

        assert_eq!(ops[0].required_permission(), None);
        assert!(!ops[0].is_write_op());
        assert_eq!(ops[1].required_permission(), Some("allegro.write"));
        assert_eq!(ops[1].required_capability(), Some("ops.moveRefdes.v1"));
        assert_eq!(ops[3].required_permission(), Some("capture.write"));

        let normalized = validate_mutation_batch(&ops, 100).expect("batch should be valid");
        assert_eq!(normalized.len(), 4);
        assert_eq!(normalized[0].op_name(), "createDiffPair.v1");
        assert_eq!(normalized[1].op_name(), "moveRefdes.v1");
        assert_eq!(normalized[2].op_name(), "setPartProp.v1");
        assert_eq!(normalized[3].op_name(), "highlightItems.v1");

        // Highlight keys deduplicated & sorted
        if let MutationOp::HighlightItemsV1 { object_keys, .. } = &normalized[3] {
            assert_eq!(object_keys, &vec!["component_1".to_string(), "component_2".to_string()]);
        } else {
            panic!("expected highlightItems.v1");
        }
        assert_eq!(canonical_mutation_batch_digest(&normalized).len(), 64);
    }

    #[test]
    fn rejects_conflicts_non_finite_locked_raw_handles_and_budget_overflow() {
        let bad_ops = vec![
            MutationOp::MoveRefdesV1 {
                object_key: "dbid:999".to_string(),
                expect: MoveRefdesExpect {
                    x_db: f64::NAN,
                    y_db: 0.0,
                    rotation: None,
                    layer: None,
                    locked: true,
                },
                set: MoveRefdesSet {
                    x_db: 10.0,
                    y_db: 20.0,
                    rotation: None,
                    layer: None,
                },
            },
            MutationOp::MoveRefdesV1 {
                object_key: "component_1/refdes_text_1".to_string(),
                expect: MoveRefdesExpect {
                    x_db: 1.0,
                    y_db: 2.0,
                    rotation: None,
                    layer: None,
                    locked: false,
                },
                set: MoveRefdesSet {
                    x_db: 3.0,
                    y_db: 4.0,
                    rotation: None,
                    layer: None,
                },
            },
            MutationOp::MoveRefdesV1 {
                object_key: "component_1/refdes_text_1".to_string(),
                expect: MoveRefdesExpect {
                    x_db: 1.0,
                    y_db: 2.0,
                    rotation: None,
                    layer: None,
                    locked: false,
                },
                set: MoveRefdesSet {
                    x_db: 5.0,
                    y_db: 6.0,
                    rotation: None,
                    layer: None,
                },
            },
            MutationOp::AddKeepoutV1 {
                layer: "TOP".to_string(),
                keepout_type: "ROUTE_KEEPOUT".to_string(),
                polygon_db: vec![[0.0, 0.0], [10.0, 0.0]], // < 3 points
                net: None,
            },
        ];

        let diags = validate_mutation_batch(&bad_ops, 2).unwrap_err();
        let codes: Vec<&str> = diags.iter().map(|d| d.code.as_str()).collect();
        assert!(codes.contains(&"MUTATION_BATCH_LIMIT_EXCEEDED"));
        assert!(codes.contains(&"MUTATION_INVALID_OBJECT_KEY"));
        assert!(codes.contains(&"MUTATION_NON_FINITE_NUMBER"));
        assert!(codes.contains(&"MUTATION_TARGET_LOCKED"));
        assert!(codes.contains(&"MUTATION_DUPLICATE_CONFLICT"));
        assert!(codes.contains(&"MUTATION_INVALID_POLYGON"));
    }

    #[test]
    fn json_wire_format_matches_design_spec_v6() {
        let raw = r#"{
            "op": "moveRefdes.v1",
            "objectKey": "component_201/refdes_text_1",
            "expect": { "xDb": 1000, "yDb": 1200, "locked": false },
            "set": { "xDb": 1050, "yDb": 1200 }
        }"#;
        let parsed: MutationOp = serde_json::from_str(raw).unwrap();
        let validated = validate_mutation_batch(&[parsed], 10).unwrap();
        assert_eq!(validated.len(), 1);
    }

    #[test]
    fn mutation_op_rejects_unknown_fields_strictly() {
        let bad = r#"{
            "op": "highlightItems.v1",
            "objectKeys": ["via/V1"],
            "zoomToFit": true
        }"#;
        let err = serde_json::from_str::<MutationOp>(bad).unwrap_err();
        assert!(
            err.to_string().contains("unknown field"),
            "expected unknown field rejection, got: {}",
            err
        );
    }
}
