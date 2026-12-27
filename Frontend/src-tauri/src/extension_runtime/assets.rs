//! Restricted Non-Intrusive Asset Registry (P1 — 5 v1 Asset Slots).
//!
//! Supported slots:
//! - `colorTheme`: Allegro/BoomFlow layer color schemes (JSON object with `layers`)
//! - `envShortcuts`: Audited hotkey bindings (`bindings` array of `{ key, commandId, scope }`)
//! - `fabPreset`: Gerber / CAM fabrication presets (known Gerber fields, no exec/traversal)
//! - `qaProfile`: Design QA numeric threshold profiles (`rules` object/array, no scripts)
//! - `bomTemplate`: BOM export column templates (`columns` array, zero Excel formula injection)
//!
//! Security guarantees:
//! - Assets are pure read-only JSON data — installing an asset plugin NEVER mutates user
//!   `env` files, board state, or executable paths automatically.
//! - Active slot references (`slot -> (plugin_id, asset_id)`) are persisted atomically to
//!   `<ext-runtime>/asset-refs.json` so uninstall flows can warn users before breaking an
//!   in-use preset.

use std::{
    collections::{BTreeMap, HashMap},
    fs,
    path::{Path, PathBuf},
};

use plugin_core::validate_relative_path;
use serde::{Deserialize, Serialize};
use serde_json::Value;
use sha2::{Digest, Sha256};

use crate::error::{CommandError, CommandResult};

use super::{
    journal::atomic_write_bytes,
    paths::is_reparse_point,
    registry::{InstalledPluginRecord, PluginInstallStatus},
};

pub const VALID_ASSET_SLOTS: &[&str] = &[
    "colorTheme",
    "envShortcuts",
    "fabPreset",
    "qaProfile",
    "bomTemplate",
];

