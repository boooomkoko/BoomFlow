//! Managed MutationEngine & Frozen Plan Store (`mutation_engine`) — §5.2 `Plan -> Preview -> Apply`.
//!
//! Security & correctness invariants:
//! - Managed plugins run inside QuickJS-ng over an immutable IR snapshot and may ONLY propose
//!   validated `MutationOp` batches.
//! - Every emitted op is validated by `plugin_core::validate_mutation_batch` AND checked against
//!   the plugin manifest's granted permissions (rejecting unauthorized writes with `PLUGIN_PERMISSION_DENIED`).
//! - Preview rows are generated exclusively by the trusted Rust host from typed `MutationOp` structs
//!   (never trusting plugin prose).
//! - Frozen plans carry a canonical `mutationDigest`, 5-minute TTL, policy revision, plugin version
//!   and digest, and atomic single-use claim semantics (`PLAN_ALREADY_CONSUMED` / idempotent replay).
//! - Declarative Form specs (`forms/*.form.json`) are loaded safely from the immutable `install_dir`
//!   (rejecting path traversal, reparse points, and tampered hashes) and validated via
//!   `plugin_core::validate_form_spec`.

use std::{
    collections::{HashMap, HashSet},
    fs,
    path::Path,
};

use plugin_core::{
    canonical_mutation_batch_digest, check_capabilities, validate_form_spec,
    validate_mutation_batch, validate_relative_path, BackupMode, DeclarativeFormSpec,
    DiagnosticSeverity, ExecutionMode, FormControlType, FormOptionSpec, FormPredicate,
    LocalizedText, MutationOp, PluginHost, ResultViewType, SurfaceRenderer,
};
use serde::{Deserialize, Serialize};
use serde_json::{json, Map, Value};
use sha2::{Digest, Sha256};

use crate::error::{CommandError, CommandResult};

use super::{
    ir_service::{
        collect_board_ir, collect_schematic_ir, collect_standalone_ir, invoke_host_dropbox_command,
        parse_bridge_result_envelope, resolve_target_v2_session, CollectedIrSnapshot,
    },
    journal::{now_epoch_ms, OperationStatus, RecoveryJournalEntry},
    paths::is_reparse_point,
    registry::{verify_plugin_integrity_before_load, InstalledPluginRecord, PluginInstallStatus},
    sandbox::{SandboxExecRequest, SandboxResourceBudget},
    ExtensionRuntimeState,
};

