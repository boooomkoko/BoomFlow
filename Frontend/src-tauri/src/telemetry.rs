use std::{env, fs, path::PathBuf, time::Duration};

use reqwest::Url;
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use tauri::AppHandle;
use tauri_plugin_updater::target as updater_target;
use uuid::Uuid;

#[cfg(windows)]
use winreg::{
    enums::{HKEY_CURRENT_USER, HKEY_LOCAL_MACHINE, KEY_READ},
    RegKey,
};

use crate::{models::AutoDetectPayload, settings, system};

const DEFAULT_OTA_CHANNEL: &str = "stable";
const TELEMETRY_FILE: &str = "telemetry.json";

#[derive(Serialize, Default)]
#[serde(rename_all = "camelCase")]
struct StartupTelemetryPayload {
    schema_version: u16,
    installation_id: String,
    machine_id_hash: String,
    app_version: String,
    channel: String,
    platform: String,
    arch: String,
    tauri_target: String,
    os_name: String,
    os_version: String,
    os_arch: String,
    locale: String,
    timezone: String,
    cadence_version: String,
    allegro_version: String,
    capture_version: String,
    allegro_present: bool,
    capture_present: bool,
    allegro_running: bool,
    capture_running: bool,
    dev_mode: bool,
}

#[derive(Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
struct TelemetryIdentity {
    installation_id: String,
}

pub fn report_startup(app: &AppHandle) {
    let Ok(endpoint) = telemetry_endpoint() else {
        return;
    };
    let handle = app.clone();
    tauri::async_runtime::spawn(async move {
        if let Err(error) = send_startup_report(&handle, endpoint).await {
            log::debug!("startup telemetry skipped: {error}");
        }
    });
}

async fn send_startup_report(app: &AppHandle, endpoint: Url) -> Result<(), String> {
    let app_for_blocking = app.clone();
    let payload = tauri::async_runtime::spawn_blocking(move || build_payload(&app_for_blocking))
        .await
        .map_err(|error| error.to_string())??;
    let client = reqwest::Client::builder()
        .connect_timeout(Duration::from_secs(3))
        .timeout(Duration::from_secs(5))
        .build()
        .map_err(|error| error.to_string())?;

    let response = client
        .post(endpoint)
        .json(&payload)
        .send()
        .await
        .map_err(|error| error.to_string())?;
    if !response.status().is_success() {
        return Err(format!("server returned {}", response.status()));
    }
    Ok(())
}

fn build_payload(app: &AppHandle) -> Result<StartupTelemetryPayload, String> {
    let installation_id = installation_id(app)?;
    let tauri_target = updater_target().unwrap_or_else(|| {
        format!(
            "{}-{}",
            env::consts::OS.to_lowercase(),
            env::consts::ARCH.to_lowercase()
        )
    });
    let (platform, arch) = split_target(&tauri_target);
    let settings_state = settings::read_settings(app);
    let allegro_detect = system::discover_allegro_executables(&AutoDetectPayload {
        preferred_path: Some(settings_state.allegro_exe.clone()),
        timeout_ms: Some(3_000),
    });
    let capture_detect = system::discover_capture_executables(&AutoDetectPayload {
        preferred_path: Some(settings_state.capture_exe.clone()),
        timeout_ms: Some(3_000),
    });
    let configured_allegro_present = system::is_existing_file(&settings_state.allegro_exe);
    let configured_capture_present = system::is_existing_file(&settings_state.capture_exe);
    let allegro_path = if configured_allegro_present {
        settings_state.allegro_exe.clone()
    } else {
        allegro_detect.path.clone()
    };
    let capture_path = if configured_capture_present {
        settings_state.capture_exe.clone()
    } else {
        capture_detect.path.clone()
    };
    let allegro_present = configured_allegro_present || allegro_detect.found;
    let capture_present = configured_capture_present || capture_detect.found;
    let allegro_version = system::cadence_version_from_path(&allegro_path);
    let capture_version = system::cadence_version_from_path(&capture_path);
    let discovered_cadence_version = system::discover_cadence_version();
    let cadence_version = first_non_empty(&[
        &allegro_version,
        &capture_version,
        &discovered_cadence_version,
    ]);

    Ok(StartupTelemetryPayload {
        schema_version: 1,
        installation_id,
        machine_id_hash: machine_id_hash(),
        app_version: env!("CARGO_PKG_VERSION").to_string(),
        channel: resolve_ota_channel(),
        platform,
        arch,
        tauri_target,
        os_name: env::consts::OS.to_string(),
        os_version: os_version(),
        os_arch: env::consts::ARCH.to_string(),
        locale: resolve_locale(),
        timezone: resolve_timezone(),
        cadence_version,
        allegro_version,
        capture_version,
        allegro_present,
        capture_present,
        allegro_running: system::is_allegro_process_running(&allegro_path),
        capture_running: system::is_capture_process_running(&capture_path),
        dev_mode: cfg!(debug_assertions),
    })
}

