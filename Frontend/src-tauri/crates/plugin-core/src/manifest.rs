use std::collections::{BTreeMap, BTreeSet, HashSet};
use std::sync::OnceLock;

use regex::Regex;
use serde::{Deserialize, Serialize};

use crate::error::PluginCoreError;

pub const MANIFEST_FILENAME: &str = "boomflow-plugin.json";
pub const CANONICAL_SCHEMA_URL: &str = "https://flow.boooom.cn/schemas/plugin/v1.json";
pub const PLUGIN_API_VERSION: u32 = 1;

/// Allegro core built-in commands that plugins MUST NEVER shadow or register as `nativeCommand`.
pub const ALLEGRO_RESERVED_COMMANDS: &[&str] = &[
    "move", "route", "delete", "add", "copy", "slide", "spin", "mirror", "save", "open", "exit",
    "quit", "undo", "redo", "oops", "done", "cancel",
];

/// Valid asset slots for v1 restricted data assets.
pub const VALID_ASSET_SLOTS: &[&str] = &[
    "colorTheme",
    "envShortcuts",
    "fabPreset",
    "qaProfile",
    "bomTemplate",
];

/// Valid file-system scope tokens for `fs.read` / `fs.write` scoped permissions.
pub const VALID_FS_SCOPES: &[&str] = &["$designDir", "$pluginData", "$tempDir"];

/// Valid Hook event prefixes in v1.
pub const VALID_HOOK_PREFIXES: &[&str] = &["before:", "after:", "enrich:", "check:"];

/// Localized text supporting `{ "zh": "...", "en": "..." }` (plus optional extra locales) or plain string.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(untagged)]
pub enum LocalizedText {
    Localized {
        #[serde(default, skip_serializing_if = "Option::is_none")]
        zh: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        en: Option<String>,
        #[serde(flatten)]
        extra: BTreeMap<String, String>,
    },
    Plain(String),
}

impl LocalizedText {
    pub fn new(zh: impl Into<String>, en: impl Into<String>) -> Self {
        Self::Localized {
            zh: Some(zh.into()),
            en: Some(en.into()),
            extra: BTreeMap::new(),
        }
    }

    pub fn is_empty(&self) -> bool {
        match self {
            Self::Plain(s) => s.trim().is_empty(),
            Self::Localized { zh, en, extra } => {
                let zh_empty = zh.as_deref().map_or(true, |s| s.trim().is_empty());
                let en_empty = en.as_deref().map_or(true, |s| s.trim().is_empty());
                let extra_empty = extra.values().all(|v| v.trim().is_empty());
                zh_empty && en_empty && extra_empty
            }
        }
    }

    pub fn best(&self, preferred_lang: &str) -> &str {
        match self {
            Self::Plain(s) => s.as_str(),
            Self::Localized { zh, en, extra } => {
                if preferred_lang.starts_with("zh") {
                    if let Some(s) = zh.as_deref().filter(|s| !s.trim().is_empty()) {
                        return s;
                    }
                    if let Some(s) = en.as_deref().filter(|s| !s.trim().is_empty()) {
                        return s;
                    }
                } else {
                    if let Some(s) = en.as_deref().filter(|s| !s.trim().is_empty()) {
                        return s;
                    }
                    if let Some(s) = zh.as_deref().filter(|s| !s.trim().is_empty()) {
                        return s;
                    }
                }
                extra
                    .get(preferred_lang)
                    .map(String::as_str)
                    .or_else(|| extra.values().find(|v| !v.trim().is_empty()).map(String::as_str))
                    .unwrap_or("")
            }
        }
    }
}

/// Command runtime engine.
///
/// `quickjs` (QuickJS-ng) is the primary sandbox runtime; `wasm` (Extism / Wasmtime) is reserved
/// for future heavy-compute workloads.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum PluginRuntime {
    None,
    Quickjs,
    Wasm,
    Skill,
    Tcl,
    Process,
}

impl PluginRuntime {
    pub fn is_native(self) -> bool {
        matches!(self, Self::Skill | Self::Tcl | Self::Process)
    }

    pub fn is_sandbox(self) -> bool {
        matches!(self, Self::Quickjs | Self::Wasm)
    }

    pub fn as_str(self) -> &'static str {
        match self {
            Self::None => "none",
            Self::Quickjs => "quickjs",
            Self::Wasm => "wasm",
            Self::Skill => "skill",
            Self::Tcl => "tcl",
            Self::Process => "process",
        }
    }
}

/// Converged 2-value execution boundary.
/// - `managed`: Host-orchestrated `Plan -> Preview -> Apply` over read-only IR & `MutationOps`.
/// - `native`: Full-privilege native SKILL/Tcl/process code with explicit user consent.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum ExecutionMode {
    Managed,
    Native,
}

/// Target EDA host environment for a command.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum PluginHost {
    Allegro,
    Capture,
    Standalone,
}

/// UI surface mount location.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum SurfaceType {
    ToolPage,
    Slot,
    Headless,
}

/// UI surface renderer mode.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum SurfaceRenderer {
    Declarative,
    Webui,
    None,
}

/// Host-assigned trust tier derived from verified catalog/policy (never self-asserted by manifest).
#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Hash, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum TrustTier {
    Official,
    Verified,
    Community,
    Local,
    Private,
}

/// Host-derived risk classification ordered from lowest to highest severity.
#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum RiskLevel {
    Low,
    Medium,
    High,
    CriticalOpaque,
}

/// Requested EDA transaction mode.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum TransactionMode {
    InteractiveUndo,
    Db,
    None,
}

/// Requested pre-write backup mode.
/// Accepts both canonical `"on_first_write"` and camelCase alias `"onFirstWrite"`.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
pub enum BackupMode {
    #[serde(rename = "on_first_write", alias = "onFirstWrite")]
    OnFirstWrite,
    #[serde(rename = "none")]
    None,
}

/// Scoped permission declaration carrying human-readable reason plus path scopes or network domains.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ScopedPermission {
    pub reason: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub scope: Option<Vec<String>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub domains: Option<Vec<String>>,
}

/// Single permission entry: `false` (explicitly denied), plain reason string, or scoped object.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(untagged)]
pub enum PermissionGrant {
    Flag(bool),
    Reason(String),
    Scoped(ScopedPermission),
}

impl PermissionGrant {
    pub fn is_granted(&self) -> bool {
        match self {
            Self::Flag(b) => *b,
            Self::Reason(_) | Self::Scoped(_) => true,
        }
    }

    pub fn reason(&self) -> Option<&str> {
        match self {
            Self::Flag(_) => None,
            Self::Reason(r) => Some(r.as_str()),
            Self::Scoped(s) => Some(s.reason.as_str()),
        }
    }

    pub fn scopes(&self) -> Option<&[String]> {
        match self {
            Self::Scoped(s) => s.scope.as_deref(),
            _ => None,
        }
    }

    pub fn domains(&self) -> Option<&[String]> {
        match self {
            Self::Scoped(s) => s.domains.as_deref(),
            _ => None,
        }
    }
}

/// Package-level permission ceiling declared in `boomflow-plugin.json`.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct PermissionSet {
    #[serde(rename = "allegro.read", default, skip_serializing_if = "Option::is_none")]
    pub allegro_read: Option<PermissionGrant>,
    #[serde(rename = "allegro.write", default, skip_serializing_if = "Option::is_none")]
    pub allegro_write: Option<PermissionGrant>,
    #[serde(rename = "capture.read", default, skip_serializing_if = "Option::is_none")]
    pub capture_read: Option<PermissionGrant>,
    #[serde(rename = "capture.write", default, skip_serializing_if = "Option::is_none")]
    pub capture_write: Option<PermissionGrant>,
    #[serde(rename = "fs.read", default, skip_serializing_if = "Option::is_none")]
    pub fs_read: Option<PermissionGrant>,
    #[serde(rename = "fs.write", default, skip_serializing_if = "Option::is_none")]
    pub fs_write: Option<PermissionGrant>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub network: Option<PermissionGrant>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub clipboard: Option<PermissionGrant>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub process: Option<PermissionGrant>,
}

