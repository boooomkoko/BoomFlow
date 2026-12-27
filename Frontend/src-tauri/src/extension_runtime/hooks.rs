//! Managed Hook Scheduler (`hooks`) — §6.2 deterministic execution across all 4 v1 event prefixes.
//!
//! Supported event prefixes (strictly QuickJS-ng managed sandbox ONLY in v1):
//! - `before:*` (e.g. `before:gerber.export`): sequential execution; if a hook explicitly denies
//!   (`decision.allow == false` or `decision.action == "block"|"deny"`) OR a `mandatory` hook fails
//!   or times out, sets `blocked = true` (fail-closed!).
//! - `check:*` (e.g. `check:design_qa`): collects findings across plugins and deduplicates by
//!   `(ruleId, objectKey)` keeping highest severity (`error > warning > info`).
//! - `enrich:*` (e.g. `enrich:capture.hoverCard`): projects ONLY minimal `{mpn, footprint, value}`
//!   fields, runs with tight timeout, tags every output item with `sourcePluginId`, and isolates
//!   failures/timeouts without blocking UI.
//! - `after:*`: deduplicates by `operationId` (idempotent) and never rolls back committed designs.
//!
//! Safety controls:
//! - Safe Mode skips all hooks.
//! - Deterministic ordering: `(policyPriority, pluginPriority, pluginId, declarationOrder)`.
//! - Recursion guard (`active_depth > 0`) rejects nested hook triggers with `HOOK_RECURSION_BLOCKED`.
//! - Per-hook circuit breaker trips after `CIRCUIT_BREAKER_THRESHOLD` (3) consecutive failures.

use std::{
    collections::{HashMap, HashSet, VecDeque},
    sync::{
        atomic::{AtomicUsize, Ordering},
        Arc,
    },
};

use plugin_core::{check_capabilities, ExecutionMode, PluginRuntime};
use serde::{Deserialize, Serialize};
use serde_json::{json, Map, Value};

use crate::error::{CommandError, CommandResult};

use super::{
    mutation_engine::read_safe_plugin_file,
    registry::{verify_plugin_integrity_before_load, InstalledPluginRecord, PluginInstallStatus},
    sandbox::{SandboxExecRequest, SandboxResourceBudget},
    ExtensionRuntimeState,
};

pub const CIRCUIT_BREAKER_THRESHOLD: u32 = 3;
const MAX_AFTER_OP_HISTORY: usize = 1024;
const ENRICH_MAX_TIMEOUT_MS: u64 = 2_000;
const DEFAULT_BEFORE_TIMEOUT_MS: u64 = 3_000;
const DEFAULT_CHECK_TIMEOUT_MS: u64 = 3_000;
const DEFAULT_ENRICH_TIMEOUT_MS: u64 = 1_500;
const DEFAULT_AFTER_TIMEOUT_MS: u64 = 3_000;

