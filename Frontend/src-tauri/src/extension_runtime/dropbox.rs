//! Atomic Request Drop-box (`req_<32hex>.json`) and out-of-band cancel flag management.
//!
//! Design v6 §4.2.2 (finalized):
//! - Rust writes UTF-8 JSON to a sibling temp file, flushes & closes the write handle,
//!   then atomically renames to `req_<32hex>.json` inside the SID-protected ASCII directory.
//! - Does NOT hold cross-process non-shared file locks while Allegro/Capture reads,
//!   preventing `ERROR_SHARING_VIOLATION (32)` under enterprise DLP filter drivers.
//! - Deleted immediately upon consumption receipt or swept on startup/shutdown.

use std::{
    fs,
    io::Write,
    path::{Path, PathBuf},
    time::{Duration, SystemTime},
};

use serde::{Deserialize, Serialize};
use serde_json::Value;
use uuid::Uuid;

use crate::{
    bridge_pipe::is_valid_dropbox_handle,
    error::{CommandError, CommandResult},
};

pub const MAX_DROPBOX_REQUEST_BYTES: usize = 4 * 1024 * 1024; // 4 MiB

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DropBoxRequest {
    pub protocol_version: u32,
    pub handle: String,
    pub request_id: String,
    pub operation_id: String,
    pub session_id: String,
    pub document_epoch: u64,
    #[serde(default)]
    pub expected_design: String,
    pub plugin_id: String,
    pub plugin_digest: String,
    pub command_id: String,
    pub function: String,
    pub args: Value,
    pub deadline_ms: u64,
    pub cancel_flag_path: String,
}

pub fn generate_dropbox_handle() -> String {
    format!("req_{}", Uuid::new_v4().simple())
}

pub fn cancel_flag_path_for(dropbox_dir: &Path, request_id: &str) -> PathBuf {
    let safe_id: String = request_id
        .chars()
        .filter(|c| c.is_ascii_alphanumeric() || matches!(c, '_' | '-'))
        .take(64)
        .collect();
    dropbox_dir.join(format!("cancel_{safe_id}.flag"))
}

/// Atomically publishes a Drop-box request file (`temp -> sync -> close -> rename`).
pub fn write_dropbox_request(
    dropbox_dir: &Path,
    req: &DropBoxRequest,
) -> CommandResult<PathBuf> {
    if !is_valid_dropbox_handle(&req.handle) {
        return Err(CommandError::new(
            "DROPBOX_INVALID_HANDLE",
            "Refused to publish Drop-box request with invalid handle.",
            req.handle.clone(),
        ));
    }
    fs::create_dir_all(dropbox_dir).map_err(|err| {
        CommandError::new(
            "DROPBOX_DIR_FAILED",
            "Failed to create Drop-box directory.",
            err.to_string(),
        )
    })?;

    let payload_bytes = serde_json::to_vec(req).map_err(|err| {
        CommandError::new(
            "DROPBOX_SERIALIZE_FAILED",
            "Failed to serialize Drop-box request JSON.",
            err.to_string(),
        )
    })?;
    if payload_bytes.len() > MAX_DROPBOX_REQUEST_BYTES {
        return Err(CommandError::new(
            "DROPBOX_PAYLOAD_TOO_LARGE",
            "Plugin request payload exceeded 4 MiB Drop-box limit.",
            format!("{} bytes", payload_bytes.len()),
        ));
    }

    let tmp_path = dropbox_dir.join(format!("{}.tmp", req.handle));
    let final_path = dropbox_dir.join(format!("{}.json", req.handle));

    {
        let mut f = fs::File::create(&tmp_path).map_err(|err| {
            CommandError::new(
                "DROPBOX_WRITE_FAILED",
                "Failed to create temporary Drop-box file.",
                err.to_string(),
            )
        })?;
        f.write_all(&payload_bytes).map_err(|err| {
            CommandError::new(
                "DROPBOX_WRITE_FAILED",
                "Failed to write Drop-box payload.",
                err.to_string(),
            )
        })?;
        let _ = f.sync_all();
    } // Handle explicitly closed before atomic rename (DLP safe).

    fs::rename(&tmp_path, &final_path).map_err(|err| {
        let _ = fs::remove_file(&tmp_path);
        CommandError::new(
            "DROPBOX_PUBLISH_FAILED",
            "Failed to atomically publish Drop-box request.",
            err.to_string(),
        )
    })?;

    Ok(final_path)
}

