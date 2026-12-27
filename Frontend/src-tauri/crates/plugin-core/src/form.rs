//! Declarative Form v1 schema, bounded JSON predicate evaluator, and structural validator.
//!
//! Design v6 §6.1:
//! - Covers all 14 standardized shadcn/EDA form controls and 4 structured result views.
//! - `visibleWhen` / `disabledWhen` predicates are strictly bounded (`depth <= 16`) JSON trees:
//!   zero `eval`, zero arbitrary expressions, and zero cyclic field dependencies.

use std::collections::{BTreeMap, BTreeSet, HashMap, HashSet};
use std::sync::OnceLock;

use regex::Regex;
use serde::{Deserialize, Serialize};
use serde_json::{Map, Value};

use crate::ir::LengthUnit;
use crate::manifest::{Diagnostic, LocalizedText};

pub const FORM_SCHEMA_VERSION: u32 = 1;
pub const MAX_PREDICATE_DEPTH: usize = 16;

/// All standardized Declarative Form v1 input controls (generic + EDA pickers).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum FormControlType {
    Text,
    Number,
    NumberUnit,
    Select,
    Toggle,
    RadioCard,
    File,
    Table,
    LayerPicker,
    NetPicker,
    RefdesPicker,
    SubclassPicker,
    PickInCanvas,
    CapturePagePicker,
}

/// All standardized Declarative Form v1 result view renderers.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum ResultViewType {
    ResultTable,
    PlanDiffCard,
    Log,
    KeyValue,
}

/// Selectable option entry for `select` and `radio-card` controls.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FormOptionSpec {
    pub value: String,
    pub label: LocalizedText,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub description: Option<LocalizedText>,
}

/// Bounded JSON predicate tree for `visibleWhen` / `disabledWhen` (zero `eval`, max depth 16).
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(tag = "op", rename_all = "lowercase")]
pub enum FormPredicate {
    Eq {
        field: String,
        value: Value,
    },
    Neq {
        field: String,
        value: Value,
    },
    In {
        field: String,
        values: Vec<Value>,
    },
    Gt {
        field: String,
        value: f64,
    },
    Gte {
        field: String,
        value: f64,
    },
    Lt {
        field: String,
        value: f64,
    },
    Lte {
        field: String,
        value: f64,
    },
    And {
        predicates: Vec<FormPredicate>,
    },
    Or {
        predicates: Vec<FormPredicate>,
    },
    Not {
        predicate: Box<FormPredicate>,
    },
}

impl FormPredicate {
    /// Collect all referenced field keys in this predicate tree.
    pub fn referenced_fields(&self, out: &mut BTreeSet<String>) {
        match self {
            Self::Eq { field, .. }
            | Self::Neq { field, .. }
            | Self::In { field, .. }
            | Self::Gt { field, .. }
            | Self::Gte { field, .. }
            | Self::Lt { field, .. }
            | Self::Lte { field, .. } => {
                out.insert(field.clone());
            }
            Self::And { predicates } | Self::Or { predicates } => {
                for p in predicates {
                    p.referenced_fields(out);
                }
            }
            Self::Not { predicate } => {
                predicate.referenced_fields(out);
            }
        }
    }

    /// Compute nesting depth (leaf = 1).
    pub fn depth(&self) -> usize {
        match self {
            Self::Eq { .. }
            | Self::Neq { .. }
            | Self::In { .. }
            | Self::Gt { .. }
            | Self::Gte { .. }
            | Self::Lt { .. }
            | Self::Lte { .. } => 1,
            Self::And { predicates } | Self::Or { predicates } => {
                1 + predicates.iter().map(Self::depth).max().unwrap_or(0)
            }
            Self::Not { predicate } => 1 + predicate.depth(),
        }
    }
}