fn installation_id(app: &AppHandle) -> Result<String, String> {
    let path = telemetry_identity_path(app)?;
    if let Ok(raw) = fs::read_to_string(&path) {
        if let Ok(identity) = serde_json::from_str::<TelemetryIdentity>(&raw) {
            let id = identity.installation_id.trim();
            if !id.is_empty() {
                return Ok(id.to_string());
            }
        }
    }

    let identity = TelemetryIdentity {
        installation_id: Uuid::new_v4().to_string(),
    };
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent).map_err(|error| error.to_string())?;
    }
    let payload = serde_json::to_string_pretty(&identity).map_err(|error| error.to_string())?;
    fs::write(&path, payload).map_err(|error| error.to_string())?;
    Ok(identity.installation_id)
}

fn telemetry_identity_path(app: &AppHandle) -> Result<PathBuf, String> {
    crate::portable::app_data_dir(app)
        .map(|dir| dir.join(TELEMETRY_FILE))
        .map_err(|error| error.detail)
}

fn is_disabled_override(value: &str) -> bool {
    matches!(
        value.trim().to_ascii_lowercase().as_str(),
        "none" | "off" | "false" | "disabled"
    )
}

fn telemetry_endpoint() -> Result<Url, String> {
    // Disabled on local/fork builds unless BOOMFLOW_TELEMETRY_BASE_URL is configured;
    // setting the variable to none/off/false/disabled explicitly opts out at runtime or build time.
    let base = env::var("BOOMFLOW_TELEMETRY_BASE_URL")
        .ok()
        .map(|value| value.trim().trim_end_matches('/').to_string())
        .filter(|value| !value.is_empty())
        .or_else(|| {
            option_env!("BOOMFLOW_TELEMETRY_BASE_URL")
                .map(|value| value.trim().trim_end_matches('/').to_string())
                .filter(|value| !value.is_empty())
        })
        .ok_or_else(|| "startup telemetry disabled".to_string())?;
    if is_disabled_override(&base) {
        return Err("startup telemetry disabled".to_string());
    }
    let url = format!("{base}/api/public/telemetry/startup");
    Url::parse(&url).map_err(|error| error.to_string())
}

fn resolve_ota_channel() -> String {
    env::var("BOOMFLOW_RESOURCE_OTA_CHANNEL")
        .ok()
        .or_else(|| env::var("BOOMFLOW_TAURI_OTA_CHANNEL").ok())
        .or_else(|| option_env!("BOOMFLOW_RESOURCE_OTA_CHANNEL").map(ToString::to_string))
        .or_else(|| option_env!("BOOMFLOW_TAURI_OTA_CHANNEL").map(ToString::to_string))
        .unwrap_or_else(|| DEFAULT_OTA_CHANNEL.to_string())
        .trim()
        .trim_matches('/')
        .split_whitespace()
        .next()
        .filter(|channel| !channel.is_empty())
        .unwrap_or(DEFAULT_OTA_CHANNEL)
        .to_string()
}

fn split_target(target: &str) -> (String, String) {
    target
        .split_once('-')
        .map(|(platform, arch)| (platform.to_string(), arch.to_string()))
        .unwrap_or_else(|| (env::consts::OS.to_string(), env::consts::ARCH.to_string()))
}

fn resolve_locale() -> String {
    #[cfg(windows)]
    {
        let hkcu = RegKey::predef(HKEY_CURRENT_USER);
        if let Some(locale) = hkcu
            .open_subkey_with_flags(r"Control Panel\International", KEY_READ)
            .ok()
            .and_then(|key| key.get_value::<String, _>("LocaleName").ok())
            .map(|value| value.trim().to_string())
            .filter(|value| !value.is_empty())
        {
            return locale;
        }
    }

    ["LC_ALL", "LC_MESSAGES", "LANG"]
        .iter()
        .filter_map(|name| env::var(name).ok())
        .map(|value| value.trim().to_string())
        .find(|value| !value.is_empty())
        .unwrap_or_else(|| "unknown".to_string())
}