impl PermissionSet {
    pub const KNOWN_PERMISSIONS: &'static [&'static str] = &[
        "allegro.read",
        "allegro.write",
        "capture.read",
        "capture.write",
        "fs.read",
        "fs.write",
        "network",
        "clipboard",
        "process",
    ];

    pub fn is_known(name: &str) -> bool {
        Self::KNOWN_PERMISSIONS.contains(&name)
    }

    pub fn get(&self, name: &str) -> Option<&PermissionGrant> {
        match name {
            "allegro.read" => self.allegro_read.as_ref(),
            "allegro.write" => self.allegro_write.as_ref(),
            "capture.read" => self.capture_read.as_ref(),
            "capture.write" => self.capture_write.as_ref(),
            "fs.read" => self.fs_read.as_ref(),
            "fs.write" => self.fs_write.as_ref(),
            "network" => self.network.as_ref(),
            "clipboard" => self.clipboard.as_ref(),
            "process" => self.process.as_ref(),
            _ => None,
        }
    }

    pub fn set(&mut self, name: &str, grant: PermissionGrant) -> bool {
        match name {
            "allegro.read" => self.allegro_read = Some(grant),
            "allegro.write" => self.allegro_write = Some(grant),
            "capture.read" => self.capture_read = Some(grant),
            "capture.write" => self.capture_write = Some(grant),
            "fs.read" => self.fs_read = Some(grant),
            "fs.write" => self.fs_write = Some(grant),
            "network" => self.network = Some(grant),
            "clipboard" => self.clipboard = Some(grant),
            "process" => self.process = Some(grant),
            _ => return false,
        }
        true
    }

    pub fn is_granted(&self, name: &str) -> bool {
        self.get(name).map_or(false, PermissionGrant::is_granted)
    }

    pub fn granted_names(&self) -> BTreeSet<String> {
        Self::KNOWN_PERMISSIONS
            .iter()
            .filter(|&&k| self.is_granted(k))
            .map(|&k| k.to_string())
            .collect()
    }

    pub fn entries(&self) -> Vec<(&'static str, &PermissionGrant)> {
        let mut out = Vec::new();
        for &k in Self::KNOWN_PERMISSIONS {
            if let Some(grant) = self.get(k) {
                out.push((k, grant));
            }
        }
        out
    }
}

/// Host engine compatibility bounds.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct EnginesSpec {
    pub boomflow: String,
    pub plugin_api: u32,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub allegro: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub capture: Option<String>,
}

/// Layout hints aligned with BoomFlow frontend `ToolLayoutSpec`.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SurfaceLayout {
    #[serde(default)]
    pub flex_fill: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub full_width: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub docked_footer: Option<bool>,
}

/// UI surface contribution entry.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SurfaceContribution {
    #[serde(rename = "type")]
    pub surface_type: SurfaceType,
    pub id: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub icon: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub category: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub workflow_group: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub search_aliases: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub slot: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub layout: Option<SurfaceLayout>,
    pub renderer: SurfaceRenderer,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub form: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub entry: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub command: Option<String>,
}

/// Local MCP Gateway exposure settings for a command.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct McpExposeSpec {
    #[serde(default)]
    pub expose: bool,
    #[serde(default = "default_true")]
    pub requires_confirm: bool,
}

fn default_true() -> bool {
    true
}

/// Executable command contribution entry.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CommandContribution {
    pub id: String,
    pub host: PluginHost,
    pub runtime: PluginRuntime,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub entry: Option<String>,
    pub execution: ExecutionMode,
    #[serde(default)]
    pub permissions: Vec<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub function: Option<String>,
    /// Forbidden on `managed` commands (host owns Apply exclusively).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub apply_function: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub params: Option<String>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub ir: Vec<String>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub operations: Vec<String>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub requires_capabilities: Vec<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub transaction: Option<TransactionMode>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub backup: Option<BackupMode>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub timeout_ms: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub native_command: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub mcp: Option<McpExposeSpec>,
}

/// Hook contribution (`before:*`, `after:*`, `enrich:*`, `check:*`).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct HookContribution {
    pub event: String,
    pub command: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub schema_version: Option<u32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub priority: Option<i32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub timeout_ms: Option<u64>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub projection: Vec<String>,
}

/// Restricted read-only JSON data asset contribution.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AssetContribution {
    pub slot: String,
    pub id: String,
    pub path: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub display_name: Option<LocalizedText>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub description: Option<LocalizedText>,
}

/// Allegro menu entry bound to a declared command.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AllegroMenuContribution {
    pub path: String,
    pub command: String,
}

/// Capture Accessories menu entry bound to a declared command.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CaptureMenuContribution {
    pub path: String,
    pub command: String,
}

/// All contribution points declared by a plugin.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ContributesSpec {
    #[serde(default)]
    pub surfaces: Vec<SurfaceContribution>,
    #[serde(default)]
    pub commands: Vec<CommandContribution>,
    #[serde(default)]
    pub hooks: Vec<HookContribution>,
    #[serde(default)]
    pub assets: Vec<AssetContribution>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub allegro_menus: Vec<AllegroMenuContribution>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub capture_menus: Vec<CaptureMenuContribution>,
}

/// Canonical BoomFlow Plugin Manifest v1 (`boomflow-plugin.json`).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PluginManifest {
    #[serde(rename = "$schema", default, skip_serializing_if = "Option::is_none")]
    pub schema: Option<String>,
    pub id: String,
    pub version: String,
    pub publisher: String,
    pub display_name: LocalizedText,
    pub description: LocalizedText,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub license: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub repository: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub icon: Option<String>,
    pub engines: EnginesSpec,
    #[serde(default)]
    pub requires_capabilities: Vec<String>,
    #[serde(default)]
    pub activation: Vec<String>,
    #[serde(default)]
    pub permissions: PermissionSet,
    #[serde(default)]
    pub contributes: ContributesSpec,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub config_schema: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub data_version: Option<u32>,
}

impl PluginManifest {
    /// Parse a Manifest v1 JSON string.
    pub fn from_json_str(raw: &str) -> Result<Self, PluginCoreError> {
        serde_json::from_str(raw).map_err(|e| PluginCoreError::ManifestParse {
            message: format!("failed to parse {}: {}", MANIFEST_FILENAME, e),
        })
    }

    /// Return the normalized `<publisher>_<name>` identifier prefix used for SKILL/Tcl namespaces.
    pub fn symbol_namespace_prefix(&self) -> String {
        let name = self
            .id
            .split_once('.')
            .map(|(_, n)| n)
            .unwrap_or(self.id.as_str());
        format!(
            "{}_{}",
            self.publisher.replace('-', "_"),
            name.replace('-', "_")
        )
    }

    /// Expected `nativeCommand` prefix (`bf_<publisher>_`).
    pub fn native_command_prefix(&self) -> String {
        format!("bf_{}_", self.publisher.replace('-', "_"))
    }
}

/// Diagnostic severity level.
#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Hash, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum DiagnosticSeverity {
    Info,
    Warning,
    Error,
}

/// Structured validation / scanner diagnostic emitted for both humans and AI coding agents.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct Diagnostic {
    pub code: String,
    pub severity: DiagnosticSeverity,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub file: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub line: Option<usize>,
    pub message: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub fix: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub docs: Option<String>,
}

impl Diagnostic {
    pub fn error(
        code: impl Into<String>,
        file: Option<String>,
        line: Option<usize>,
        message: impl Into<String>,
        fix: Option<String>,
        docs: Option<String>,
    ) -> Self {
        Self {
            code: code.into(),
            severity: DiagnosticSeverity::Error,
            file,
            line,
            message: message.into(),
            fix,
            docs,
        }
    }

    pub fn warning(
        code: impl Into<String>,
        file: Option<String>,
        line: Option<usize>,
        message: impl Into<String>,
        fix: Option<String>,
        docs: Option<String>,
    ) -> Self {
        Self {
            code: code.into(),
            severity: DiagnosticSeverity::Warning,
            file,
            line,
            message: message.into(),
            fix,
            docs,
        }
    }

    pub fn info(
        code: impl Into<String>,
        file: Option<String>,
        line: Option<usize>,
        message: impl Into<String>,
        fix: Option<String>,
        docs: Option<String>,
    ) -> Self {
        Self {
            code: code.into(),
            severity: DiagnosticSeverity::Info,
            file,
            line,
            message: message.into(),
            fix,
            docs,
        }
    }
}

fn plugin_id_regex() -> &'static Regex {
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| Regex::new(r"^[a-z0-9][a-z0-9-]{1,30}\.[a-z0-9][a-z0-9-]{1,40}$").unwrap())
}

fn publisher_regex() -> &'static Regex {
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| Regex::new(r"^[a-z0-9][a-z0-9-]{1,30}$").unwrap())
}

fn semver_regex() -> &'static Regex {
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| {
        Regex::new(
            r"^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-((?:0|[1-9]\d*|\d*[a-zA-Z-][0-9a-zA-Z-]*)(?:\.(?:0|[1-9]\d*|\d*[a-zA-Z-][0-9a-zA-Z-]*))*))?(?:\+([0-9a-zA-Z-]+(?:\.[0-9a-zA-Z-]+)*))?$",
        )
        .unwrap()
    })
}

fn command_id_regex() -> &'static Regex {
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| Regex::new(r"^[a-z0-9][a-z0-9_-]{1,63}$").unwrap())
}