/// Single declarative input field specification.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FormFieldSpec {
    pub key: String,
    #[serde(rename = "type")]
    pub control_type: FormControlType,
    pub label: LocalizedText,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub description: Option<LocalizedText>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub placeholder: Option<LocalizedText>,
    #[serde(default)]
    pub required: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub default: Option<Value>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub min: Option<f64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub max: Option<f64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub step: Option<f64>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub units: Vec<LengthUnit>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub default_unit: Option<LengthUnit>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub options: Vec<FormOptionSpec>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub multiple: Option<bool>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub accept: Vec<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub visible_when: Option<FormPredicate>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub disabled_when: Option<FormPredicate>,
}

/// Column definition for `result-table` views.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ResultTableColumn {
    pub key: String,
    pub label: LocalizedText,
    #[serde(default)]
    pub highlight_object_key: bool,
}

/// Structured output view specification rendered by the BoomFlow host.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ResultViewSpec {
    pub id: String,
    #[serde(rename = "type")]
    pub view_type: ResultViewType,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub title: Option<LocalizedText>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub data_key: Option<String>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub columns: Vec<ResultTableColumn>,
}

/// Canonical Declarative Form v1 specification (`forms/*.form.json`).
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DeclarativeFormSpec {
    #[serde(rename = "$schema", default, skip_serializing_if = "Option::is_none")]
    pub schema: Option<String>,
    pub schema_version: u32,
    pub title: LocalizedText,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub description: Option<LocalizedText>,
    pub command_id: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub submit_label: Option<LocalizedText>,
    pub fields: Vec<FormFieldSpec>,
    #[serde(default)]
    pub result_views: Vec<ResultViewSpec>,
}

/// Evaluate a bounded `FormPredicate` against current form field values.
///
/// Strictly enforces `depth <= MAX_PREDICATE_DEPTH` (16) and finite numeric operands.
pub fn evaluate_predicate(
    pred: &FormPredicate,
    values: &Map<String, Value>,
) -> Result<bool, String> {
    eval_inner(pred, values, 1)
}

fn eval_inner(
    pred: &FormPredicate,
    values: &Map<String, Value>,
    depth: usize,
) -> Result<bool, String> {
    if depth > MAX_PREDICATE_DEPTH {
        return Err(format!(
            "predicate nesting depth exceeds maximum allowed depth of {}",
            MAX_PREDICATE_DEPTH
        ));
    }

    match pred {
        FormPredicate::Eq { field, value } => {
            let actual = values.get(field).unwrap_or(&Value::Null);
            Ok(json_values_equal(actual, value))
        }
        FormPredicate::Neq { field, value } => {
            let actual = values.get(field).unwrap_or(&Value::Null);
            Ok(!json_values_equal(actual, value))
        }
        FormPredicate::In { field, values: list } => {
            let actual = values.get(field).unwrap_or(&Value::Null);
            Ok(list.iter().any(|candidate| json_values_equal(actual, candidate)))
        }
        FormPredicate::Gt { field, value } => {
            check_finite_operand(*value, "gt")?;
            Ok(extract_number(values.get(field)).map_or(false, |lhs| lhs > *value))
        }
        FormPredicate::Gte { field, value } => {
            check_finite_operand(*value, "gte")?;
            Ok(extract_number(values.get(field)).map_or(false, |lhs| lhs >= *value))
        }
        FormPredicate::Lt { field, value } => {
            check_finite_operand(*value, "lt")?;
            Ok(extract_number(values.get(field)).map_or(false, |lhs| lhs < *value))
        }
        FormPredicate::Lte { field, value } => {
            check_finite_operand(*value, "lte")?;
            Ok(extract_number(values.get(field)).map_or(false, |lhs| lhs <= *value))
        }
        FormPredicate::And { predicates } => {
            for child in predicates {
                if !eval_inner(child, values, depth + 1)? {
                    return Ok(false);
                }
            }
            Ok(true)
        }
        FormPredicate::Or { predicates } => {
            for child in predicates {
                if eval_inner(child, values, depth + 1)? {
                    return Ok(true);
                }
            }
            Ok(false)
        }
        FormPredicate::Not { predicate } => Ok(!eval_inner(predicate, values, depth + 1)?),
    }
}