const KNOWN_FAB_PRESET_FIELDS: &[&str] = &[
    "gerberFormat",
    "format",
    "customUnits",
    "units",
    "customIntPlaces",
    "customDecPlaces",
    "zeroSuppression",
    "suppressEqual",
    "drillFollowGerberFormat",
    "drillFormat",
    "drillUnits",
    "drillIntPlaces",
    "drillDecPlaces",
    "drillZeroSuppression",
    "fabHouse",
    "fabPreset",
    "renaming",
    "renameProfile",
    "fileNaming",
    "films",
    "layers",
    "steps",
    "outlineClass",
    "fabDrawing",
    "ipcClass",
    "surfaceFinish",
    "soldermaskColor",
    "silkscreenColor",
    "zipOutput",
    "includeDrill",
    "includeOutline",
    "gerber",
    "drill",
    "smt",
    "bom",
    "cpl",
    "pdf",
    "ipc",
    "artworkFormat",
    "artworkDeviceType",
    "apertureFormat",
];

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RegisteredAssetDto {
    pub source_id: String,
    pub plugin_id: String,
    pub plugin_version: String,
    pub asset_id: String,
    pub slot: String,
    pub label: String,
    pub sha256: String,
    pub valid: bool,
    pub validation_errors: Vec<String>,
    pub data: Value,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct AssetUninstallRefCheckDto {
    pub plugin_id: String,
    pub active_slots: Vec<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
struct PersistedAssetRefsFile {
    schema_version: u32,
    #[serde(default)]
    active_slot_refs: BTreeMap<String, (String, String)>,
}

#[derive(Debug, Default)]
pub struct AssetRegistry {
    refs_file: Option<PathBuf>,
    /// Tracks currently active slot references: `slot -> (plugin_id, asset_id)`.
    pub active_slot_refs: HashMap<String, (String, String)>,
}

impl AssetRegistry {
    pub fn load_or_new(refs_file: PathBuf) -> Self {
        let mut reg = Self {
            refs_file: Some(refs_file.clone()),
            active_slot_refs: HashMap::new(),
        };
        if let Ok(bytes) = fs::read(&refs_file) {
            if let Ok(parsed) = serde_json::from_slice::<PersistedAssetRefsFile>(&bytes) {
                for (slot, pair) in parsed.active_slot_refs {
                    if is_valid_asset_slot(&slot) {
                        reg.active_slot_refs.insert(slot, pair);
                    }
                }
            }
        }
        reg
    }

    fn persist(&self) -> CommandResult<()> {
        let Some(path) = self.refs_file.as_ref() else {
            return Ok(());
        };
        if let Some(parent) = path.parent() {
            fs::create_dir_all(parent).map_err(|err| {
                CommandError::new(
                    "ASSET_REFS_DIR_FAILED",
                    "Failed to create directory for asset-refs.json.",
                    err.to_string(),
                )
            })?;
        }
        let sorted: BTreeMap<String, (String, String)> = self
            .active_slot_refs
            .iter()
            .map(|(k, v)| (k.clone(), v.clone()))
            .collect();
        let payload = PersistedAssetRefsFile {
            schema_version: 1,
            active_slot_refs: sorted,
        };
        let bytes = serde_json::to_vec_pretty(&payload).map_err(|err| {
            CommandError::new(
                "ASSET_REFS_SERIALIZE_FAILED",
                "Failed to serialize asset-refs.json.",
                err.to_string(),
            )
        })?;
        atomic_write_bytes(path, &bytes)
    }

    #[allow(dead_code)]
    pub fn set_active_slot_ref(
        &mut self,
        slot: &str,
        plugin_id: &str,
        asset_id: &str,
    ) -> CommandResult<()> {
        if !is_valid_asset_slot(slot) {
            return Err(CommandError::new(
                "ASSET_SLOT_INVALID",
                "Unknown asset slot.",
                format!(
                    "slot='{}' valid=[{}]",
                    slot,
                    VALID_ASSET_SLOTS.join(", ")
                ),
            ));
        }
        self.active_slot_refs.insert(
            slot.to_string(),
            (plugin_id.to_string(), asset_id.to_string()),
        );
        self.persist()
    }

    #[allow(dead_code)]
    pub fn clear_active_slot_ref(&mut self, slot: &str) -> CommandResult<()> {
        if self.active_slot_refs.remove(slot).is_some() {
            self.persist()?;
        }
        Ok(())
    }

    pub fn remove_plugin_refs(&mut self, plugin_id: &str) -> CommandResult<()> {
        let before = self.active_slot_refs.len();
        self.active_slot_refs
            .retain(|_, (pid, _)| pid != plugin_id);
        if self.active_slot_refs.len() != before {
            self.persist()?;
        }
        Ok(())
    }

    /// Returns any active asset slots currently referencing `plugin_id`.
    pub fn check_uninstall_refs(&self, plugin_id: &str) -> AssetUninstallRefCheckDto {
        let mut active_slots: Vec<String> = self
            .active_slot_refs
            .iter()
            .filter_map(|(slot, (pid, _))| {
                if pid == plugin_id {
                    Some(slot.clone())
                } else {
                    None
                }
            })
            .collect();
        active_slots.sort();
        AssetUninstallRefCheckDto {
            plugin_id: plugin_id.to_string(),
            active_slots,
        }
    }

    /// Collects and validates every asset declared by `Enabled` plugins.
    pub fn list_registered_assets(
        &self,
        plugins: &[InstalledPluginRecord],
        slot_filter: Option<&str>,
    ) -> Vec<RegisteredAssetDto> {
        let normalized_filter = slot_filter.map(str::trim).filter(|s| !s.is_empty());
        let mut results = Vec::new();

        for plugin in plugins {
            if plugin.status != PluginInstallStatus::Enabled {
                continue;
            }
            for asset in &plugin.manifest.contributes.assets {
                if let Some(filter) = normalized_filter {
                    if asset.slot != filter {
                        continue;
                    }
                }
                results.push(load_and_validate_plugin_asset(plugin, asset));
            }
        }

        results.sort_by(|a, b| {
            a.slot
                .cmp(&b.slot)
                .then_with(|| a.plugin_id.cmp(&b.plugin_id))
                .then_with(|| a.asset_id.cmp(&b.asset_id))
        });
        results
    }
}

pub fn is_valid_asset_slot(slot: &str) -> bool {
    VALID_ASSET_SLOTS.contains(&slot)
}

fn load_and_validate_plugin_asset(
    plugin: &InstalledPluginRecord,
    asset: &plugin_core::AssetContribution,
) -> RegisteredAssetDto {
    let mut errors = Vec::new();
    let mut sha256_hex = String::new();
    let mut parsed_data = Value::Null;

    let default_label = asset
        .display_name
        .as_ref()
        .map(|t| t.best("en").trim().to_string())
        .filter(|s| !s.is_empty())
        .unwrap_or_else(|| asset.id.clone());

    if !is_valid_asset_slot(&asset.slot) {
        errors.push(format!(
            "Unsupported asset slot '{}'; expected one of: {}",
            asset.slot,
            VALID_ASSET_SLOTS.join(", ")
        ));
    }

    if let Err(reason) = validate_relative_path(&asset.path) {
        errors.push(format!("Invalid asset path '{}': {}", asset.path, reason));
    } else {
        let full_path = Path::new(&plugin.install_dir).join(&asset.path);
        if is_reparse_point(&full_path) {
            errors.push(format!(
                "Asset file '{}' is a symlink or reparse point and was rejected.",
                asset.path
            ));
        } else {
            match fs::read(&full_path) {
                Ok(bytes) => {
                    let mut hasher = Sha256::new();
                    hasher.update(&bytes);
                    sha256_hex = hex::encode(hasher.finalize());

                    if let Some(expected_hash) = plugin.file_hashes.get(&asset.path) {
                        if !expected_hash.eq_ignore_ascii_case(&sha256_hex) {
                            errors.push(format!(
                                "SHA-256 mismatch for '{}': expected {}, got {}",
                                asset.path, expected_hash, sha256_hex
                            ));
                        }
                    }

                    match serde_json::from_slice::<Value>(&bytes) {
                        Ok(val) => {
                            let slot_errors = validate_asset_payload(&asset.slot, &val);
                            errors.extend(slot_errors);
                            if errors.is_empty() {
                                parsed_data = val;
                            }
                        }
                        Err(err) => {
                            errors.push(format!(
                                "Failed to parse JSON asset '{}': {}",
                                asset.path, err
                            ));
                        }
                    }
                }
                Err(err) => {
                    errors.push(format!("Failed to read asset '{}': {}", asset.path, err));
                }
            }
        }
    }

    let label = if default_label != asset.id {
        default_label
    } else {
        parsed_data
            .get("name")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(String::from)
            .unwrap_or(default_label)
    };

    let valid = errors.is_empty();
    RegisteredAssetDto {
        source_id: plugin.source_id.clone(),
        plugin_id: plugin.plugin_id.clone(),
        plugin_version: plugin.version.clone(),
        asset_id: asset.id.clone(),
        slot: asset.slot.clone(),
        label,
        sha256: sha256_hex,
        valid,
        validation_errors: errors,
        data: if valid { parsed_data } else { Value::Null },
    }
}

/// Validates a parsed JSON asset payload against strict slot-specific security & schema rules.
pub fn validate_asset_payload(slot: &str, value: &Value) -> Vec<String> {
    match slot {
        "colorTheme" => validate_color_theme(value),
        "envShortcuts" => validate_env_shortcuts(value),
        "fabPreset" => validate_fab_preset(value),
        "qaProfile" => validate_qa_profile(value),
        "bomTemplate" => validate_bom_template(value),
        other => vec![format!(
            "Unsupported asset slot '{}'; expected one of: {}",
            other,
            VALID_ASSET_SLOTS.join(", ")
        )],
    }
}

fn validate_color_theme(value: &Value) -> Vec<String> {
    const FORBIDDEN_KEYS: &[&str] = &[
        "script",
        "scripts",
        "command",
        "commands",
        "rawcommand",
        "shellcommand",
        "shell",
        "exec",
        "execute",
        "eval",
        "code",
        "skill",
        "tcl",
        "postprocess",
        "preprocess",
        "exe",
        "binary",
        "onload",
        "onclick",
        "javascript",
    ];
    let mut errors = Vec::new();
    let Some(obj) = value.as_object() else {
        errors.push("colorTheme asset must be a JSON object.".to_string());
        return errors;
    };

    match obj.get("layers") {
        Some(Value::Object(_)) | Some(Value::Array(_)) => {}
        Some(_) => {
            errors.push("colorTheme 'layers' field must be an object or array.".to_string());
        }
        None => {
            errors.push("colorTheme asset is missing required 'layers' object or array.".to_string());
        }
    }

    scan_forbidden_keys_recursive(value, "$", FORBIDDEN_KEYS, &mut errors);
    scan_forbidden_script_strings_recursive(value, "$", &mut errors);
    errors
}

fn validate_env_shortcuts(value: &Value) -> Vec<String> {
    const FORBIDDEN_KEYS: &[&str] = &[
        "rawcommand",
        "shellcommand",
        "command",
        "commands",
        "script",
        "scripts",
        "exec",
        "execute",
        "eval",
        "shell",
        "postprocess",
        "exe",
    ];
    let mut errors = Vec::new();
    let Some(obj) = value.as_object() else {
        errors.push("envShortcuts asset must be a JSON object.".to_string());
        return errors;
    };

    scan_forbidden_keys_recursive(value, "$", FORBIDDEN_KEYS, &mut errors);

    let Some(bindings) = obj.get("bindings").and_then(Value::as_array) else {
        errors.push("envShortcuts asset must contain a 'bindings' array.".to_string());
        return errors;
    };

    for (idx, item) in bindings.iter().enumerate() {
        let item_path = format!("$.bindings[{idx}]");
        let Some(entry) = item.as_object() else {
            errors.push(format!("{item_path} must be a JSON object."));
            continue;
        };

        for required in ["key", "commandId", "scope"] {
            match entry.get(required).and_then(Value::as_str).map(str::trim) {
                Some(s) if !s.is_empty() => {
                    check_env_shortcut_string(&format!("{item_path}.{required}"), s, &mut errors);
                    if required == "commandId" && !is_safe_command_id(s) {
                        errors.push(format!(
                            "{item_path}.commandId '{}' must be a clean audited command identifier without whitespace or shell metacharacters.",
                            s
                        ));
                    }
                }
                _ => {
                    errors.push(format!(
                        "{item_path} is missing non-empty string field '{required}'."
                    ));
                }
            }
        }

        // Check any additional string fields on the binding for forbidden raw command tokens.
        for (k, v) in entry {
            if !matches!(k.as_str(), "key" | "commandId" | "scope") {
                scan_env_shortcut_strings_recursive(v, &format!("{item_path}.{k}"), &mut errors);
            }
        }
    }

    // Also scan non-binding fields to prevent smuggled command strings.
    for (k, v) in obj {
        if k != "bindings" {
            scan_env_shortcut_strings_recursive(v, &format!("$.{k}"), &mut errors);
        }
    }

    errors
}

fn is_safe_command_id(s: &str) -> bool {
    !s.is_empty()
        && s.len() <= 128
        && s.bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'_' | b'-' | b'.' | b':'))
}