fn native_cmd_chars_regex() -> &'static Regex {
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| Regex::new(r"^[a-z0-9_]{3,64}$").unwrap())
}

/// Validate a manifest relative path against traversal, absolute paths, drive letters, UNC, ADS, and control chars.
pub fn validate_relative_path(path: &str) -> Result<(), String> {
    if path.is_empty() {
        return Err("path must not be empty".to_string());
    }
    if path.len() > 220 {
        return Err(format!("path exceeds 220 characters (got {})", path.len()));
    }
    if path.chars().any(|c| c == '\0' || (c as u32) < 0x20) {
        return Err("path contains NUL or control characters".to_string());
    }
    if path.starts_with('/') || path.starts_with('\\') {
        return Err("absolute or UNC paths are forbidden".to_string());
    }
    if path.contains('\\') {
        return Err("backslashes are forbidden; use forward slashes '/'".to_string());
    }
    if path.contains(':') {
        return Err("colons (drive letters or Windows ADS) are forbidden".to_string());
    }
    let segments: Vec<&str> = path.split('/').collect();
    if segments.len() > 16 {
        return Err("path nesting exceeds 16 levels".to_string());
    }
    for seg in segments {
        if seg.is_empty() {
            return Err("path contains empty segment or trailing slash".to_string());
        }
        if seg == "." || seg == ".." {
            return Err("path traversal segments ('.' / '..') are forbidden".to_string());
        }
        if seg.ends_with('.') || seg.ends_with(' ') {
            return Err(format!(
                "path segment '{}' must not end with a dot or space",
                seg
            ));
        }
        if is_windows_reserved_device_name(seg) {
            return Err(format!(
                "path segment '{}' matches a Windows reserved device name",
                seg
            ));
        }
    }
    Ok(())
}

/// Check if a filename segment matches Windows reserved DOS device names (`CON`, `PRN`, `AUX`, `NUL`, `COM1`-`COM9`, `LPT1`-`LPT9`),
/// including with extensions such as `CON.txt` or `nul.json`.
pub(crate) fn is_windows_reserved_device_name(segment: &str) -> bool {
    let stem = segment.split('.').next().unwrap_or(segment);
    let upper = stem.to_ascii_uppercase();
    matches!(
        upper.as_str(),
        "CON"
            | "PRN"
            | "AUX"
            | "NUL"
            | "COM1"
            | "COM2"
            | "COM3"
            | "COM4"
            | "COM5"
            | "COM6"
            | "COM7"
            | "COM8"
            | "COM9"
            | "LPT1"
            | "LPT2"
            | "LPT3"
            | "LPT4"
            | "LPT5"
            | "LPT6"
            | "LPT7"
            | "LPT8"
            | "LPT9"
    )
}