fn check_finite_operand(v: f64, op: &str) -> Result<(), String> {
    if !v.is_finite() {
        return Err(format!("predicate '{}' operand must be finite", op));
    }
    Ok(())
}

fn extract_number(val: Option<&Value>) -> Option<f64> {
    match val? {
        Value::Number(n) => n.as_f64().filter(|v| v.is_finite()),
        Value::Object(obj) => {
            if obj.get("type").and_then(Value::as_str) == Some("length") {
                obj.get("value")
                    .and_then(Value::as_f64)
                    .filter(|v| v.is_finite())
            } else {
                None
            }
        }
        _ => None,
    }
}

fn json_values_equal(a: &Value, b: &Value) -> bool {
    match (a, b) {
        (Value::Number(na), Value::Number(nb)) => match (na.as_f64(), nb.as_f64()) {
            (Some(fa), Some(fb)) => fa == fb,
            _ => na == nb,
        },
        _ => a == b,
    }
}

fn field_key_regex() -> &'static Regex {
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| Regex::new(r"^[a-zA-Z_][a-zA-Z0-9_-]{0,63}$").unwrap())
}

fn command_id_regex() -> &'static Regex {
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| Regex::new(r"^[a-z0-9][a-z0-9_-]{1,63}$").unwrap())
}