/// Removes a published Drop-box request file and its matching cancel flag.
pub fn cleanup_dropbox_request(dropbox_dir: &Path, handle: &str, request_id: &str) {
    if is_valid_dropbox_handle(handle) {
        let _ = fs::remove_file(dropbox_dir.join(format!("{handle}.json")));
        let _ = fs::remove_file(dropbox_dir.join(format!("{handle}.tmp")));
    }
    let _ = fs::remove_file(cancel_flag_path_for(dropbox_dir, request_id));
}

/// Writes an out-of-band zero-byte cancel marker polled by `bf_should_cancel()`.
#[allow(dead_code)]
pub fn write_cancel_flag(dropbox_dir: &Path, request_id: &str) -> CommandResult<PathBuf> {
    fs::create_dir_all(dropbox_dir).map_err(|err| {
        CommandError::new(
            "DROPBOX_DIR_FAILED",
            "Failed to create Drop-box directory for cancel flag.",
            err.to_string(),
        )
    })?;
    let flag_path = cancel_flag_path_for(dropbox_dir, request_id);
    fs::write(&flag_path, b"").map_err(|err| {
        CommandError::new(
            "DROPBOX_CANCEL_FLAG_FAILED",
            "Failed to create out-of-band cancel flag.",
            err.to_string(),
        )
    })?;
    Ok(flag_path)
}

/// Sweeps stale `req_*.json`, `req_*.tmp`, and `cancel_*.flag` files older than `max_age`.
pub fn sweep_stale_dropbox_files(dropbox_dir: &Path, max_age: Duration) -> usize {
    let Ok(entries) = fs::read_dir(dropbox_dir) else {
        return 0;
    };
    let now = SystemTime::now();
    let mut removed = 0usize;
    for entry in entries.flatten() {
        let path = entry.path();
        if !path.is_file() {
            continue;
        }
        let name = path
            .file_name()
            .and_then(|n| n.to_str())
            .unwrap_or_default();
        let is_dropbox_artifact = name.starts_with("req_") || name.starts_with("cancel_");
        if !is_dropbox_artifact {
            continue;
        }
        let stale = fs::metadata(&path)
            .and_then(|m| m.modified())
            .ok()
            .and_then(|mt| now.duration_since(mt).ok())
            .map(|age| age >= max_age)
            .unwrap_or(true);
        if stale && fs::remove_file(&path).is_ok() {
            removed += 1;
        }
    }
    removed
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn atomic_dropbox_write_and_cleanup_roundtrip() {
        let dir = std::env::temp_dir().join(format!(
            "bf_dropbox_test_{}",
            Uuid::new_v4().simple()
        ));
        let handle = generate_dropbox_handle();
        assert!(is_valid_dropbox_handle(&handle));

        let req = DropBoxRequest {
            protocol_version: 2,
            handle: handle.clone(),
            request_id: "r1".to_string(),
            operation_id: "op1".to_string(),
            session_id: "allegro-1".to_string(),
            document_epoch: 1,
            expected_design: "主板_V2.brd".to_string(),
            plugin_id: "acme.teardrop".to_string(),
            plugin_digest: "deadbeef".to_string(),
            command_id: "acme_teardrop_add".to_string(),
            function: "acme_teardrop_apply".to_string(),
            args: json!({"width": {"type": "length", "value": 10, "unit": "mil"}}),
            deadline_ms: 9_999_999_999_999,
            cancel_flag_path: cancel_flag_path_for(&dir, "r1")
                .to_string_lossy()
                .to_string(),
        };

        let path = write_dropbox_request(&dir, &req).unwrap();
        assert!(path.is_file());
        let parsed: DropBoxRequest =
            serde_json::from_slice(&fs::read(&path).unwrap()).unwrap();
        assert_eq!(parsed.expected_design, "主板_V2.brd");

        let flag = write_cancel_flag(&dir, "r1").unwrap();
        assert!(flag.is_file());

        cleanup_dropbox_request(&dir, &handle, "r1");
        assert!(!path.exists());
        assert!(!flag.exists());

        let _ = fs::remove_dir_all(&dir);
    }
}