pub const PLAN_TTL_MS: u64 = 5 * 60 * 1000; // 5 minutes
pub const MAX_FROZEN_PLANS: usize = 64;
const MAX_FORM_SPEC_BYTES: usize = 512 * 1024; // 512 KiB
const PLAN_EXPIRED_RETENTION_MS: u64 = 10 * 60 * 1000; // Retain expired tombstones briefly for PLAN_EXPIRED errors

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PlanCommandRequest {
    pub plugin_id: String,
    pub command_id: String,
    #[serde(default)]
    pub args: Value,
    #[serde(default)]
    pub ir_override: Option<Value>,
    #[serde(default)]
    pub target_pipe_name: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PluginPlanPreviewRowDto {
    pub op: String,
    pub target: String,
    pub summary: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub before: Option<Value>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub after: Option<Value>,
    pub is_write: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PluginPlanDto {
    pub plan_id: String,
    pub session_id: String,
    pub design_identity: String,
    pub document_epoch: u64,
    pub design_revision: u64,
    pub revision_source: String,
    pub snapshot_id: String,
    pub plugin_id: String,
    pub plugin_version: String,
    pub plugin_digest: String,
    pub command_id: String,
    pub host: String,
    pub principal: String,
    pub read_set_digest: String,
    pub mutation_digest: String,
    pub expires_at_ms: u64,
    pub recovery_level: String,
    pub has_writes: bool,
    pub operations: Vec<MutationOp>,
    pub preview_rows: Vec<PluginPlanPreviewRowDto>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub report: Option<Value>,
    pub logs: Vec<String>,
    pub warnings: Vec<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PluginOperationReceiptDto {
    pub index: usize,
    pub op: String,
    pub target: String,
    pub status: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub message: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PluginApplyResultDto {
    pub operation_id: String,
    pub plan_id: String,
    pub status: String,
    pub applied_count: usize,
    pub failed_count: usize,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub backup_path: Option<String>,
    pub session_blocked: bool,
    pub receipts: Vec<PluginOperationReceiptDto>,
    pub detail: String,
}

/// Frontend-aligned Declarative Form v1 DTO matching `extension-runtime-api.ts` 1-to-1,
/// built strictly after validating through `plugin_core::validate_form_spec`.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DeclarativeFormSpecDto {
    pub schema_version: u32,
    pub title: LocalizedText,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub description: Option<LocalizedText>,
    pub command_id: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub submit_label: Option<LocalizedText>,
    pub fields: Vec<FormFieldSpecDto>,
    pub result_views: Vec<ResultViewSpecDto>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FormFieldSpecDto {
    pub key: String,
    #[serde(rename = "type")]
    pub control_type: FormControlType,
    pub label: LocalizedText,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub description: Option<LocalizedText>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub placeholder: Option<LocalizedText>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub default_value: Option<Value>,
    #[serde(default)]
    pub required: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub min: Option<f64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub max: Option<f64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub step: Option<f64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub unit: Option<String>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub units: Vec<String>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub options: Vec<FormOptionSpec>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub pick_mode: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub visible_when: Option<FormPredicateDto>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub disabled_when: Option<FormPredicateDto>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(tag = "op", rename_all = "lowercase")]
pub enum FormPredicateDto {
    Eq { field: String, value: Value },
    Neq { field: String, value: Value },
    In { field: String, value: Vec<Value> },
    Gt { field: String, value: f64 },
    Gte { field: String, value: f64 },
    Lt { field: String, value: f64 },
    Lte { field: String, value: f64 },
    And { conditions: Vec<FormPredicateDto> },
    Or { conditions: Vec<FormPredicateDto> },
    Not { condition: Box<FormPredicateDto> },
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ResultViewColumnDto {
    pub key: String,
    pub label: LocalizedText,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ResultViewSpecDto {
    pub id: String,
    #[serde(rename = "type")]
    pub view_type: ResultViewType,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub title: Option<LocalizedText>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub columns: Vec<ResultViewColumnDto>,
}

#[derive(Debug, Clone)]
pub struct FrozenPlanEntry {
    pub plan: PluginPlanDto,
    pub source_id: String,
    pub target_pipe_name: Option<String>,
    pub backup_mode: BackupMode,
    pub claimed_operation_id: Option<String>,
    pub created_at_ms: u64,
}

#[derive(Debug, Default)]
pub struct PlanStore {
    plans: HashMap<String, FrozenPlanEntry>,
}

impl PlanStore {
    pub fn new() -> Self {
        Self::default()
    }

    /// Prunes entries far past expiry and enforces the `MAX_FROZEN_PLANS` bound.
    pub fn prune(&mut self, now_ms: u64) {
        self.plans.retain(|_, entry| {
            now_ms <= entry.plan.expires_at_ms.saturating_add(PLAN_EXPIRED_RETENTION_MS)
        });
        while self.plans.len() > MAX_FROZEN_PLANS {
            // Prefer evicting already-expired plans first, then oldest created.
            let candidate = self
                .plans
                .iter()
                .min_by_key(|(_, e)| {
                    let expired_rank = if now_ms > e.plan.expires_at_ms { 0u8 } else { 1u8 };
                    (expired_rank, e.created_at_ms)
                })
                .map(|(k, _)| k.clone());
            if let Some(key) = candidate {
                self.plans.remove(&key);
            } else {
                break;
            }
        }
    }

    pub fn insert(&mut self, entry: FrozenPlanEntry) {
        let now = now_epoch_ms();
        self.plans.insert(entry.plan.plan_id.clone(), entry);
        self.prune(now);
    }

    pub fn get(&self, plan_id: &str) -> Option<&FrozenPlanEntry> {
        self.plans.get(plan_id)
    }

    pub fn get_mut(&mut self, plan_id: &str) -> Option<&mut FrozenPlanEntry> {
        self.plans.get_mut(plan_id)
    }

    pub fn remove(&mut self, plan_id: &str) -> bool {
        self.plans.remove(plan_id).is_some()
    }

    #[cfg(test)]
    pub fn force_expire_for_test(&mut self, plan_id: &str) -> bool {
        if let Some(entry) = self.plans.get_mut(plan_id) {
            entry.plan.expires_at_ms = 1;
            true
        } else {
            false
        }
    }
}

/// Runs a managed QuickJS-ng command in `Plan` phase, validates proposed `MutationOps` &
/// permissions, builds trusted-host preview rows, freezes the plan in `PlanStore`, and returns it.
pub fn plan_command(
    state: &ExtensionRuntimeState,
    req: &PlanCommandRequest,
) -> CommandResult<PluginPlanDto> {
    plan_command_with_principal(state, req, "ui")
}

/// Same as `plan_command` but tags the plan with an explicit caller `principal` (e.g. `"ui"` or `"mcp"`).
pub fn plan_command_with_principal(
    state: &ExtensionRuntimeState,
    req: &PlanCommandRequest,
    principal: &str,
) -> CommandResult<PluginPlanDto> {
    if state.is_safe_mode() {
        return Err(CommandError::new(
            "SAFE_MODE_ACTIVE",
            "Managed plugin planning is paused because BoomFlow is running in Safe Mode.",
            req.plugin_id.clone(),
        ));
    }

    let host_caps: HashSet<String> = state.host_capabilities().into_iter().collect();

    let record = lookup_installed_plugin(state, &req.plugin_id)?;
    if record.status == PluginInstallStatus::Revoked {
        return Err(CommandError::new(
            "PLUGIN_REVOKED",
            "Plugin has been revoked and cannot be executed.",
            record.revocation_reason.unwrap_or_default(),
        ));
    }
    if record.status != PluginInstallStatus::Enabled {
        return Err(CommandError::new(
            "PLUGIN_NOT_ENABLED",
            "Plugin is not enabled.",
            format!("id={} status={:?}", record.plugin_id, record.status),
        ));
    }

    let missing_pkg_caps = check_capabilities(&record.manifest.requires_capabilities, &host_caps);
    if !missing_pkg_caps.is_empty() {
        return Err(CommandError::new(
            "PLUGIN_MISSING_CAPABILITIES",
            "Current BoomFlow host does not provide all capabilities required by this plugin.",
            missing_pkg_caps.join(", "),
        ));
    }

    let cmd = record
        .manifest
        .contributes
        .commands
        .iter()
        .find(|c| c.id == req.command_id)
        .ok_or_else(|| {
            CommandError::new(
                "PLUGIN_COMMAND_NOT_FOUND",
                "Command is not declared in plugin manifest.",
                format!("{}:{}", req.plugin_id, req.command_id),
            )
        })?
        .clone();

    if cmd.execution != ExecutionMode::Managed {
        return Err(CommandError::new(
            "PLUGIN_COMMAND_NOT_MANAGED",
            "Only managed sandbox commands can be planned via MutationEngine.",
            format!("{}:{} (execution={:?})", record.plugin_id, cmd.id, cmd.execution),
        ));
    }

    let missing_cmd_caps = check_capabilities(&cmd.requires_capabilities, &host_caps);
    if !missing_cmd_caps.is_empty() {
        return Err(CommandError::new(
            "PLUGIN_MISSING_CAPABILITIES",
            "Current BoomFlow host does not provide all capabilities required by this command.",
            missing_cmd_caps.join(", "),
        ));
    }

    // Load-time SHA-256 verification before reading entrypoint.
    verify_plugin_integrity_before_load(&record)?;

    let entry_rel = cmd.entry.as_deref().ok_or_else(|| {
        CommandError::new(
            "PLUGIN_ENTRY_MISSING",
            "Managed sandbox command is missing an entrypoint path.",
            cmd.id.clone(),
        )
    })?;
    let entry_bytes = read_safe_plugin_file(&record, entry_rel)?;

    // Collect immutable IR snapshot via IrService.
    let ir_snap: CollectedIrSnapshot = match cmd.host {
        PluginHost::Allegro => collect_board_ir(
            state,
            req.target_pipe_name.as_deref(),
            &cmd.ir,
            req.ir_override.as_ref(),
        )?,
        PluginHost::Capture => collect_schematic_ir(
            state,
            req.target_pipe_name.as_deref(),
            &cmd.ir,
            req.ir_override.as_ref(),
        )?,
        PluginHost::Standalone => collect_standalone_ir(req.ir_override.as_ref())?,
    };

    // Execute inside QuickJS-ng (or registered managed sandbox engine) with strict resource budgets.
    let mut budget = SandboxResourceBudget::default();
    if let Some(t) = cmd.timeout_ms {
        budget.timeout_ms = t.clamp(200, 60_000);
    }

    let exec_req = SandboxExecRequest {
        plugin_id: record.plugin_id.clone(),
        plugin_digest: record.package_digest.clone(),
        entry_bytes,
        command_id: cmd.id.clone(),
        args: if req.args.is_null() {
            json!({})
        } else {
            req.args.clone()
        },
        ir_snapshot: ir_snap.raw.clone(),
        hook_event: None,
        payload: None,
        budget: budget.clone(),
    };

    let exec_res = {
        let sb_guard = state.sandboxes.lock().map_err(|_| {
            CommandError::new("SANDBOX_LOCK_POISONED", "Sandbox registry lock poisoned.", "")
        })?;
        let engine = sb_guard.get(cmd.runtime).ok_or_else(|| {
            CommandError::new(
                "SANDBOX_ENGINE_UNAVAILABLE",
                "Requested sandbox engine is not registered.",
                format!("{:?}", cmd.runtime),
            )
        })?;
        engine.execute_managed(&exec_req)?
    };

    // Host-side MutationOp validation & deterministic normalization.
    let validated_ops = validate_mutation_batch(&exec_res.operations, budget.max_operations)
        .map_err(|diags| {
            let summary: Vec<String> = diags
                .iter()
                .map(|d| format!("[{}] {}", d.code, d.message))
                .collect();
            CommandError::new(
                "MUTATION_BATCH_INVALID",
                "Proposed operations failed host MutationEngine validation.",
                summary.join("; "),
            )
        })?;

    // Strict per-op permission enforcement (manifest ceiling + command permissions).
    for op in &validated_ops {
        if let Some(req_perm) = op.required_permission() {
            let pkg_granted = record.manifest.permissions.is_granted(req_perm);
            let cmd_granted =
                cmd.permissions.is_empty() || cmd.permissions.iter().any(|p| p == req_perm);
            if !pkg_granted || !cmd_granted {
                return Err(CommandError::new(
                    "PLUGIN_PERMISSION_DENIED",
                    format!(
                        "Plugin '{}' attempted to propose '{}' without '{}' permission.",
                        record.plugin_id,
                        op.op_name(),
                        req_perm
                    ),
                    format!(
                        "plugin={} command={} op={} requiredPermission={}",
                        record.plugin_id,
                        cmd.id,
                        op.op_name(),
                        req_perm
                    ),
                ));
            }
        }
        if let Some(req_cap) = op.required_capability() {
            if !host_caps.contains(req_cap) {
                return Err(CommandError::new(
                    "PLUGIN_MISSING_CAPABILITIES",
                    format!("Host does not support mutation operation '{}'.", op.op_name()),
                    req_cap.to_string(),
                ));
            }
        }
    }

    let has_writes = validated_ops.iter().any(MutationOp::is_write_op);
    let mutation_digest = canonical_mutation_batch_digest(&validated_ops);
    let preview_rows = build_trusted_preview_rows(&validated_ops);

    let backup_mode = cmd.backup.unwrap_or(if has_writes && cmd.host == PluginHost::Allegro {
        BackupMode::OnFirstWrite
    } else {
        BackupMode::None
    });

    let recovery_level = if !has_writes {
        "readonly".to_string()
    } else {
        match cmd.host {
            PluginHost::Allegro => match backup_mode {
                BackupMode::OnFirstWrite => "allegro_tx_backup".to_string(),
                BackupMode::None => "allegro_tx_undo".to_string(),
            },
            PluginHost::Capture => "capture_compensating".to_string(),
            PluginHost::Standalone => "none".to_string(),
        }
    };

    let mut warnings = Vec::new();
    if ir_snap.raw.get("complete").and_then(Value::as_bool) == Some(false) {
        warnings.push(
            "IR snapshot was marked incomplete; verify all design objects before applying."
                .to_string(),
        );
    }
    if let Some(report_warnings) = exec_res
        .report
        .as_ref()
        .and_then(|r| r.get("warnings"))
        .and_then(Value::as_array)
    {
        for w in report_warnings.iter().take(32) {
            if let Some(s) = w.as_str() {
                let clean = sanitize_short_text(s, 320);
                if !clean.is_empty() {
                    warnings.push(clean);
                }
            }
        }
    }

    let now = now_epoch_ms();
    let plan_id = format!("plan_{}", uuid::Uuid::new_v4().simple());
    let plan = PluginPlanDto {
        plan_id: plan_id.clone(),
        session_id: ir_snap.session_id.clone(),
        design_identity: ir_snap.design_identity.clone(),
        document_epoch: ir_snap.document_epoch,
        design_revision: ir_snap.design_revision,
        revision_source: ir_snap.revision_source.clone(),
        snapshot_id: ir_snap.snapshot_id.clone(),
        plugin_id: record.plugin_id.clone(),
        plugin_version: record.version.clone(),
        plugin_digest: record.package_digest.clone(),
        command_id: cmd.id.clone(),
        host: ir_snap.host.clone(),
        principal: principal.to_string(),
        read_set_digest: ir_snap.read_set_digest.clone(),
        mutation_digest,
        expires_at_ms: now.saturating_add(PLAN_TTL_MS),
        recovery_level,
        has_writes,
        operations: validated_ops,
        preview_rows,
        report: exec_res.report,
        logs: exec_res.logs,
        warnings,
    };

    let entry = FrozenPlanEntry {
        plan: plan.clone(),
        source_id: record.source_id.clone(),
        target_pipe_name: ir_snap
            .target_pipe_name
            .or_else(|| req.target_pipe_name.clone()),
        backup_mode,
        claimed_operation_id: None,
        created_at_ms: now,
    };

    if let Ok(mut store) = state.plans.lock() {
        store.insert(entry);
    }

    Ok(plan)
}

/// Applies a frozen `PluginPlanDto` after validating TTL, digest, policy revision, plugin
/// identity/integrity, unresolved session operations, and atomic single-use claim semantics.
pub fn apply_plan(
    state: &ExtensionRuntimeState,
    plan_id: &str,
    confirm_plan_digest: &str,
    operation_id_opt: Option<&str>,
) -> CommandResult<PluginApplyResultDto> {
    if state.is_safe_mode() {
        return Err(CommandError::new(
            "SAFE_MODE_ACTIVE",
            "Cannot apply plugin plan while BoomFlow is running in Safe Mode.",
            plan_id.to_string(),
        ));
    }

    let now = now_epoch_ms();
    let requested_op_id = operation_id_opt
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(String::from);

    // 1. Inspect frozen plan metadata first (before claiming) so validation errors don't consume the plan.
    let (plan, source_id, target_pipe_name, backup_mode, existing_claim) = {
        let mut store = state.plans.lock().map_err(|_| {
            CommandError::new("PLAN_STORE_LOCKED", "Frozen plan store lock poisoned.", "")
        })?;
        let Some(entry) = store.get(plan_id) else {
            return Err(CommandError::new(
                "PLAN_NOT_FOUND",
                "Requested frozen plan does not exist or was discarded.",
                plan_id.to_string(),
            ));
        };
        if now > entry.plan.expires_at_ms {
            store.remove(plan_id);
            return Err(CommandError::new(
                "PLAN_EXPIRED",
                "Frozen plan has expired; please re-run Plan to generate a fresh preview.",
                plan_id.to_string(),
            ));
        }
        if !entry
            .plan
            .mutation_digest
            .eq_ignore_ascii_case(confirm_plan_digest.trim())
        {
            return Err(CommandError::new(
                "PLAN_DIGEST_MISMATCH",
                "Confirmation plan digest does not match the frozen plan.",
                format!(
                    "expected={} got={}",
                    entry.plan.mutation_digest, confirm_plan_digest
                ),
            ));
        }
        (
            entry.plan.clone(),
            entry.source_id.clone(),
            entry.target_pipe_name.clone(),
            entry.backup_mode,
            entry.claimed_operation_id.clone(),
        )
    };

    // 2. Check idempotent replay if already claimed by the exact same caller `operationId`.
    if let Some(ref prev_op_id) = existing_claim {
        if requested_op_id.as_deref() == Some(prev_op_id.as_str()) {
            let journal = state.journal.lock().map_err(|_| {
                CommandError::new("JOURNAL_LOCKED", "Recovery journal lock poisoned.", "")
            })?;
            if let Some(rec) = journal.get_operation(prev_op_id) {
                return Ok(PluginApplyResultDto {
                    operation_id: rec.operation_id,
                    plan_id: plan.plan_id,
                    status: operation_status_str(rec.status).to_string(),
                    applied_count: if rec.status == OperationStatus::Committed {
                        plan.operations.len()
                    } else {
                        0
                    },
                    failed_count: if matches!(
                        rec.status,
                        OperationStatus::Failed | OperationStatus::RolledBack
                    ) {
                        1
                    } else {
                        0
                    },
                    backup_path: rec.backup_path,
                    session_blocked: rec.status == OperationStatus::Unknown,
                    receipts: Vec::new(),
                    detail: if rec.detail.is_empty() {
                        "Idempotent replay of already-claimed plan.".to_string()
                    } else {
                        rec.detail
                    },
                });
            }
        }
        return Err(CommandError::new(
            "PLAN_ALREADY_CONSUMED",
            "This frozen plan has already been consumed by a previous Apply call.",
            format!("planId={} claimedBy={}", plan.plan_id, prev_op_id),
        ));
    }

    // 3. Verify plugin still exists, is enabled (not revoked), unchanged in version/digest, and passes SHA-256.
    let current_record = {
        let reg = state.registry.lock().map_err(|_| {
            CommandError::new("PLUGIN_REGISTRY_LOCKED", "Plugin registry lock poisoned.", "")
        })?;
        reg.get_plugin(&plan.plugin_id).cloned()
    };
    let Some(record) = current_record else {
        return Err(CommandError::new(
            "PLUGIN_CHANGED",
            "Plugin was uninstalled after this plan was created.",
            plan.plugin_id.clone(),
        ));
    };
    if record.status == PluginInstallStatus::Revoked {
        return Err(CommandError::new(
            "PLUGIN_REVOKED",
            "Plugin was revoked after this plan was created.",
            record.revocation_reason.unwrap_or_default(),
        ));
    }
    if record.status != PluginInstallStatus::Enabled {
        return Err(CommandError::new(
            "PLUGIN_CHANGED",
            "Plugin status is no longer enabled.",
            format!("id={} status={:?}", record.plugin_id, record.status),
        ));
    }
    if record.version != plan.plugin_version || record.package_digest != plan.plugin_digest {
        return Err(CommandError::new(
            "PLUGIN_CHANGED",
            "Plugin version or package digest changed after this plan was created.",
            format!(
                "plan={}@{} current={}@{}",
                plan.plugin_version,
                &plan.plugin_digest[..plan.plugin_digest.len().min(12)],
                record.version,
                &record.package_digest[..record.package_digest.len().min(12)]
            ),
        ));
    }
    verify_plugin_integrity_before_load(&record)?;

    // 5. Refuse conflicting writes when the target session has an unresolved Unknown operation.
    if plan.has_writes {
        let journal = state.journal.lock().map_err(|_| {
            CommandError::new("JOURNAL_LOCKED", "Recovery journal lock poisoned.", "")
        })?;
        if let Some(blocking) = journal
            .unresolved_operations()
            .into_iter()
            .find(|op| op.session_id == plan.session_id && op.status == OperationStatus::Unknown)
        {
            return Err(CommandError::new(
                "SESSION_BLOCKED_UNKNOWN",
                "Target EDA session has an unresolved Unknown operation; reconcile it before applying new writes.",
                format!(
                    "sessionId={} blockingOperationId={}",
                    plan.session_id, blocking.operation_id
                ),
            ));
        }
    }

    // 6. Atomic single-use claim on the frozen plan.
    let op_id = requested_op_id.unwrap_or_else(|| format!("op_{}", uuid::Uuid::new_v4().simple()));
    {
        let mut store = state.plans.lock().map_err(|_| {
            CommandError::new("PLAN_STORE_LOCKED", "Frozen plan store lock poisoned.", "")
        })?;
        let Some(entry) = store.get_mut(&plan.plan_id) else {
            return Err(CommandError::new(
                "PLAN_NOT_FOUND",
                "Frozen plan was discarded concurrently.",
                plan.plan_id.clone(),
            ));
        };
        if now_epoch_ms() > entry.plan.expires_at_ms {
            store.remove(&plan.plan_id);
            return Err(CommandError::new(
                "PLAN_EXPIRED",
                "Frozen plan expired before claim.",
                plan.plan_id.clone(),
            ));
        }
        if let Some(ref already) = entry.claimed_operation_id {
            if already != &op_id {
                return Err(CommandError::new(
                    "PLAN_ALREADY_CONSUMED",
                    "This frozen plan has already been consumed.",
                    format!("planId={} claimedBy={}", plan.plan_id, already),
                ));
            }
        } else {
            entry.claimed_operation_id = Some(op_id.clone());
        }
    }

    // 7. Record intent in RecoveryJournal BEFORE dispatching to EDA.
    let request_id = format!("req_{}", uuid::Uuid::new_v4().simple());
    {
        let mut journal = state.journal.lock().map_err(|_| {
            CommandError::new("JOURNAL_LOCKED", "Recovery journal lock poisoned.", "")
        })?;
        let existing = journal.begin_operation(RecoveryJournalEntry {
            operation_id: op_id.clone(),
            request_id: request_id.clone(),
            plan_id: Some(plan.plan_id.clone()),
            source_id,
            plugin_id: plan.plugin_id.clone(),
            plugin_version: plan.plugin_version.clone(),
            plugin_digest: plan.plugin_digest.clone(),
            command_id: plan.command_id.clone(),
            host: plan.host.clone(),
            session_id: plan.session_id.clone(),
            document_epoch: plan.document_epoch,
            args_digest: plan.mutation_digest.clone(),
            status: OperationStatus::Running,
            created_at_ms: now,
            updated_at_ms: now,
            detail: String::new(),
            backup_path: None,
        })?;
        if let Some(prev) = existing {
            return Ok(PluginApplyResultDto {
                operation_id: prev.operation_id,
                plan_id: plan.plan_id,
                status: operation_status_str(prev.status).to_string(),
                applied_count: if prev.status == OperationStatus::Committed {
                    plan.operations.len()
                } else {
                    0
                },
                failed_count: 0,
                backup_path: prev.backup_path,
                session_blocked: prev.status == OperationStatus::Unknown,
                receipts: Vec::new(),
                detail: "Idempotent operation replay.".to_string(),
            });
        }
    }

    // 8. Empty batch commits immediately without touching the EDA bridge.
    if plan.operations.is_empty() {
        if let Ok(mut journal) = state.journal.lock() {
            let _ = journal.update_status(&op_id, OperationStatus::Committed, "No operations to apply.");
        }
        return Ok(PluginApplyResultDto {
            operation_id: op_id,
            plan_id: plan.plan_id,
            status: "committed".to_string(),
            applied_count: 0,
            failed_count: 0,
            backup_path: None,
            session_blocked: false,
            receipts: Vec::new(),
            detail: "Plan contained zero operations.".to_string(),
        });
    }

    // 9. Dispatch frozen operations to `bf_host_apply_mutations_v1` over Drop-box + Named Pipe v2.
    let paths = state.storage_paths()?;
    let session = match resolve_target_v2_session(&paths, &plan.host, target_pipe_name.as_deref()) {
        Ok(s) => s,
        Err(err) => {
            if let Ok(mut journal) = state.journal.lock() {
                let _ = journal.update_status(&op_id, OperationStatus::Failed, &err.message);
            }
            return Err(err);
        }
    };

    let (backup_mode_str, backup_path_str) =
        if plan.has_writes && plan.host == "allegro" && backup_mode == BackupMode::OnFirstWrite {
            let _ = fs::create_dir_all(&paths.snapshots_dir);
            let snap_path = paths.snapshots_dir.join(format!("snap_{op_id}.brd"));
            (
                "on_first_write".to_string(),
                snap_path.to_string_lossy().replace('\\', "/"),
            )
        } else {
            ("none".to_string(), String::new())
        };

    let wire_ops: Vec<Value> = plan
        .operations
        .iter()
        .map(serialize_op_for_host_applier)
        .collect();

    let apply_args = json!({
        "planId": plan.plan_id,
        "operationId": op_id,
        "backupMode": backup_mode_str,
        "backupPath": backup_path_str,
        "operations": wire_ops,
    });

    let call_res = invoke_host_dropbox_command(
        &paths,
        &session,
        &plan.plugin_id,
        "bf_host_apply_mutations_v1",
        apply_args,
        Some(&op_id),
        45_000,
    );

    match call_res {
        Ok(raw_frame) => {
            if raw_frame.get("error").and_then(Value::as_str) == Some("TIMEOUT_UNKNOWN")
                || raw_frame
                    .get("sessionBlocked")
                    .and_then(Value::as_bool)
                    .unwrap_or(false)
            {
                if let Ok(mut journal) = state.journal.lock() {
                    let _ = journal.update_status(
                        &op_id,
                        OperationStatus::Unknown,
                        "Bridge timed out waiting for mutation apply receipt.",
                    );
                }
                return Ok(PluginApplyResultDto {
                    operation_id: op_id,
                    plan_id: plan.plan_id,
                    status: "unknown".to_string(),
                    applied_count: 0,
                    failed_count: 0,
                    backup_path: if backup_path_str.is_empty() {
                        None
                    } else {
                        Some(backup_path_str)
                    },
                    session_blocked: true,
                    receipts: Vec::new(),
                    detail: "EDA bridge timed out; session state is Unknown and requires reconciliation."
                        .to_string(),
                });
            }

            let envelope = parse_bridge_result_envelope(&raw_frame)?;
            let data = envelope.get("data").unwrap_or(&envelope);
            let raw_status = data
                .get("status")
                .and_then(Value::as_str)
                .or_else(|| envelope.get("code").and_then(Value::as_str))
                .unwrap_or(if envelope.get("ok").and_then(Value::as_bool) == Some(true) {
                    "COMMITTED"
                } else {
                    "ERROR"
                });

            let op_status = match raw_status.to_ascii_uppercase().as_str() {
                "COMMITTED" | "OK" => OperationStatus::Committed,
                "ROLLED_BACK" => OperationStatus::RolledBack,
                "PARTIAL" => OperationStatus::Partial,
                "TIMEOUT_UNKNOWN" | "UNKNOWN" => OperationStatus::Unknown,
                _ => OperationStatus::Failed,
            };

            let receipts = parse_apply_receipts(data.get("receipts"), &plan.operations);
            let applied_count = data
                .get("appliedCount")
                .and_then(Value::as_u64)
                .map(|v| v as usize)
                .unwrap_or_else(|| {
                    receipts
                        .iter()
                        .filter(|r| r.status.eq_ignore_ascii_case("APPLIED"))
                        .count()
                });
            let failed_count = data
                .get("failedCount")
                .and_then(Value::as_u64)
                .map(|v| v as usize)
                .unwrap_or_else(|| {
                    receipts
                        .iter()
                        .filter(|r| {
                            r.status.eq_ignore_ascii_case("FAILED")
                                || r.status.eq_ignore_ascii_case("PREFLIGHT_FAILED")
                        })
                        .count()
                });

            let applied_backup_path = data
                .get("backupPath")
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(String::from);

            let detail = envelope
                .get("error")
                .and_then(|e| e.get("message"))
                .and_then(Value::as_str)
                .map(String::from)
                .unwrap_or_else(|| format!("Apply completed with status {}", raw_status));

            if let Ok(mut journal) = state.journal.lock() {
                let _ = journal.update_status(&op_id, op_status, &detail);
            }

            // Invalidate IR cache for this session whenever design writes occurred.
            if plan.has_writes
                && matches!(
                    op_status,
                    OperationStatus::Committed | OperationStatus::Partial | OperationStatus::Unknown
                )
            {
                if let Ok(mut ir_cache) = state.ir.lock() {
                    ir_cache.invalidate_session(&plan.session_id);
                    ir_cache.invalidate_session(&session.instance_id);
                }
            }

            Ok(PluginApplyResultDto {
                operation_id: op_id,
                plan_id: plan.plan_id,
                status: operation_status_str(op_status).to_string(),
                applied_count,
                failed_count,
                backup_path: applied_backup_path,
                session_blocked: op_status == OperationStatus::Unknown,
                receipts,
                detail,
            })
        }
        Err(err) => {
            if let Ok(mut journal) = state.journal.lock() {
                if err.code == "BRIDGE_PIPE_DISCONNECTED" || err.code == "BRIDGE_PIPE_TIMEOUT" {
                    let _ = journal.record_unexpected_disconnect(
                        &plan.host,
                        &plan.session_id,
                        now_epoch_ms(),
                        &err.code,
                    );
                } else {
                    let _ = journal.update_status(&op_id, OperationStatus::Failed, &err.message);
                }
            }
            Err(err)
        }
    }
}

/// Discards a frozen plan from `PlanStore`. Returns `true` if a plan existed and was removed.
pub fn discard_plan(state: &ExtensionRuntimeState, plan_id: &str) -> bool {
    state
        .plans
        .lock()
        .map(|mut store| store.remove(plan_id))
        .unwrap_or(false)
}

/// Returns a frozen `PluginPlanDto` strictly owned by `plugin_id` (enforcing TTL and same-plugin
/// isolation so WebUI hosts can display `PlanPreviewDialog` before calling `apply_plan`).
pub fn get_frozen_plan_for_plugin(
    state: &ExtensionRuntimeState,
    plugin_id: &str,
    plan_id: &str,
) -> CommandResult<PluginPlanDto> {
    if state.is_safe_mode() {
        return Err(CommandError::new(
            "SAFE_MODE_ACTIVE",
            "Plugin plans are unavailable while BoomFlow is running in Safe Mode.",
            plan_id.to_string(),
        ));
    }
    let now = now_epoch_ms();
    let mut store = state.plans.lock().map_err(|_| {
        CommandError::new("PLAN_STORE_LOCKED", "Frozen plan store lock poisoned.", "")
    })?;
    let Some(entry) = store.get(plan_id) else {
        return Err(CommandError::new(
            "PLAN_NOT_FOUND",
            "Requested frozen plan does not exist or was discarded.",
            plan_id.to_string(),
        ));
    };
    if entry.plan.plugin_id != plugin_id {
        return Err(CommandError::new(
            "WEBUI_CROSS_PLUGIN_FORBIDDEN",
            "Plugin cannot access a frozen plan belonging to another plugin.",
            format!(
                "caller={} owner={}",
                plugin_id, entry.plan.plugin_id
            ),
        ));
    }
    if now > entry.plan.expires_at_ms {
        store.remove(plan_id);
        return Err(CommandError::new(
            "PLAN_EXPIRED",
            "Frozen plan has expired; please re-run Plan to generate a fresh preview.",
            plan_id.to_string(),
        ));
    }
    Ok(entry.plan.clone())
}

/// Executes a read-only `highlightItems.v1` view operation directly against Allegro or OrCAD Capture
/// without requiring write permissions or confirmation dialogs.
pub fn highlight_items_direct(
    state: &ExtensionRuntimeState,
    plugin_id: &str,
    host: &str,
    object_keys: Vec<String>,
    color: Option<String>,
    zoom: bool,
    target_pipe_name: Option<&str>,
) -> CommandResult<PluginApplyResultDto> {
    if state.is_safe_mode() {
        return Err(CommandError::new(
            "SAFE_MODE_ACTIVE",
            "Plugin highlight is paused while BoomFlow is running in Safe Mode.",
            plugin_id.to_string(),
        ));
    }

    let norm_host = host.trim().to_ascii_lowercase();
    let req_perm = match norm_host.as_str() {
        "allegro" => "allegro.read",
        "capture" => "capture.read",
        other => {
            return Err(CommandError::new(
                "HIGHLIGHT_INVALID_HOST",
                "Highlight host must be 'allegro' or 'capture'.",
                other.to_string(),
            ));
        }
    };

    let record = lookup_installed_plugin(state, plugin_id)?;
    if record.status == PluginInstallStatus::Revoked {
        return Err(CommandError::new(
            "PLUGIN_REVOKED",
            "Plugin has been revoked and cannot highlight items.",
            record.revocation_reason.unwrap_or_default(),
        ));
    }
    if record.status != PluginInstallStatus::Enabled {
        return Err(CommandError::new(
            "PLUGIN_NOT_ENABLED",
            "Plugin is not enabled.",
            format!("id={} status={:?}", record.plugin_id, record.status),
        ));
    }
    if !record.manifest.permissions.is_granted(req_perm) {
        return Err(CommandError::new(
            "PLUGIN_PERMISSION_DENIED",
            format!("Plugin requires '{req_perm}' permission to highlight items on '{norm_host}'."),
            record.plugin_id,
        ));
    }
    verify_plugin_integrity_before_load(&record)?;

    let op = MutationOp::HighlightItemsV1 {
        object_keys,
        color,
        zoom,
    };
    if let Err(diags) = validate_mutation_batch(&[op.clone()], 1) {
        let errors: Vec<String> = diags
            .iter()
            .filter(|d| d.severity == DiagnosticSeverity::Error)
            .map(|d| format!("[{}] {}", d.code, d.message))
            .collect();
        return Err(CommandError::new(
            "HIGHLIGHT_VALIDATION_FAILED",
            "Highlight request failed validation.",
            errors.join("; "),
        ));
    }

    let paths = state.storage_paths()?;
    let session = resolve_target_v2_session(&paths, &norm_host, target_pipe_name)?;
    let op_id = format!("hl_{}", uuid::Uuid::new_v4().simple());
    let wire_op = serialize_op_for_host_applier(&op);
    let apply_args = json!({
        "planId": op_id,
        "operationId": op_id,
        "backupMode": "none",
        "backupPath": "",
        "operations": [wire_op],
    });

    let raw_frame = invoke_host_dropbox_command(
        &paths,
        &session,
        &record.plugin_id,
        "bf_host_apply_mutations_v1",
        apply_args,
        Some(&op_id),
        15_000,
    )?;

    let envelope = parse_bridge_result_envelope(&raw_frame)?;
    let ok = envelope
        .get("ok")
        .and_then(Value::as_bool)
        .unwrap_or(true);
    if !ok {
        let code = envelope
            .get("error")
            .and_then(|e| e.get("code"))
            .and_then(Value::as_str)
            .unwrap_or("HIGHLIGHT_FAILED");
        let msg = envelope
            .get("error")
            .and_then(|e| e.get("message"))
            .and_then(Value::as_str)
            .unwrap_or("EDA host rejected highlight request.");
        return Err(CommandError::new(code, msg, norm_host));
    }

    Ok(PluginApplyResultDto {
        operation_id: op_id.clone(),
        plan_id: op_id,
        status: "committed".to_string(),
        applied_count: 1,
        failed_count: 0,
        backup_path: None,
        session_blocked: false,
        receipts: vec![PluginOperationReceiptDto {
            index: 0,
            op: "highlightItems.v1".to_string(),
            target: op.target_key(),
            status: "applied".to_string(),
            message: None,
        }],
        detail: String::new(),
    })
}

/// Loads and validates a plugin's Declarative Form v1 JSON safely from its immutable `install_dir`,
/// validating relative path, reparse-point safety, file hash, and `plugin_core::validate_form_spec`.
pub fn read_form_spec(
    state: &ExtensionRuntimeState,
    plugin_id: &str,
    form_path: Option<&str>,
    command_id: Option<&str>,
) -> CommandResult<Option<DeclarativeFormSpecDto>> {
    let record = lookup_installed_plugin(state, plugin_id)?;
    let resolved_rel = resolve_form_rel_path(&record, form_path, command_id);
    let Some(rel_path) = resolved_rel else {
        return Ok(None);
    };

    let raw_bytes = read_safe_plugin_file(&record, &rel_path)?;
    if raw_bytes.len() > MAX_FORM_SPEC_BYTES {
        return Err(CommandError::new(
            "FORM_SPEC_TOO_LARGE",
            "Declarative form specification exceeded 512 KiB limit.",
            format!("{} ({} bytes)", rel_path, raw_bytes.len()),
        ));
    }

    let raw_json: Value = serde_json::from_slice(&raw_bytes).map_err(|err| {
        CommandError::new(
            "FORM_SPEC_PARSE_FAILED",
            "Failed to parse declarative form JSON.",
            format!("{}: {}", rel_path, err),
        )
    })?;

    let pick_modes = extract_field_pick_modes(&raw_json);
    let fallback_cmd = command_id
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .or_else(|| {
            record
                .manifest
                .contributes
                .commands
                .first()
                .map(|c| c.id.as_str())
        });
    let core_spec = parse_and_validate_core_form_spec_with_fallback(&raw_json, &rel_path, fallback_cmd)?;
    Ok(Some(core_form_to_dto(core_spec, &pick_modes)))
}

/// Parses and validates a raw Declarative Form v1 JSON into `plugin_core::DeclarativeFormSpec`.
#[allow(dead_code)]
pub fn parse_and_validate_core_form_spec(
    raw_json: &Value,
    source_label: &str,
) -> CommandResult<DeclarativeFormSpec> {
    parse_and_validate_core_form_spec_with_fallback(raw_json, source_label, None)
}

fn parse_and_validate_core_form_spec_with_fallback(
    raw_json: &Value,
    source_label: &str,
    fallback_command_id: Option<&str>,
) -> CommandResult<DeclarativeFormSpec> {
    let mut normalized = normalize_form_json_for_core(raw_json);
    if let Some(obj) = normalized.as_object_mut() {
        let missing_cmd = obj
            .get("commandId")
            .and_then(Value::as_str)
            .map(|s| s.trim().is_empty())
            .unwrap_or(true);
        if missing_cmd {
            if let Some(cmd_id) = fallback_command_id {
                obj.insert("commandId".to_string(), Value::String(cmd_id.to_string()));
            }
        }
    }
    let spec: DeclarativeFormSpec = serde_json::from_value(normalized).map_err(|err| {
        CommandError::new(
            "FORM_SPEC_INVALID",
            "Declarative form JSON does not conform to Declarative Form v1 schema.",
            format!("{}: {}", source_label, err),
        )
    })?;

    let diags = validate_form_spec(&spec);
    let errors: Vec<String> = diags
        .into_iter()
        .filter(|d| d.severity == DiagnosticSeverity::Error)
        .map(|d| format!("[{}] {}", d.code, d.message))
        .collect();
    if !errors.is_empty() {
        return Err(CommandError::new(
            "FORM_SPEC_INVALID",
            "Declarative form specification failed structural validation.",
            errors.join("; "),
        ));
    }
    Ok(spec)
}

fn resolve_form_rel_path(
    record: &InstalledPluginRecord,
    form_path: Option<&str>,
    command_id: Option<&str>,
) -> Option<String> {
    if let Some(explicit) = form_path.map(str::trim).filter(|s| !s.is_empty()) {
        return Some(explicit.to_string());
    }
    let surfaces = &record.manifest.contributes.surfaces;
    if let Some(cmd_id) = command_id.map(str::trim).filter(|s| !s.is_empty()) {
        if let Some(found) = surfaces.iter().find(|s| {
            s.renderer == SurfaceRenderer::Declarative
                && s.form.as_deref().map(|f| !f.trim().is_empty()).unwrap_or(false)
                && s.command.as_deref() == Some(cmd_id)
        }) {
            return found.form.clone();
        }
    }
    surfaces
        .iter()
        .find(|s| {
            s.renderer == SurfaceRenderer::Declarative
                && s.form.as_deref().map(|f| !f.trim().is_empty()).unwrap_or(false)
        })
        .and_then(|s| s.form.clone())
}

fn lookup_installed_plugin(
    state: &ExtensionRuntimeState,
    plugin_id: &str,
) -> CommandResult<InstalledPluginRecord> {
    let reg = state.registry.lock().map_err(|_| {
        CommandError::new("PLUGIN_REGISTRY_LOCKED", "Plugin registry lock poisoned.", "")
    })?;
    reg.get_plugin(plugin_id).cloned().ok_or_else(|| {
        CommandError::new(
            "PLUGIN_NOT_FOUND",
            "Requested plugin is not installed.",
            plugin_id.to_string(),
        )
    })
}

/// Reads a file from a plugin's immutable `install_dir` with strict path traversal,
/// reparse-point, canonical root containment, and locked SHA-256 verification.
pub(crate) fn read_safe_plugin_file(
    record: &InstalledPluginRecord,
    rel_path: &str,
) -> CommandResult<Vec<u8>> {
    validate_relative_path(rel_path).map_err(|reason| {
        CommandError::new(
            "PLUGIN_INVALID_FILE_PATH",
            "Rejected unsafe relative file path inside plugin.",
            format!("path={} reason={}", rel_path, reason),
        )
    })?;

    let install_root = Path::new(&record.install_dir);
    if !install_root.is_dir() || is_reparse_point(install_root) {
        return Err(CommandError::new(
            "PLUGIN_INSTALL_DIR_CORRUPT",
            "Plugin install directory is missing or is a reparse point.",
            record.install_dir.clone(),
        ));
    }

    let full_path = install_root.join(rel_path);
    if is_reparse_point(&full_path) {
        return Err(CommandError::new(
            "PLUGIN_REPARSE_POINT_REJECTED",
            "Plugin file cannot be a symlink or reparse point.",
            rel_path.to_string(),
        ));
    }

    let canon_root = fs::canonicalize(install_root).map_err(|err| {
        CommandError::new(
            "PLUGIN_INSTALL_DIR_CORRUPT",
            "Failed to canonicalize plugin install directory.",
            err.to_string(),
        )
    })?;
    let canon_file = fs::canonicalize(&full_path).map_err(|err| {
        CommandError::new(
            "PLUGIN_FILE_NOT_FOUND",
            "Requested file does not exist inside plugin package.",
            format!("{}: {}", rel_path, err),
        )
    })?;
    if !canon_file.starts_with(&canon_root) {
        return Err(CommandError::new(
            "PLUGIN_PATH_ESCAPE_REJECTED",
            "Resolved plugin file escapes immutable install directory.",
            rel_path.to_string(),
        ));
    }

    let bytes = fs::read(&canon_file).map_err(|err| {
        CommandError::new(
            "PLUGIN_FILE_READ_FAILED",
            "Failed to read plugin file.",
            format!("{}: {}", rel_path, err),
        )
    })?;

    if let Some(expected_hash) = record.file_hashes.get(rel_path) {
        let mut hasher = Sha256::new();
        hasher.update(&bytes);
        let actual = hex::encode(hasher.finalize());
        if !actual.eq_ignore_ascii_case(expected_hash) {
            return Err(CommandError::new(
                "PLUGIN_INTEGRITY_FAILED",
                "Plugin file SHA-256 mismatch detected before load.",
                format!(
                    "file={} expected={} actual={}",
                    rel_path, expected_hash, actual
                ),
            ));
        }
    }

    Ok(bytes)
}

fn build_trusted_preview_rows(ops: &[MutationOp]) -> Vec<PluginPlanPreviewRowDto> {
    ops.iter()
        .map(|op| match op {
            MutationOp::MoveRefdesV1 {
                object_key,
                expect,
                set,
            } => PluginPlanPreviewRowDto {
                op: op.op_name().to_string(),
                target: object_key.clone(),
                summary: format!(
                    "Move refdes {} from ({}, {}) to ({}, {})",
                    object_key, expect.x_db, expect.y_db, set.x_db, set.y_db
                ),
                before: Some(json!({
                    "xDb": expect.x_db,
                    "yDb": expect.y_db,
                    "rotation": expect.rotation,
                    "layer": expect.layer,
                    "locked": expect.locked,
                })),
                after: Some(json!({
                    "xDb": set.x_db,
                    "yDb": set.y_db,
                    "rotation": set.rotation,
                    "layer": set.layer,
                })),
                is_write: true,
            },
            MutationOp::CreateViaV1 {
                net,
                padstack,
                x_db,
                y_db,
                start_layer,
                end_layer,
            } => PluginPlanPreviewRowDto {
                op: op.op_name().to_string(),
                target: format!("via/{}@({},{})", net, x_db, y_db),
                summary: format!(
                    "Create via '{}' on net {} ({} -> {}) at ({}, {})",
                    padstack, net, start_layer, end_layer, x_db, y_db
                ),
                before: None,
                after: Some(json!({
                    "net": net,
                    "padstack": padstack,
                    "xDb": x_db,
                    "yDb": y_db,
                    "startLayer": start_layer,
                    "endLayer": end_layer,
                })),
                is_write: true,
            },
            MutationOp::AddKeepoutV1 {
                layer,
                keepout_type,
                polygon_db,
                net,
            } => PluginPlanPreviewRowDto {
                op: op.op_name().to_string(),
                target: format!("{}:{}", keepout_type, layer),
                summary: format!(
                    "Add {} keepout on {} ({} vertices)",
                    keepout_type,
                    layer,
                    polygon_db.len()
                ),
                before: None,
                after: Some(json!({
                    "layer": layer,
                    "keepoutType": keepout_type,
                    "vertexCount": polygon_db.len(),
                    "net": net,
                })),
                is_write: true,
            },
            MutationOp::CreateDiffPairV1 {
                name,
                pos_net,
                neg_net,
            } => PluginPlanPreviewRowDto {
                op: op.op_name().to_string(),
                target: format!("diffpair/{}", name),
                summary: format!("Create diff pair {} ({} / {})", name, pos_net, neg_net),
                before: None,
                after: Some(json!({
                    "name": name,
                    "posNet": pos_net,
                    "negNet": neg_net,
                })),
                is_write: true,
            },
            MutationOp::SetPartPropV1 {
                object_key,
                target_scope,
                prop_name,
                expect_value,
                expect_exists,
                new_value,
            } => PluginPlanPreviewRowDto {
                op: op.op_name().to_string(),
                target: format!("{}#{}", object_key, target_scope.as_str()),
                summary: format!(
                    "Set {} property '{}' on {} to {}",
                    target_scope.as_str(),
                    prop_name,
                    object_key,
                    new_value.as_deref().unwrap_or("<delete>")
                ),
                before: Some(json!({
                    "exists": expect_exists,
                    "value": expect_value,
                })),
                after: Some(json!({
                    "propName": prop_name,
                    "targetScope": target_scope.as_str(),
                    "value": new_value,
                })),
                is_write: true,
            },
            MutationOp::HighlightItemsV1 {
                object_keys,
                color,
                zoom,
            } => PluginPlanPreviewRowDto {
                op: op.op_name().to_string(),
                target: object_keys.join(", "),
                summary: format!(
                    "Highlight {} item(s){}",
                    object_keys.len(),
                    if *zoom { " (zoom)" } else { "" }
                ),
                before: None,
                after: Some(json!({
                    "objectKeys": object_keys,
                    "color": color,
                    "zoom": zoom,
                })),
                is_write: false,
            },
        })
        .collect()
}

/// Serializes a validated `MutationOp` into a wire JSON object compatible with both
/// Allegro `bf_ir_applier.il` and Capture `bf_ir_applier.tcl`.
fn serialize_op_for_host_applier(op: &MutationOp) -> Value {
    let mut val = serde_json::to_value(op).unwrap_or(Value::Null);
    if let Some(map) = val.as_object_mut() {
        match op {
            MutationOp::AddKeepoutV1 {
                keepout_type,
                polygon_db,
                ..
            } => {
                // `bf_ir_applier.il` reads `polygon` & `keepoutClass`.
                map.insert("polygon".to_string(), json!(polygon_db));
                map.insert("keepoutClass".to_string(), json!(keepout_type));
            }
            MutationOp::SetPartPropV1 {
                expect_exists,
                expect_value,
                ..
            } => {
                // `bf_ir_applier.tcl` reads nested `expect: { exists, oldValue }`.
                map.insert(
                    "expect".to_string(),
                    json!({
                        "exists": expect_exists,
                        "oldValue": expect_value,
                    }),
                );
            }
            _ => {}
        }
    }
    val
}

fn parse_apply_receipts(
    raw_receipts: Option<&Value>,
    ops: &[MutationOp],
) -> Vec<PluginOperationReceiptDto> {
    let Some(arr) = raw_receipts.and_then(Value::as_array) else {
        return Vec::new();
    };
    arr.iter()
        .enumerate()
        .map(|(fallback_idx, item)| {
            let index = item
                .get("index")
                .and_then(Value::as_u64)
                .map(|v| v as usize)
                .unwrap_or(fallback_idx);
            let op_name = item
                .get("op")
                .and_then(Value::as_str)
                .map(String::from)
                .or_else(|| ops.get(index).map(|o| o.op_name().to_string()))
                .unwrap_or_default();
            let target = item
                .get("objectKey")
                .and_then(Value::as_str)
                .map(String::from)
                .or_else(|| ops.get(index).map(|o| o.target_key()))
                .unwrap_or_default();
            let status = item
                .get("status")
                .and_then(Value::as_str)
                .unwrap_or("UNKNOWN")
                .to_string();
            let message = item
                .get("message")
                .and_then(Value::as_str)
                .map(String::from)
                .or_else(|| {
                    item.get("errorCode")
                        .and_then(Value::as_str)
                        .map(String::from)
                });
            PluginOperationReceiptDto {
                index,
                op: op_name,
                target,
                status,
                message,
            }
        })
        .collect()
}

fn operation_status_str(status: OperationStatus) -> &'static str {
    match status {
        OperationStatus::Queued => "queued",
        OperationStatus::Dropped => "dropped",
        OperationStatus::Running => "running",
        OperationStatus::Committing => "committing",
        OperationStatus::Committed => "committed",
        OperationStatus::RolledBack => "rolled_back",
        OperationStatus::Failed => "failed",
        OperationStatus::Partial => "partial",
        OperationStatus::Unknown => "unknown",
    }
}

fn normalize_form_json_for_core(raw: &Value) -> Value {
    let mut cloned = raw.clone();
    if let Some(fields) = cloned.get_mut("fields").and_then(Value::as_array_mut) {
        for field in fields {
            if let Some(obj) = field.as_object_mut() {
                if !obj.contains_key("key") {
                    if let Some(name) = obj.get("name").cloned() {
                        obj.insert("key".to_string(), name);
                    }
                }
                if obj.get("type").and_then(Value::as_str) == Some("checkbox") {
                    obj.insert("type".to_string(), Value::String("toggle".to_string()));
                }
                if !obj.contains_key("default") {
                    if let Some(dv) = obj.get("defaultValue").cloned() {
                        obj.insert("default".to_string(), dv);
                    }
                }
                if !obj.contains_key("defaultUnit") {
                    if let Some(u) = obj.get("unit").cloned() {
                        obj.insert("defaultUnit".to_string(), u);
                    }
                }
                if let Some(vw) = obj.get_mut("visibleWhen") {
                    normalize_predicate_for_core(vw);
                }
                if let Some(dw) = obj.get_mut("disabledWhen") {
                    normalize_predicate_for_core(dw);
                }
            }
        }
    }
    cloned
}

fn normalize_predicate_for_core(val: &mut Value) {
    let Some(obj) = val.as_object_mut() else {
        return;
    };
    let op = obj
        .get("op")
        .and_then(Value::as_str)
        .unwrap_or_default()
        .to_ascii_lowercase();
    match op.as_str() {
        "and" | "or" => {
            if !obj.contains_key("predicates") {
                if let Some(conds) = obj.remove("conditions") {
                    obj.insert("predicates".to_string(), conds);
                }
            }
            if let Some(arr) = obj.get_mut("predicates").and_then(Value::as_array_mut) {
                for child in arr {
                    normalize_predicate_for_core(child);
                }
            }
        }
        "not" => {
            if !obj.contains_key("predicate") {
                if let Some(cond) = obj.remove("condition") {
                    obj.insert("predicate".to_string(), cond);
                }
            }
            if let Some(child) = obj.get_mut("predicate") {
                normalize_predicate_for_core(child);
            }
        }
        "in" => {
            if !obj.contains_key("values") {
                if let Some(v) = obj.remove("value") {
                    obj.insert("values".to_string(), v);
                }
            }
        }
        _ => {}
    }
}

fn extract_field_pick_modes(raw: &Value) -> HashMap<String, String> {
    let mut out = HashMap::new();
    if let Some(fields) = raw.get("fields").and_then(Value::as_array) {
        for field in fields {
            if let (Some(key), Some(pm)) = (
                field.get("key").and_then(Value::as_str),
                field.get("pickMode").and_then(Value::as_str),
            ) {
                out.insert(key.to_string(), pm.to_string());
            }
        }
    }
    out
}

fn core_predicate_to_dto(pred: FormPredicate) -> FormPredicateDto {
    match pred {
        FormPredicate::Eq { field, value } => FormPredicateDto::Eq { field, value },
        FormPredicate::Neq { field, value } => FormPredicateDto::Neq { field, value },
        FormPredicate::In { field, values } => FormPredicateDto::In {
            field,
            value: values,
        },
        FormPredicate::Gt { field, value } => FormPredicateDto::Gt { field, value },
        FormPredicate::Gte { field, value } => FormPredicateDto::Gte { field, value },
        FormPredicate::Lt { field, value } => FormPredicateDto::Lt { field, value },
        FormPredicate::Lte { field, value } => FormPredicateDto::Lte { field, value },
        FormPredicate::And { predicates } => FormPredicateDto::And {
            conditions: predicates.into_iter().map(core_predicate_to_dto).collect(),
        },
        FormPredicate::Or { predicates } => FormPredicateDto::Or {
            conditions: predicates.into_iter().map(core_predicate_to_dto).collect(),
        },
        FormPredicate::Not { predicate } => FormPredicateDto::Not {
            condition: Box::new(core_predicate_to_dto(*predicate)),
        },
    }
}

fn core_form_to_dto(
    spec: DeclarativeFormSpec,
    pick_modes: &HashMap<String, String>,
) -> DeclarativeFormSpecDto {
    DeclarativeFormSpecDto {
        schema_version: spec.schema_version,
        title: spec.title,
        description: spec.description,
        command_id: spec.command_id,
        submit_label: spec.submit_label,
        fields: spec
            .fields
            .into_iter()
            .map(|f| {
                let pick_mode = pick_modes.get(&f.key).cloned();
                FormFieldSpecDto {
                    key: f.key,
                    control_type: f.control_type,
                    label: f.label,
                    description: f.description,
                    placeholder: f.placeholder,
                    default_value: f.default,
                    required: f.required,
                    min: f.min,
                    max: f.max,
                    step: f.step,
                    unit: f.default_unit.map(|u| u.as_str().to_string()),
                    units: f.units.into_iter().map(|u| u.as_str().to_string()).collect(),
                    options: f.options,
                    pick_mode,
                    visible_when: f.visible_when.map(core_predicate_to_dto),
                    disabled_when: f.disabled_when.map(core_predicate_to_dto),
                }
            })
            .collect(),
        result_views: spec
            .result_views
            .into_iter()
            .map(|rv| ResultViewSpecDto {
                id: rv.id,
                view_type: rv.view_type,
                title: rv.title,
                columns: rv
                    .columns
                    .into_iter()
                    .map(|c| ResultViewColumnDto {
                        key: c.key,
                        label: c.label,
                    })
                    .collect(),
            })
            .collect(),
    }
}

fn sanitize_short_text(raw: &str, max_chars: usize) -> String {
    let cleaned: String = raw
        .chars()
        .map(|c| {
            if c == '\n' || c == '\r' || c == '\t' {
                ' '
            } else if c.is_control() {
                ' '
            } else {
                c
            }
        })
        .collect();
    let trimmed = cleaned.split_whitespace().collect::<Vec<_>>().join(" ");
    trimmed.chars().take(max_chars).collect()
}

/// Helper used by MCP Gateway to determine whether a manifest command is write-capable.
pub fn command_requires_write_confirmation(
    record: &InstalledPluginRecord,
    cmd: &plugin_core::CommandContribution,
) -> bool {
    if cmd.execution != ExecutionMode::Managed {
        return true;
    }
    const WRITE_PERMS: &[&str] = &["allegro.write", "capture.write", "fs.write", "process"];
    if cmd
        .permissions
        .iter()
        .any(|p| WRITE_PERMS.contains(&p.as_str()))
    {
        return true;
    }
    if cmd.operations.iter().any(|op| op != "highlightItems.v1") {
        return true;
    }
    let _ = record;
    false
}

/// Ensures `Map` import stays used if needed by helper extensions.
#[allow(dead_code)]
fn _empty_map() -> Map<String, Value> {
    Map::new()
}