/// Validate a `DeclarativeFormSpec` for structural correctness, bounds, predicate depth,
/// unknown field references, and cyclic `visibleWhen`/`disabledWhen` dependencies.
pub fn validate_form_spec(spec: &DeclarativeFormSpec) -> Vec<Diagnostic> {
    let mut diags = Vec::new();

    if spec.schema_version != FORM_SCHEMA_VERSION {
        diags.push(Diagnostic::error(
            "FORM_SCHEMA_VERSION_INVALID",
            None,
            None,
            format!(
                "DeclarativeFormSpec.schemaVersion must be {}, got {}",
                FORM_SCHEMA_VERSION, spec.schema_version
            ),
            Some("Set \"schemaVersion\": 1.".to_string()),
            Some("declarative-form#version".to_string()),
        ));
    }

    if spec.title.is_empty() {
        diags.push(Diagnostic::error(
            "FORM_TITLE_EMPTY",
            None,
            None,
            "DeclarativeFormSpec.title must not be empty".to_string(),
            None,
            Some("declarative-form#root".to_string()),
        ));
    }

    if !command_id_regex().is_match(&spec.command_id) {
        diags.push(Diagnostic::error(
            "FORM_COMMAND_ID_INVALID",
            None,
            None,
            format!(
                "DeclarativeFormSpec.commandId '{}' is invalid",
                spec.command_id
            ),
            Some("Bind commandId to a valid command declared in boomflow-plugin.json.".to_string()),
            Some("declarative-form#root".to_string()),
        ));
    }

    // Pass 1: Collect unique field keys and validate per-field constraints
    let mut field_keys: HashSet<String> = HashSet::new();
    for (idx, field) in spec.fields.iter().enumerate() {
        if field.key.trim().is_empty() || !field_key_regex().is_match(&field.key) {
            diags.push(Diagnostic::error(
                "FORM_FIELD_KEY_INVALID",
                None,
                None,
                format!(
                    "fields[{}].key '{}' must match ^[a-zA-Z_][a-zA-Z0-9_-]{{0,63}}$",
                    idx, field.key
                ),
                None,
                Some("declarative-form#fields".to_string()),
            ));
        } else if !field_keys.insert(field.key.clone()) {
            diags.push(Diagnostic::error(
                "FORM_DUPLICATE_FIELD_KEY",
                None,
                None,
                format!("Duplicate form field key '{}'", field.key),
                Some("Ensure every field in fields[] has a unique key.".to_string()),
                Some("declarative-form#fields".to_string()),
            ));
        }

        if field.label.is_empty() {
            diags.push(Diagnostic::error(
                "FORM_FIELD_LABEL_EMPTY",
                None,
                None,
                format!("Field '{}' label must not be empty", field.key),
                None,
                Some("declarative-form#fields".to_string()),
            ));
        }

        if let Some(min) = field.min {
            if !min.is_finite() {
                diags.push(Diagnostic::error(
                    "FORM_INVALID_RANGE",
                    None,
                    None,
                    format!("Field '{}' min must be finite", field.key),
                    None,
                    Some("declarative-form#fields".to_string()),
                ));
            }
        }
        if let Some(max) = field.max {
            if !max.is_finite() {
                diags.push(Diagnostic::error(
                    "FORM_INVALID_RANGE",
                    None,
                    None,
                    format!("Field '{}' max must be finite", field.key),
                    None,
                    Some("declarative-form#fields".to_string()),
                ));
            }
        }
        if let (Some(min), Some(max)) = (field.min, field.max) {
            if min.is_finite() && max.is_finite() && min > max {
                diags.push(Diagnostic::error(
                    "FORM_INVALID_RANGE",
                    None,
                    None,
                    format!("Field '{}' has min ({}) > max ({})", field.key, min, max),
                    Some("Ensure min <= max.".to_string()),
                    Some("declarative-form#fields".to_string()),
                ));
            }
        }
        if let Some(step) = field.step {
            if !step.is_finite() || step <= 0.0 {
                diags.push(Diagnostic::error(
                    "FORM_INVALID_RANGE",
                    None,
                    None,
                    format!("Field '{}' step ({}) must be finite and > 0", field.key, step),
                    None,
                    Some("declarative-form#fields".to_string()),
                ));
            }
        }

        if matches!(
            field.control_type,
            FormControlType::Select | FormControlType::RadioCard
        ) {
            if field.options.is_empty() {
                diags.push(Diagnostic::error(
                    "FORM_MISSING_OPTIONS",
                    None,
                    None,
                    format!(
                        "Field '{}' (type '{:?}') requires at least one option",
                        field.key, field.control_type
                    ),
                    Some("Populate options[] with { value, label } items.".to_string()),
                    Some("declarative-form#controls".to_string()),
                ));
            } else {
                let mut seen_opts = HashSet::new();
                for opt in &field.options {
                    if !seen_opts.insert(opt.value.as_str()) {
                        diags.push(Diagnostic::error(
                            "FORM_DUPLICATE_OPTION",
                            None,
                            None,
                            format!(
                                "Field '{}' contains duplicate option value '{}'",
                                field.key, opt.value
                            ),
                            None,
                            Some("declarative-form#controls".to_string()),
                        ));
                    }
                }
            }
        }

        if field.control_type == FormControlType::NumberUnit {
            if let Some(def_u) = field.default_unit {
                if !field.units.is_empty() && !field.units.contains(&def_u) {
                    diags.push(Diagnostic::error(
                        "FORM_INVALID_DEFAULT_UNIT",
                        None,
                        None,
                        format!(
                            "Field '{}' defaultUnit '{}' is not listed in units[]",
                            field.key,
                            def_u.as_str()
                        ),
                        None,
                        Some("declarative-form#controls".to_string()),
                    ));
                }
            }
        }
    }

    // Pass 2: Validate predicates & build directed dependency graph for cycle detection
    let mut deps: BTreeMap<String, BTreeSet<String>> = BTreeMap::new();
    for field in &spec.fields {
        let mut field_deps = BTreeSet::new();
        for (kind, maybe_pred) in [
            ("visibleWhen", field.visible_when.as_ref()),
            ("disabledWhen", field.disabled_when.as_ref()),
        ] {
            if let Some(pred) = maybe_pred {
                validate_predicate_node(
                    pred,
                    &field.key,
                    kind,
                    1,
                    &field_keys,
                    &mut field_deps,
                    &mut diags,
                );
            }
        }
        deps.insert(field.key.clone(), field_deps);
    }

    // DFS cycle check over predicate dependency graph (includes self-cycles a -> a)
    let mut state: HashMap<&str, u8> = HashMap::new(); // 0=unvisited, 1=visiting, 2=done
    let mut stack: Vec<String> = Vec::new();
    let mut reported_cycles: HashSet<String> = HashSet::new();
    for start in deps.keys() {
        if *state.get(start.as_str()).unwrap_or(&0) == 0 {
            dfs_cycles(
                start.as_str(),
                &deps,
                &mut state,
                &mut stack,
                &mut reported_cycles,
                &mut diags,
            );
        }
    }

    // Pass 3: Validate result views
    let mut seen_views = HashSet::new();
    for view in &spec.result_views {
        if view.id.trim().is_empty() {
            diags.push(Diagnostic::error(
                "FORM_RESULT_VIEW_ID_EMPTY",
                None,
                None,
                "ResultViewSpec.id must not be empty".to_string(),
                None,
                Some("declarative-form#results".to_string()),
            ));
        } else if !seen_views.insert(view.id.as_str()) {
            diags.push(Diagnostic::error(
                "FORM_DUPLICATE_RESULT_VIEW",
                None,
                None,
                format!("Duplicate resultView id '{}'", view.id),
                None,
                Some("declarative-form#results".to_string()),
            ));
        }
    }

    diags
}

