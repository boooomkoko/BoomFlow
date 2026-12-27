//! Quota-metered per-plugin KV storage proxy (`bf.storage.*`) for isolated WebUI plugins.
//!
//! Security & durability invariants:
//! - Strictly scoped to `<plugin-data>/<source_id>/<plugin_id>/kv-storage.json`.
//! - Rejects reparse points / symlinks on both the plugin data directory and KV file.
//! - Enforces hard bounds:
//!   - Max 2,000 keys per plugin
//!   - Max 128-byte UTF-8 key length (non-empty, no ASCII control characters)
//!   - Max 512 KiB per serialized value JSON
//!   - Max 16 MiB KV JSON file size
//!   - Total `<plugin-data>/<source_id>/<plugin_id>` recursive disk usage <= 100 MiB
//!     (`DEFAULT_PLUGIN_DATA_QUOTA_BYTES`), verified against real written byte size.
//! - Atomic persistence via `journal::atomic_write_bytes`.

use std::{
    collections::BTreeMap,
    fs,
    path::PathBuf,
};

use serde::{Deserialize, Serialize};
use serde_json::Value;

use crate::error::{CommandError, CommandResult};

use super::{
    journal::atomic_write_bytes,
    paths::{
        compute_dir_usage_bytes, is_reparse_point, PluginStoragePaths,
        DEFAULT_PLUGIN_DATA_QUOTA_BYTES,
    },
};