fn check_env_shortcut_string(path: &str, text: &str, errors: &mut Vec<String>) {
    let lower = text.to_ascii_lowercase();
    let forbidden_tokens = [
        (";", "command separator ';'"),
        ("|", "pipe '|'"),
        ("shell", "raw 'shell' invocation"),
        ("load(", "SKILL 'load(' call"),
        ("system(", "process 'system(' call"),
        ("`", "backtick substitution"),
        ("$(", "shell subexpression '$('"),
        ("&&", "command chaining '&&'"),
        ("eval(", "dynamic 'eval(' call"),
        ("exec(", "dynamic 'exec(' call"),
        ("ipcbeginprocess", "IPC process spawn"),
    ];
    for (token, desc) in forbidden_tokens {
        if lower.contains(token) {
            errors.push(format!(
                "{path} contains forbidden raw command pattern ({desc}): '{}'",
                text
            ));
        }
    }
    if text.contains('\n') || text.contains('\r') {
        errors.push(format!("{path} must not contain newline characters."));
    }
}

fn scan_env_shortcut_strings_recursive(val: &Value, path: &str, errors: &mut Vec<String>) {
    match val {
        Value::String(s) => check_env_shortcut_string(path, s, errors),
        Value::Array(arr) => {
            for (idx, item) in arr.iter().enumerate() {
                scan_env_shortcut_strings_recursive(item, &format!("{path}[{idx}]"), errors);
            }
        }
        Value::Object(map) => {
            for (k, v) in map {
                scan_env_shortcut_strings_recursive(v, &format!("{path}.{k}"), errors);
            }
        }
        _ => {}
    }
}