fn validate_predicate_node(
    pred: &FormPredicate,
    owner_key: &str,
    attr: &str,
    depth: usize,
    known_fields: &HashSet<String>,
    owner_deps: &mut BTreeSet<String>,
    diags: &mut Vec<Diagnostic>,
) {
    if depth > MAX_PREDICATE_DEPTH {
        diags.push(Diagnostic::error(
            "FORM_PREDICATE_DEPTH_EXCEEDED",
            None,
            None,
            format!(
                "Field '{}' {} predicate exceeds maximum nesting depth {}",
                owner_key, attr, MAX_PREDICATE_DEPTH
            ),
            Some(format!("Flatten predicate tree to depth <= {}.", MAX_PREDICATE_DEPTH)),
            Some("declarative-form#predicates".to_string()),
        ));
        return;
    }

    match pred {
        FormPredicate::Eq { field, .. }
        | FormPredicate::Neq { field, .. }
        | FormPredicate::In { field, .. } => {
            check_ref_field(field, owner_key, attr, known_fields, owner_deps, diags);
        }
        FormPredicate::Gt { field, value }
        | FormPredicate::Gte { field, value }
        | FormPredicate::Lt { field, value }
        | FormPredicate::Lte { field, value } => {
            check_ref_field(field, owner_key, attr, known_fields, owner_deps, diags);
            if !value.is_finite() {
                diags.push(Diagnostic::error(
                    "FORM_PREDICATE_NON_FINITE",
                    None,
                    None,
                    format!(
                        "Field '{}' {} numeric predicate contains non-finite value",
                        owner_key, attr
                    ),
                    None,
                    Some("declarative-form#predicates".to_string()),
                ));
            }
        }
        FormPredicate::And { predicates } | FormPredicate::Or { predicates } => {
            for child in predicates {
                validate_predicate_node(
                    child,
                    owner_key,
                    attr,
                    depth + 1,
                    known_fields,
                    owner_deps,
                    diags,
                );
            }
        }
        FormPredicate::Not { predicate } => {
            validate_predicate_node(
                predicate,
                owner_key,
                attr,
                depth + 1,
                known_fields,
                owner_deps,
                diags,
            );
        }
    }
}

fn check_ref_field(
    target: &str,
    owner_key: &str,
    attr: &str,
    known_fields: &HashSet<String>,
    owner_deps: &mut BTreeSet<String>,
    diags: &mut Vec<Diagnostic>,
) {
    owner_deps.insert(target.to_string());
    if !known_fields.contains(target) {
        diags.push(Diagnostic::error(
            "FORM_PREDICATE_UNKNOWN_FIELD",
            None,
            None,
            format!(
                "Field '{}' {} references unknown field '{}'",
                owner_key, attr, target
            ),
            Some("Reference an existing key declared in fields[].".to_string()),
            Some("declarative-form#predicates".to_string()),
        ));
    }
}