fn resolve_timezone() -> String {
    iana_time_zone::get_timezone()
        .ok()
        .or_else(|| env::var("TZ").ok())
        .map(|value| value.trim().to_string())
        .filter(|value| !value.is_empty())
        .unwrap_or_else(|| "unknown".to_string())
}

fn machine_id_hash() -> String {
    let machine_id = raw_machine_id();
    if machine_id.is_empty() {
        return String::new();
    }
    let mut hasher = Sha256::new();
    hasher.update(machine_id.as_bytes());
    format!("{:x}", hasher.finalize())
}

#[cfg(windows)]
fn raw_machine_id() -> String {
    let hklm = RegKey::predef(HKEY_LOCAL_MACHINE);
    hklm.open_subkey_with_flags(r"SOFTWARE\Microsoft\Cryptography", KEY_READ)
        .ok()
        .and_then(|key| key.get_value::<String, _>("MachineGuid").ok())
        .map(|value| value.trim().to_string())
        .filter(|value| !value.is_empty())
        .unwrap_or_default()
}

#[cfg(not(windows))]
fn raw_machine_id() -> String {
    fs::read_to_string("/etc/machine-id")
        .ok()
        .or_else(|| fs::read_to_string("/var/lib/dbus/machine-id").ok())
        .map(|value| value.trim().to_string())
        .filter(|value| !value.is_empty())
        .unwrap_or_default()
}

#[cfg(windows)]
fn os_version() -> String {
    let hklm = RegKey::predef(HKEY_LOCAL_MACHINE);
    let Ok(key) =
        hklm.open_subkey_with_flags(r"SOFTWARE\Microsoft\Windows NT\CurrentVersion", KEY_READ)
    else {
        return String::new();
    };

    let product = key
        .get_value::<String, _>("ProductName")
        .unwrap_or_default()
        .trim()
        .to_string();
    let display_version = key
        .get_value::<String, _>("DisplayVersion")
        .or_else(|_| key.get_value::<String, _>("ReleaseId"))
        .unwrap_or_default()
        .trim()
        .to_string();
    let build = key
        .get_value::<String, _>("CurrentBuildNumber")
        .unwrap_or_default()
        .trim()
        .to_string();
    format_windows_os_version(&product, &display_version, &build)
}

fn format_windows_os_version(product: &str, display_version: &str, build: &str) -> String {
    let mut normalized_product = product.trim().to_string();
    if let Ok(build_num) = build.trim().parse::<u32>() {
        if build_num >= 22_000 && normalized_product.contains("Windows 10") {
            normalized_product = normalized_product.replacen("Windows 10", "Windows 11", 1);
        }
    }
    [
        normalized_product,
        display_version.trim().to_string(),
        build.trim().to_string(),
    ]
    .into_iter()
    .filter(|value| !value.is_empty())
    .collect::<Vec<_>>()
    .join(" ")
}

#[cfg(not(windows))]
fn os_version() -> String {
    String::new()
}

fn first_non_empty(values: &[&str]) -> String {
    values
        .iter()
        .copied()
        .map(str::trim)
        .find(|value| !value.is_empty())
        .unwrap_or_default()
        .to_string()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn rewrites_windows_10_product_name_to_windows_11_on_build_22000_plus() {
        assert_eq!(
            format_windows_os_version("Windows 10 Pro", "26H2", "26300"),
            "Windows 11 Pro 26H2 26300"
        );
        assert_eq!(
            format_windows_os_version("Windows 10 Home China", "24H2", "26100"),
            "Windows 11 Home China 24H2 26100"
        );
        assert_eq!(
            format_windows_os_version("Windows 10 Pro", "22H2", "19045"),
            "Windows 10 Pro 22H2 19045"
        );
    }

    #[cfg(windows)]
    #[test]
    fn resolves_non_unknown_windows_locale() {
        let loc = resolve_locale();
        assert!(!loc.is_empty() && loc != "unknown", "locale={loc}");
    }
}
