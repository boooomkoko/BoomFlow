//! Shared payload extraction, blocking-task orchestration, ASCII temp-dir resolution,
//! and SKILL JSON parsing helpers.

use std::{
    env, fs,
    path::{Path, PathBuf},
    process::Command,
};

use serde_json::Value;

use crate::{
    bridge,
    error::{CommandError, CommandResult},
    models::BridgeCommandResult,
};

const PUBLIC_TEMP_DIR_NAME: &str = "boomflow_temp";
const DEFAULT_PUBLIC_ROOT: &str = r"C:\Users\Public";

fn strip_extended_path_prefix(path: &Path) -> PathBuf {
    let text = path.to_string_lossy();
    if let Some(rest) = text.strip_prefix("\\\\?\\") {
        PathBuf::from(rest)
    } else {
        path.to_path_buf()
    }
}

fn resolve_public_temp_dir_from(public_env: Option<&str>) -> PathBuf {
    if let Some(raw) = public_env {
        let trimmed = raw.trim();
        if !trimmed.is_empty() && trimmed.is_ascii() {
            return strip_extended_path_prefix(&PathBuf::from(trimmed).join(PUBLIC_TEMP_DIR_NAME));
        }
    }
    PathBuf::from(DEFAULT_PUBLIC_ROOT).join(PUBLIC_TEMP_DIR_NAME)
}

fn choose_ascii_temp_dir(primary: PathBuf, public_env: Option<&str>) -> (PathBuf, bool) {
    let cleaned = strip_extended_path_prefix(&primary);
    if cleaned.to_string_lossy().is_ascii() {
        (cleaned, false)
    } else {
        (resolve_public_temp_dir_from(public_env), true)
    }
}

/// Returns the pure-ASCII Public fallback temp root (`%PUBLIC%\boomflow_temp`, defaulting to
/// `C:\Users\Public\boomflow_temp`), used when the system temp path contains Chinese or other
/// non-ASCII characters that Cadence Allegro / OrCAD Capture cannot load.
pub fn public_temp_dir() -> PathBuf {
    let public_env = env::var("PUBLIC").ok();
    resolve_public_temp_dir_from(public_env.as_deref())
}

/// Returns a pure-ASCII temp directory suitable for passing paths to Cadence Allegro / Capture.
///
/// - When `std::env::temp_dir()` is already pure ASCII, returns it unchanged.
/// - When `std::env::temp_dir()` contains Chinese or other non-ASCII characters (for example,
///   a Chinese Windows username like `C:\Users\王哈哈\AppData\Local\Temp`), creates and returns
///   `%PUBLIC%\boomflow_temp` (defaulting to `C:\Users\Public\boomflow_temp`).
pub fn ascii_temp_dir() -> PathBuf {
    let public_env = env::var("PUBLIC").ok();
    let (chosen, used_fallback) = choose_ascii_temp_dir(env::temp_dir(), public_env.as_deref());
    if used_fallback {
        let _ = fs::create_dir_all(&chosen);
    }
    chosen
}

/// Returns `Some(public_temp_dir)` only when the inherited system temp directory contains
/// non-ASCII characters and Cadence child processes should override `TEMP` / `TMP`.
pub fn ascii_temp_override_dir() -> Option<PathBuf> {
    let public_env = env::var("PUBLIC").ok();
    let (chosen, used_fallback) = choose_ascii_temp_dir(env::temp_dir(), public_env.as_deref());
    if used_fallback {
        let _ = fs::create_dir_all(&chosen);
        Some(chosen)
    } else {
        None
    }
}

/// Overrides `TEMP` and `TMP` on a Cadence child process when the system temp path contains
/// non-ASCII characters so Allegro/Capture internal scratch files also stay pure ASCII.
pub fn apply_ascii_temp_env(cmd: &mut Command) {
    if let Some(dir) = ascii_temp_override_dir() {
        cmd.env("TEMP", &dir);
        cmd.env("TMP", &dir);
    }
}

pub async fn run_blocking_command<T, F>(task: F) -> CommandResult<T>
where
    T: Send + 'static,
    F: FnOnce() -> CommandResult<T> + Send + 'static,
{
    tauri::async_runtime::spawn_blocking(task)
        .await
        .map_err(|error| {
            CommandError::new(
                "COMMAND_TASK_JOIN_FAILED",
                "Blocking command task failed.",
                error.to_string(),
            )
        })?
}

pub fn string_field(payload: &Value, key: &str, default: &str) -> String {
    payload
        .get(key)
        .and_then(Value::as_str)
        .unwrap_or(default)
        .trim()
        .to_string()
}