fn dfs_cycles<'a>(
    node: &'a str,
    deps: &'a BTreeMap<String, BTreeSet<String>>,
    state: &mut HashMap<&'a str, u8>,
    stack: &mut Vec<String>,
    reported: &mut HashSet<String>,
    diags: &mut Vec<Diagnostic>,
) {
    state.insert(node, 1);
    stack.push(node.to_string());

    if let Some(neighbors) = deps.get(node) {
        for next in neighbors {
            match *state.get(next.as_str()).unwrap_or(&0) {
                1 => {
                    if let Some(pos) = stack.iter().position(|s| s == next) {
                        let mut cycle: Vec<String> = stack[pos..].to_vec();
                        cycle.push(next.clone());
                        let sig = cycle.join(" -> ");
                        if reported.insert(sig.clone()) {
                            diags.push(Diagnostic::error(
                                "FORM_PREDICATE_CYCLE",
                                None,
                                None,
                                format!(
                                    "Cyclic visibleWhen/disabledWhen dependency detected: {}",
                                    sig
                                ),
                                Some("Break the cycle so field predicates form a strict DAG.".to_string()),
                                Some("declarative-form#predicates".to_string()),
                            ));
                        }
                    }
                }
                0 => {
                    if deps.contains_key(next.as_str()) {
                        dfs_cycles(next.as_str(), deps, state, stack, reported, diags);
                    }
                }
                _ => {}
            }
        }
    }

    stack.pop();
    state.insert(node, 2);
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn sample_form() -> DeclarativeFormSpec {
        DeclarativeFormSpec {
            schema: None,
            schema_version: FORM_SCHEMA_VERSION,
            title: LocalizedText::new("位号对齐", "Refdes Align"),
            description: Some(LocalizedText::new("批量对齐位号丝印", "Align refdes silkscreen")),
            command_id: "acme_refdes_align".to_string(),
            submit_label: Some(LocalizedText::new("生成预览", "Generate Plan")),
            fields: vec![
                FormFieldSpec {
                    key: "mode".to_string(),
                    control_type: FormControlType::RadioCard,
                    label: LocalizedText::new("模式", "Mode"),
                    description: None,
                    placeholder: None,
                    required: true,
                    default: Some(json!("auto")),
                    min: None,
                    max: None,
                    step: None,
                    units: vec![],
                    default_unit: None,
                    options: vec![
                        FormOptionSpec {
                            value: "auto".to_string(),
                            label: LocalizedText::new("自动", "Auto"),
                            description: None,
                        },
                        FormOptionSpec {
                            value: "custom".to_string(),
                            label: LocalizedText::new("自定义", "Custom"),
                            description: None,
                        },
                    ],
                    multiple: None,
                    accept: vec![],
                    visible_when: None,
                    disabled_when: None,
                },
                FormFieldSpec {
                    key: "offset".to_string(),
                    control_type: FormControlType::NumberUnit,
                    label: LocalizedText::new("偏移量", "Offset"),
                    description: None,
                    placeholder: None,
                    required: false,
                    default: Some(json!({"type": "length", "value": 10, "unit": "mil"})),
                    min: Some(0.0),
                    max: Some(500.0),
                    step: Some(1.0),
                    units: vec![LengthUnit::Mil, LengthUnit::Mm],
                    default_unit: Some(LengthUnit::Mil),
                    options: vec![],
                    multiple: None,
                    accept: vec![],
                    visible_when: Some(FormPredicate::Eq {
                        field: "mode".to_string(),
                        value: json!("custom"),
                    }),
                    disabled_when: None,
                },
            ],
            result_views: vec![
                ResultViewSpec {
                    id: "diff".to_string(),
                    view_type: ResultViewType::PlanDiffCard,
                    title: Some(LocalizedText::new("变更预览", "Plan Diff")),
                    data_key: Some("operations".to_string()),
                    columns: vec![],
                },
                ResultViewSpec {
                    id: "items".to_string(),
                    view_type: ResultViewType::ResultTable,
                    title: None,
                    data_key: Some("rows".to_string()),
                    columns: vec![ResultTableColumn {
                        key: "refdes".to_string(),
                        label: LocalizedText::new("位号", "Refdes"),
                        highlight_object_key: true,
                    }],
                },
            ],
        }
    }

    #[test]
    fn validates_clean_declarative_form_and_evaluates_predicates() {
        let form = sample_form();
        let diags = validate_form_spec(&form);
        assert!(diags.is_empty(), "expected no diagnostics, got {:?}", diags);

        let pred = FormPredicate::And {
            predicates: vec![
                FormPredicate::Eq {
                    field: "mode".to_string(),
                    value: json!("custom"),
                },
                FormPredicate::Not {
                    predicate: Box::new(FormPredicate::In {
                        field: "layer".to_string(),
                        values: json!(["INNER1", "INNER2"]).as_array().unwrap().clone(),
                    }),
                },
                FormPredicate::Gte {
                    field: "offset".to_string(),
                    value: 5.0,
                },
            ],
        };

        let mut vals = Map::new();
        vals.insert("mode".to_string(), json!("custom"));
        vals.insert("layer".to_string(), json!("TOP"));
        vals.insert("offset".to_string(), json!({"type": "length", "value": 10, "unit": "mil"}));
        assert!(evaluate_predicate(&pred, &vals).unwrap());

        vals.insert("mode".to_string(), json!("auto"));
        assert!(!evaluate_predicate(&pred, &vals).unwrap());
    }

    #[test]
    fn detects_duplicate_keys_invalid_range_cycles_and_depth_overflow() {
        let mut form = sample_form();
        // Add cyclic fields a -> b -> a, duplicate key, invalid min > max, and depth > 16
        let mut deep = FormPredicate::Eq {
            field: "mode".to_string(),
            value: json!("auto"),
        };
        for _ in 0..18 {
            deep = FormPredicate::Not {
                predicate: Box::new(deep),
            };
        }

        form.fields.push(FormFieldSpec {
            key: "a".to_string(),
            control_type: FormControlType::Text,
            label: LocalizedText::Plain("A".to_string()),
            description: None,
            placeholder: None,
            required: false,
            default: None,
            min: Some(10.0),
            max: Some(5.0),
            step: Some(0.0),
            units: vec![],
            default_unit: None,
            options: vec![],
            multiple: None,
            accept: vec![],
            visible_when: Some(FormPredicate::Eq {
                field: "b".to_string(),
                value: json!("x"),
            }),
            disabled_when: Some(deep.clone()),
        });
        form.fields.push(FormFieldSpec {
            key: "b".to_string(),
            control_type: FormControlType::Text,
            label: LocalizedText::Plain("B".to_string()),
            description: None,
            placeholder: None,
            required: false,
            default: None,
            min: None,
            max: None,
            step: None,
            units: vec![],
            default_unit: None,
            options: vec![],
            multiple: None,
            accept: vec![],
            visible_when: Some(FormPredicate::Neq {
                field: "a".to_string(),
                value: json!(""),
            }),
            disabled_when: None,
        });
        form.fields.push(form.fields[0].clone()); // duplicate "mode"

        let diags = validate_form_spec(&form);
        let codes: Vec<&str> = diags.iter().map(|d| d.code.as_str()).collect();
        assert!(codes.contains(&"FORM_DUPLICATE_FIELD_KEY"));
        assert!(codes.contains(&"FORM_INVALID_RANGE"));
        assert!(codes.contains(&"FORM_PREDICATE_CYCLE"));
        assert!(codes.contains(&"FORM_PREDICATE_DEPTH_EXCEEDED"));

        let empty_vals = Map::new();
        assert!(evaluate_predicate(&deep, &empty_vals).is_err());
    }
}
