//! Persistent operation recovery journal, idempotency guard, and narrow-window crash attribution.
//!
//! Design v6 §4.4 & §7.3:
//! - Every write/tracked plugin operation records an `operationId` + `argsDigest` before dispatch.
//! - Reusing an `operationId` with different arguments returns `IDEMPOTENCY_CONFLICT`.
//! - Crash attribution only associates unexpected bridge disconnects with plugins whose command
//!   was `Inflight` or completed within the preceding 3,000 ms (`Suspected` -> `Repeatable`),
//!   avoiding blaming unrelated active plugins when Allegro crashes hours later.

use std::{
    collections::HashMap,
    fs,
    io::Write,
    path::{Path, PathBuf},
    time::{SystemTime, UNIX_EPOCH},
};

use serde::{Deserialize, Serialize};

use crate::error::{CommandError, CommandResult};

pub const CRASH_ATTRIBUTION_WINDOW_MS: u64 = 3_000;
const MAX_JOURNAL_ENTRIES: usize = 500;
const MAX_CRASH_RECORDS: usize = 200;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum OperationStatus {
    Queued,
    Dropped,
    Running,
    Committing,
    Committed,
    RolledBack,
    Failed,
    Partial,
    Unknown,
}

impl OperationStatus {
    pub fn is_terminal(&self) -> bool {
        matches!(
            self,
            Self::Dropped | Self::Committed | Self::RolledBack | Self::Failed | Self::Partial
        )
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum CrashEvidenceTier {
    Suspected,
    Repeatable,
    Confirmed,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RecoveryJournalEntry {
    pub operation_id: String,
    pub request_id: String,
    #[serde(default)]
    pub plan_id: Option<String>,
    pub source_id: String,
    pub plugin_id: String,
    pub plugin_version: String,
    pub plugin_digest: String,
    pub command_id: String,
    pub host: String,
    pub session_id: String,
    pub document_epoch: u64,
    pub args_digest: String,
    pub status: OperationStatus,
    pub created_at_ms: u64,
    pub updated_at_ms: u64,
    #[serde(default)]
    pub detail: String,
    #[serde(default)]
    pub backup_path: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CrashAttributionRecord {
    pub plugin_id: String,
    pub plugin_version: String,
    pub command_id: String,
    pub host: String,
    pub session_id: String,
    pub tier: CrashEvidenceTier,
    pub occurrence_count: u32,
    pub last_seen_ms: u64,
    pub reason: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
struct PersistedJournal {
    schema_version: u32,
    entries: Vec<RecoveryJournalEntry>,
    crash_records: Vec<CrashAttributionRecord>,
}

pub fn now_epoch_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0)
}

#[derive(Debug)]
pub struct RecoveryJournal {
    file_path: Option<PathBuf>,
    entries: Vec<RecoveryJournalEntry>,
    crash_records: Vec<CrashAttributionRecord>,
    /// Tracks the last completed command per `(host, session_id)` for 3s crash attribution.
    recent_completions: HashMap<String, RecentCompletion>,
}

#[derive(Debug, Clone)]
struct RecentCompletion {
    plugin_id: String,
    plugin_version: String,
    command_id: String,
    completed_at_ms: u64,
}

impl Default for RecoveryJournal {
    fn default() -> Self {
        Self {
            file_path: None,
            entries: Vec::new(),
            crash_records: Vec::new(),
            recent_completions: HashMap::new(),
        }
    }
}

impl RecoveryJournal {
    pub fn load_or_new(path: PathBuf) -> Self {
        let mut journal = Self {
            file_path: Some(path.clone()),
            ..Self::default()
        };
        if let Ok(bytes) = fs::read(&path) {
            if let Ok(persisted) = serde_json::from_slice::<PersistedJournal>(&bytes) {
                journal.entries = persisted.entries;
                journal.crash_records = persisted.crash_records;
            }
        }
        journal
    }

    fn persist(&self) -> CommandResult<()> {
        let Some(path) = self.file_path.as_ref() else {
            return Ok(());
        };
        if let Some(parent) = path.parent() {
            let _ = fs::create_dir_all(parent);
        }
        let payload = PersistedJournal {
            schema_version: 1,
            entries: self.entries.clone(),
            crash_records: self.crash_records.clone(),
        };
        let bytes = serde_json::to_vec_pretty(&payload).map_err(|err| {
            CommandError::new(
                "JOURNAL_SERIALIZE_FAILED",
                "Failed to serialize recovery journal.",
                err.to_string(),
            )
        })?;
        atomic_write_bytes(path, &bytes)
    }

    /// Registers a new operation before EDA dispatch, enforcing idempotency on `operation_id`.
    /// Returns `Ok(Some(existing))` if the exact same `(operation_id, args_digest, plugin_id, command_id)`
    /// was already recorded so the caller can return existing status instead of re-executing.
    pub fn begin_operation(
        &mut self,
        entry: RecoveryJournalEntry,
    ) -> CommandResult<Option<RecoveryJournalEntry>> {
        if let Some(existing) = self
            .entries
            .iter()
            .find(|e| e.operation_id == entry.operation_id)
        {
            if existing.args_digest != entry.args_digest
                || existing.plugin_id != entry.plugin_id
                || existing.command_id != entry.command_id
                || existing.plugin_digest != entry.plugin_digest
            {
                return Err(CommandError::new(
                    "IDEMPOTENCY_CONFLICT",
                    "Operation ID was already used with a different command or argument digest.",
                    format!(
                        "operationId={} existingPlugin={} existingCmd={}",
                        entry.operation_id, existing.plugin_id, existing.command_id
                    ),
                ));
            }
            return Ok(Some(existing.clone()));
        }

        self.entries.push(entry);
        if self.entries.len() > MAX_JOURNAL_ENTRIES {
            // Retain all non-terminal/unknown entries while pruning oldest terminal rows.
            let mut kept_non_terminal = Vec::new();
            let mut kept_terminal = Vec::new();
            for item in self.entries.drain(..) {
                if item.status.is_terminal() {
                    kept_terminal.push(item);
                } else {
                    kept_non_terminal.push(item);
                }
            }
            let keep_term = MAX_JOURNAL_ENTRIES.saturating_sub(kept_non_terminal.len());
            if kept_terminal.len() > keep_term {
                let start = kept_terminal.len() - keep_term;
                kept_terminal.drain(..start);
            }
            kept_terminal.extend(kept_non_terminal);
            self.entries = kept_terminal;
        }
        self.persist()?;
        Ok(None)
    }

    pub fn update_status(
        &mut self,
        operation_id: &str,
        status: OperationStatus,
        detail: impl Into<String>,
    ) -> CommandResult<Option<RecoveryJournalEntry>> {
        let now = now_epoch_ms();
        let detail_str = detail.into();
        let mut updated_clone = None;

        if let Some(entry) = self
            .entries
            .iter_mut()
            .find(|e| e.operation_id == operation_id)
        {
            entry.status = status;
            entry.updated_at_ms = now;
            if !detail_str.is_empty() {
                entry.detail = detail_str;
            }
            if status.is_terminal() {
                let key = format!("{}:{}", entry.host, entry.session_id);
                self.recent_completions.insert(
                    key,
                    RecentCompletion {
                        plugin_id: entry.plugin_id.clone(),
                        plugin_version: entry.plugin_version.clone(),
                        command_id: entry.command_id.clone(),
                        completed_at_ms: now,
                    },
                );
            }
            updated_clone = Some(entry.clone());
        }

        if updated_clone.is_some() {
            self.persist()?;
        }
        Ok(updated_clone)
    }

    pub fn get_operation(&self, operation_id: &str) -> Option<RecoveryJournalEntry> {
        self.entries
            .iter()
            .find(|e| e.operation_id == operation_id)
            .cloned()
    }

    pub fn unresolved_operations(&self) -> Vec<RecoveryJournalEntry> {
        self.entries
            .iter()
            .filter(|e| matches!(e.status, OperationStatus::Unknown | OperationStatus::Running | OperationStatus::Committing))
            .cloned()
            .collect()
    }

    #[allow(dead_code)]
    pub fn recent_entries(&self, limit: usize) -> Vec<RecoveryJournalEntry> {
        let len = self.entries.len();
        let start = len.saturating_sub(limit);
        self.entries[start..].to_vec()
    }

    pub fn crash_records(&self) -> Vec<CrashAttributionRecord> {
        self.crash_records.clone()
    }

    /// Evaluates an unexpected EDA bridge disconnect against strictly bounded attribution rules:
    /// ONLY plugins currently `Running`/`Committing` or finished within `CRASH_ATTRIBUTION_WINDOW_MS`
    /// (3,000 ms) are attributed.
    pub fn record_unexpected_disconnect(
        &mut self,
        host: &str,
        session_id: &str,
        now_ms: u64,
        reason: &str,
    ) -> Option<CrashAttributionRecord> {
        // 1. Check any currently inflight operation on this exact `(host, session_id)`.
        let inflight_match = self.entries.iter_mut().rev().find(|e| {
            e.host == host
                && e.session_id == session_id
                && matches!(e.status, OperationStatus::Running | OperationStatus::Committing)
        });

        let candidate = if let Some(entry) = inflight_match {
            entry.status = OperationStatus::Unknown;
            entry.updated_at_ms = now_ms;
            entry.detail = format!("Unexpected bridge disconnect while inflight: {reason}");
            Some((
                entry.plugin_id.clone(),
                entry.plugin_version.clone(),
                entry.command_id.clone(),
                format!("inflight_disconnect:{reason}"),
            ))
        } else {
            // 2. Otherwise check if a command finished within the preceding 3,000 ms window.
            let key = format!("{host}:{session_id}");
            self.recent_completions.get(&key).and_then(|recent| {
                let elapsed = now_ms.saturating_sub(recent.completed_at_ms);
                if elapsed <= CRASH_ATTRIBUTION_WINDOW_MS {
                    Some((
                        recent.plugin_id.clone(),
                        recent.plugin_version.clone(),
                        recent.command_id.clone(),
                        format!("post_exec_{elapsed}ms:{reason}"),
                    ))
                } else {
                    None
                }
            })
        };

        let (plugin_id, plugin_version, command_id, attr_reason) = candidate?;

        let record = if let Some(existing) = self.crash_records.iter_mut().find(|r| {
            r.plugin_id == plugin_id
                && r.plugin_version == plugin_version
                && r.command_id == command_id
                && r.host == host
        }) {
            existing.occurrence_count = existing.occurrence_count.saturating_add(1);
            existing.last_seen_ms = now_ms;
            existing.session_id = session_id.to_string();
            existing.reason = attr_reason;
            if existing.occurrence_count >= 2 && existing.tier == CrashEvidenceTier::Suspected {
                existing.tier = CrashEvidenceTier::Repeatable;
            }
            existing.clone()
        } else {
            let rec = CrashAttributionRecord {
                plugin_id,
                plugin_version,
                command_id,
                host: host.to_string(),
                session_id: session_id.to_string(),
                tier: CrashEvidenceTier::Suspected,
                occurrence_count: 1,
                last_seen_ms: now_ms,
                reason: attr_reason,
            };
            self.crash_records.push(rec.clone());
            if self.crash_records.len() > MAX_CRASH_RECORDS {
                self.crash_records.remove(0);
            }
            rec
        };

        let _ = self.persist();
        Some(record)
    }
}

pub fn atomic_write_bytes(path: &Path, bytes: &[u8]) -> CommandResult<()> {
    let tmp = path.with_extension(format!(
        "{}.tmp",
        path.extension()
            .and_then(|e| e.to_str())
            .unwrap_or("json")
    ));
    {
        let mut f = fs::File::create(&tmp).map_err(|err| {
            CommandError::new(
                "ATOMIC_WRITE_FAILED",
                "Failed to create temporary state file.",
                format!("{}: {}", tmp.display(), err),
            )
        })?;
        f.write_all(bytes).map_err(|err| {
            CommandError::new(
                "ATOMIC_WRITE_FAILED",
                "Failed to write temporary state file.",
                format!("{}: {}", tmp.display(), err),
            )
        })?;
        let _ = f.sync_all();
    }
    if path.exists() {
        let _ = fs::remove_file(path);
    }
    fs::rename(&tmp, path).map_err(|err| {
        let _ = fs::remove_file(&tmp);
        CommandError::new(
            "ATOMIC_RENAME_FAILED",
            "Failed to atomically commit state file.",
            format!("{}: {}", path.display(), err),
        )
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    fn sample_entry(op_id: &str, args_digest: &str, status: OperationStatus) -> RecoveryJournalEntry {
        RecoveryJournalEntry {
            operation_id: op_id.to_string(),
            request_id: format!("req-{op_id}"),
            plan_id: None,
            source_id: "local".to_string(),
            plugin_id: "acme.teardrop".to_string(),
            plugin_version: "1.0.0".to_string(),
            plugin_digest: "abc123".to_string(),
            command_id: "acme_teardrop_add".to_string(),
            host: "allegro".to_string(),
            session_id: "inst-1".to_string(),
            document_epoch: 1,
            args_digest: args_digest.to_string(),
            status,
            created_at_ms: 1000,
            updated_at_ms: 1000,
            detail: String::new(),
            backup_path: None,
        }
    }

    #[test]
    fn enforces_idempotency_conflict_and_replay_lookup() {
        let mut journal = RecoveryJournal::default();
        assert!(journal
            .begin_operation(sample_entry("op-1", "hash-a", OperationStatus::Running))
            .unwrap()
            .is_none());

        // Same op + same digest returns existing record
        let dup = journal
            .begin_operation(sample_entry("op-1", "hash-a", OperationStatus::Running))
            .unwrap();
        assert!(dup.is_some());

        // Same op + different digest returns IDEMPOTENCY_CONFLICT
        let err = journal
            .begin_operation(sample_entry("op-1", "hash-b", OperationStatus::Running))
            .unwrap_err();
        assert_eq!(err.code, "IDEMPOTENCY_CONFLICT");
    }

    #[test]
    fn crash_attribution_only_blames_inflight_or_3s_window() {
        let mut journal = RecoveryJournal::default();
        journal
            .begin_operation(sample_entry("op-1", "h1", OperationStatus::Running))
            .unwrap();

        // Disconnect while inflight -> Suspected (count 1)
        let rec1 = journal
            .record_unexpected_disconnect("allegro", "inst-1", 5_000, "eof")
            .unwrap();
        assert_eq!(rec1.tier, CrashEvidenceTier::Suspected);
        assert_eq!(rec1.occurrence_count, 1);

        // Complete op-2 at t = now
        journal
            .begin_operation(sample_entry("op-2", "h2", OperationStatus::Running))
            .unwrap();
        journal
            .update_status("op-2", OperationStatus::Committed, "ok")
            .unwrap();
        let completed_at = journal.get_operation("op-2").unwrap().updated_at_ms;

        // Disconnect 10 seconds later -> MUST NOT blame plugin
        assert!(journal
            .record_unexpected_disconnect("allegro", "inst-1", completed_at + 10_000, "late_crash")
            .is_none());

        // Disconnect 1.5 seconds later -> escalates to Repeatable (count 2)
        let rec2 = journal
            .record_unexpected_disconnect("allegro", "inst-1", completed_at + 1_500, "crash_after")
            .unwrap();
        assert_eq!(rec2.tier, CrashEvidenceTier::Repeatable);
        assert_eq!(rec2.occurrence_count, 2);
    }
}