fn validate_fab_preset(value: &Value) -> Vec<String> {
    const FORBIDDEN_KEYS: &[&str] = &[
        "postprocess",
        "post_process",
        "preprocess",
        "pre_process",
        "command",
        "commands",
        "rawcommand",
        "shellcommand",
        "exe",
        "executable",
        "binary",
        "script",
        "scripts",
        "shell",
        "eval",
        "exec",
        "execute",
        "run",
    ];
    let mut errors = Vec::new();
    let Some(obj) = value.as_object() else {
        errors.push("fabPreset asset must be a JSON object.".to_string());
        return errors;
    };

    let has_known_field = obj.keys().any(|k| {
        KNOWN_FAB_PRESET_FIELDS
            .iter()
            .any(|known| known.eq_ignore_ascii_case(k))
    });
    if !has_known_field {
        errors.push(
            "fabPreset asset must include at least one recognized Gerber/fabrication configuration field (e.g. gerberFormat, fabHouse, units, films, renaming, steps)."
                .to_string(),
        );
    }

    scan_forbidden_keys_recursive(value, "$", FORBIDDEN_KEYS, &mut errors);
    scan_fab_strings_recursive(value, "$", &mut errors);
    errors
}

fn scan_fab_strings_recursive(val: &Value, path: &str, errors: &mut Vec<String>) {
    match val {
        Value::String(s) => {
            let trimmed = s.trim();
            let lower = trimmed.to_ascii_lowercase();
            if trimmed.contains("..") {
                errors.push(format!(
                    "{path} contains forbidden path traversal '..': '{}'",
                    trimmed
                ));
            }
            if is_absolute_path_string(trimmed) {
                errors.push(format!(
                    "{path} contains forbidden absolute path: '{}'",
                    trimmed
                ));
            }
            for ext in [".exe", ".bat", ".cmd", ".ps1", ".vbs", ".msi", ".dll"] {
                if lower.ends_with(ext) || lower.contains(&format!("{ext} ")) {
                    errors.push(format!(
                        "{path} references forbidden executable file ({ext}): '{}'",
                        trimmed
                    ));
                }
            }
            for tok in ["system(", "load(", "axlshell", "ipcbeginprocess"] {
                if lower.contains(tok) {
                    errors.push(format!(
                        "{path} contains forbidden executable token '{tok}': '{}'",
                        trimmed
                    ));
                }
            }
        }
        Value::Array(arr) => {
            for (idx, item) in arr.iter().enumerate() {
                scan_fab_strings_recursive(item, &format!("{path}[{idx}]"), errors);
            }
        }
        Value::Object(map) => {
            for (k, v) in map {
                scan_fab_strings_recursive(v, &format!("{path}.{k}"), errors);
            }
        }
        _ => {}
    }
}