/// Validate a `PluginManifest` against all Manifest v1 structural, security, and boundary rules.
pub fn validate_manifest(manifest: &PluginManifest) -> Vec<Diagnostic> {
    let mut diags = Vec::new();
    let mf = Some(MANIFEST_FILENAME.to_string());

    // 1. Plugin ID format
    if !plugin_id_regex().is_match(&manifest.id) {
        diags.push(Diagnostic::error(
            "MANIFEST_ID_INVALID",
            mf.clone(),
            None,
            format!(
                "Plugin id '{}' is invalid; must match ^[a-z0-9][a-z0-9-]{{1,30}}\\.[a-z0-9][a-z0-9-]{{1,40}}$",
                manifest.id
            ),
            Some("Use lowercase ASCII '<publisher>.<plugin-name>', e.g. 'acme.teardrop'.".to_string()),
            Some("manifest#id".to_string()),
        ));
    }

    // 2. Publisher format and prefix consistency with id
    if !publisher_regex().is_match(&manifest.publisher) {
        diags.push(Diagnostic::error(
            "MANIFEST_PUBLISHER_INVALID",
            mf.clone(),
            None,
            format!(
                "Publisher '{}' is invalid; must match ^[a-z0-9][a-z0-9-]{{1,30}}$",
                manifest.publisher
            ),
            Some("Use lowercase ASCII letters, digits, and hyphens (2-31 chars).".to_string()),
            Some("manifest#publisher".to_string()),
        ));
    } else if let Some((id_pub, _)) = manifest.id.split_once('.') {
        if id_pub != manifest.publisher {
            diags.push(Diagnostic::error(
                "MANIFEST_PUBLISHER_MISMATCH",
                mf.clone(),
                None,
                format!(
                    "Plugin id prefix '{}' does not match publisher '{}'",
                    id_pub, manifest.publisher
                ),
                Some(format!(
                    "Rename plugin id to '{}.<name>' or set publisher to '{}'.",
                    manifest.publisher, id_pub
                )),
                Some("manifest#id".to_string()),
            ));
        }
    }

    // 3. SemVer version
    if !semver_regex().is_match(&manifest.version) {
        diags.push(Diagnostic::error(
            "MANIFEST_VERSION_INVALID",
            mf.clone(),
            None,
            format!(
                "Version '{}' is not valid SemVer 2.0 (expected MAJOR.MINOR.PATCH)",
                manifest.version
            ),
            Some("Use strict SemVer such as '1.0.0' or '1.2.0-beta.1'.".to_string()),
            Some("manifest#version".to_string()),
        ));
    }

    // 4. Display name & description
    if manifest.display_name.is_empty() {
        diags.push(Diagnostic::error(
            "MANIFEST_DISPLAY_NAME_EMPTY",
            mf.clone(),
            None,
            "displayName must provide at least one non-empty locale string",
            Some("Provide displayName such as { \"zh\": \"...\", \"en\": \"...\" }.".to_string()),
            Some("manifest#displayName".to_string()),
        ));
    }
    if manifest.description.is_empty() {
        diags.push(Diagnostic::error(
            "MANIFEST_DESCRIPTION_EMPTY",
            mf.clone(),
            None,
            "description must provide at least one non-empty locale string",
            Some("Provide description such as { \"zh\": \"...\", \"en\": \"...\" }.".to_string()),
            Some("manifest#description".to_string()),
        ));
    }

    // 5. Engines
    if manifest.engines.plugin_api != PLUGIN_API_VERSION {
        diags.push(Diagnostic::error(
            "MANIFEST_PLUGIN_API_UNSUPPORTED",
            mf.clone(),
            None,
            format!(
                "Unsupported engines.pluginApi {}; expected {}",
                manifest.engines.plugin_api, PLUGIN_API_VERSION
            ),
            Some(format!("Set engines.pluginApi to {}.", PLUGIN_API_VERSION)),
            Some("manifest#engines".to_string()),
        ));
    }
    if manifest.engines.boomflow.trim().is_empty() {
        diags.push(Diagnostic::error(
            "MANIFEST_ENGINE_BOOMFLOW_EMPTY",
            mf.clone(),
            None,
            "engines.boomflow must specify a minimum BoomFlow version range",
            Some("Set engines.boomflow to e.g. '>=0.4.0'.".to_string()),
            Some("manifest#engines".to_string()),
        ));
    }

    // 6. Optional top-level paths
    if let Some(icon) = &manifest.icon {
        if let Err(reason) = validate_relative_path(icon) {
            diags.push(Diagnostic::error(
                "MANIFEST_PATH_TRAVERSAL",
                mf.clone(),
                None,
                format!("Invalid icon path '{}': {}", icon, reason),
                Some("Use a safe relative path such as 'icon.png'.".to_string()),
                Some("manifest#paths".to_string()),
            ));
        }
    }
    if let Some(cfg) = &manifest.config_schema {
        if let Err(reason) = validate_relative_path(cfg) {
            diags.push(Diagnostic::error(
                "MANIFEST_PATH_TRAVERSAL",
                mf.clone(),
                None,
                format!("Invalid configSchema path '{}': {}", cfg, reason),
                Some("Use a safe relative path such as 'schemas/config.schema.json'.".to_string()),
                Some("manifest#paths".to_string()),
            ));
        }
    }

    // 7. Package permissions quality & scope validation
    for (perm_name, grant) in manifest.permissions.entries() {
        match grant {
            PermissionGrant::Flag(true) => {
                diags.push(Diagnostic::warning(
                    "MANIFEST_PERMISSION_MISSING_REASON",
                    mf.clone(),
                    None,
                    format!(
                        "Permission '{}' is set to boolean true without a user-facing reason",
                        perm_name
                    ),
                    Some(format!(
                        "Replace true with a concise reason string or scoped object explaining why '{}' is needed.",
                        perm_name
                    )),
                    Some("manifest#permissions".to_string()),
                ));
            }
            PermissionGrant::Flag(false) => {}
            PermissionGrant::Reason(reason) => {
                if reason.trim().is_empty() {
                    diags.push(Diagnostic::error(
                        "MANIFEST_PERMISSION_EMPTY_REASON",
                        mf.clone(),
                        None,
                        format!("Permission '{}' has an empty reason string", perm_name),
                        Some("Provide a single-sentence explanation for users.".to_string()),
                        Some("manifest#permissions".to_string()),
                    ));
                }
                if matches!(perm_name, "fs.read" | "fs.write") {
                    diags.push(Diagnostic::warning(
                        "MANIFEST_FS_SCOPE_UNSPECIFIED",
                        mf.clone(),
                        None,
                        format!(
                            "Permission '{}' should declare explicit scope (e.g. ['$designDir', '$pluginData'])",
                            perm_name
                        ),
                        Some(format!(
                            "Use {{ \"reason\": \"...\", \"scope\": [\"$designDir\", \"$pluginData\"] }} for '{}'.",
                            perm_name
                        )),
                        Some("manifest#permissions".to_string()),
                    ));
                }
            }
            PermissionGrant::Scoped(scoped) => {
                if scoped.reason.trim().is_empty() {
                    diags.push(Diagnostic::error(
                        "MANIFEST_PERMISSION_EMPTY_REASON",
                        mf.clone(),
                        None,
                        format!("Scoped permission '{}' has an empty reason", perm_name),
                        Some("Provide a non-empty 'reason' field.".to_string()),
                        Some("manifest#permissions".to_string()),
                    ));
                }
                if let Some(scopes) = &scoped.scope {
                    if scopes.is_empty() {
                        diags.push(Diagnostic::warning(
                            "MANIFEST_FS_SCOPE_EMPTY",
                            mf.clone(),
                            None,
                            format!("Permission '{}' declares an empty scope array", perm_name),
                            Some("Include at least one scope such as '$designDir' or '$pluginData'.".to_string()),
                            Some("manifest#permissions".to_string()),
                        ));
                    }
                    for s in scopes {
                        if !VALID_FS_SCOPES.contains(&s.as_str()) {
                            diags.push(Diagnostic::error(
                                "MANIFEST_FS_SCOPE_INVALID",
                                mf.clone(),
                                None,
                                format!(
                                    "Permission '{}' uses unsupported scope '{}'; allowed scopes: {}",
                                    perm_name,
                                    s,
                                    VALID_FS_SCOPES.join(", ")
                                ),
                                Some("Restrict scope values to '$designDir', '$pluginData', or '$tempDir'.".to_string()),
                                Some("manifest#permissions".to_string()),
                            ));
                        }
                    }
                }
                if perm_name == "network" {
                    if let Some(domains) = &scoped.domains {
                        for d in domains {
                            if d.trim().is_empty() || d.contains('/') || d.contains(' ') {
                                diags.push(Diagnostic::error(
                                    "MANIFEST_NETWORK_DOMAIN_INVALID",
                                    mf.clone(),
                                    None,
                                    format!("Invalid network domain '{}' in permissions.network", d),
                                    Some("Specify bare hostnames such as 'api.example.com' (no scheme or path).".to_string()),
                                    Some("manifest#permissions".to_string()),
                                ));
                            }
                        }
                    }
                }
            }
        }
    }

    // 8. Validate commands
    let mut command_map: BTreeMap<String, &CommandContribution> = BTreeMap::new();
    let mut native_cmds_seen: HashSet<String> = HashSet::new();
    let expected_native_prefix = manifest.native_command_prefix();
    let exact_native_prefix = format!("bf_{}_", manifest.publisher);

    for cmd in &manifest.contributes.commands {
        if !command_id_regex().is_match(&cmd.id) {
            diags.push(Diagnostic::error(
                "CMD_ID_INVALID",
                mf.clone(),
                None,
                format!(
                    "Command id '{}' is invalid; must match ^[a-z0-9][a-z0-9_-]{{1,63}}$",
                    cmd.id
                ),
                Some("Use lowercase ASCII letters, digits, underscores, or hyphens.".to_string()),
                Some("manifest#commands".to_string()),
            ));
        }

        if command_map.insert(cmd.id.clone(), cmd).is_some() {
            diags.push(Diagnostic::error(
                "CMD_ID_DUPLICATE",
                mf.clone(),
                None,
                format!("Duplicate command id '{}'", cmd.id),
                Some("Ensure every command in contributes.commands has a unique id.".to_string()),
                Some("manifest#commands".to_string()),
            ));
        }

        // Execution mode vs runtime & applyFunction checks
        match cmd.execution {
            ExecutionMode::Managed => {
                if cmd.apply_function.is_some() {
                    diags.push(Diagnostic::error(
                        "CMD_MANAGED_APPLY_FUNCTION_FORBIDDEN",
                        mf.clone(),
                        None,
                        format!(
                            "Managed command '{}' must not declare 'applyFunction'; host MutationEngine owns Apply",
                            cmd.id
                        ),
                        Some("Remove 'applyFunction' and return MutationOps proposals from the managed entry.".to_string()),
                        Some("manifest#execution-modes".to_string()),
                    ));
                }
                if cmd.runtime.is_native() {
                    diags.push(Diagnostic::error(
                        "CMD_MANAGED_NATIVE_RUNTIME_FORBIDDEN",
                        mf.clone(),
                        None,
                        format!(
                            "Managed command '{}' cannot use native runtime '{}'; use 'quickjs', 'wasm', or 'none'",
                            cmd.id,
                            cmd.runtime.as_str()
                        ),
                        Some("Switch runtime to 'quickjs' (recommended) or change execution to 'native'.".to_string()),
                        Some("manifest#execution-modes".to_string()),
                    ));
                }
            }
            ExecutionMode::Native => {
                if cmd.runtime.is_sandbox() {
                    diags.push(Diagnostic::error(
                        "CMD_NATIVE_SANDBOX_RUNTIME_MISMATCH",
                        mf.clone(),
                        None,
                        format!(
                            "Command '{}' uses sandbox runtime '{}' but sets execution to 'native'",
                            cmd.id,
                            cmd.runtime.as_str()
                        ),
                        Some("Set execution to 'managed' for QuickJS/WASM sandbox commands.".to_string()),
                        Some("manifest#execution-modes".to_string()),
                    ));
                }
                if cmd.mcp.as_ref().map_or(false, |m| m.expose) {
                    diags.push(Diagnostic::warning(
                        "CMD_MCP_NATIVE_EXPOSURE",
                        mf.clone(),
                        None,
                        format!(
                            "Native command '{}' requests mcp.expose=true; v1 production MCP gateway restricts writes to managed commands",
                            cmd.id
                        ),
                        Some("Set mcp.expose to false or migrate the command to managed QuickJS + MutationOps.".to_string()),
                        Some("mcp#exposure".to_string()),
                    ));
                }
            }
        }

        // Entry path validation
        if cmd.runtime != PluginRuntime::None {
            match cmd.entry.as_deref() {
                None | Some("") => {
                    diags.push(Diagnostic::error(
                        "CMD_ENTRY_REQUIRED",
                        mf.clone(),
                        None,
                        format!(
                            "Command '{}' with runtime '{}' must declare an 'entry' file path",
                            cmd.id,
                            cmd.runtime.as_str()
                        ),
                        Some("Provide a safe relative path such as 'logic/index.js' or 'skill/main.il'.".to_string()),
                        Some("manifest#commands".to_string()),
                    ));
                }
                Some(entry) => {
                    if let Err(reason) = validate_relative_path(entry) {
                        diags.push(Diagnostic::error(
                            "CMD_PATH_TRAVERSAL",
                            mf.clone(),
                            None,
                            format!(
                                "Command '{}' has invalid entry path '{}': {}",
                                cmd.id, entry, reason
                            ),
                            Some("Use a package-relative path without '..' or drive prefixes.".to_string()),
                            Some("manifest#paths".to_string()),
                        ));
                    }
                }
            }
        } else if let Some(entry) = cmd.entry.as_deref() {
            if let Err(reason) = validate_relative_path(entry) {
                diags.push(Diagnostic::error(
                    "CMD_PATH_TRAVERSAL",
                    mf.clone(),
                    None,
                    format!(
                        "Command '{}' has invalid entry path '{}': {}",
                        cmd.id, entry, reason
                    ),
                    Some("Use a safe package-relative path.".to_string()),
                    Some("manifest#paths".to_string()),
                ));
            }
        }

        // Params schema path validation
        if let Some(params_path) = cmd.params.as_deref() {
            if let Err(reason) = validate_relative_path(params_path) {
                diags.push(Diagnostic::error(
                    "CMD_PATH_TRAVERSAL",
                    mf.clone(),
                    None,
                    format!(
                        "Command '{}' has invalid params schema path '{}': {}",
                        cmd.id, params_path, reason
                    ),
                    Some("Use a safe relative path such as 'schemas/run.params.json'.".to_string()),
                    Some("manifest#paths".to_string()),
                ));
            }
        }

        // Command permissions subset check
        for perm in &cmd.permissions {
            if !PermissionSet::is_known(perm) {
                diags.push(Diagnostic::error(
                    "CMD_PERMISSION_UNKNOWN",
                    mf.clone(),
                    None,
                    format!("Command '{}' requests unknown permission '{}'", cmd.id, perm),
                    Some(format!(
                        "Allowed permissions: {}.",
                        PermissionSet::KNOWN_PERMISSIONS.join(", ")
                    )),
                    Some("manifest#permissions".to_string()),
                ));
            } else if !manifest.permissions.is_granted(perm) {
                diags.push(Diagnostic::error(
                    "CMD_PERMISSION_EXCEEDS_PACKAGE",
                    mf.clone(),
                    None,
                    format!(
                        "Command '{}' requests permission '{}' which is not granted in top-level permissions",
                        cmd.id, perm
                    ),
                    Some(format!(
                        "Declare '{}' with a clear reason in top-level 'permissions', or remove it from command '{}'.",
                        perm, cmd.id
                    )),
                    Some("manifest#permissions".to_string()),
                ));
            }
        }

        // Read-only commands must not declare write MutationOps
        let has_write_op = cmd
            .operations
            .iter()
            .any(|op| op != "highlightItems.v1");
        if has_write_op {
            let has_write_perm = cmd
                .permissions
                .iter()
                .any(|p| p == "allegro.write" || p == "capture.write");
            if !has_write_perm {
                diags.push(Diagnostic::error(
                    "CMD_WRITE_OPS_WITHOUT_WRITE_PERM",
                    mf.clone(),
                    None,
                    format!(
                        "Command '{}' declares mutating operations {:?} without 'allegro.write' or 'capture.write' permission",
                        cmd.id, cmd.operations
                    ),
                    Some("Add the matching write permission to both top-level permissions and command.permissions.".to_string()),
                    Some("manifest#permissions".to_string()),
                ));
            }
        }

        // Timeout bounds
        if let Some(ms) = cmd.timeout_ms {
            if ms == 0 {
                diags.push(Diagnostic::error(
                    "CMD_TIMEOUT_INVALID",
                    mf.clone(),
                    None,
                    format!("Command '{}' has timeoutMs=0; must be > 0", cmd.id),
                    Some("Set timeoutMs to a positive millisecond budget, e.g. 30000.".to_string()),
                    Some("manifest#commands".to_string()),
                ));
            } else if ms > 300_000 {
                diags.push(Diagnostic::warning(
                    "CMD_TIMEOUT_EXCESSIVE",
                    mf.clone(),
                    None,
                    format!(
                        "Command '{}' requests timeoutMs={} (> 300000 ms); host policy may clamp this value",
                        cmd.id, ms
                    ),
                    Some("Use <= 300000 ms and call bf_should_cancel() in long loops.".to_string()),
                    Some("manifest#commands".to_string()),
                ));
            }
        }

        // Native command validation
        if let Some(native_cmd) = cmd.native_command.as_deref() {
            let lower = native_cmd.to_ascii_lowercase();
            if ALLEGRO_RESERVED_COMMANDS.contains(&lower.as_str()) {
                diags.push(Diagnostic::error(
                    "CMD_NATIVE_RESERVED",
                    mf.clone(),
                    None,
                    format!(
                        "Command '{}' attempts to register reserved Allegro core command '{}'",
                        cmd.id, native_cmd
                    ),
                    Some(format!(
                        "Rename nativeCommand with prefix '{}', e.g. '{}{}'.",
                        expected_native_prefix, expected_native_prefix, cmd.id
                    )),
                    Some("manifest#nativeCommand".to_string()),
                ));
            } else {
                let has_valid_prefix = native_cmd.starts_with(&expected_native_prefix)
                    || native_cmd.starts_with(&exact_native_prefix);
                if !has_valid_prefix {
                    diags.push(Diagnostic::error(
                        "CMD_NATIVE_PREFIX_INVALID",
                        mf.clone(),
                        None,
                        format!(
                            "nativeCommand '{}' on command '{}' must start with '{}'",
                            native_cmd, cmd.id, expected_native_prefix
                        ),
                        Some(format!(
                            "Rename nativeCommand to '{}{}'.",
                            expected_native_prefix,
                            native_cmd.trim_start_matches("bf_")
                        )),
                        Some("manifest#nativeCommand".to_string()),
                    ));
                }
                if !native_cmd_chars_regex().is_match(native_cmd) {
                    diags.push(Diagnostic::error(
                        "CMD_NATIVE_CHARS_INVALID",
                        mf.clone(),
                        None,
                        format!(
                            "nativeCommand '{}' must contain only lowercase ASCII letters, digits, and underscores (3-64 chars)",
                            native_cmd
                        ),
                        Some("Use only [a-z0-9_] in nativeCommand.".to_string()),
                        Some("manifest#nativeCommand".to_string()),
                    ));
                }
            }
            if !native_cmds_seen.insert(lower) {
                diags.push(Diagnostic::error(
                    "CMD_NATIVE_DUPLICATE",
                    mf.clone(),
                    None,
                    format!("Duplicate nativeCommand '{}'", native_cmd),
                    Some("Assign a unique nativeCommand per command.".to_string()),
                    Some("manifest#nativeCommand".to_string()),
                ));
            }
        }
    }

    // 9. Validate surfaces
    let mut surface_ids: HashSet<String> = HashSet::new();
    for surface in &manifest.contributes.surfaces {
        if !surface_ids.insert(surface.id.clone()) {
            diags.push(Diagnostic::error(
                "SURFACE_ID_DUPLICATE",
                mf.clone(),
                None,
                format!("Duplicate surface id '{}'", surface.id),
                Some("Ensure each surface in contributes.surfaces has a unique id.".to_string()),
                Some("manifest#surfaces".to_string()),
            ));
        }

        if surface.surface_type == SurfaceType::Slot && surface.slot.as_deref().map_or(true, |s| s.trim().is_empty()) {
            diags.push(Diagnostic::error(
                "SURFACE_SLOT_REQUIRED",
                mf.clone(),
                None,
                format!("Slot surface '{}' must specify target 'slot'", surface.id),
                Some("Set 'slot' to the host workbench slot identifier.".to_string()),
                Some("manifest#surfaces".to_string()),
            ));
        }

        if let Some(cmd_id) = surface.command.as_deref() {
            if !command_map.contains_key(cmd_id) {
                diags.push(Diagnostic::error(
                    "SURFACE_UNKNOWN_COMMAND",
                    mf.clone(),
                    None,
                    format!(
                        "Surface '{}' references unknown command '{}'",
                        surface.id, cmd_id
                    ),
                    Some("Declare the command under contributes.commands or fix the command id.".to_string()),
                    Some("manifest#surfaces".to_string()),
                ));
            }
        }

        match surface.renderer {
            SurfaceRenderer::Declarative => {
                match surface.form.as_deref() {
                    None | Some("") => {
                        diags.push(Diagnostic::error(
                            "SURFACE_FORM_REQUIRED",
                            mf.clone(),
                            None,
                            format!(
                                "Declarative surface '{}' must specify a 'form' path",
                                surface.id
                            ),
                            Some("Set 'form' to e.g. 'forms/main.form.json'.".to_string()),
                            Some("manifest#surfaces".to_string()),
                        ));
                    }
                    Some(form_path) => {
                        if let Err(reason) = validate_relative_path(form_path) {
                            diags.push(Diagnostic::error(
                                "MANIFEST_PATH_TRAVERSAL",
                                mf.clone(),
                                None,
                                format!(
                                    "Surface '{}' has invalid form path '{}': {}",
                                    surface.id, form_path, reason
                                ),
                                Some("Use a safe relative path under 'forms/'.".to_string()),
                                Some("manifest#paths".to_string()),
                            ));
                        }
                    }
                }
            }
            SurfaceRenderer::Webui => match surface.entry.as_deref() {
                None | Some("") => {
                    diags.push(Diagnostic::error(
                        "SURFACE_WEBUI_ENTRY_REQUIRED",
                        mf.clone(),
                        None,
                        format!(
                            "WebUI surface '{}' must specify an 'entry' path under 'ui/'",
                            surface.id
                        ),
                        Some("Set 'entry' to e.g. 'ui/index.html'.".to_string()),
                        Some("manifest#surfaces".to_string()),
                    ));
                }
                Some(entry_path) => {
                    if let Err(reason) = validate_relative_path(entry_path) {
                        diags.push(Diagnostic::error(
                            "MANIFEST_PATH_TRAVERSAL",
                            mf.clone(),
                            None,
                            format!(
                                "Surface '{}' has invalid WebUI entry '{}': {}",
                                surface.id, entry_path, reason
                            ),
                            Some("Use a safe relative path under 'ui/' such as 'ui/index.html'.".to_string()),
                            Some("manifest#paths".to_string()),
                        ));
                    } else if !entry_path.starts_with("ui/") {
                        diags.push(Diagnostic::error(
                            "SURFACE_WEBUI_ENTRY_OUTSIDE_UI",
                            mf.clone(),
                            None,
                            format!(
                                "WebUI surface '{}' entry '{}' must reside inside 'ui/' (only ui/ is served by bfplugin://)",
                                surface.id, entry_path
                            ),
                            Some("Place compiled WebUI assets inside 'ui/' and set entry to 'ui/index.html'.".to_string()),
                            Some("webui#isolation".to_string()),
                        ));
                    }
                }
            },
            SurfaceRenderer::None => {
                if let Some(form_path) = surface.form.as_deref() {
                    if let Err(reason) = validate_relative_path(form_path) {
                        diags.push(Diagnostic::error(
                            "MANIFEST_PATH_TRAVERSAL",
                            mf.clone(),
                            None,
                            format!("Invalid form path '{}': {}", form_path, reason),
                            None,
                            Some("manifest#paths".to_string()),
                        ));
                    }
                }
            }
        }
    }

    // 10. Validate hooks
    for hook in &manifest.contributes.hooks {
        if !VALID_HOOK_PREFIXES
            .iter()
            .any(|p| hook.event.starts_with(p) && hook.event.len() > p.len())
        {
            diags.push(Diagnostic::error(
                "HOOK_EVENT_INVALID",
                mf.clone(),
                None,
                format!(
                    "Hook event '{}' must start with one of: {}",
                    hook.event,
                    VALID_HOOK_PREFIXES.join(", ")
                ),
                Some("Use a standard hook event such as 'check:design_qa' or 'enrich:capture.hoverCard'.".to_string()),
                Some("hooks#events".to_string()),
            ));
        }
        match command_map.get(&hook.command) {
            None => {
                diags.push(Diagnostic::error(
                    "HOOK_UNKNOWN_COMMAND",
                    mf.clone(),
                    None,
                    format!(
                        "Hook '{}' references unknown command '{}'",
                        hook.event, hook.command
                    ),
                    Some("Declare the target command under contributes.commands.".to_string()),
                    Some("hooks#events".to_string()),
                ));
            }
            Some(cmd) if cmd.execution != ExecutionMode::Managed => {
                diags.push(Diagnostic::error(
                    "HOOK_REQUIRES_MANAGED",
                    mf.clone(),
                    None,
                    format!(
                        "Hook '{}' targets command '{}' with native execution; v1 automatic hooks only permit managed commands",
                        hook.event, hook.command
                    ),
                    Some("Use a managed QuickJS/WASM command for automatic hooks.".to_string()),
                    Some("hooks#contract".to_string()),
                ));
            }
            _ => {}
        }
    }

    // 11. Validate assets
    let mut asset_ids: HashSet<String> = HashSet::new();
    for asset in &manifest.contributes.assets {
        if !VALID_ASSET_SLOTS.contains(&asset.slot.as_str()) {
            diags.push(Diagnostic::error(
                "ASSET_SLOT_UNKNOWN",
                mf.clone(),
                None,
                format!(
                    "Asset '{}' targets unknown slot '{}'; valid slots: {}",
                    asset.id,
                    asset.slot,
                    VALID_ASSET_SLOTS.join(", ")
                ),
                Some("Choose one of the 5 v1 restricted asset slots.".to_string()),
                Some("assets#slots".to_string()),
            ));
        }
        if !asset_ids.insert(format!("{}:{}", asset.slot, asset.id)) {
            diags.push(Diagnostic::error(
                "ASSET_ID_DUPLICATE",
                mf.clone(),
                None,
                format!("Duplicate asset id '{}' in slot '{}'", asset.id, asset.slot),
                Some("Use unique asset IDs within each slot.".to_string()),
                Some("assets#slots".to_string()),
            ));
        }
        if let Err(reason) = validate_relative_path(&asset.path) {
            diags.push(Diagnostic::error(
                "MANIFEST_PATH_TRAVERSAL",
                mf.clone(),
                None,
                format!(
                    "Asset '{}' has invalid path '{}': {}",
                    asset.id, asset.path, reason
                ),
                Some("Store asset JSON files under 'assets/*.json'.".to_string()),
                Some("manifest#paths".to_string()),
            ));
        } else if !asset.path.starts_with("assets/") || !asset.path.ends_with(".json") {
            diags.push(Diagnostic::error(
                "ASSET_PATH_INVALID",
                mf.clone(),
                None,
                format!(
                    "Asset '{}' path '{}' must reside under 'assets/' and end with '.json'",
                    asset.id, asset.path
                ),
                Some("Move the asset JSON into 'assets/<name>.json'.".to_string()),
                Some("assets#slots".to_string()),
            ));
        }
    }

    // 12. Validate menus
    for menu in &manifest.contributes.allegro_menus {
        if !command_map.contains_key(&menu.command) {
            diags.push(Diagnostic::error(
                "MENU_UNKNOWN_COMMAND",
                mf.clone(),
                None,
                format!(
                    "allegroMenus entry '{}' references unknown command '{}'",
                    menu.path, menu.command
                ),
                Some("Reference a command id declared in contributes.commands.".to_string()),
                Some("manifest#menus".to_string()),
            ));
        }
    }
    for menu in &manifest.contributes.capture_menus {
        if !command_map.contains_key(&menu.command) {
            diags.push(Diagnostic::error(
                "MENU_UNKNOWN_COMMAND",
                mf.clone(),
                None,
                format!(
                    "captureMenus entry '{}' references unknown command '{}'",
                    menu.path, menu.command
                ),
                Some("Reference a command id declared in contributes.commands.".to_string()),
                Some("manifest#menus".to_string()),
            ));
        }
    }

    diags
}