pub fn number_field(payload: &Value, key: &str, default: f64) -> f64 {
    payload.get(key).and_then(Value::as_f64).unwrap_or(default)
}

pub fn bool_field(payload: &Value, key: &str, default: bool) -> bool {
    payload.get(key).and_then(Value::as_bool).unwrap_or(default)
}

pub fn parse_skill_json_result(result: &BridgeCommandResult) -> Result<Value, String> {
    let Some(raw) = result.result.as_ref() else {
        return Err("Allegro returned an empty result.".to_string());
    };
    if bridge::is_skill_nil_like(raw) {
        return Err("Allegro returned nil.".to_string());
    }
    if raw.is_object() {
        return Ok(raw.clone());
    }
    let normalized = bridge::normalize_skill_result_text(raw);
    if let Ok(parsed) = serde_json::from_str::<Value>(&normalized) {
        if parsed.is_object() {
            return Ok(parsed);
        }
    }
    if let Some(raw_str) = raw.as_str() {
        if let Ok(parsed) = serde_json::from_str::<Value>(raw_str.trim()) {
            if parsed.is_object() {
                return Ok(parsed);
            }
        }
    }
    Err(format!("Unexpected Allegro response: {}", normalized))
}

/// Parses a SKILL JSON object response and validates its boolean `ok` field,
/// mapping parse errors and `ok == false` payloads to structured `CommandError`s.
pub fn parse_skill_json_ok(
    result: &BridgeCommandResult,
    invalid_code: &str,
    invalid_msg: &str,
    failed_code: &str,
    failed_default_msg: &str,
) -> CommandResult<Value> {
    let parsed = parse_skill_json_result(result)
        .map_err(|detail| CommandError::new(invalid_code, invalid_msg, detail))?;
    if !parsed.get("ok").and_then(Value::as_bool).unwrap_or(false) {
        let err_msg = parsed
            .get("error")
            .and_then(Value::as_str)
            .unwrap_or(failed_default_msg)
            .to_string();
        return Err(CommandError::new(failed_code, err_msg.clone(), err_msg));
    }
    Ok(parsed)
}

/// Unwraps SKILL JSON array results that may be double-encoded as a JSON string.
pub fn parse_skill_json_array(result: &BridgeCommandResult) -> Vec<Value> {
    let Some(raw) = result.result.as_ref() else {
        return Vec::new();
    };
    let text = bridge::normalize_skill_result_text(raw);
    if text.is_empty() {
        return Vec::new();
    }
    let first = serde_json::from_str::<Value>(&text).unwrap_or(Value::String(text));
    let parsed = if let Value::String(inner) = first {
        serde_json::from_str::<Value>(&inner).unwrap_or(Value::String(inner))
    } else {
        first
    };
    parsed.as_array().cloned().unwrap_or_default()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn ascii_temp_dir_keeps_pure_ascii_system_temp() {
        let primary = PathBuf::from(r"C:\Users\alice\AppData\Local\Temp");
        let (chosen, used_fallback) = choose_ascii_temp_dir(primary.clone(), Some(r"C:\Users\Public"));
        assert!(!used_fallback);
        assert_eq!(chosen, primary);
    }

    #[test]
    fn ascii_temp_dir_falls_back_to_public_for_chinese_username() {
        let primary = PathBuf::from(r"C:\Users\王哈哈\AppData\Local\Temp");
        let (chosen, used_fallback) = choose_ascii_temp_dir(primary, Some(r"C:\Users\Public"));
        assert!(used_fallback);
        assert_eq!(chosen, PathBuf::from(r"C:\Users\Public\boomflow_temp"));
    }

    #[test]
    fn ascii_temp_dir_uses_custom_ascii_public_env_and_guards_non_ascii_public() {
        let primary = PathBuf::from(r"\\?\C:\Users\王哈哈\AppData\Local\Temp");
        let (custom, used_custom) = choose_ascii_temp_dir(primary.clone(), Some(r"D:\Public"));
        assert!(used_custom);
        assert_eq!(custom, PathBuf::from(r"D:\Public\boomflow_temp"));

        let (defaulted, used_default) = choose_ascii_temp_dir(primary.clone(), Some(r"D:\公共"));
        assert!(used_default);
        assert_eq!(defaulted, PathBuf::from(r"C:\Users\Public\boomflow_temp"));

        let (missing, used_missing) = choose_ascii_temp_dir(primary, None);
        assert!(used_missing);
        assert_eq!(missing, PathBuf::from(r"C:\Users\Public\boomflow_temp"));
    }
}
