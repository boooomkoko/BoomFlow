use serde::{Deserialize, Serialize};
use serde_json::Value;

fn default_ai_provider() -> String {
    "claude".to_string()
}

pub fn default_close_action() -> String {
    "ask".to_string()
}

pub fn default_plugin_marketplace_enabled() -> bool {
    true
}

pub fn normalize_close_action(value: &str) -> String {
    match value.trim().to_ascii_lowercase().as_str() {
        "tray" => "tray".to_string(),
        "quit" => "quit".to_string(),
        _ => "ask".to_string(),
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[cfg_attr(feature = "ts-export", derive(ts_rs::TS))]
#[serde(rename_all = "camelCase", default)]
pub struct SettingsState {
    pub cadence_root: String,
    pub allegro_exe: String,
    pub capture_exe: String,
    #[serde(default = "default_ai_provider")]
    pub ai_provider: String,
    pub ai_base_url: String,
    pub ai_api_key: String,
    pub ai_model: String,
    #[serde(default = "default_close_action")]
    pub close_action: String,
    #[serde(default = "default_plugin_marketplace_enabled")]
    pub plugin_marketplace_enabled: bool,
}

impl Default for SettingsState {
    fn default() -> Self {
        Self {
            cadence_root: String::new(),
            allegro_exe: String::new(),
            capture_exe: String::new(),
            ai_provider: default_ai_provider(),
            ai_base_url: String::new(),
            ai_api_key: String::new(),
            ai_model: String::new(),
            close_action: default_close_action(),
            plugin_marketplace_enabled: default_plugin_marketplace_enabled(),
        }
    }
}

#[derive(Debug, Clone, Default, Deserialize)]
#[cfg_attr(feature = "ts-export", derive(ts_rs::TS))]
#[serde(rename_all = "camelCase")]
pub struct SettingsPatch {
    #[cfg_attr(feature = "ts-export", ts(optional))]
    pub cadence_root: Option<String>,
    #[cfg_attr(feature = "ts-export", ts(optional))]
    pub allegro_exe: Option<String>,
    #[cfg_attr(feature = "ts-export", ts(optional))]
    pub capture_exe: Option<String>,
    #[cfg_attr(feature = "ts-export", ts(optional))]
    pub ai_provider: Option<String>,
    #[cfg_attr(feature = "ts-export", ts(optional))]
    pub ai_base_url: Option<String>,
    #[cfg_attr(feature = "ts-export", ts(optional))]
    pub ai_api_key: Option<String>,
    #[cfg_attr(feature = "ts-export", ts(optional))]
    pub ai_model: Option<String>,
    #[cfg_attr(feature = "ts-export", ts(optional))]
    pub close_action: Option<String>,
    #[cfg_attr(feature = "ts-export", ts(optional))]
    pub plugin_marketplace_enabled: Option<bool>,
}

impl SettingsState {
    pub fn apply_patch(&mut self, patch: SettingsPatch) {
        if let Some(value) = patch.cadence_root {
            self.cadence_root = value.trim().to_string();
        }
        if let Some(value) = patch.allegro_exe {
            self.allegro_exe = value.trim().to_string();
        }
        if let Some(value) = patch.capture_exe {
            self.capture_exe = value.trim().to_string();
        }
        if let Some(value) = patch.ai_provider {
            let normalized = value.trim().to_lowercase();
            self.ai_provider = match normalized.as_str() {
                "claude" | "openai" | "doubao" | "qwen" | "zhipu" | "custom" => normalized,
                _ => default_ai_provider(),
            };
        }
        if let Some(value) = patch.ai_base_url {
            self.ai_base_url = value.trim().to_string();
        }
        if let Some(value) = patch.ai_api_key {
            self.ai_api_key = value.trim().to_string();
        }
        if let Some(value) = patch.ai_model {
            self.ai_model = value.trim().to_string();
        }
        if let Some(value) = patch.close_action {
            self.close_action = normalize_close_action(&value);
        }
        if let Some(value) = patch.plugin_marketplace_enabled {
            self.plugin_marketplace_enabled = value;
        }
    }
}

#[derive(Debug, Clone, Default, Deserialize)]
#[cfg_attr(feature = "ts-export", derive(ts_rs::TS))]
#[serde(rename_all = "camelCase")]
pub struct AutoDetectPayload {
    #[cfg_attr(feature = "ts-export", ts(optional))]
    pub preferred_path: Option<String>,
    #[cfg_attr(feature = "ts-export", ts(optional, type = "number"))]
    pub timeout_ms: Option<u64>,
}

#[derive(Debug, Clone, Default, Serialize)]
#[cfg_attr(feature = "ts-export", derive(ts_rs::TS))]
#[serde(rename_all = "camelCase")]
pub struct AutoDetectResult {
    pub found: bool,
    pub path: String,
    pub candidates: Vec<String>,
}

#[derive(Debug, Clone, Serialize)]
#[cfg_attr(feature = "ts-export", derive(ts_rs::TS))]
#[serde(rename_all = "camelCase")]
pub struct CadenceInstallation {
    pub version: String,
    pub root: String,
    pub allegro_exe: Option<String>,
    pub capture_exe: Option<String>,
    pub has_allegro: bool,
    pub has_capture: bool,
    pub has_olb_tcl: bool,
    pub is_system_default: bool,
    pub is_active: bool,
}

#[derive(Debug, Clone, Serialize)]
#[cfg_attr(feature = "ts-export", derive(ts_rs::TS))]
#[serde(rename_all = "camelCase")]
pub struct CadenceEnvStatus {
    pub detected: bool,
    pub version: String,
    pub root: String,
    pub allegro_exe: String,
    pub capture_exe: String,
    pub has_olb_tcl: bool,
    pub has_allegro: bool,
    pub has_capture: bool,
    pub active_root: String,
    pub system_default_root: String,
    pub installations: Vec<CadenceInstallation>,
}

#[derive(Debug, Clone, Default, Deserialize)]
#[cfg_attr(feature = "ts-export", derive(ts_rs::TS))]
#[serde(rename_all = "camelCase")]
pub struct SwitchCadenceVersionPayload {
    pub root: String,
}

#[derive(Debug, Clone, Serialize)]
#[cfg_attr(feature = "ts-export", derive(ts_rs::TS))]
#[serde(rename_all = "camelCase")]
pub struct SystemFontFamiliesResult {
    pub fonts: Vec<String>,
}

#[derive(Debug, Clone, Serialize)]
#[cfg_attr(feature = "ts-export", derive(ts_rs::TS))]
#[serde(rename_all = "camelCase")]
pub struct WindowState {
    pub always_on_top: bool,
}

#[derive(Debug, Clone, Serialize)]
#[cfg_attr(feature = "ts-export", derive(ts_rs::TS))]
#[serde(rename_all = "camelCase")]
pub struct ResourceUpdateStatus {
    pub enabled: bool,
    pub phase: String,
    pub message: String,
    pub reason: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[cfg_attr(feature = "ts-export", ts(optional))]
    pub feed_url: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[cfg_attr(feature = "ts-export", ts(optional))]
    pub current_version: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[cfg_attr(feature = "ts-export", ts(optional))]
    pub app_version: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[cfg_attr(feature = "ts-export", ts(optional))]
    pub active_version: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[cfg_attr(feature = "ts-export", ts(optional))]
    pub available_version: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[cfg_attr(feature = "ts-export", ts(optional))]
    pub pending_version: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[cfg_attr(feature = "ts-export", ts(optional))]
    pub release_notes: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[cfg_attr(feature = "ts-export", ts(optional))]
    pub release_url: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[cfg_attr(feature = "ts-export", ts(optional))]
    pub release_date: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[cfg_attr(feature = "ts-export", ts(optional))]
    pub current_release_notes: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[cfg_attr(feature = "ts-export", ts(optional))]
    pub current_release_url: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[cfg_attr(feature = "ts-export", ts(optional))]
    pub current_release_date: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[cfg_attr(feature = "ts-export", ts(optional))]
    pub manifest_url: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[cfg_attr(feature = "ts-export", ts(optional))]
    pub download_percent: Option<f64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[cfg_attr(feature = "ts-export", ts(optional, type = "number"))]
    pub transferred_bytes: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[cfg_attr(feature = "ts-export", ts(optional, type = "number"))]
    pub total_bytes: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[cfg_attr(feature = "ts-export", ts(optional, type = "number"))]
    pub last_checked_at: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[cfg_attr(feature = "ts-export", ts(optional, type = "number"))]
    pub last_applied_at: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[cfg_attr(feature = "ts-export", ts(optional))]
    pub last_error: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[cfg_attr(feature = "ts-export", ts(optional))]
    pub auto_check_on_start: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[cfg_attr(feature = "ts-export", ts(optional))]
    pub auto_download: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[cfg_attr(feature = "ts-export", ts(optional))]
    pub auto_apply_on_next_start: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[cfg_attr(feature = "ts-export", ts(optional))]
    pub dev_mode: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[cfg_attr(feature = "ts-export", ts(optional))]
    pub portable_mode: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[cfg_attr(feature = "ts-export", ts(optional))]
    pub using_packaged_resources: Option<bool>,
    pub can_check: bool,
    pub can_download: bool,
    pub can_apply: bool,
}

#[derive(Debug, Clone, Serialize)]
#[cfg_attr(feature = "ts-export", derive(ts_rs::TS))]
#[serde(rename_all = "camelCase")]
pub struct SaveTempSilkBmpResult {
    pub path: String,
}

#[derive(Debug, Clone, Serialize)]
#[cfg_attr(feature = "ts-export", derive(ts_rs::TS))]
#[serde(rename_all = "camelCase")]
pub struct AllegroBridgeSession {
    pub port: u16,
    pub instance_id: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[cfg_attr(feature = "ts-export", ts(optional))]
    pub node_pid: Option<u32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[cfg_attr(feature = "ts-export", ts(optional))]
    pub design_name: Option<String>,
}

#[derive(Debug, Clone, Serialize)]
#[cfg_attr(feature = "ts-export", derive(ts_rs::TS))]
#[serde(rename_all = "camelCase")]
pub struct BridgeStatus {
    pub bridge_ready: bool,
    pub allegro_running: bool,
    pub mode: String,
    pub sessions: Vec<AllegroBridgeSession>,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[cfg_attr(feature = "ts-export", ts(optional))]
    pub selected_port: Option<u16>,
}

#[derive(Debug, Clone, Serialize)]
#[cfg_attr(feature = "ts-export", derive(ts_rs::TS))]
#[serde(rename_all = "camelCase")]
pub struct CaptureDesignSession {
    pub name: String,
    pub path: String,
    pub is_active: bool,
}

#[derive(Debug, Clone, Serialize)]
#[cfg_attr(feature = "ts-export", derive(ts_rs::TS))]
#[serde(rename_all = "camelCase")]
pub struct CaptureBridgeStatus {
    pub bridge_ready: bool,
    pub capture_running: bool,
    pub mode: String,
    pub busy: bool,
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub designs: Vec<CaptureDesignSession>,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[cfg_attr(feature = "ts-export", ts(optional))]
    pub selected_design: Option<String>,
}

#[derive(Debug, Clone, Default, Deserialize)]
#[cfg_attr(feature = "ts-export", derive(ts_rs::TS))]
#[serde(rename_all = "camelCase")]
pub struct SelectAllegroBridgePortPayload {
    #[cfg_attr(feature = "ts-export", ts(optional))]
    pub port: Option<u16>,
}

#[derive(Debug, Clone, Default, Deserialize)]
#[cfg_attr(feature = "ts-export", derive(ts_rs::TS))]
#[serde(rename_all = "camelCase")]
pub struct SelectCaptureDesignPayload {
    #[cfg_attr(feature = "ts-export", ts(optional))]
    pub path: Option<String>,
}

#[derive(Debug, Clone, Serialize)]
#[cfg_attr(feature = "ts-export", derive(ts_rs::TS))]
#[serde(rename_all = "camelCase")]
pub struct DiagnoseCheck {
    pub key: String,
    pub ok: bool,
    pub message: String,
}

#[derive(Debug, Clone, Serialize)]
#[cfg_attr(feature = "ts-export", derive(ts_rs::TS))]
#[serde(rename_all = "camelCase")]
pub struct DiagnoseResult {
    pub ok: bool,
    pub checks: Vec<DiagnoseCheck>,
    #[serde(default)]
    pub needs_hook_sync: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(feature = "ts-export", ts(optional))]
    pub hook_sync_reason: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(feature = "ts-export", ts(optional))]
    pub boomflow_main_path: Option<String>,
}