fn is_absolute_path_string(s: &str) -> bool {
    let bytes = s.as_bytes();
    if bytes.is_empty() {
        return false;
    }
    if bytes[0] == b'/' || bytes[0] == b'\\' {
        return true;
    }
    if bytes.len() >= 2 && bytes[0].is_ascii_alphabetic() && bytes[1] == b':' {
        return bytes.len() == 2 || matches!(bytes[2], b'\\' | b'/');
    }
    false
}

fn validate_qa_profile(value: &Value) -> Vec<String> {
    const FORBIDDEN_KEYS: &[&str] = &[
        "script",
        "scripts",
        "code",
        "eval",
        "exec",
        "execute",
        "function",
        "fn",
        "command",
        "commands",
        "shell",
        "rawcommand",
        "shellcommand",
        "skill",
        "tcl",
        "js",
        "javascript",
        "exe",
        "postprocess",
    ];
    let mut errors = Vec::new();
    let Some(obj) = value.as_object() else {
        errors.push("qaProfile asset must be a JSON object.".to_string());
        return errors;
    };

    match obj.get("rules") {
        Some(Value::Object(map)) => {
            if map.is_empty() {
                errors.push("qaProfile 'rules' object must not be empty.".to_string());
            } else {
                let mut has_numeric = false;
                for (rule_key, rule_val) in map {
                    match rule_val {
                        Value::Number(_) => {
                            has_numeric = true;
                        }
                        Value::Bool(_) => {}
                        Value::Object(inner) => {
                            if inner.values().any(|v| v.is_number()) {
                                has_numeric = true;
                            }
                        }
                        _ => {
                            errors.push(format!(
                                "qaProfile rule '$.rules.{rule_key}' must be a numeric threshold, boolean flag, or threshold object."
                            ));
                        }
                    }
                }
                if !has_numeric {
                    errors.push(
                        "qaProfile 'rules' must define at least one numeric threshold.".to_string(),
                    );
                }
            }
        }
        Some(Value::Array(arr)) => {
            if arr.is_empty() {
                errors.push("qaProfile 'rules' array must not be empty.".to_string());
            } else {
                let mut has_numeric = false;
                for (idx, item) in arr.iter().enumerate() {
                    match item {
                        Value::Object(inner) => {
                            if inner.values().any(|v| v.is_number()) {
                                has_numeric = true;
                            }
                        }
                        Value::Number(_) => {
                            has_numeric = true;
                        }
                        _ => {
                            errors.push(format!(
                                "qaProfile rule '$.rules[{idx}]' must be a threshold object or number."
                            ));
                        }
                    }
                }
                if !has_numeric {
                    errors.push(
                        "qaProfile 'rules' must define at least one numeric threshold.".to_string(),
                    );
                }
            }
        }
        Some(_) => {
            errors.push("qaProfile 'rules' field must be an object or array.".to_string());
        }
        None => {
            errors.push("qaProfile asset is missing required 'rules' object or array.".to_string());
        }
    }

    scan_forbidden_keys_recursive(value, "$", FORBIDDEN_KEYS, &mut errors);
    scan_forbidden_script_strings_recursive(value, "$", &mut errors);
    errors
}

