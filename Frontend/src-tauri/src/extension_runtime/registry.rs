//! Dual-layer Plugin Registry:
//! 1. Persistent installation/lock/revocation state (`plugins-state.json` + `plugins-lock.json`),
//!    committed atomically with monotonic generation counters.
//! 2. Per-Bridge-Session memory state keyed by `(host, bridgeInstanceId)` so switching Allegro
//!    instances or restarting EDA automatically re-verifies SHA-256 and replays registration.

use std::{
    collections::{BTreeMap, HashMap},
    fs,
    path::{Path, PathBuf},
};

use plugin_core::{
    pack_plugin_dir, safe_unpack_bfpkg, scan_plugin_dir, validate_manifest, verify_dir_file_hashes,
    PluginManifest, PluginRuntime, RiskLevel, SafeUnpackLimits, ScanReport, TrustTier,
};
use serde::{Deserialize, Serialize};

use crate::error::{CommandError, CommandResult};

use super::{
    journal::{atomic_write_bytes, now_epoch_ms},
    paths::{compute_dir_usage_bytes, is_reparse_point, PluginStoragePaths, DEFAULT_PLUGIN_DATA_QUOTA_BYTES},
};

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum PluginInstallStatus {
    Installed,
    PendingConsent,
    Enabled,
    Suspended,
    Disabled,
    Revoked,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct InstalledPluginRecord {
    pub source_id: String,
    pub publisher_id: String,
    pub plugin_id: String,
    pub version: String,
    pub package_digest: String,
    pub manifest: PluginManifest,
    pub trust_tier: TrustTier,
    pub risk_level: RiskLevel,
    pub is_opaque: bool,
    pub status: PluginInstallStatus,
    pub mcp_enabled: bool,
    pub consent_granted_at_ms: Option<u64>,
    pub file_hashes: BTreeMap<String, String>,
    pub install_dir: String,
    pub installed_at_ms: u64,
    #[serde(default)]
    pub revocation_reason: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub dev_source_dir: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RevocationEntry {
    pub plugin_id: String,
    #[serde(default)]
    pub package_digest: Option<String>,
    #[serde(default)]
    pub version: Option<String>,
    pub reason: String,
    pub serial: u64,
    pub issued_at_ms: u64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LocalPluginInspection {
    pub manifest: PluginManifest,
    pub package_sha256: String,
    pub entry_count: usize,
    pub total_bytes: u64,
    pub scan: ScanReport,
    pub requires_consent: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
#[serde(tag = "state", rename_all_fields = "camelCase")]
pub enum SessionPluginState {
    Unloaded,
    Loaded {
        loaded_digest: String,
        registered_functions: Vec<String>,
        loaded_at_ms: u64,
    },
    Inflight {
        request_id: String,
        operation_id: String,
        started_at_ms: u64,
    },
    BlockedUnknown {
        request_id: String,
        operation_id: String,
    },
    PendingRestart {
        reason: String,
    },
}

#[derive(Debug, Clone, PartialEq, Eq, Hash)]
pub struct SessionKey {
    pub host: String,
    pub bridge_instance_id: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
struct PersistedStateFile {
    schema_version: u32,
    generation: u64,
    plugins: Vec<InstalledPluginRecord>,
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
struct PersistedLockFile {
    schema_version: u32,
    generation: u64,
    entries: Vec<LockFileEntry>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct LockFileEntry {
    source_id: String,
    publisher_id: String,
    plugin_id: String,
    version: String,
    package_digest: String,
    file_hashes: BTreeMap<String, String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
struct PersistedRevocationsFile {
    schema_version: u32,
    highest_serial: u64,
    entries: Vec<RevocationEntry>,
}

#[derive(Debug, Default)]
pub struct PluginRegistry {
    generation: u64,
    plugins: Vec<InstalledPluginRecord>,
    revocations: PersistedRevocationsFile,
    /// Per-Bridge-Session memory state: `(host, bridgeInstanceId) -> (pluginId -> state)`.
    sessions: HashMap<SessionKey, HashMap<String, SessionPluginState>>,
}

impl PluginRegistry {
    pub fn load_from_paths(paths: &PluginStoragePaths) -> Self {
        let mut reg = Self::default();
        if let Ok(bytes) = fs::read(&paths.state_file) {
            if let Ok(state) = serde_json::from_slice::<PersistedStateFile>(&bytes) {
                reg.generation = state.generation;
                reg.plugins = state.plugins;
            }
        }
        if let Ok(bytes) = fs::read(&paths.revocations_file) {
            if let Ok(rev) = serde_json::from_slice::<PersistedRevocationsFile>(&bytes) {
                reg.revocations = rev;
            }
        }
        // Re-apply active revocations on startup so revoked packages can never slip through.
        let active_revs = reg.revocations.entries.clone();
        for rec in &mut reg.plugins {
            if let Some(reason) = find_revocation_reason(&active_revs, rec) {
                rec.status = PluginInstallStatus::Revoked;
                rec.revocation_reason = Some(reason);
            }
        }
        reg
    }

    pub fn list_plugins(&self) -> Vec<InstalledPluginRecord> {
        self.plugins.clone()
    }

    pub fn get_plugin(&self, plugin_id: &str) -> Option<&InstalledPluginRecord> {
        self.plugins.iter().find(|p| p.plugin_id == plugin_id)
    }

    pub fn revocation_count(&self) -> usize {
        self.revocations.entries.len()
    }

    pub fn highest_revocation_serial(&self) -> u64 {
        self.revocations.highest_serial
    }

    #[allow(dead_code)]
    pub fn session_state(&self, host: &str, bridge_instance_id: &str, plugin_id: &str) -> SessionPluginState {
        let key = SessionKey {
            host: host.to_string(),
            bridge_instance_id: bridge_instance_id.to_string(),
        };
        self.sessions
            .get(&key)
            .and_then(|m| m.get(plugin_id))
            .cloned()
            .unwrap_or(SessionPluginState::Unloaded)
    }

    pub fn set_session_state(
        &mut self,
        host: &str,
        bridge_instance_id: &str,
        plugin_id: &str,
        state: SessionPluginState,
    ) {
        let key = SessionKey {
            host: host.to_string(),
            bridge_instance_id: bridge_instance_id.to_string(),
        };
        self.sessions
            .entry(key)
            .or_default()
            .insert(plugin_id.to_string(), state);
    }

    pub fn snapshot_session_states(&self) -> Vec<serde_json::Value> {
        self.sessions
            .iter()
            .map(|(k, map)| {
                serde_json::json!({
                    "host": k.host,
                    "bridgeInstanceId": k.bridge_instance_id,
                    "plugins": map,
                })
            })
            .collect()
    }

    /// Returns `(request_id, operation_id)` pairs for all currently inflight invocations of `plugin_id`.
    pub fn inflight_requests_for_plugin(&self, plugin_id: &str) -> Vec<(String, String)> {
        let mut out = Vec::new();
        for map in self.sessions.values() {
            if let Some(SessionPluginState::Inflight {
                request_id,
                operation_id,
                ..
            }) = map.get(plugin_id)
            {
                out.push((request_id.clone(), operation_id.clone()));
            }
        }
        out
    }

    fn commit(&mut self, paths: &PluginStoragePaths) -> CommandResult<()> {
        self.generation = self.generation.saturating_add(1);
        let state_payload = PersistedStateFile {
            schema_version: 1,
            generation: self.generation,
            plugins: self.plugins.clone(),
        };
        let lock_payload = PersistedLockFile {
            schema_version: 1,
            generation: self.generation,
            entries: self
                .plugins
                .iter()
                .map(|p| LockFileEntry {
                    source_id: p.source_id.clone(),
                    publisher_id: p.publisher_id.clone(),
                    plugin_id: p.plugin_id.clone(),
                    version: p.version.clone(),
                    package_digest: p.package_digest.clone(),
                    file_hashes: p.file_hashes.clone(),
                })
                .collect(),
        };

        let lock_bytes = serde_json::to_vec_pretty(&lock_payload).map_err(|err| {
            CommandError::new(
                "PLUGIN_LOCK_SERIALIZE_FAILED",
                "Failed to serialize plugins-lock.json.",
                err.to_string(),
            )
        })?;
        let state_bytes = serde_json::to_vec_pretty(&state_payload).map_err(|err| {
            CommandError::new(
                "PLUGIN_STATE_SERIALIZE_FAILED",
                "Failed to serialize plugins-state.json.",
                err.to_string(),
            )
        })?;
        // Write lockfile first, then state file so both carry the same committed generation.
        atomic_write_bytes(&paths.lock_file, &lock_bytes)?;
        atomic_write_bytes(&paths.state_file, &state_bytes)?;
        Ok(())
    }

    /// Dry-run inspection of a `.bfpkg` archive in a temporary staging directory.
    pub fn inspect_local_bfpkg(
        &self,
        bfpkg_path: &Path,
    ) -> CommandResult<LocalPluginInspection> {
        let staging = std::env::temp_dir().join(format!(
            "bf_inspect_{}",
            uuid::Uuid::new_v4().simple()
        ));
        let res = (|| -> CommandResult<LocalPluginInspection> {
            let unpacked = safe_unpack_bfpkg(bfpkg_path, &staging, &SafeUnpackLimits::default())
                .map_err(map_core_err)?;
            let manifest = read_manifest_from_dir(&staging)?;
            let scan = scan_plugin_dir(&staging).map_err(map_core_err)?;
            let requires_consent = !is_pure_zero_code_asset(&manifest, &scan);

            Ok(LocalPluginInspection {
                manifest,
                package_sha256: unpacked.package_sha256,
                entry_count: unpacked.entry_count,
                total_bytes: unpacked.total_bytes,
                scan,
                requires_consent,
            })
        })();
        let _ = fs::remove_dir_all(&staging);
        res
    }

    /// Installs a `.bfpkg` into an immutable versioned directory with static scan,
    /// revocation, and cross-source isolation enforcement.
    pub fn install_bfpkg(
        &mut self,
        paths: &PluginStoragePaths,
        bfpkg_path: &Path,
        source_id: &str,
        publisher_id: &str,
        trust_tier: TrustTier,
    ) -> CommandResult<InstalledPluginRecord> {
        paths.ensure_all_dirs()?;

        let staging = paths
            .root_dir
            .join(format!(".staging_{}", uuid::Uuid::new_v4().simple()));
        let unpack_res =
            (|| -> CommandResult<(plugin_core::UnpackSummary, PluginManifest, ScanReport)> {
                let unpacked =
                    safe_unpack_bfpkg(bfpkg_path, &staging, &SafeUnpackLimits::default())
                        .map_err(map_core_err)?;
                let manifest = read_manifest_from_dir(&staging)?;
                let mut diags = validate_manifest(&manifest);
                let scan = scan_plugin_dir(&staging).map_err(map_core_err)?;
                diags.extend(scan.diagnostics.clone());

                let errors: Vec<String> = diags
                    .iter()
                    .filter(|d| d.severity == plugin_core::DiagnosticSeverity::Error)
                    .map(|d| format!("[{}] {}", d.code, d.message))
                    .collect();
                if !errors.is_empty() {
                    return Err(CommandError::new(
                        "PLUGIN_VALIDATION_FAILED",
                        "Plugin package failed static validation and cannot be installed.",
                        errors.join("; "),
                    ));
                }
                Ok((unpacked, manifest, scan))
            })();

        let (unpacked, manifest, scan) = match unpack_res {
            Ok(v) => v,
            Err(err) => {
                let _ = fs::remove_dir_all(&staging);
                return Err(err);
            }
        };

        // Cross-source isolation: disallow overwriting an existing plugin from a different source.
        if let Some(existing) = self.plugins.iter().find(|p| p.plugin_id == manifest.id) {
            if existing.source_id != source_id {
                let _ = fs::remove_dir_all(&staging);
                return Err(CommandError::new(
                    "PLUGIN_SOURCE_CONFLICT",
                    "A plugin with this ID is already installed from a different source.",
                    format!(
                        "id={} existingSource={} newSource={}",
                        manifest.id, existing.source_id, source_id
                    ),
                ));
            }
            if existing.version == manifest.version
                && existing.package_digest != unpacked.package_sha256
            {
                let _ = fs::remove_dir_all(&staging);
                return Err(CommandError::new(
                    "PLUGIN_DIGEST_MISMATCH_SAME_VERSION",
                    "Refused to replace an installed plugin version with a different package digest.",
                    format!("id={} version={}", existing.plugin_id, existing.version),
                ));
            }
        }

        let target_dir = paths.immutable_plugin_version_dir(
            source_id,
            &manifest.id,
            &manifest.version,
            &unpacked.package_sha256,
        )?;
        if let Some(parent) = target_dir.parent() {
            fs::create_dir_all(parent).map_err(|err| {
                let _ = fs::remove_dir_all(&staging);
                CommandError::new(
                    "PLUGIN_INSTALL_DIR_FAILED",
                    "Failed to create versioned plugin directory.",
                    err.to_string(),
                )
            })?;
        }
        if target_dir.exists() {
            let _ = fs::remove_dir_all(&target_dir);
        }
        fs::rename(&staging, &target_dir).map_err(|err| {
            let _ = fs::remove_dir_all(&staging);
            CommandError::new(
                "PLUGIN_INSTALL_COMMIT_FAILED",
                "Failed to atomically move staged plugin into versioned directory.",
                err.to_string(),
            )
        })?;

        let now = now_epoch_ms();
        let initial_status = if is_pure_zero_code_asset(&manifest, &scan) {
            PluginInstallStatus::Enabled
        } else {
            PluginInstallStatus::PendingConsent
        };

        // Community & Local plugins default MCP exposure to FALSE (opt-in only).
        let mcp_default = matches!(trust_tier, TrustTier::Official | TrustTier::Verified)
            && manifest
                .contributes
                .commands
                .iter()
                .any(|c| c.mcp.as_ref().map(|m| m.expose).unwrap_or(false));

        let mut record = InstalledPluginRecord {
            source_id: source_id.to_string(),
            publisher_id: publisher_id.to_string(),
            plugin_id: manifest.id.clone(),
            version: manifest.version.clone(),
            package_digest: unpacked.package_sha256,
            manifest,
            trust_tier,
            risk_level: scan.risk_level,
            is_opaque: scan.is_opaque,
            status: initial_status,
            mcp_enabled: mcp_default,
            consent_granted_at_ms: if initial_status == PluginInstallStatus::Enabled {
                Some(now)
            } else {
                None
            },
            file_hashes: unpacked.file_hashes,
            install_dir: target_dir.to_string_lossy().to_string(),
            installed_at_ms: now,
            revocation_reason: None,
            dev_source_dir: None,
        };

        if let Some(reason) = find_revocation_reason(&self.revocations.entries, &record) {
            record.status = PluginInstallStatus::Revoked;
            record.revocation_reason = Some(reason);
        }

        if let Some(pos) = self
            .plugins
            .iter()
            .position(|p| p.plugin_id == record.plugin_id)
        {
            self.plugins[pos] = record.clone();
        } else {
            self.plugins.push(record.clone());
        }

        self.commit(paths)?;
        Ok(record)
    }

    /// Mounts a local plugin source directory for rapid developer iteration (`source_id = "local-dev"`,
    /// `TrustTier::Local`). Runs the EXACT same deterministic pack + manifest validation + static
    /// security scan as `.bfpkg` installation so security gates are never bypassed.
    pub fn install_dev_dir(
        &mut self,
        paths: &PluginStoragePaths,
        source_dir: &Path,
    ) -> CommandResult<InstalledPluginRecord> {
        let canon_src = canonicalize_dev_source_dir(source_dir)?;
        let (record, _escalated) = self.stage_and_commit_dev_dir(paths, &canon_src, None)?;
        Ok(record)
    }

    /// Re-packs, re-scans, and hot-reloads an existing local dev plugin from its linked `dev_source_dir`.
    /// Preserves `Enabled` status and prior consent ONLY when neither `risk_level` nor granted
    /// permissions/scopes/domains escalated; otherwise transitions back to `PendingConsent`.
    pub fn reload_dev_dir(
        &mut self,
        paths: &PluginStoragePaths,
        plugin_id: &str,
    ) -> CommandResult<(InstalledPluginRecord, bool)> {
        let existing = self
            .plugins
            .iter()
            .find(|p| p.plugin_id == plugin_id)
            .cloned()
            .ok_or_else(|| {
                CommandError::new(
                    "PLUGIN_NOT_FOUND",
                    "Plugin is not installed.",
                    plugin_id.to_string(),
                )
            })?;
        let raw_src = existing
            .dev_source_dir
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .ok_or_else(|| {
                CommandError::new(
                    "PLUGIN_NOT_DEV_LINKED",
                    "Plugin was not mounted from a local development directory.",
                    plugin_id.to_string(),
                )
            })?;
        let canon_src = canonicalize_dev_source_dir(Path::new(raw_src))?;
        self.stage_and_commit_dev_dir(paths, &canon_src, Some(&existing))
    }

    fn stage_and_commit_dev_dir(
        &mut self,
        paths: &PluginStoragePaths,
        canon_src: &Path,
        previous: Option<&InstalledPluginRecord>,
    ) -> CommandResult<(InstalledPluginRecord, bool)> {
        paths.ensure_all_dirs()?;
        let tmp_bfpkg = paths.root_dir.join(format!(
            ".dev_pack_{}.bfpkg",
            uuid::Uuid::new_v4().simple()
        ));
        let staging = paths
            .root_dir
            .join(format!(".dev_staging_{}", uuid::Uuid::new_v4().simple()));

        let res = (|| -> CommandResult<(plugin_core::UnpackSummary, PluginManifest, ScanReport)> {
            pack_plugin_dir(canon_src, &tmp_bfpkg).map_err(map_core_err)?;
            let unpacked =
                safe_unpack_bfpkg(&tmp_bfpkg, &staging, &SafeUnpackLimits::default())
                    .map_err(map_core_err)?;
            let manifest = read_manifest_from_dir(&staging)?;
            let mut diags = validate_manifest(&manifest);
            let scan = scan_plugin_dir(&staging).map_err(map_core_err)?;
            diags.extend(scan.diagnostics.clone());

            let errors: Vec<String> = diags
                .iter()
                .filter(|d| d.severity == plugin_core::DiagnosticSeverity::Error)
                .map(|d| format!("[{}] {}", d.code, d.message))
                .collect();
            if !errors.is_empty() {
                return Err(CommandError::new(
                    "PLUGIN_VALIDATION_FAILED",
                    "Local development plugin failed static validation.",
                    errors.join("; "),
                ));
            }
            Ok((unpacked, manifest, scan))
        })();

        let _ = fs::remove_file(&tmp_bfpkg);
        let (unpacked, manifest, scan) = match res {
            Ok(v) => v,
            Err(err) => {
                let _ = fs::remove_dir_all(&staging);
                return Err(err);
            }
        };

        const DEV_SOURCE_ID: &str = "local-dev";
        if let Some(prev) = previous {
            if prev.plugin_id != manifest.id {
                let _ = fs::remove_dir_all(&staging);
                return Err(CommandError::new(
                    "PLUGIN_DEV_ID_CHANGED",
                    "Plugin ID in boomflow-plugin.json changed; re-mount as a new dev plugin instead.",
                    format!("expected={} got={}", prev.plugin_id, manifest.id),
                ));
            }
        } else if let Some(existing) = self.plugins.iter().find(|p| p.plugin_id == manifest.id) {
            if existing.source_id != DEV_SOURCE_ID {
                let _ = fs::remove_dir_all(&staging);
                return Err(CommandError::new(
                    "PLUGIN_SOURCE_CONFLICT",
                    "A plugin with this ID is already installed from another source; uninstall it before mounting a local dev directory.",
                    format!("id={} existingSource={}", manifest.id, existing.source_id),
                ));
            }
        }

        let target_dir = paths.immutable_plugin_version_dir(
            DEV_SOURCE_ID,
            &manifest.id,
            &manifest.version,
            &unpacked.package_sha256,
        )?;
        if let Some(parent) = target_dir.parent() {
            fs::create_dir_all(parent).map_err(|err| {
                let _ = fs::remove_dir_all(&staging);
                CommandError::new(
                    "PLUGIN_INSTALL_DIR_FAILED",
                    "Failed to create dev plugin install directory.",
                    err.to_string(),
                )
            })?;
        }
        if target_dir.exists() {
            let _ = fs::remove_dir_all(&target_dir);
        }
        fs::rename(&staging, &target_dir).map_err(|err| {
            let _ = fs::remove_dir_all(&staging);
            CommandError::new(
                "PLUGIN_INSTALL_COMMIT_FAILED",
                "Failed to commit staged dev plugin directory.",
                err.to_string(),
            )
        })?;

        let now = now_epoch_ms();
        let existing_prev = previous.or_else(|| self.plugins.iter().find(|p| p.plugin_id == manifest.id));
        let escalated = existing_prev
            .map(|prev| dev_reload_escalated(prev, &manifest, scan.risk_level, scan.is_opaque))
            .unwrap_or(false);

        let (status, consent_granted_at_ms, mcp_enabled) = match existing_prev {
            Some(prev) if prev.status == PluginInstallStatus::Enabled && !escalated => (
                PluginInstallStatus::Enabled,
                prev.consent_granted_at_ms.or(Some(now)),
                prev.mcp_enabled,
            ),
            _ if is_pure_zero_code_asset(&manifest, &scan) => {
                (PluginInstallStatus::Enabled, Some(now), false)
            }
            _ => (PluginInstallStatus::PendingConsent, None, false),
        };

        let clean_src = canon_src
            .to_string_lossy()
            .strip_prefix(r"\\?\")
            .map(String::from)
            .unwrap_or_else(|| canon_src.to_string_lossy().to_string());

        let old_install_dir = existing_prev.map(|p| PathBuf::from(&p.install_dir));
        let mut record = InstalledPluginRecord {
            source_id: DEV_SOURCE_ID.to_string(),
            publisher_id: "local-dev".to_string(),
            plugin_id: manifest.id.clone(),
            version: manifest.version.clone(),
            package_digest: unpacked.package_sha256,
            manifest,
            trust_tier: TrustTier::Local,
            risk_level: scan.risk_level,
            is_opaque: scan.is_opaque,
            status,
            mcp_enabled,
            consent_granted_at_ms,
            file_hashes: unpacked.file_hashes,
            install_dir: target_dir.to_string_lossy().to_string(),
            installed_at_ms: now,
            revocation_reason: None,
            dev_source_dir: Some(clean_src),
        };

        if let Some(reason) = find_revocation_reason(&self.revocations.entries, &record) {
            record.status = PluginInstallStatus::Revoked;
            record.revocation_reason = Some(reason);
        }

        if let Some(pos) = self
            .plugins
            .iter()
            .position(|p| p.plugin_id == record.plugin_id)
        {
            self.plugins[pos] = record.clone();
        } else {
            self.plugins.push(record.clone());
        }

        self.commit(paths)?;

        // Clean up superseded versioned directory from the previous dev reload.
        if let Some(prev_dir) = old_install_dir {
            if prev_dir != target_dir && prev_dir.starts_with(&paths.plugins_dir) {
                let _ = fs::remove_dir_all(prev_dir);
            }
        }

        Ok((record, escalated))
    }

    pub fn enable_plugin(
        &mut self,
        paths: &PluginStoragePaths,
        plugin_id: &str,
        consent_confirmed: bool,
    ) -> CommandResult<InstalledPluginRecord> {
        let Some(idx) = self.plugins.iter().position(|p| p.plugin_id == plugin_id) else {
            return Err(CommandError::new(
                "PLUGIN_NOT_FOUND",
                "Plugin is not installed.",
                plugin_id.to_string(),
            ));
        };
        let rec = &self.plugins[idx];
        if rec.status == PluginInstallStatus::Revoked {
            return Err(CommandError::new(
                "PLUGIN_REVOKED",
                "Cannot enable a revoked plugin.",
                rec.revocation_reason.clone().unwrap_or_default(),
            ));
        }
        if rec.status == PluginInstallStatus::PendingConsent && !consent_confirmed {
            return Err(CommandError::new(
                "PLUGIN_CONSENT_REQUIRED",
                "Explicit user permission consent is required before enabling this plugin.",
                plugin_id.to_string(),
            ));
        }

        // Verify on-disk integrity before enabling.
        verify_plugin_integrity_before_load(rec)?;

        let now = now_epoch_ms();
        let rec_mut = &mut self.plugins[idx];
        rec_mut.status = PluginInstallStatus::Enabled;
        if consent_confirmed || rec_mut.consent_granted_at_ms.is_none() {
            rec_mut.consent_granted_at_ms = Some(now);
        }
        let cloned = rec_mut.clone();
        self.commit(paths)?;
        Ok(cloned)
    }

    pub fn disable_plugin(
        &mut self,
        paths: &PluginStoragePaths,
        plugin_id: &str,
    ) -> CommandResult<(InstalledPluginRecord, bool)> {
        let Some(idx) = self.plugins.iter().position(|p| p.plugin_id == plugin_id) else {
            return Err(CommandError::new(
                "PLUGIN_NOT_FOUND",
                "Plugin is not installed.",
                plugin_id.to_string(),
            ));
        };
        if self.plugins[idx].status != PluginInstallStatus::Revoked {
            self.plugins[idx].status = PluginInstallStatus::Disabled;
        }
        let cloned = self.plugins[idx].clone();
        self.commit(paths)?;

        // Any EDA session that already loaded native SKILL/Tcl requires EDA restart to release symbols.
        let mut needs_eda_restart = false;
        let has_native = cloned.manifest.contributes.commands.iter().any(|c| {
            matches!(
                c.runtime,
                PluginRuntime::Skill | PluginRuntime::Tcl | PluginRuntime::Process
            )
        });
        for session_map in self.sessions.values_mut() {
            if let Some(state) = session_map.get_mut(plugin_id) {
                if has_native
                    && matches!(
                        state,
                        SessionPluginState::Loaded { .. } | SessionPluginState::Inflight { .. }
                    )
                {
                    *state = SessionPluginState::PendingRestart {
                        reason: "Plugin disabled; restart Allegro/Capture to release native symbols."
                            .to_string(),
                    };
                    needs_eda_restart = true;
                } else {
                    *state = SessionPluginState::Unloaded;
                }
            }
        }
        Ok((cloned, needs_eda_restart))
    }

    pub fn set_mcp_exposure(
        &mut self,
        paths: &PluginStoragePaths,
        plugin_id: &str,
        enabled: bool,
    ) -> CommandResult<InstalledPluginRecord> {
        let Some(idx) = self.plugins.iter().position(|p| p.plugin_id == plugin_id) else {
            return Err(CommandError::new(
                "PLUGIN_NOT_FOUND",
                "Plugin is not installed.",
                plugin_id.to_string(),
            ));
        };
        self.plugins[idx].mcp_enabled = enabled;
        let cloned = self.plugins[idx].clone();
        self.commit(paths)?;
        Ok(cloned)
    }

    pub fn uninstall_plugin(
        &mut self,
        paths: &PluginStoragePaths,
        plugin_id: &str,
        delete_data: bool,
    ) -> CommandResult<()> {
        let Some(pos) = self.plugins.iter().position(|p| p.plugin_id == plugin_id) else {
            return Err(CommandError::new(
                "PLUGIN_NOT_FOUND",
                "Plugin is not installed.",
                plugin_id.to_string(),
            ));
        };
        let removed = self.plugins.remove(pos);
        self.commit(paths)?;

        // Never recursively follow symlinks / junctions during cleanup.
        let code_dir = PathBuf::from(&removed.install_dir);
        if code_dir.exists() && !is_reparse_point(&code_dir) {
            let _ = fs::remove_dir_all(&code_dir);
        }
        if delete_data {
            if let Ok(data_dir) = paths.plugin_data_dir(&removed.source_id, &removed.plugin_id) {
                if data_dir.exists() && !is_reparse_point(&data_dir) {
                    let _ = fs::remove_dir_all(&data_dir);
                }
            }
        }
        for session_map in self.sessions.values_mut() {
            session_map.remove(plugin_id);
        }
        Ok(())
    }

    /// Applies signed/verified revocation entries; revocations ALWAYS override every other state
    /// and reject older serial numbers (anti-rollback).
    pub fn apply_revocations(
        &mut self,
        paths: &PluginStoragePaths,
        incoming_serial: u64,
        entries: Vec<RevocationEntry>,
    ) -> CommandResult<Vec<String>> {
        if incoming_serial < self.revocations.highest_serial {
            return Err(CommandError::new(
                "REVOCATION_ROLLBACK_REJECTED",
                "Rejected stale revocation list with older serial number.",
                format!(
                    "incoming={} current={}",
                    incoming_serial, self.revocations.highest_serial
                ),
            ));
        }
        self.revocations.highest_serial = incoming_serial;
        self.revocations.entries = entries;

        let rev_bytes = serde_json::to_vec_pretty(&self.revocations).map_err(|err| {
            CommandError::new(
                "REVOCATION_SERIALIZE_FAILED",
                "Failed to serialize revocations.json.",
                err.to_string(),
            )
        })?;
        atomic_write_bytes(&paths.revocations_file, &rev_bytes)?;

        let mut newly_revoked = Vec::new();
        for rec in &mut self.plugins {
            if let Some(reason) = find_revocation_reason(&self.revocations.entries, rec) {
                if rec.status != PluginInstallStatus::Revoked {
                    newly_revoked.push(rec.plugin_id.clone());
                }
                rec.status = PluginInstallStatus::Revoked;
                rec.mcp_enabled = false;
                rec.revocation_reason = Some(reason);
            }
        }
        if !newly_revoked.is_empty() {
            self.commit(paths)?;
        }
        Ok(newly_revoked)
    }

    #[allow(dead_code)]
    pub fn plugin_data_usage(&self, paths: &PluginStoragePaths, plugin_id: &str) -> (u64, u64) {
        let Some(rec) = self.get_plugin(plugin_id) else {
            return (0, DEFAULT_PLUGIN_DATA_QUOTA_BYTES);
        };
        let used = paths
            .plugin_data_dir(&rec.source_id, &rec.plugin_id)
            .map(|d| compute_dir_usage_bytes(&d))
            .unwrap_or(0);
        (used, DEFAULT_PLUGIN_DATA_QUOTA_BYTES)
    }
}

/// Re-verifies every file inside the installed immutable directory against the locked SHA-256
/// manifest immediately before activating or invoking code (defends against TOCTOU / DLP corruption).
pub fn verify_plugin_integrity_before_load(record: &InstalledPluginRecord) -> CommandResult<()> {
    let dir = Path::new(&record.install_dir);
    if !dir.is_dir() || is_reparse_point(dir) {
        return Err(CommandError::new(
            "PLUGIN_INSTALL_DIR_CORRUPT",
            "Plugin installation directory is missing or is an untrusted reparse point.",
            record.install_dir.clone(),
        ));
    }
    verify_dir_file_hashes(dir, &record.file_hashes).map_err(map_core_err)
}

fn find_revocation_reason(
    entries: &[RevocationEntry],
    rec: &InstalledPluginRecord,
) -> Option<String> {
    for rev in entries {
        if rev.plugin_id != rec.plugin_id {
            continue;
        }
        let digest_match = rev
            .package_digest
            .as_deref()
            .map(|d| d.eq_ignore_ascii_case(&rec.package_digest))
            .unwrap_or(true);
        let version_match = rev
            .version
            .as_deref()
            .map(|v| v == rec.version)
            .unwrap_or(true);
        if digest_match && version_match {
            return Some(rev.reason.clone());
        }
    }
    None
}

fn is_pure_zero_code_asset(manifest: &PluginManifest, scan: &ScanReport) -> bool {
    manifest.contributes.commands.is_empty()
        && manifest.contributes.hooks.is_empty()
        && manifest.contributes.surfaces.is_empty()
        && !manifest.contributes.assets.is_empty()
        && !scan.is_opaque
        && scan.risk_level == RiskLevel::Low
}

fn read_manifest_from_dir(dir: &Path) -> CommandResult<PluginManifest> {
    let manifest_path = dir.join(plugin_core::MANIFEST_FILENAME);
    let raw = fs::read(&manifest_path).map_err(|err| {
        CommandError::new(
            "PLUGIN_MANIFEST_MISSING",
            "Plugin archive is missing boomflow-plugin.json.",
            format!("{}: {}", manifest_path.display(), err),
        )
    })?;
    serde_json::from_slice(&raw).map_err(|err| {
        CommandError::new(
            "PLUGIN_MANIFEST_PARSE_FAILED",
            "Failed to parse boomflow-plugin.json.",
            err.to_string(),
        )
    })
}

fn map_core_err(err: plugin_core::PluginCoreError) -> CommandError {
    CommandError::new(err.code(), err.to_string(), "")
}

fn canonicalize_dev_source_dir(raw: &Path) -> CommandResult<PathBuf> {
    if !raw.is_dir() {
        return Err(CommandError::new(
            "PLUGIN_DEV_DIR_NOT_FOUND",
            "Local plugin development directory does not exist.",
            raw.to_string_lossy().to_string(),
        ));
    }
    if is_reparse_point(raw) {
        return Err(CommandError::new(
            "PLUGIN_DEV_DIR_REPARSE_BLOCKED",
            "Local plugin development directory must not be a symlink or junction.",
            raw.to_string_lossy().to_string(),
        ));
    }
    fs::canonicalize(raw).map_err(|err| {
        CommandError::new(
            "PLUGIN_DEV_DIR_INVALID",
            "Failed to resolve local plugin development directory.",
            err.to_string(),
        )
    })
}

/// Returns `true` if reloading a dev plugin increased its risk level, introduced opaque artifacts,
/// or added any new permission / filesystem scope / network domain not previously consented.
fn dev_reload_escalated(
    prev: &InstalledPluginRecord,
    next_manifest: &PluginManifest,
    next_risk: RiskLevel,
    next_opaque: bool,
) -> bool {
    if next_risk > prev.risk_level || (next_opaque && !prev.is_opaque) {
        return true;
    }
    let prev_granted = prev.manifest.permissions.granted_names();
    let next_granted = next_manifest.permissions.granted_names();
    if !next_granted.is_subset(&prev_granted) {
        return true;
    }
    for perm in &next_granted {
        if let Some(next_grant) = next_manifest.permissions.get(perm) {
            let prev_grant = prev.manifest.permissions.get(perm);
            if let Some(next_scopes) = next_grant.scopes() {
                let prev_scopes = prev_grant.and_then(|g| g.scopes()).unwrap_or(&[]);
                if next_scopes.iter().any(|s| !prev_scopes.contains(s)) {
                    return true;
                }
            }
            if let Some(next_domains) = next_grant.domains() {
                let prev_domains = prev_grant.and_then(|g| g.domains()).unwrap_or(&[]);
                if next_domains.iter().any(|d| !prev_domains.contains(d)) {
                    return true;
                }
            }
        }
    }
    false
}

#[cfg(test)]
mod tests {
    use super::*;
    use plugin_core::{pack_plugin_dir, scaffold_plugin, PluginTemplateKind};

    #[test]
    fn install_verify_enable_revoke_and_tamper_detection_roundtrip() {
        let root = std::env::temp_dir().join(format!(
            "bf_reg_test_{}",
            uuid::Uuid::new_v4().simple()
        ));
        let src_dir = root.join("src_plugin");
        let bfpkg = root.join("acme.demo.bfpkg");
        let runtime_root = root.join("runtime");

        scaffold_plugin(&src_dir, PluginTemplateKind::LogicQuickJs, "acme", "demo").unwrap();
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
        assert_eq!(rec.status, PluginInstallStatus::PendingConsent);
        assert!(!rec.mcp_enabled);

        // Must require explicit consent
        assert_eq!(
            reg.enable_plugin(&paths, "acme.demo", false)
                .unwrap_err()
                .code,
            "PLUGIN_CONSENT_REQUIRED"
        );
        let enabled = reg
            .enable_plugin(&paths, "acme.demo", true)
            .unwrap();
        assert_eq!(enabled.status, PluginInstallStatus::Enabled);

        // Tampering with an installed file must fail load-time hash check
        let installed_entry = PathBuf::from(&enabled.install_dir).join("logic/index.js");
        let orig = fs::read(&installed_entry).unwrap();
        fs::write(&installed_entry, b"tampered()").unwrap();
        assert!(verify_plugin_integrity_before_load(&enabled).is_err());
        fs::write(&installed_entry, orig).unwrap();
        assert!(verify_plugin_integrity_before_load(&enabled).is_ok());

        // Revocation overrides enabled state and rejects rollback serial
        let revoked = reg
            .apply_revocations(
                &paths,
                5,
                vec![RevocationEntry {
                    plugin_id: "acme.demo".to_string(),
                    package_digest: None,
                    version: None,
                    reason: "malicious test".to_string(),
                    serial: 5,
                    issued_at_ms: 1000,
                }],
            )
            .unwrap();
        assert_eq!(revoked, vec!["acme.demo"]);
        assert_eq!(
            reg.get_plugin("acme.demo").unwrap().status,
            PluginInstallStatus::Revoked
        );
        assert_eq!(
            reg.apply_revocations(&paths, 4, vec![]).unwrap_err().code,
            "REVOCATION_ROLLBACK_REJECTED"
        );

        let _ = fs::remove_dir_all(&root);
    }
}