#[derive(Debug, Clone, Serialize)]
#[cfg_attr(feature = "ts-export", derive(ts_rs::TS))]
#[serde(rename_all = "camelCase")]
pub struct BridgeCommandResult {
    pub ok: bool,
    pub via: String,
    pub status: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[cfg_attr(feature = "ts-export", ts(optional))]
    pub result: Option<Value>,
}

#[derive(Debug, Clone, Default, Deserialize)]
#[cfg_attr(feature = "ts-export", derive(ts_rs::TS))]
#[serde(rename_all = "camelCase")]
pub struct RunInstallPayload {
    #[cfg_attr(feature = "ts-export", ts(optional))]
    pub cadence_root: Option<String>,
    #[cfg_attr(feature = "ts-export", ts(optional))]
    pub allegro_exe: Option<String>,
    #[cfg_attr(feature = "ts-export", ts(optional))]
    pub capture_exe: Option<String>,
}

#[derive(Debug, Clone, Serialize)]
#[cfg_attr(feature = "ts-export", derive(ts_rs::TS))]
#[serde(rename_all = "camelCase")]
pub struct InstallResult {
    #[serde(skip_serializing_if = "Option::is_none")]
    #[cfg_attr(feature = "ts-export", ts(optional))]
    pub status: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[cfg_attr(feature = "ts-export", ts(optional))]
    pub ilinit_path: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[cfg_attr(feature = "ts-export", ts(optional))]
    pub capture_autoload_path: Option<String>,
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub ilinit_paths: Vec<String>,
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub capture_autoload_paths: Vec<String>,
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub cadence_versions: Vec<String>,
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub warnings: Vec<String>,
    pub allegro_running: bool,
    pub capture_running: bool,
}