fn validate_bom_template(value: &Value) -> Vec<String> {
    const FORBIDDEN_KEYS: &[&str] = &[
        "macro",
        "macros",
        "vba",
        "script",
        "scripts",
        "command",
        "commands",
        "exec",
        "execute",
        "eval",
        "formula",
        "formulas",
        "shell",
        "exe",
    ];
    let mut errors = Vec::new();
    let Some(obj) = value.as_object() else {
        errors.push("bomTemplate asset must be a JSON object.".to_string());
        return errors;
    };

    match obj.get("columns").and_then(Value::as_array) {
        Some(cols) if !cols.is_empty() => {
            for (idx, col) in cols.iter().enumerate() {
                match col {
                    Value::String(s) if !s.trim().is_empty() => {}
                    Value::Object(map) if !map.is_empty() => {}
                    _ => {
                        errors.push(format!(
                            "bomTemplate '$.columns[{idx}]' must be a non-empty column name or column definition object."
                        ));
                    }
                }
            }
        }
        Some(_) => {
            errors.push("bomTemplate 'columns' array must not be empty.".to_string());
        }
        None => {
            errors.push("bomTemplate asset must contain a 'columns' array.".to_string());
        }
    }

    scan_forbidden_keys_recursive(value, "$", FORBIDDEN_KEYS, &mut errors);
    scan_bom_formula_injection_recursive(value, "$", &mut errors);
    errors
}

fn scan_bom_formula_injection_recursive(val: &Value, path: &str, errors: &mut Vec<String>) {
    match val {
        Value::String(s) => {
            let trimmed = s.trim_start_matches(|c: char| {
                c.is_whitespace() || matches!(c, '\t' | '\r' | '\n')
            });
            if let Some(first) = trimmed.chars().next() {
                if matches!(first, '=' | '+' | '-' | '@') {
                    errors.push(format!(
                        "{path} starts with forbidden Excel formula prefix '{first}': '{}'",
                        s
                    ));
                }
            }
        }
        Value::Array(arr) => {
            for (idx, item) in arr.iter().enumerate() {
                scan_bom_formula_injection_recursive(item, &format!("{path}[{idx}]"), errors);
            }
        }
        Value::Object(map) => {
            for (k, v) in map {
                scan_bom_formula_injection_recursive(v, &format!("{path}.{k}"), errors);
            }
        }
        _ => {}
    }
}

fn scan_forbidden_keys_recursive(
    val: &Value,
    path: &str,
    forbidden_keys_lower: &[&str],
    errors: &mut Vec<String>,
) {
    match val {
        Value::Object(map) => {
            for (k, v) in map {
                let k_lower = k.to_ascii_lowercase();
                if forbidden_keys_lower.contains(&k_lower.as_str()) {
                    errors.push(format!(
                        "{path}.{k} uses forbidden executable/script field '{k}'."
                    ));
                }
                scan_forbidden_keys_recursive(
                    v,
                    &format!("{path}.{k}"),
                    forbidden_keys_lower,
                    errors,
                );
            }
        }
        Value::Array(arr) => {
            for (idx, item) in arr.iter().enumerate() {
                scan_forbidden_keys_recursive(
                    item,
                    &format!("{path}[{idx}]"),
                    forbidden_keys_lower,
                    errors,
                );
            }
        }
        _ => {}
    }
}