/// Compare required plugin capabilities against the host's currently available capabilities.
/// Returns the missing capability names in deterministic deduplicated order.
pub fn check_capabilities(required: &[String], available: &HashSet<String>) -> Vec<String> {
    let mut seen = HashSet::new();
    let mut missing = Vec::new();
    for cap in required {
        if !available.contains(cap) && seen.insert(cap.clone()) {
            missing.push(cap.clone());
        }
    }
    missing
}

/// Migrate a legacy v5 draft manifest JSON into Manifest v1.
///
/// Handles:
/// - Splitting legacy top-level `kind` (`asset.*`, `logic.sandbox`, `tool.declarative`, `script.skill`,
///   `script.tcl`, `tool.webui`) into per-command `runtime` + per-surface `renderer`.
/// - Converging `execution: "native-advisory"` into `execution: "native"`.
/// - Normalizing `$schema`, `engines.pluginApi`, and camelCase fields without silently downgrading risk.
pub fn migrate_v5_manifest(
    raw: &serde_json::Value,
) -> Result<(PluginManifest, Vec<String>), PluginCoreError> {
    let mut root = raw
        .as_object()
        .ok_or_else(|| PluginCoreError::MigrationError {
            message: "manifest root must be a JSON object".to_string(),
        })?
        .clone();

    let mut notes = Vec::new();

    // Update $schema
    let prev_schema = root.get("$schema").and_then(|v| v.as_str()).map(String::from);
    if prev_schema.as_deref() != Some(CANONICAL_SCHEMA_URL) {
        root.insert(
            "$schema".to_string(),
            serde_json::Value::String(CANONICAL_SCHEMA_URL.to_string()),
        );
        notes.push(format!(
            "Updated $schema to canonical v1 URL '{}'",
            CANONICAL_SCHEMA_URL
        ));
    }

    // Extract legacy `kind` if present
    let legacy_kind = root
        .remove("kind")
        .and_then(|v| v.as_str().map(|s| s.to_string()));

    let (inferred_runtime, inferred_execution, inferred_renderer) = match legacy_kind.as_deref() {
        Some(k) if k == "asset" || k.starts_with("asset.") => {
            notes.push(format!(
                "Removed legacy kind '{}' (v1 derives asset classification from contributes.assets)",
                k
            ));
            (Some("none"), Some("managed"), Some("none"))
        }
        Some("logic.sandbox") | Some("logic.quickjs") | Some("logic.ts") => {
            notes.push(format!(
                "Split legacy kind '{}' -> runtime='quickjs', execution='managed'",
                legacy_kind.as_deref().unwrap_or("")
            ));
            (Some("quickjs"), Some("managed"), Some("none"))
        }
        Some("logic.wasm") => {
            notes.push("Split legacy kind 'logic.wasm' -> runtime='wasm', execution='managed'".to_string());
            (Some("wasm"), Some("managed"), Some("none"))
        }
        Some("script.skill") => {
            notes.push("Split legacy kind 'script.skill' -> runtime='skill', execution='native'".to_string());
            (Some("skill"), Some("native"), Some("none"))
        }
        Some("script.tcl") => {
            notes.push("Split legacy kind 'script.tcl' -> runtime='tcl', execution='native'".to_string());
            (Some("tcl"), Some("native"), Some("none"))
        }
        Some("tool.declarative") => {
            notes.push(
                "Split legacy kind 'tool.declarative' -> surface renderer='declarative' (verify command runtime explicitly)"
                    .to_string(),
            );
            (None, None, Some("declarative"))
        }
        Some("tool.webui") => {
            notes.push("Split legacy kind 'tool.webui' -> surface renderer='webui'".to_string());
            (None, None, Some("webui"))
        }
        Some("process") | Some("native.process") => {
            notes.push("Split legacy kind 'process' -> runtime='process', execution='native'".to_string());
            (Some("process"), Some("native"), Some("none"))
        }
        Some(other) => {
            return Err(PluginCoreError::MigrationError {
                message: format!(
                    "unrecognized legacy kind '{}'; set explicit command runtime and surface renderer manually",
                    other
                ),
            });
        }
        None => (None, None, None),
    };

    // Ensure engines.pluginApi = 1
    if let Some(engines) = root.get_mut("engines").and_then(|v| v.as_object_mut()) {
        if !engines.contains_key("pluginApi") {
            engines.insert("pluginApi".to_string(), serde_json::json!(PLUGIN_API_VERSION));
            notes.push("Added engines.pluginApi = 1".to_string());
        }
        if !engines.contains_key("boomflow") {
            engines.insert("boomflow".to_string(), serde_json::json!(">=0.4.0"));
            notes.push("Added default engines.boomflow = '>=0.4.0'".to_string());
        }
    } else {
        root.insert(
            "engines".to_string(),
            serde_json::json!({
                "boomflow": ">=0.4.0",
                "pluginApi": PLUGIN_API_VERSION
            }),
        );
        notes.push("Synthesized missing engines block (please review EDA version bounds)".to_string());
    }

    // Ensure publisher derived from id if omitted
    if !root.contains_key("publisher") {
        if let Some(id) = root.get("id").and_then(|v| v.as_str()).map(String::from) {
            if let Some((pub_part, _)) = id.split_once('.') {
                let pub_owned = pub_part.to_string();
                root.insert("publisher".to_string(), serde_json::json!(pub_owned));
                notes.push(format!("Derived publisher '{}' from id '{}'", pub_owned, id));
            }
        }
    }

    // Migrate commands & surfaces under contributes
    if let Some(contributes) = root.get_mut("contributes").and_then(|v| v.as_object_mut()) {
        if let Some(commands) = contributes
            .get_mut("commands")
            .and_then(|v| v.as_array_mut())
        {
            for cmd_val in commands.iter_mut() {
                if let Some(cmd) = cmd_val.as_object_mut() {
                    let cmd_id = cmd
                        .get("id")
                        .and_then(|v| v.as_str())
                        .unwrap_or("<unnamed>")
                        .to_string();

                    // Map native-advisory -> native
                    if let Some(exec) = cmd.get("execution").and_then(|v| v.as_str()) {
                        if exec == "native-advisory" {
                            cmd.insert("execution".to_string(), serde_json::json!("native"));
                            notes.push(format!(
                                "Command '{}': migrated execution 'native-advisory' -> 'native' (v6 2-mode convergence)",
                                cmd_id
                            ));
                        }
                    }

                    // Infer runtime from entry extension if missing, without downgrading ambiguous scripts
                    if !cmd.contains_key("runtime") {
                        let entry = cmd.get("entry").and_then(|v| v.as_str()).unwrap_or("");
                        let derived_rt = if entry.ends_with(".il") || entry.ends_with(".ils") {
                            Some("skill")
                        } else if entry.ends_with(".tcl") {
                            Some("tcl")
                        } else if entry.ends_with(".wasm") {
                            Some("wasm")
                        } else if entry.ends_with(".js") || entry.ends_with(".mjs") {
                            Some("quickjs")
                        } else if entry.ends_with(".exe")
                            || entry.ends_with(".bat")
                            || entry.ends_with(".ps1")
                        {
                            Some("process")
                        } else {
                            inferred_runtime
                        };
                        if let Some(rt) = derived_rt {
                            cmd.insert("runtime".to_string(), serde_json::json!(rt));
                            notes.push(format!("Command '{}': set runtime='{}'", cmd_id, rt));
                        } else {
                            return Err(PluginCoreError::MigrationError {
                                message: format!(
                                    "command '{}' is missing 'runtime' and cannot be safely inferred without risking misclassified trust boundary; specify 'runtime' explicitly",
                                    cmd_id
                                ),
                            });
                        }
                    }

                    // Infer execution from runtime if missing (never silently downgrade native -> managed)
                    if !cmd.contains_key("execution") {
                        let rt = cmd.get("runtime").and_then(|v| v.as_str()).unwrap_or("");
                        let derived_exec = match rt {
                            "skill" | "tcl" | "process" => "native",
                            "quickjs" | "wasm" | "none" => inferred_execution.unwrap_or("managed"),
                            _ => {
                                return Err(PluginCoreError::MigrationError {
                                    message: format!(
                                        "command '{}' has unknown runtime '{}' and missing 'execution'",
                                        cmd_id, rt
                                    ),
                                });
                            }
                        };
                        cmd.insert("execution".to_string(), serde_json::json!(derived_exec));
                        notes.push(format!(
                            "Command '{}': set execution='{}'",
                            cmd_id, derived_exec
                        ));
                    }

                    // Normalize backup "onFirstWrite" -> "on_first_write"
                    if cmd.get("backup").and_then(|v| v.as_str()) == Some("onFirstWrite") {
                        cmd.insert("backup".to_string(), serde_json::json!("on_first_write"));
                        notes.push(format!(
                            "Command '{}': normalized backup 'onFirstWrite' -> 'on_first_write'",
                            cmd_id
                        ));
                    }
                }
            }
        }

        if let Some(surfaces) = contributes
            .get_mut("surfaces")
            .and_then(|v| v.as_array_mut())
        {
            for surf_val in surfaces.iter_mut() {
                if let Some(surf) = surf_val.as_object_mut() {
                    if !surf.contains_key("renderer") {
                        let derived_renderer = if surf.contains_key("form") {
                            "declarative"
                        } else if surf
                            .get("entry")
                            .and_then(|v| v.as_str())
                            .map_or(false, |e| e.starts_with("ui/"))
                        {
                            "webui"
                        } else {
                            inferred_renderer.unwrap_or("none")
                        };
                        surf.insert(
                            "renderer".to_string(),
                            serde_json::json!(derived_renderer),
                        );
                        notes.push(format!(
                            "Surface '{}': set renderer='{}'",
                            surf.get("id").and_then(|v| v.as_str()).unwrap_or("<unnamed>"),
                            derived_renderer
                        ));
                    }
                }
            }
        }
    }

    let manifest: PluginManifest =
        serde_json::from_value(serde_json::Value::Object(root)).map_err(|e| {
            PluginCoreError::MigrationError {
                message: format!("migrated manifest failed v1 deserialization: {}", e),
            }
        })?;

    Ok((manifest, notes))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn sample_managed_manifest() -> PluginManifest {
        PluginManifest {
            schema: Some(CANONICAL_SCHEMA_URL.to_string()),
            id: "acme.refdes-align".to_string(),
            version: "1.2.0".to_string(),
            publisher: "acme".to_string(),
            display_name: LocalizedText::new("位号对齐", "Refdes Align"),
            description: LocalizedText::new("批量对齐丝印位号", "Batch align silkscreen refdes"),
            license: Some("MIT".to_string()),
            repository: Some("https://github.com/acme/boomflow-refdes-align".to_string()),
            icon: Some("icon.png".to_string()),
            engines: EnginesSpec {
                boomflow: ">=0.4.0".to_string(),
                plugin_api: 1,
                allegro: Some(">=16.6 <=25.1".to_string()),
                capture: None,
            },
            requires_capabilities: vec!["allegro.ir.v1".to_string(), "ops.moveRefdes.v1".to_string()],
            activation: vec!["onTool".to_string()],
            permissions: PermissionSet {
                allegro_read: Some(PermissionGrant::Reason("Read board components".to_string())),
                allegro_write: Some(PermissionGrant::Reason("Move refdes text".to_string())),
                ..Default::default()
            },
            contributes: ContributesSpec {
                surfaces: vec![SurfaceContribution {
                    surface_type: SurfaceType::ToolPage,
                    id: "main".to_string(),
                    icon: Some("align-left".to_string()),
                    category: Some("allegro".to_string()),
                    workflow_group: Some("ext".to_string()),
                    search_aliases: Some("refdes align".to_string()),
                    slot: None,
                    layout: Some(SurfaceLayout::default()),
                    renderer: SurfaceRenderer::Declarative,
                    form: Some("forms/main.form.json".to_string()),
                    entry: None,
                    command: Some("acme_refdes_align".to_string()),
                }],
                commands: vec![CommandContribution {
                    id: "acme_refdes_align".to_string(),
                    host: PluginHost::Allegro,
                    runtime: PluginRuntime::Quickjs,
                    entry: Some("logic/index.js".to_string()),
                    execution: ExecutionMode::Managed,
                    permissions: vec!["allegro.read".to_string(), "allegro.write".to_string()],
                    function: None,
                    apply_function: None,
                    params: Some("schemas/align.params.json".to_string()),
                    ir: vec!["designMeta".to_string(), "components".to_string()],
                    operations: vec!["moveRefdes.v1".to_string()],
                    requires_capabilities: vec![],
                    transaction: Some(TransactionMode::InteractiveUndo),
                    backup: Some(BackupMode::OnFirstWrite),
                    timeout_ms: Some(30000),
                    native_command: None,
                    mcp: Some(McpExposeSpec {
                        expose: false,
                        requires_confirm: true,
                    }),
                }],
                ..Default::default()
            },
            config_schema: None,
            data_version: None,
        }
    }

    #[test]
    fn valid_managed_manifest_passes_cleanly() {
        let m = sample_managed_manifest();
        let diags = validate_manifest(&m);
        assert!(diags.is_empty(), "expected no diagnostics, got {:?}", diags);
    }

    #[test]
    fn parses_v6_doc_example_with_camel_case_backup_alias() {
        let json = r#"{
            "$schema": "https://flow.boooom.cn/schemas/plugin/v1.json",
            "id": "acme.teardrop",
            "version": "1.2.0",
            "publisher": "acme",
            "displayName": { "zh": "泪滴管理", "en": "Teardrop Manager" },
            "description": { "zh": "一键预览并添加/移除泪滴", "en": "Preview and add/remove teardrops" },
            "license": "MIT",
            "engines": { "boomflow": ">=0.4.0", "pluginApi": 1, "allegro": ">=16.6 <=25.1", "capture": null },
            "requiresCapabilities": ["allegro.native.skill"],
            "activation": ["onTool"],
            "permissions": {
                "allegro.read": "读取板卡",
                "allegro.write": "添加泪滴",
                "fs.write": { "reason": "导出报告", "scope": ["$designDir", "$pluginData"] },
                "network": false
            },
            "contributes": {
                "surfaces": [{
                    "type": "tool-page",
                    "id": "main",
                    "renderer": "declarative",
                    "form": "forms/main.form.json",
                    "command": "acme_teardrop_add"
                }],
                "commands": [{
                    "id": "acme_teardrop_add",
                    "host": "allegro",
                    "runtime": "skill",
                    "entry": "skill/teardrop.il",
                    "execution": "native",
                    "permissions": ["allegro.read", "allegro.write", "fs.write"],
                    "function": "acme_teardrop_apply",
                    "params": "schemas/add.params.json",
                    "transaction": "interactive_undo",
                    "backup": "onFirstWrite",
                    "timeoutMs": 30000,
                    "nativeCommand": "bf_acme_teardrop",
                    "mcp": { "expose": false, "requiresConfirm": true }
                }],
                "allegroMenus": [{ "path": "BoomFlow/Route", "command": "acme_teardrop_add" }]
            }
        }"#;
        let m = PluginManifest::from_json_str(json).expect("should parse v6 doc example");
        assert_eq!(m.contributes.commands[0].backup, Some(BackupMode::OnFirstWrite));
        let diags = validate_manifest(&m);
        assert!(diags.is_empty(), "unexpected diagnostics: {:?}", diags);
    }

    #[test]
    fn rejects_invalid_id_semver_publisher_mismatch() {
        let mut m = sample_managed_manifest();
        m.id = "Bad_ID".to_string();
        m.version = "1.2".to_string();
        m.publisher = "other".to_string();
        let diags = validate_manifest(&m);
        let codes: Vec<&str> = diags.iter().map(|d| d.code.as_str()).collect();
        assert!(codes.contains(&"MANIFEST_ID_INVALID"));
        assert!(codes.contains(&"MANIFEST_VERSION_INVALID"));
    }

    #[test]
    fn rejects_reserved_and_unprefixed_native_commands() {
        for reserved in ["move", "route", "delete", "UNDO", "cancel"] {
            let mut m = sample_managed_manifest();
            m.contributes.commands[0].runtime = PluginRuntime::Skill;
            m.contributes.commands[0].execution = ExecutionMode::Native;
            m.contributes.commands[0].native_command = Some(reserved.to_string());
            let diags = validate_manifest(&m);
            assert!(
                diags.iter().any(|d| d.code == "CMD_NATIVE_RESERVED"),
                "expected CMD_NATIVE_RESERVED for '{}', got {:?}",
                reserved,
                diags
            );
        }

        let mut m = sample_managed_manifest();
        m.contributes.commands[0].runtime = PluginRuntime::Skill;
        m.contributes.commands[0].execution = ExecutionMode::Native;
        m.contributes.commands[0].native_command = Some("teardrop_run".to_string());
        let diags = validate_manifest(&m);
        assert!(diags.iter().any(|d| d.code == "CMD_NATIVE_PREFIX_INVALID"));
    }

    #[test]
    fn rejects_managed_apply_function_and_native_runtimes() {
        let mut m = sample_managed_manifest();
        m.contributes.commands[0].apply_function = Some("evil_apply".to_string());
        m.contributes.commands[0].runtime = PluginRuntime::Skill;
        let diags = validate_manifest(&m);
        let codes: Vec<&str> = diags.iter().map(|d| d.code.as_str()).collect();
        assert!(codes.contains(&"CMD_MANAGED_APPLY_FUNCTION_FORBIDDEN"));
        assert!(codes.contains(&"CMD_MANAGED_NATIVE_RUNTIME_FORBIDDEN"));
    }

    #[test]
    fn rejects_command_permissions_exceeding_package_and_path_traversal() {
        let mut m = sample_managed_manifest();
        m.contributes.commands[0].permissions.push("network".to_string());
        m.contributes.commands[0].entry = Some("../escape.js".to_string());
        m.contributes.surfaces[0].form = Some("C:\\Windows\\evil.json".to_string());
        let diags = validate_manifest(&m);
        let codes: Vec<&str> = diags.iter().map(|d| d.code.as_str()).collect();
        assert!(codes.contains(&"CMD_PERMISSION_EXCEEDS_PACKAGE"));
        assert!(codes.contains(&"CMD_PATH_TRAVERSAL"));
        assert!(codes.contains(&"MANIFEST_PATH_TRAVERSAL"));
    }

    #[test]
    fn check_capabilities_reports_only_missing() {
        let required = vec![
            "allegro.ir.v1".to_string(),
            "allegro.tx_undo".to_string(),
            "form.pick_in_canvas".to_string(),
        ];
        let available: HashSet<String> = ["allegro.ir.v1".to_string()].into_iter().collect();
        let missing = check_capabilities(&required, &available);
        assert_eq!(missing, vec!["allegro.tx_undo", "form.pick_in_canvas"]);
    }

    #[test]
    fn migrates_v5_manifest_kind_and_native_advisory() {
        let v5 = serde_json::json!({
            "id": "acme.teardrop",
            "version": "1.0.0",
            "kind": "tool.declarative",
            "displayName": { "zh": "泪滴", "en": "Teardrop" },
            "description": { "zh": "测试", "en": "Test" },
            "engines": { "boomflow": ">=0.4.0", "allegro": ">=16.6" },
            "permissions": { "allegro.read": "Read board" },
            "contributes": {
                "surfaces": [{
                    "type": "tool-page",
                    "id": "main",
                    "form": "forms/main.form.json",
                    "command": "acme_td"
                }],
                "commands": [{
                    "id": "acme_td",
                    "host": "allegro",
                    "entry": "skill/td.il",
                    "execution": "native-advisory",
                    "permissions": ["allegro.read"],
                    "backup": "onFirstWrite",
                    "nativeCommand": "bf_acme_td"
                }]
            }
        });
        let (migrated, notes) = migrate_v5_manifest(&v5).expect("v5 migration should succeed");
        assert_eq!(migrated.publisher, "acme");
        assert_eq!(migrated.engines.plugin_api, 1);
        assert_eq!(migrated.contributes.commands[0].runtime, PluginRuntime::Skill);
        assert_eq!(migrated.contributes.commands[0].execution, ExecutionMode::Native);
        assert_eq!(migrated.contributes.commands[0].backup, Some(BackupMode::OnFirstWrite));
        assert_eq!(migrated.contributes.surfaces[0].renderer, SurfaceRenderer::Declarative);
        assert!(!notes.is_empty());
        assert!(validate_manifest(&migrated).is_empty());
    }
}