#[derive(Debug, Clone, PartialEq, Eq, Hash)]
struct HookKey {
    plugin_id: String,
    event: String,
    command: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RegisteredHookDto {
    pub plugin_id: String,
    pub plugin_version: String,
    pub event: String,
    pub command: String,
    pub priority: i32,
    pub timeout_ms: u64,
    pub mandatory: bool,
    pub tripped: bool,
    pub consecutive_failures: u32,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct HookExecutionItemDto {
    pub plugin_id: String,
    pub command: String,
    pub status: String,
    pub elapsed_ms: u64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub output: Option<Value>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct HookEnrichItemDto {
    pub source_plugin_id: String,
    pub label: String,
    pub value: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub badge: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub link: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct HookExecutionReportDto {
    pub event: String,
    pub blocked: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub block_reason: Option<String>,
    pub findings: Vec<Value>,
    pub enrich_items: Vec<HookEnrichItemDto>,
    pub executions: Vec<HookExecutionItemDto>,
    pub warnings: Vec<String>,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TriggerHooksRequest {
    pub event: String,
    #[serde(default)]
    pub payload: Option<Value>,
    #[serde(default)]
    pub ir_override: Option<Value>,
    #[serde(default)]
    pub operation_id: Option<String>,
}

#[derive(Debug)]
pub struct HookScheduler {
    consecutive_failures: HashMap<HookKey, u32>,
    policy_priorities: HashMap<String, i32>,
    mandatory_hooks: HashSet<(String, String)>,
    after_seen_order: VecDeque<String>,
    after_seen_set: HashSet<String>,
    active_depth: Arc<AtomicUsize>,
}

impl Default for HookScheduler {
    fn default() -> Self {
        Self::new()
    }
}

impl HookScheduler {
    pub fn new() -> Self {
        Self {
            consecutive_failures: HashMap::new(),
            policy_priorities: HashMap::new(),
            mandatory_hooks: HashSet::new(),
            after_seen_order: VecDeque::new(),
            after_seen_set: HashSet::new(),
            active_depth: Arc::new(AtomicUsize::new(0)),
        }
    }

    #[allow(dead_code)]
    pub fn set_policy_priority(&mut self, plugin_id: impl Into<String>, priority: i32) {
        self.policy_priorities.insert(plugin_id.into(), priority);
    }

    #[allow(dead_code)]
    pub fn set_mandatory_hook(
        &mut self,
        plugin_id: impl Into<String>,
        event: impl Into<String>,
        mandatory: bool,
    ) {
        let key = (plugin_id.into(), event.into());
        if mandatory {
            self.mandatory_hooks.insert(key);
        } else {
            self.mandatory_hooks.remove(&key);
        }
    }

    pub fn reset_plugin_failures(&mut self, plugin_id: &str) {
        self.consecutive_failures
            .retain(|k, _| k.plugin_id != plugin_id);
    }

    fn is_mandatory(&self, plugin_id: &str, event: &str) -> bool {
        self.mandatory_hooks
            .contains(&(plugin_id.to_string(), event.to_string()))
            || self
                .mandatory_hooks
                .contains(&(plugin_id.to_string(), "*".to_string()))
    }

    fn policy_priority_for(&self, plugin_id: &str) -> i32 {
        self.policy_priorities.get(plugin_id).copied().unwrap_or(0)
    }

    fn failure_count(&self, key: &HookKey) -> u32 {
        self.consecutive_failures.get(key).copied().unwrap_or(0)
    }

    fn record_success(&mut self, key: &HookKey) {
        self.consecutive_failures.insert(key.clone(), 0);
    }

    fn record_failure(&mut self, key: &HookKey) -> u32 {
        let entry = self.consecutive_failures.entry(key.clone()).or_insert(0);
        *entry = entry.saturating_add(1);
        *entry
    }

    fn check_and_mark_after_idempotent(
        &mut self,
        operation_id: &str,
        key: &HookKey,
    ) -> bool {
        let dedup_key = format!(
            "{}|{}|{}|{}",
            operation_id, key.event, key.plugin_id, key.command
        );
        if self.after_seen_set.contains(&dedup_key) {
            return true;
        }
        self.after_seen_set.insert(dedup_key.clone());
        self.after_seen_order.push_back(dedup_key);
        while self.after_seen_order.len() > MAX_AFTER_OP_HISTORY {
            if let Some(old) = self.after_seen_order.pop_front() {
                self.after_seen_set.remove(&old);
            }
        }
        false
    }

    fn depth_counter(&self) -> Arc<AtomicUsize> {
        Arc::clone(&self.active_depth)
    }
}

struct RecursionDepthGuard {
    counter: Arc<AtomicUsize>,
}

impl RecursionDepthGuard {
    fn acquire(counter: Arc<AtomicUsize>, event: &str) -> CommandResult<Self> {
        let prev = counter.fetch_add(1, Ordering::SeqCst);
        if prev > 0 {
            counter.fetch_sub(1, Ordering::SeqCst);
            return Err(CommandError::new(
                "HOOK_RECURSION_BLOCKED",
                "Recursive hook execution is blocked to prevent infinite loops.",
                event.to_string(),
            ));
        }
        Ok(Self { counter })
    }
}

impl Drop for RecursionDepthGuard {
    fn drop(&mut self) {
        self.counter.fetch_sub(1, Ordering::SeqCst);
    }
}

#[derive(Debug, Clone)]
struct ResolvedHookPlan {
    record: InstalledPluginRecord,
    event: String,
    command_id: String,
    entry_rel: String,
    policy_priority: i32,
    plugin_priority: i32,
    decl_order: usize,
    timeout_ms: u64,
    mandatory: bool,
    tripped: bool,
    consecutive_failures: u32,
}

fn collect_sorted_hooks(
    state: &ExtensionRuntimeState,
    event_filter: Option<&str>,
) -> CommandResult<Vec<ResolvedHookPlan>> {
    let host_caps: HashSet<String> = state.host_capabilities().into_iter().collect();
    let plugins = {
        let reg = state.registry.lock().map_err(|_| {
            CommandError::new("PLUGIN_REGISTRY_LOCKED", "Plugin registry lock poisoned.", "")
        })?;
        reg.list_plugins()
    };

    let sched = state.hooks.lock().map_err(|_| {
        CommandError::new("HOOK_SCHEDULER_LOCKED", "Hook scheduler lock poisoned.", "")
    })?;

    let filter = event_filter.map(str::trim).filter(|s| !s.is_empty());
    let mut resolved = Vec::new();

    for rec in plugins {
        if rec.status != PluginInstallStatus::Enabled {
            continue;
        }
        if !check_capabilities(&rec.manifest.requires_capabilities, &host_caps).is_empty() {
            continue;
        }
        let policy_prio = sched.policy_priority_for(&rec.plugin_id);

        for (decl_idx, hook) in rec.manifest.contributes.hooks.iter().enumerate() {
            if let Some(ev) = filter {
                if hook.event != ev {
                    continue;
                }
            }
            // v1 automatic hooks are strictly managed QuickJS-ng sandbox commands ONLY!
            let Some(cmd) = rec
                .manifest
                .contributes
                .commands
                .iter()
                .find(|c| c.id == hook.command)
            else {
                continue;
            };
            if cmd.execution != ExecutionMode::Managed || cmd.runtime != PluginRuntime::Quickjs {
                continue;
            }
            let Some(entry_rel) = cmd.entry.clone() else {
                continue;
            };

            let key = HookKey {
                plugin_id: rec.plugin_id.clone(),
                event: hook.event.clone(),
                command: hook.command.clone(),
            };
            let failures = sched.failure_count(&key);
            let tripped = failures >= CIRCUIT_BREAKER_THRESHOLD;
            let mandatory = sched.is_mandatory(&rec.plugin_id, &hook.event);
            let default_timeout = default_timeout_for_event(&hook.event);
            let raw_timeout = hook.timeout_ms.or(cmd.timeout_ms).unwrap_or(default_timeout);
            let timeout_ms = if hook.event.starts_with("enrich:") {
                raw_timeout.clamp(100, ENRICH_MAX_TIMEOUT_MS)
            } else {
                raw_timeout.clamp(100, 15_000)
            };

            resolved.push(ResolvedHookPlan {
                record: rec.clone(),
                event: hook.event.clone(),
                command_id: hook.command.clone(),
                entry_rel,
                policy_priority: policy_prio,
                plugin_priority: hook.priority.unwrap_or(100),
                decl_order: decl_idx,
                timeout_ms,
                mandatory,
                tripped,
                consecutive_failures: failures,
            });
        }
    }

    // Deterministic ordering: policyPriority -> pluginPriority -> fqdn pluginId -> declaration order
    resolved.sort_by(|a, b| {
        a.policy_priority
            .cmp(&b.policy_priority)
            .then_with(|| a.plugin_priority.cmp(&b.plugin_priority))
            .then_with(|| a.record.plugin_id.cmp(&b.record.plugin_id))
            .then_with(|| a.decl_order.cmp(&b.decl_order))
    });

    Ok(resolved)
}

/// Lists all active managed hooks sorted deterministically, optionally filtered by `event`.
pub fn list_hooks(
    state: &ExtensionRuntimeState,
    event_filter: Option<&str>,
) -> CommandResult<Vec<RegisteredHookDto>> {
    if state.is_safe_mode() {
        return Ok(Vec::new());
    }
    let resolved = collect_sorted_hooks(state, event_filter)?;
    Ok(resolved
        .into_iter()
        .map(|h| RegisteredHookDto {
            plugin_id: h.record.plugin_id,
            plugin_version: h.record.version,
            event: h.event,
            command: h.command_id,
            priority: h.plugin_priority,
            timeout_ms: h.timeout_ms,
            mandatory: h.mandatory,
            tripped: h.tripped,
            consecutive_failures: h.consecutive_failures,
        })
        .collect())
}

/// Executes all matching managed QuickJS-ng hooks for `req.event`.
pub fn trigger_hooks(
    state: &ExtensionRuntimeState,
    req: &TriggerHooksRequest,
) -> CommandResult<HookExecutionReportDto> {
    let event = req.event.trim().to_string();
    if !matches_supported_hook_prefix(&event) {
        return Err(CommandError::new(
            "HOOK_EVENT_INVALID",
            "Hook event must start with before:, after:, enrich:, or check:.",
            event,
        ));
    }

    let depth_counter = state
        .hooks
        .lock()
        .map_err(|_| {
            CommandError::new("HOOK_SCHEDULER_LOCKED", "Hook scheduler lock poisoned.", "")
        })?
        .depth_counter();
    let _guard = RecursionDepthGuard::acquire(depth_counter, &event)?;

    let mut report = HookExecutionReportDto {
        event: event.clone(),
        blocked: false,
        block_reason: None,
        findings: Vec::new(),
        enrich_items: Vec::new(),
        executions: Vec::new(),
        warnings: Vec::new(),
    };

    if state.is_safe_mode() {
        report
            .warnings
            .push("Safe Mode is active; all plugin hooks were skipped.".to_string());
        return Ok(report);
    }

    let hooks = collect_sorted_hooks(state, Some(&event))?;
    if hooks.is_empty() {
        return Ok(report);
    }

    let is_before = event.starts_with("before:");
    let is_check = event.starts_with("check:");
    let is_enrich = event.starts_with("enrich:");
    let is_after = event.starts_with("after:");

    // Project minimal `{mpn, footprint, value}` for `enrich:*` hooks so sensitive fields never cross into plugins.
    let effective_payload = if is_enrich {
        Some(project_enrich_minimal_payload(req.payload.as_ref()))
    } else {
        req.payload.clone()
    };

    let ir_snapshot = req.ir_override.clone().unwrap_or_else(|| json!({}));

    // Track `check:*` deduplicated findings by `(ruleId, objectKey)` keeping highest severity.
    let mut check_dedup_index: HashMap<(String, String), (u8, usize)> = HashMap::new();
    let mut check_findings: Vec<Value> = Vec::new();

    for hook in hooks {
        let key = HookKey {
            plugin_id: hook.record.plugin_id.clone(),
            event: hook.event.clone(),
            command: hook.command_id.clone(),
        };

        // Circuit breaker check
        if hook.tripped {
            report.warnings.push(format!(
                "Skipped hook {}:{} because circuit breaker is tripped ({} consecutive failures).",
                hook.record.plugin_id, hook.command_id, hook.consecutive_failures
            ));
            report.executions.push(HookExecutionItemDto {
                plugin_id: hook.record.plugin_id,
                command: hook.command_id,
                status: "skipped_tripped".to_string(),
                elapsed_ms: 0,
                output: None,
                error: Some("Circuit breaker tripped".to_string()),
            });
            continue;
        }

        // `after:*` idempotency dedup by `operationId`
        if is_after {
            if let Some(op_id) = req
                .operation_id
                .as_deref()
                .map(str::trim)
                .filter(|s| !s.is_empty())
            {
                let already_ran = state
                    .hooks
                    .lock()
                    .map(|mut s| s.check_and_mark_after_idempotent(op_id, &key))
                    .unwrap_or(false);
                if already_ran {
                    report.executions.push(HookExecutionItemDto {
                        plugin_id: hook.record.plugin_id,
                        command: hook.command_id,
                        status: "skipped_idempotent".to_string(),
                        elapsed_ms: 0,
                        output: None,
                        error: None,
                    });
                    continue;
                }
            }
        }

        // Verify plugin integrity & read entry bytes
        let exec_res = (|| -> CommandResult<super::sandbox::SandboxExecResult> {
            verify_plugin_integrity_before_load(&hook.record)?;
            let entry_bytes = read_safe_plugin_file(&hook.record, &hook.entry_rel)?;
            let mut budget = SandboxResourceBudget::default();
            budget.timeout_ms = hook.timeout_ms;
            let sb_req = SandboxExecRequest {
                plugin_id: hook.record.plugin_id.clone(),
                plugin_digest: hook.record.package_digest.clone(),
                entry_bytes,
                command_id: hook.command_id.clone(),
                args: json!({}),
                ir_snapshot: ir_snapshot.clone(),
                hook_event: Some(event.clone()),
                payload: effective_payload.clone(),
                budget,
            };
            let sb = state.sandboxes.lock().map_err(|_| {
                CommandError::new("SANDBOX_LOCK_POISONED", "Sandbox registry lock poisoned.", "")
            })?;
            let engine = sb.get(PluginRuntime::Quickjs).ok_or_else(|| {
                CommandError::new(
                    "SANDBOX_ENGINE_UNAVAILABLE",
                    "QuickJS-ng sandbox engine is unavailable.",
                    "",
                )
            })?;
            engine.execute_managed(&sb_req)
        })();

        match exec_res {
            Ok(res) => {
                if let Ok(mut sched) = state.hooks.lock() {
                    sched.record_success(&key);
                }

                let mut item_status = "ok".to_string();

                if is_before {
                    if let Some((allow, reason)) = parse_before_decision(res.decision.as_ref()) {
                        if !allow {
                            item_status = "blocked".to_string();
                            report.blocked = true;
                            if report.block_reason.is_none() {
                                report.block_reason = Some(reason.unwrap_or_else(|| {
                                    format!(
                                        "Blocked by hook {}:{}",
                                        hook.record.plugin_id, hook.command_id
                                    )
                                }));
                            }
                        }
                    }
                } else if is_check {
                    let raw_findings = extract_findings_from_output(&res.raw_output);
                    for mut finding in raw_findings {
                        if let Some(map) = finding.as_object_mut() {
                            map.entry("sourcePluginId".to_string())
                                .or_insert_with(|| Value::String(hook.record.plugin_id.clone()));
                        }
                        let rule_id = finding
                            .get("ruleId")
                            .and_then(Value::as_str)
                            .unwrap_or("")
                            .to_string();
                        let obj_key = finding
                            .get("objectKey")
                            .and_then(Value::as_str)
                            .unwrap_or("")
                            .to_string();
                        let sev_rank = severity_rank(
                            finding.get("severity").and_then(Value::as_str).unwrap_or("info"),
                        );
                        if !rule_id.is_empty() && !obj_key.is_empty() {
                            let dkey = (rule_id, obj_key);
                            if let Some((existing_rank, idx)) = check_dedup_index.get_mut(&dkey) {
                                if sev_rank > *existing_rank {
                                    *existing_rank = sev_rank;
                                    check_findings[*idx] = finding;
                                }
                            } else {
                                let idx = check_findings.len();
                                check_findings.push(finding);
                                check_dedup_index.insert(dkey, (sev_rank, idx));
                            }
                        } else {
                            check_findings.push(finding);
                        }
                    }
                } else if is_enrich {
                    let raw_items = res
                        .items
                        .as_deref()
                        .or_else(|| res.raw_output.get("items").and_then(Value::as_array).map(Vec::as_slice))
                        .unwrap_or(&[]);
                    for raw_item in raw_items.iter().take(32) {
                        if let Some(obj) = raw_item.as_object() {
                            let label = obj
                                .get("label")
                                .and_then(Value::as_str)
                                .unwrap_or("")
                                .trim()
                                .to_string();
                            let value = obj
                                .get("value")
                                .and_then(Value::as_str)
                                .map(String::from)
                                .unwrap_or_else(|| {
                                    obj.get("value")
                                        .filter(|v| !v.is_null())
                                        .map(|v| v.to_string())
                                        .unwrap_or_default()
                                });
                            if label.is_empty() && value.is_empty() {
                                continue;
                            }
                            report.enrich_items.push(HookEnrichItemDto {
                                source_plugin_id: hook.record.plugin_id.clone(),
                                label,
                                value,
                                badge: obj.get("badge").and_then(Value::as_str).map(String::from),
                                link: obj.get("link").and_then(Value::as_str).map(String::from),
                            });
                        }
                    }
                }

                report.executions.push(HookExecutionItemDto {
                    plugin_id: hook.record.plugin_id,
                    command: hook.command_id,
                    status: item_status,
                    elapsed_ms: res.elapsed_ms,
                    output: Some(res.raw_output),
                    error: None,
                });

                // Fail-closed short-circuit on `before:*` block
                if is_before && report.blocked {
                    break;
                }
            }
            Err(err) => {
                let count = state
                    .hooks
                    .lock()
                    .map(|mut sched| sched.record_failure(&key))
                    .unwrap_or(1);

                let status_str = if err.code == "SANDBOX_TIMEOUT" {
                    "timeout"
                } else {
                    "error"
                };
                let err_msg = if err.detail.is_empty() {
                    format!("[{}] {}", err.code, err.message)
                } else {
                    format!("[{}] {}: {}", err.code, err.message, err.detail)
                };

                report.warnings.push(format!(
                    "Hook {}:{} failed ({}/{}) : {}",
                    hook.record.plugin_id,
                    hook.command_id,
                    count,
                    CIRCUIT_BREAKER_THRESHOLD,
                    err_msg
                ));

                report.executions.push(HookExecutionItemDto {
                    plugin_id: hook.record.plugin_id.clone(),
                    command: hook.command_id.clone(),
                    status: status_str.to_string(),
                    elapsed_ms: 0,
                    output: None,
                    error: Some(err_msg.clone()),
                });

                // Mandatory `before:*` hooks MUST fail closed on error or timeout!
                if is_before && hook.mandatory {
                    report.blocked = true;
                    report.block_reason = Some(format!(
                        "Mandatory hook {}:{} failed (fail-closed): {}",
                        hook.record.plugin_id, hook.command_id, err_msg
                    ));
                    break;
                }
                // `after:*` and `enrich:*` never block or roll back committed designs.
            }
        }
    }

    report.findings = check_findings;
    Ok(report)
}

/// Exposes a guard lock helper solely for testing `HOOK_RECURSION_BLOCKED`.
#[cfg(test)]
pub fn simulate_active_hook_depth_for_test(state: &ExtensionRuntimeState) -> impl Drop {
    let counter = state.hooks.lock().unwrap().depth_counter();
    counter.fetch_add(1, Ordering::SeqCst);
    RecursionDepthGuard { counter }
}

fn matches_supported_hook_prefix(event: &str) -> bool {
    event.starts_with("before:")
        || event.starts_with("after:")
        || event.starts_with("enrich:")
        || event.starts_with("check:")
}

fn default_timeout_for_event(event: &str) -> u64 {
    if event.starts_with("enrich:") {
        DEFAULT_ENRICH_TIMEOUT_MS
    } else if event.starts_with("before:") {
        DEFAULT_BEFORE_TIMEOUT_MS
    } else if event.starts_with("check:") {
        DEFAULT_CHECK_TIMEOUT_MS
    } else {
        DEFAULT_AFTER_TIMEOUT_MS
    }
}

/// Strictly projects ONLY `{ mpn, footprint, value }` for `enrich:*` hooks (privacy boundary).
pub fn project_enrich_minimal_payload(payload: Option<&Value>) -> Value {
    let mut out = Map::new();
    let src = payload.and_then(Value::as_object).and_then(|obj| {
        obj.get("part")
            .and_then(Value::as_object)
            .or(Some(obj))
    });
    if let Some(map) = src {
        for key in ["mpn", "footprint", "value"] {
            if let Some(val) = map.get(key) {
                out.insert(key.to_string(), val.clone());
            } else {
                out.insert(key.to_string(), Value::String(String::new()));
            }
        }
    } else {
        out.insert("mpn".to_string(), Value::String(String::new()));
        out.insert("footprint".to_string(), Value::String(String::new()));
        out.insert("value".to_string(), Value::String(String::new()));
    }
    Value::Object(out)
}

fn parse_before_decision(decision: Option<&Value>) -> Option<(bool, Option<String>)> {
    let obj = decision?.as_object()?;
    let reason = obj
        .get("reason")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(String::from);

    if let Some(allow) = obj.get("allow").and_then(Value::as_bool) {
        return Some((allow, reason));
    }
    if let Some(action) = obj.get("action").and_then(Value::as_str) {
        let lower = action.trim().to_ascii_lowercase();
        let allow = !matches!(lower.as_str(), "block" | "deny" | "reject");
        return Some((allow, reason));
    }
    None
}

fn extract_findings_from_output(raw: &Value) -> Vec<Value> {
    if let Some(arr) = raw.get("findings").and_then(Value::as_array) {
        return arr.clone();
    }
    if let Some(arr) = raw
        .get("report")
        .and_then(|r| r.get("findings"))
        .and_then(Value::as_array)
    {
        return arr.clone();
    }
    Vec::new()
}

fn severity_rank(sev: &str) -> u8 {
    match sev.trim().to_ascii_lowercase().as_str() {
        "error" | "critical" => 3,
        "warning" | "warn" => 2,
        "info" => 1,
        _ => 0,
    }
}