fn scan_forbidden_script_strings_recursive(val: &Value, path: &str, errors: &mut Vec<String>) {
    const SCRIPT_PATTERNS: &[&str] = &[
        "<script",
        "javascript:",
        "eval(",
        "new function",
        "function(",
        "function ",
        "=>",
        "load(",
        "system(",
        "procedure(",
        "defun ",
        "proc ",
        "import ",
        "require(",
        "child_process",
        "axlshell",
        "ipcbeginprocess",
    ];
    match val {
        Value::String(s) => {
            let lower = s.to_ascii_lowercase();
            for pat in SCRIPT_PATTERNS {
                if lower.contains(pat) {
                    errors.push(format!(
                        "{path} contains forbidden embedded script/code pattern '{pat}'."
                    ));
                }
            }
        }
        Value::Array(arr) => {
            for (idx, item) in arr.iter().enumerate() {
                scan_forbidden_script_strings_recursive(item, &format!("{path}[{idx}]"), errors);
            }
        }
        Value::Object(map) => {
            for (k, v) in map {
                scan_forbidden_script_strings_recursive(v, &format!("{path}.{k}"), errors);
            }
        }
        _ => {}
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn color_theme_validator_accepts_valid_and_rejects_scripts() {
        let valid = json!({
            "schemaVersion": 1,
            "name": "High Contrast Dark",
            "layers": {
                "ETCH/TOP": "#ef4444",
                "ETCH/BOTTOM": "#3b82f6"
            }
        });
        assert!(validate_asset_payload("colorTheme", &valid).is_empty());

        let missing_layers = json!({ "name": "No layers" });
        assert!(!validate_asset_payload("colorTheme", &missing_layers).is_empty());

        let with_script = json!({
            "layers": { "ETCH/TOP": "#ffffff" },
            "script": "axlShell(\"done\")"
        });
        assert!(!validate_asset_payload("colorTheme", &with_script).is_empty());
    }

    #[test]
    fn env_shortcuts_validator_rejects_raw_commands_and_accepts_audited_bindings() {
        let valid = json!({
            "schemaVersion": 1,
            "bindings": [
                { "key": "F2", "commandId": "boomflow.route.add_via", "scope": "allegro" },
                { "key": "Ctrl+Shift+M", "commandId": "boomflow.silk.mirror", "scope": "allegro" }
            ]
        });
        assert!(validate_asset_payload("envShortcuts", &valid).is_empty());

        for bad_cmd in [
            "done; oops",
            "route | calc",
            "shell notepad",
            "load(\"evil.il\")",
            "system(\"cmd.exe\")",
        ] {
            let bad = json!({
                "bindings": [
                    { "key": "F9", "commandId": bad_cmd, "scope": "allegro" }
                ]
            });
            let errs = validate_asset_payload("envShortcuts", &bad);
            assert!(
                !errs.is_empty(),
                "expected envShortcuts to reject raw command '{}'",
                bad_cmd
            );
        }

        let with_raw_key = json!({
            "bindings": [
                { "key": "F9", "commandId": "safe_cmd", "scope": "allegro", "rawCommand": "done" }
            ]
        });
        assert!(!validate_asset_payload("envShortcuts", &with_raw_key).is_empty());
    }

    #[test]
    fn fab_preset_validator_enforces_gerber_fields_and_blocks_exec_or_traversal() {
        let valid = json!({
            "fabHouse": "JLCPCB",
            "gerberFormat": "RS274X",
            "units": "MILLIMETERS",
            "renaming": "jlcpcb",
            "zipOutput": true
        });
        assert!(validate_asset_payload("fabPreset", &valid).is_empty());

        let with_post_process = json!({
            "gerberFormat": "RS274X",
            "postProcess": "upload.exe"
        });
        assert!(!validate_asset_payload("fabPreset", &with_post_process).is_empty());

        let with_command = json!({
            "gerberFormat": "RS274X",
            "command": "cmd /c dir"
        });
        assert!(!validate_asset_payload("fabPreset", &with_command).is_empty());

        let with_exe = json!({
            "gerberFormat": "RS274X",
            "exe": "tool.exe"
        });
        assert!(!validate_asset_payload("fabPreset", &with_exe).is_empty());

        let with_traversal = json!({
            "gerberFormat": "RS274X",
            "fileNaming": "../outside/gerber"
        });
        assert!(!validate_asset_payload("fabPreset", &with_traversal).is_empty());

        let with_abs_path = json!({
            "gerberFormat": "RS274X",
            "fileNaming": "C:\\Windows\\System32\\cmd.exe"
        });
        assert!(!validate_asset_payload("fabPreset", &with_abs_path).is_empty());
    }

    #[test]
    fn qa_profile_validator_accepts_numeric_rules_and_rejects_embedded_code() {
        let valid_obj = json!({
            "name": "HDI 4-Layer Strict",
            "rules": {
                "minTraceWidthMil": 3.5,
                "minClearanceMil": 3.5,
                "annularRingMil": { "min": 4.0, "severity": "error" }
            }
        });
        assert!(validate_asset_payload("qaProfile", &valid_obj).is_empty());

        let valid_arr = json!({
            "rules": [
                { "id": "process_annular_ring", "minMil": 4.0, "enabled": true }
            ]
        });
        assert!(validate_asset_payload("qaProfile", &valid_arr).is_empty());

        let with_code = json!({
            "rules": {
                "minTraceWidthMil": 4.0,
                "custom": { "min": 2.0, "note": "function() { eval('x'); }" }
            }
        });
        assert!(!validate_asset_payload("qaProfile", &with_code).is_empty());
    }

    #[test]
    fn bom_template_validator_blocks_excel_formula_injection() {
        let valid = json!({
            "name": "Standard SMT BOM",
            "columns": [
                { "field": "refdes", "header": "Designator" },
                { "field": "partNumber", "header": "MPN", "defaultValue": "N/A" },
                { "field": "qty", "header": "Quantity" }
            ],
            "footerNote": "Generated by BoomFlow"
        });
        assert!(validate_asset_payload("bomTemplate", &valid).is_empty());

        for payload in [
            "=CMD|'/C calc'!A0",
            "+1+1",
            "-2+3",
            "@SUM(1+1)",
            "  \t=HYPERLINK(\"http://evil\")",
        ] {
            let bad = json!({
                "columns": [
                    { "field": "refdes", "header": "Designator", "defaultValue": payload }
                ]
            });
            let errs = validate_asset_payload("bomTemplate", &bad);
            assert!(
                !errs.is_empty(),
                "expected bomTemplate to reject Excel formula '{}'",
                payload
            );
        }
    }

    #[test]
    fn asset_registry_persists_slot_refs_and_reports_uninstall_checks() {
        let root = std::env::temp_dir().join(format!(
            "bf_asset_refs_test_{}",
            uuid::Uuid::new_v4().simple()
        ));
        let refs_file = root.join("asset-refs.json");

        {
            let mut reg = AssetRegistry::load_or_new(refs_file.clone());
            reg.set_active_slot_ref("colorTheme", "acme.dark-theme", "dark-v1")
                .unwrap();
            reg.set_active_slot_ref("bomTemplate", "acme.dark-theme", "bom-v1")
                .unwrap();
            let check = reg.check_uninstall_refs("acme.dark-theme");
            assert_eq!(check.plugin_id, "acme.dark-theme");
            assert_eq!(check.active_slots, vec!["bomTemplate", "colorTheme"]);
            assert!(reg.check_uninstall_refs("other.plugin").active_slots.is_empty());
        }

        // Reload from disk and verify persistence
        let reloaded = AssetRegistry::load_or_new(refs_file);
        let check = reloaded.check_uninstall_refs("acme.dark-theme");
        assert_eq!(check.active_slots, vec!["bomTemplate", "colorTheme"]);

        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn list_registered_assets_detects_tampered_file_and_skips_disabled_plugins() {
        use crate::extension_runtime::{
            paths::PluginStoragePaths,
            registry::PluginRegistry,
        };
        use plugin_core::{pack_plugin_dir, scaffold_plugin, PluginTemplateKind, TrustTier};

        let root = std::env::temp_dir().join(format!(
            "bf_asset_tamper_test_{}",
            uuid::Uuid::new_v4().simple()
        ));
        let src_dir = root.join("src");
        let bfpkg = root.join("acme.palette.bfpkg");
        let runtime_root = root.join("runtime");

        scaffold_plugin(&src_dir, PluginTemplateKind::Asset, "acme", "palette").unwrap();
        pack_plugin_dir(&src_dir, &bfpkg).unwrap();

        let paths = PluginStoragePaths::from_root(runtime_root, "custom", true, vec![]);
        paths.ensure_all_dirs().unwrap();

        let mut reg = PluginRegistry::load_from_paths(&paths);
        let rec = reg
            .install_bfpkg(
                &paths,
                &bfpkg,
                "local",
                "local-dev",
                TrustTier::Local,
            )
            .unwrap();
        assert_eq!(rec.status, PluginInstallStatus::Enabled);

        let asset_reg = AssetRegistry::load_or_new(paths.root_dir.join("asset-refs.json"));
        let listed_ok = asset_reg.list_registered_assets(&reg.list_plugins(), None);
        assert_eq!(listed_ok.len(), 1);
        assert!(listed_ok[0].valid);
        assert!(listed_ok[0].data.is_object());

        // Tamper with installed asset JSON -> SHA-256 mismatch invalidates asset & nulls data
        let installed_asset = PathBuf::from(&rec.install_dir).join("assets/palette.json");
        fs::write(
            &installed_asset,
            r##"{"layers":{"ETCH/TOP":"#000000"},"script":"evil()"}"##,
        )
        .unwrap();
        let listed_tampered = asset_reg.list_registered_assets(&reg.list_plugins(), None);
        assert_eq!(listed_tampered.len(), 1);
        assert!(!listed_tampered[0].valid);
        assert!(listed_tampered[0].data.is_null());
        assert!(listed_tampered[0]
            .validation_errors
            .iter()
            .any(|e| e.contains("SHA-256 mismatch")));

        // Disabling plugin hides its assets from AssetRegistry
        reg.disable_plugin(&paths, "acme.palette").unwrap();
        let listed_disabled = asset_reg.list_registered_assets(&reg.list_plugins(), None);
        assert!(listed_disabled.is_empty());

        let _ = fs::remove_dir_all(&root);
    }
}