pub const MAX_STORAGE_KEYS: usize = 2_000;
pub const MAX_STORAGE_KEY_BYTES: usize = 128;
pub const MAX_STORAGE_VALUE_BYTES: usize = 512 * 1024; // 512 KiB
pub const MAX_STORAGE_KV_FILE_BYTES: usize = 16 * 1024 * 1024; // 16 MiB
pub const KV_STORAGE_FILENAME: &str = "kv-storage.json";

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct StorageUsageDto {
    pub used_bytes: u64,
    pub kv_file_bytes: u64,
    pub quota_bytes: u64,
    pub key_count: usize,
    pub max_keys: usize,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct PersistedKvStorage {
    schema_version: u32,
    entries: BTreeMap<String, Value>,
}

impl Default for PersistedKvStorage {
    fn default() -> Self {
        Self {
            schema_version: 1,
            entries: BTreeMap::new(),
        }
    }
}

fn validate_key(key: &str) -> CommandResult<()> {
    if key.is_empty() || key.len() > MAX_STORAGE_KEY_BYTES {
        return Err(CommandError::new(
            "PLUGIN_STORAGE_INVALID_KEY",
            "Storage key must be 1..=128 bytes.",
            format!("len={}", key.len()),
        ));
    }
    if key.bytes().any(|b| b < 0x20 || b == 0x7f) {
        return Err(CommandError::new(
            "PLUGIN_STORAGE_INVALID_KEY",
            "Storage key must not contain control characters.",
            "",
        ));
    }
    Ok(())
}

fn resolve_kv_paths(
    paths: &PluginStoragePaths,
    source_id: &str,
    plugin_id: &str,
) -> CommandResult<(PathBuf, PathBuf)> {
    let data_dir = paths.plugin_data_dir(source_id, plugin_id)?;
    if data_dir.exists() && is_reparse_point(&data_dir) {
        return Err(CommandError::new(
            "PLUGIN_REPARSE_POINT_REJECTED",
            "Plugin data directory must not be a symlink or reparse point.",
            data_dir.display().to_string(),
        ));
    }
    let kv_path = data_dir.join(KV_STORAGE_FILENAME);
    if kv_path.exists() && is_reparse_point(&kv_path) {
        return Err(CommandError::new(
            "PLUGIN_REPARSE_POINT_REJECTED",
            "Plugin KV storage file must not be a symlink or reparse point.",
            kv_path.display().to_string(),
        ));
    }
    Ok((data_dir, kv_path))
}

fn load_kv_store(kv_path: &PathBuf) -> CommandResult<(PersistedKvStorage, Option<Vec<u8>>)> {
    if !kv_path.exists() {
        return Ok((PersistedKvStorage::default(), None));
    }
    let meta = fs::symlink_metadata(kv_path).map_err(|err| {
        CommandError::new(
            "PLUGIN_STORAGE_READ_FAILED",
            "Failed to inspect plugin KV storage file.",
            err.to_string(),
        )
    })?;
    if meta.file_type().is_symlink() || !meta.is_file() {
        return Err(CommandError::new(
            "PLUGIN_REPARSE_POINT_REJECTED",
            "Plugin KV storage target must be a regular file.",
            kv_path.display().to_string(),
        ));
    }
    if meta.len() > MAX_STORAGE_KV_FILE_BYTES as u64 {
        return Err(CommandError::new(
            "PLUGIN_STORAGE_QUOTA_EXCEEDED",
            "Plugin KV storage file exceeds the 16 MiB size limit.",
            format!("bytes={} max={}", meta.len(), MAX_STORAGE_KV_FILE_BYTES),
        ));
    }
    let raw = fs::read(kv_path).map_err(|err| {
        CommandError::new(
            "PLUGIN_STORAGE_READ_FAILED",
            "Failed to read plugin KV storage file.",
            err.to_string(),
        )
    })?;
    let parsed: PersistedKvStorage = serde_json::from_slice(&raw).map_err(|err| {
        CommandError::new(
            "PLUGIN_STORAGE_CORRUPT",
            "Plugin KV storage file is corrupt JSON.",
            err.to_string(),
        )
    })?;
    Ok((parsed, Some(raw)))
}

pub fn storage_get(
    paths: &PluginStoragePaths,
    source_id: &str,
    plugin_id: &str,
    key: &str,
) -> CommandResult<Option<Value>> {
    validate_key(key)?;
    let (_, kv_path) = resolve_kv_paths(paths, source_id, plugin_id)?;
    let (store, _) = load_kv_store(&kv_path)?;
    Ok(store.entries.get(key).cloned())
}

pub fn storage_set(
    paths: &PluginStoragePaths,
    source_id: &str,
    plugin_id: &str,
    key: &str,
    value: Value,
) -> CommandResult<StorageUsageDto> {
    storage_set_with_quota(
        paths,
        source_id,
        plugin_id,
        key,
        value,
        DEFAULT_PLUGIN_DATA_QUOTA_BYTES,
    )
}

pub fn storage_set_with_quota(
    paths: &PluginStoragePaths,
    source_id: &str,
    plugin_id: &str,
    key: &str,
    value: Value,
    quota_bytes: u64,
) -> CommandResult<StorageUsageDto> {
    validate_key(key)?;

    let value_bytes = serde_json::to_vec(&value).map_err(|err| {
        CommandError::new(
            "PLUGIN_STORAGE_SERIALIZE_FAILED",
            "Failed to serialize storage value.",
            err.to_string(),
        )
    })?;
    if value_bytes.len() > MAX_STORAGE_VALUE_BYTES {
        return Err(CommandError::new(
            "PLUGIN_STORAGE_QUOTA_EXCEEDED",
            "Single storage value exceeds maximum limit (512 KiB).",
            format!("bytes={} max={}", value_bytes.len(), MAX_STORAGE_VALUE_BYTES),
        ));
    }

    let (data_dir, kv_path) = resolve_kv_paths(paths, source_id, plugin_id)?;
    let (mut store, prev_raw) = load_kv_store(&kv_path)?;

    if !store.entries.contains_key(key) && store.entries.len() >= MAX_STORAGE_KEYS {
        return Err(CommandError::new(
            "PLUGIN_STORAGE_QUOTA_EXCEEDED",
            "Plugin storage exceeded maximum key count (2,000).",
            format!("keys={} max={}", store.entries.len(), MAX_STORAGE_KEYS),
        ));
    }

    store.entries.insert(key.to_string(), value);
    let serialized = serde_json::to_vec(&store).map_err(|err| {
        CommandError::new(
            "PLUGIN_STORAGE_SERIALIZE_FAILED",
            "Failed to serialize plugin KV store.",
            err.to_string(),
        )
    })?;
    if serialized.len() > MAX_STORAGE_KV_FILE_BYTES {
        return Err(CommandError::new(
            "PLUGIN_STORAGE_QUOTA_EXCEEDED",
            "Plugin KV storage file exceeds maximum size (16 MiB).",
            format!("bytes={} max={}", serialized.len(), MAX_STORAGE_KV_FILE_BYTES),
        ));
    }

    fs::create_dir_all(&data_dir).map_err(|err| {
        CommandError::new(
            "PLUGIN_STORAGE_DIR_FAILED",
            "Failed to create plugin data directory.",
            format!("{}: {}", data_dir.display(), err),
        )
    })?;
    if is_reparse_point(&data_dir) {
        return Err(CommandError::new(
            "PLUGIN_REPARSE_POINT_REJECTED",
            "Plugin data directory must not be a symlink or reparse point.",
            data_dir.display().to_string(),
        ));
    }

    let current_dir_bytes = compute_dir_usage_bytes(&data_dir);
    let old_kv_bytes = prev_raw.as_ref().map(|b| b.len() as u64).unwrap_or(0);
    let projected_dir_bytes = current_dir_bytes
        .saturating_sub(old_kv_bytes)
        .saturating_add(serialized.len() as u64);
    if projected_dir_bytes > quota_bytes {
        return Err(CommandError::new(
            "PLUGIN_STORAGE_QUOTA_EXCEEDED",
            "Plugin data directory quota exceeded.",
            format!(
                "projectedBytes={} quotaBytes={}",
                projected_dir_bytes, quota_bytes
            ),
        ));
    }

    atomic_write_bytes(&kv_path, &serialized)?;

    // Post-write verification against real on-disk byte size.
    let actual_dir_bytes = compute_dir_usage_bytes(&data_dir);
    let actual_kv_bytes = fs::metadata(&kv_path)
        .map(|m| m.len())
        .unwrap_or(serialized.len() as u64);
    if actual_dir_bytes > quota_bytes {
        if let Some(old_bytes) = prev_raw {
            let _ = atomic_write_bytes(&kv_path, &old_bytes);
        } else {
            let _ = fs::remove_file(&kv_path);
        }
        return Err(CommandError::new(
            "PLUGIN_STORAGE_QUOTA_EXCEEDED",
            "Plugin data directory exceeded quota after write.",
            format!(
                "actualBytes={} quotaBytes={}",
                actual_dir_bytes, quota_bytes
            ),
        ));
    }

    Ok(StorageUsageDto {
        used_bytes: actual_dir_bytes,
        kv_file_bytes: actual_kv_bytes,
        quota_bytes,
        key_count: store.entries.len(),
        max_keys: MAX_STORAGE_KEYS,
    })
}

pub fn storage_delete(
    paths: &PluginStoragePaths,
    source_id: &str,
    plugin_id: &str,
    key: &str,
) -> CommandResult<bool> {
    validate_key(key)?;
    let (_, kv_path) = resolve_kv_paths(paths, source_id, plugin_id)?;
    let (mut store, _) = load_kv_store(&kv_path)?;
    let removed = store.entries.remove(key).is_some();
    if removed {
        let serialized = serde_json::to_vec(&store).map_err(|err| {
            CommandError::new(
                "PLUGIN_STORAGE_SERIALIZE_FAILED",
                "Failed to serialize plugin KV store.",
                err.to_string(),
            )
        })?;
        atomic_write_bytes(&kv_path, &serialized)?;
    }
    Ok(removed)
}

pub fn storage_list(
    paths: &PluginStoragePaths,
    source_id: &str,
    plugin_id: &str,
    prefix: Option<&str>,
) -> CommandResult<Vec<String>> {
    let (_, kv_path) = resolve_kv_paths(paths, source_id, plugin_id)?;
    let (store, _) = load_kv_store(&kv_path)?;
    let filter = prefix.unwrap_or("");
    let keys = store
        .entries
        .keys()
        .filter(|k| filter.is_empty() || k.starts_with(filter))
        .cloned()
        .collect();
    Ok(keys)
}

pub fn storage_usage(
    paths: &PluginStoragePaths,
    source_id: &str,
    plugin_id: &str,
) -> CommandResult<StorageUsageDto> {
    let (data_dir, kv_path) = resolve_kv_paths(paths, source_id, plugin_id)?;
    let (store, _) = load_kv_store(&kv_path)?;
    let used_bytes = if data_dir.exists() {
        compute_dir_usage_bytes(&data_dir)
    } else {
        0
    };
    let kv_file_bytes = fs::metadata(&kv_path).map(|m| m.len()).unwrap_or(0);
    Ok(StorageUsageDto {
        used_bytes,
        kv_file_bytes,
        quota_bytes: DEFAULT_PLUGIN_DATA_QUOTA_BYTES,
        key_count: store.entries.len(),
        max_keys: MAX_STORAGE_KEYS,
    })
}
