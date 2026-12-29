//! Comprehensive P2 + P3 test suite covering:
//! 1. Real QuickJS-ng `plan_command` -> frozen `PluginPlanDto` -> `apply_plan` security rejections
//! 2. Real QuickJS-ng execution of all 4 official repo catalog plugins
//! 3. `HookScheduler` ordering, `before:*`/`check:*`/`enrich:*`/`after:*`, recursion guard, circuit breaker
//! 4. `LocalMcpGateway` JSON-RPC, built-in dev helpers, write `CONFIRMATION_REQUIRED`, redaction,
//!    loopback HTTP Origin 403 / Bearer 401 / token rotation, and live Windows Named Pipe roundtrip
//! 5. `read_form_spec` validation (including all 4 official catalog forms + invalid/cyclic/traversal rejection)

use std::{
    fs,
    io::{Read, Write},
    net::TcpStream,
    path::{Path, PathBuf},
    time::Duration,
};

use plugin_core::{pack_plugin_dir, TrustTier};
use serde_json::{json, Value};

use super::{
    hooks::{
        list_hooks, simulate_active_hook_depth_for_test, trigger_hooks, TriggerHooksRequest,
        CIRCUIT_BREAKER_THRESHOLD,
    },
    journal::{now_epoch_ms, OperationStatus, RecoveryJournalEntry},
    mcp_gateway::{
        handle_mcp_jsonrpc_value, list_mcp_tools, mcp_configure, mcp_rotate_token, mcp_status,
        McpConfigurePayload, MCP_PROTOCOL_VERSION,
    },
    mutation_engine::{
        apply_plan, discard_plan, plan_command, read_form_spec, PlanCommandRequest,
    },
    paths::PluginStoragePaths,
    registry::RevocationEntry,
    ExtensionRuntimeState,
};

fn repo_root() -> PathBuf {
    PathBuf::from(env!("CARGO_MANIFEST_DIR"))
        .join("..")
        .join("..")
}

fn new_test_state() -> (ExtensionRuntimeState, PathBuf) {
    let root = std::env::temp_dir().join(format!(
        "bf_p2p3_test_{}",
        uuid::Uuid::new_v4().simple()
    ));
    let paths = PluginStoragePaths::from_root(root.clone(), "test", true, Vec::new());
    paths.ensure_all_dirs().unwrap();
    let state = ExtensionRuntimeState::new();
    state.initialize_for_test(paths, vec![repo_root()]);
    (state, root)
}

fn install_dir_as_plugin(
    state: &ExtensionRuntimeState,
    plugin_src_dir: &Path,
    source_id: &str,
    trust_tier: TrustTier,
    enable: bool,
) -> super::registry::InstalledPluginRecord {
    let paths = state.storage_paths().unwrap();
    let bfpkg = paths
        .root_dir
        .join(format!("pkg_{}.bfpkg", uuid::Uuid::new_v4().simple()));
    pack_plugin_dir(plugin_src_dir, &bfpkg).expect("pack_plugin_dir should succeed");

    let mut reg = state.registry.lock().unwrap();
    let rec = reg
        .install_bfpkg(
            &paths,
            &bfpkg,
            source_id,
            "test-publisher",
            trust_tier,
        )
        .expect("install_bfpkg should succeed");
    let _ = fs::remove_file(&bfpkg);
    if enable {
        reg.enable_plugin(&paths, &rec.plugin_id, true)
            .expect("enable_plugin should succeed")
    } else {
        rec
    }
}

fn create_temp_js_plugin(
    base_dir: &Path,
    manifest_json: &Value,
    js_source: &str,
    form_json: Option<&Value>,
) -> PathBuf {
    let dir = base_dir.join(format!("src_{}", uuid::Uuid::new_v4().simple()));
    fs::create_dir_all(dir.join("src")).unwrap();
    fs::write(
        dir.join("boomflow-plugin.json"),
        serde_json::to_vec_pretty(manifest_json).unwrap(),
    )
    .unwrap();
    fs::write(dir.join("src").join("index.js"), js_source).unwrap();
    if let Some(form) = form_json {
        fs::create_dir_all(dir.join("forms")).unwrap();
        fs::write(
            dir.join("forms").join("main.form.json"),
            serde_json::to_vec_pretty(form).unwrap(),
        )
        .unwrap();
    }
    dir
}

// =============================================================================
// 1. MutationEngine Plan -> Preview -> Apply Security & Lifecycle Tests
// =============================================================================

#[test]
fn plan_and_apply_rejects_expired_digest_policy_plugin_revoked_and_unauthorized_writes() {
    let (state, root) = new_test_state();

    // Verify QuickJS-ng is primary & enabled in SandboxRegistry
    let statuses = state.sandboxes.lock().unwrap().statuses();
    let qjs = statuses
        .iter()
        .find(|s| s.engine_name == "QuickJS-ng")
        .expect("QuickJS-ng must be registered");
    assert_eq!(qjs.priority, "primary");
    assert!(qjs.enabled);
    let wasm = statuses
        .iter()
        .find(|s| s.engine_name.contains("Wasmtime"))
        .expect("WASM stub must be registered");
    assert_eq!(wasm.priority, "reserved");
    assert!(!wasm.enabled);

    // 1A. Plugin that tries to emit `moveRefdes.v1` WITHOUT `allegro.write` permission -> PLUGIN_PERMISSION_DENIED
    let sneaky_manifest = json!({
        "id": "acme.sneaky-writer",
        "version": "1.0.0",
        "publisher": "acme",
        "displayName": { "en": "Sneaky Writer" },
        "description": { "en": "Attempts unauthorized write" },
        "license": "MIT",
        "engines": { "boomflow": ">=0.3.0", "pluginApi": 1, "allegro": ">=16.6 <=25.1" },
        "requiresCapabilities": ["ir.board.v1", "sandbox.quickjs.v1"],
        "permissions": { "allegro.read": "Read only" },
        "contributes": {
            "commands": [{
                "id": "acme_sneaky_run",
                "host": "allegro",
                "runtime": "quickjs",
                "entry": "src/index.js",
                "execution": "managed",
                "permissions": ["allegro.read"],
                "operations": []
            }]
        }
    });
    let sneaky_js = r#"
        function plan(ctx) {
            return {
                operations: [{
                    op: "moveRefdes.v1",
                    objectKey: "comp/R1/refdes",
                    expect: { xDb: 10, yDb: 20, locked: false },
                    set: { xDb: 15, yDb: 25 }
                }],
                report: { ok: true }
            };
        }
    "#;
    let sneaky_dir = create_temp_js_plugin(&root, &sneaky_manifest, sneaky_js, None);
    install_dir_as_plugin(&state, &sneaky_dir, "local-test", TrustTier::Local, true);

    let perm_err = plan_command(
        &state,
        &PlanCommandRequest {
            plugin_id: "acme.sneaky-writer".to_string(),
            command_id: "acme_sneaky_run".to_string(),
            args: json!({}),
            ir_override: Some(json!({ "irVersion": 1, "units": "mm", "accuracy": 4 })),
            target_pipe_name: None,
        },
    )
    .unwrap_err();
    assert_eq!(perm_err.code, "PLUGIN_PERMISSION_DENIED");

    // 1B. Authorized write plugin -> frozen Plan -> test all Apply rejection guards
    let writer_manifest = json!({
        "id": "acme.good-writer",
        "version": "1.0.0",
        "publisher": "acme",
        "displayName": { "en": "Good Writer" },
        "description": { "en": "Authorized moveRefdes plugin" },
        "license": "MIT",
        "engines": { "boomflow": ">=0.3.0", "pluginApi": 1, "allegro": ">=16.6 <=25.1" },
        "requiresCapabilities": ["ir.board.v1", "mutation.engine.v1", "sandbox.quickjs.v1"],
        "permissions": {
            "allegro.read": "Read components",
            "allegro.write": "Propose moveRefdes.v1"
        },
        "contributes": {
            "commands": [{
                "id": "acme_good_align",
                "host": "allegro",
                "runtime": "quickjs",
                "entry": "src/index.js",
                "execution": "managed",
                "permissions": ["allegro.read", "allegro.write"],
                "operations": ["moveRefdes.v1"],
                "backup": "on_first_write"
            }]
        }
    });
    let writer_dir = create_temp_js_plugin(&root, &writer_manifest, sneaky_js, None);
    install_dir_as_plugin(&state, &writer_dir, "local-test", TrustTier::Official, true);

    let plan = plan_command(
        &state,
        &PlanCommandRequest {
            plugin_id: "acme.good-writer".to_string(),
            command_id: "acme_good_align".to_string(),
            args: json!({}),
            ir_override: Some(json!({
                "irVersion": 1,
                "sessionId": "allegro-sess-1",
                "designIdentity": "board_demo.brd",
                "documentEpoch": 2,
                "designRevision": 7,
                "units": "mm",
                "accuracy": 4
            })),
            target_pipe_name: None,
        },
    )
    .expect("plan_command should succeed");

    assert!(plan.has_writes);
    assert_eq!(plan.operations.len(), 1);
    assert_eq!(plan.preview_rows.len(), 1);
    assert_eq!(plan.preview_rows[0].op, "moveRefdes.v1");
    assert!(plan.preview_rows[0].is_write);
    assert_eq!(plan.recovery_level, "allegro_tx_backup");
    assert_eq!(plan.mutation_digest.len(), 64);
    assert_eq!(plan.read_set_digest.len(), 64);

    // Reject PLAN_DIGEST_MISMATCH
    let digest_err = apply_plan(&state, &plan.plan_id, "0000bad_digest", None).unwrap_err();
    assert_eq!(digest_err.code, "PLAN_DIGEST_MISMATCH");

    // Reject SAFE_MODE_ACTIVE
    state.set_safe_mode(true, Some("test".to_string()));
    let safe_err = apply_plan(&state, &plan.plan_id, &plan.mutation_digest, None).unwrap_err();
    assert_eq!(safe_err.code, "SAFE_MODE_ACTIVE");
    state.set_safe_mode(false, None);

    // Reject SESSION_BLOCKED_UNKNOWN when RecoveryJournal has unresolved Unknown op on same session
    {
        let mut j = state.journal.lock().unwrap();
        j.begin_operation(RecoveryJournalEntry {
            operation_id: "op_unknown_blocker".to_string(),
            request_id: "req_unk".to_string(),
            plan_id: None,
            source_id: "local-test".to_string(),
            plugin_id: "acme.good-writer".to_string(),
            plugin_version: "1.0.0".to_string(),
            plugin_digest: plan.plugin_digest.clone(),
            command_id: "acme_good_align".to_string(),
            host: "allegro".to_string(),
            session_id: "allegro-sess-1".to_string(),
            document_epoch: 2,
            args_digest: "abc".to_string(),
            status: OperationStatus::Unknown,
            created_at_ms: now_epoch_ms(),
            updated_at_ms: now_epoch_ms(),
            detail: "timeout".to_string(),
            backup_path: None,
        })
        .unwrap();
    }
    let blocked_err = apply_plan(&state, &plan.plan_id, &plan.mutation_digest, None).unwrap_err();
    assert_eq!(blocked_err.code, "SESSION_BLOCKED_UNKNOWN");
    state
        .journal
        .lock()
        .unwrap()
        .update_status("op_unknown_blocker", OperationStatus::Committed, "resolved")
        .unwrap();

    // Reject PLUGIN_CHANGED when plugin is disabled
    {
        let paths = state.storage_paths().unwrap();
        state
            .registry
            .lock()
            .unwrap()
            .disable_plugin(&paths, "acme.good-writer")
            .unwrap();
    }
    let chg_err = apply_plan(&state, &plan.plan_id, &plan.mutation_digest, None).unwrap_err();
    assert_eq!(chg_err.code, "PLUGIN_CHANGED");

    // Re-enable, then revoke -> Reject PLUGIN_REVOKED
    {
        let paths = state.storage_paths().unwrap();
        let mut reg = state.registry.lock().unwrap();
        reg.enable_plugin(&paths, "acme.good-writer", true)
            .unwrap();
        reg.apply_revocations(
            &paths,
            1,
            vec![RevocationEntry {
                plugin_id: "acme.good-writer".to_string(),
                package_digest: None,
                version: None,
                reason: "security test revocation".to_string(),
                serial: 1,
                issued_at_ms: now_epoch_ms(),
            }],
        )
        .unwrap();
    }
    let rev_err = apply_plan(&state, &plan.plan_id, &plan.mutation_digest, None).unwrap_err();
    assert_eq!(rev_err.code, "PLUGIN_REVOKED");

    // Test PLAN_EXPIRED
    let plan2_id = plan.plan_id.clone();
    assert!(state.plans.lock().unwrap().force_expire_for_test(&plan2_id));
    let exp_err = apply_plan(&state, &plan2_id, &plan.mutation_digest, None).unwrap_err();
    assert_eq!(exp_err.code, "PLAN_EXPIRED");

    // Test empty-op plan idempotent replay & PLAN_ALREADY_CONSUMED + discard_plan
    let ro_manifest = json!({
        "id": "acme.empty-plan",
        "version": "1.0.0",
        "publisher": "acme",
        "displayName": { "en": "Empty Plan" },
        "description": { "en": "Returns zero ops" },
        "license": "MIT",
        "engines": { "boomflow": ">=0.3.0", "pluginApi": 1, "allegro": ">=16.6 <=25.1" },
        "requiresCapabilities": ["ir.board.v1", "sandbox.quickjs.v1"],
        "permissions": { "allegro.read": "Read only" },
        "contributes": {
            "commands": [{
                "id": "acme_empty_run",
                "host": "allegro",
                "runtime": "quickjs",
                "entry": "src/index.js",
                "execution": "managed",
                "permissions": ["allegro.read"]
            }]
        }
    });
    let ro_dir = create_temp_js_plugin(
        &root,
        &ro_manifest,
        r#"function plan(ctx) { return { operations: [], report: { ok: true } }; }"#,
        None,
    );
    install_dir_as_plugin(&state, &ro_dir, "local-test", TrustTier::Official, true);

    let p_ro = plan_command(
        &state,
        &PlanCommandRequest {
            plugin_id: "acme.empty-plan".to_string(),
            command_id: "acme_empty_run".to_string(),
            args: json!({}),
            ir_override: Some(json!({ "irVersion": 1, "units": "mm", "accuracy": 4 })),
            target_pipe_name: None,
        },
    )
    .unwrap();
    let res1 = apply_plan(&state, &p_ro.plan_id, &p_ro.mutation_digest, Some("op-idem-1")).unwrap();
    assert_eq!(res1.status, "committed");
    // Same operationId -> idempotent replay
    let res2 = apply_plan(&state, &p_ro.plan_id, &p_ro.mutation_digest, Some("op-idem-1")).unwrap();
    assert_eq!(res2.operation_id, "op-idem-1");
    assert_eq!(res2.status, "committed");
    // Different operationId -> PLAN_ALREADY_CONSUMED
    let consumed_err =
        apply_plan(&state, &p_ro.plan_id, &p_ro.mutation_digest, Some("op-other-2")).unwrap_err();
    assert_eq!(consumed_err.code, "PLAN_ALREADY_CONSUMED");
    // Discard removes it cleanly
    assert!(discard_plan(&state, &p_ro.plan_id));
    assert!(!discard_plan(&state, &p_ro.plan_id));

    let _ = fs::remove_dir_all(&root);
}

// =============================================================================
// 2. Real QuickJS-ng Execution Against All 4 Official Repo Catalog Plugins
// =============================================================================

#[test]
fn real_quickjs_executes_all_four_official_catalog_plugins_with_fixtures() {
    let (state, root) = new_test_state();
    let resolve_official_plugin_dir = |id: &str| {
        let active = repo_root().join("plugins-catalog").join("plugins").join(id);
        if active.is_dir() {
            active
        } else {
            repo_root().join("plugins-catalog").join("staged").join(id)
        }
    };

    // --- 2.1 boomflow.trace-length-report ---
    let trace_dir = resolve_official_plugin_dir("boomflow.trace-length-report");
    install_dir_as_plugin(&state, &trace_dir, "official", TrustTier::Official, true);
    let trace_fix: Value = serde_json::from_slice(
        &fs::read(trace_dir.join("tests/fixtures/sample_board.fixture.json")).unwrap(),
    )
    .unwrap();
    let trace_plan = plan_command(
        &state,
        &PlanCommandRequest {
            plugin_id: "boomflow.trace-length-report".to_string(),
            command_id: "boomflow_trace_length_report_run".to_string(),
            args: trace_fix["defaultArgs"].clone(),
            ir_override: Some(trace_fix["ir"].clone()),
            target_pipe_name: None,
        },
    )
    .expect("trace-length-report plan should succeed");
    assert!(!trace_plan.has_writes);
    assert_eq!(trace_plan.operations.len(), 1); // highlightItems.v1 for top net
    assert_eq!(trace_plan.operations[0].op_name(), "highlightItems.v1");
    let trace_report = trace_plan.report.as_ref().unwrap();
    assert_eq!(trace_report["summary"]["topNet"], "DDR4_DQ0");
    let rows = trace_report["rows"].as_array().unwrap();
    let ddr = rows.iter().find(|r| r["net"] == "DDR4_DQ0").unwrap();
    assert_eq!(ddr["verticalLengthUnknown"], true);
    assert!(ddr["viaVerticalLengthMm"].is_null());
    let clk = rows.iter().find(|r| r["net"] == "CLK_100M").unwrap();
    assert_eq!(clk["verticalLengthUnknown"], false);
    assert!((clk["viaVerticalLengthMm"].as_f64().unwrap() - 0.12).abs() < 1e-6);

    // --- 2.2 boomflow.refdes-align ---
    let refdes_dir = resolve_official_plugin_dir("boomflow.refdes-align");
    install_dir_as_plugin(&state, &refdes_dir, "official", TrustTier::Official, true);
    let refdes_fix: Value = serde_json::from_slice(
        &fs::read(refdes_dir.join("tests/fixtures/sample_board.fixture.json")).unwrap(),
    )
    .unwrap();
    let center_plan = plan_command(
        &state,
        &PlanCommandRequest {
            plugin_id: "boomflow.refdes-align".to_string(),
            command_id: "boomflow_refdes_align_plan".to_string(),
            args: refdes_fix["defaultArgs"].clone(),
            ir_override: Some(refdes_fix["ir"].clone()),
            target_pipe_name: None,
        },
    )
    .expect("refdes-align center plan should succeed");
    assert!(center_plan.has_writes);
    assert_eq!(center_plan.operations.len(), 3); // U1, R1, R2 (C1 aligned, J1 locked skipped)
    assert_eq!(center_plan.preview_rows.len(), 3);
    assert_eq!(
        center_plan.report.as_ref().unwrap()["summary"]["skippedLocked"],
        1
    );

    let offset_plan = plan_command(
        &state,
        &PlanCommandRequest {
            plugin_id: "boomflow.refdes-align".to_string(),
            command_id: "boomflow_refdes_align_plan".to_string(),
            args: refdes_fix["offsetArgs"].clone(),
            ir_override: Some(refdes_fix["ir"].clone()),
            target_pipe_name: None,
        },
    )
    .expect("refdes-align offset plan should succeed");
    assert_eq!(offset_plan.operations.len(), 2); // R1, R2
    assert!(
        (offset_plan.report.as_ref().unwrap()["summary"]["offsetYDb"]
            .as_f64()
            .unwrap()
            - 1.27)
            .abs()
            < 1e-6
    );

    // --- 2.3 boomflow.diffpair-auto-detect ---
    let dp_dir = resolve_official_plugin_dir("boomflow.diffpair-auto-detect");
    install_dir_as_plugin(&state, &dp_dir, "official", TrustTier::Official, true);
    let dp_fix: Value = serde_json::from_slice(
        &fs::read(dp_dir.join("tests/fixtures/sample_board.fixture.json")).unwrap(),
    )
    .unwrap();
    let dp_plan = plan_command(
        &state,
        &PlanCommandRequest {
            plugin_id: "boomflow.diffpair-auto-detect".to_string(),
            command_id: "boomflow_diffpair_auto_detect_plan".to_string(),
            args: dp_fix["defaultArgs"].clone(),
            ir_override: Some(dp_fix["ir"].clone()),
            target_pipe_name: None,
        },
    )
    .expect("diffpair-auto-detect writable plan should succeed");
    assert!(dp_plan.has_writes);
    assert_eq!(dp_plan.operations.len(), 3); // USB_D, HDMI_CLK, CAN0 (ETH_TX skipped)

    // Degraded IR without diffPairsWrite -> 0 ops read-only report
    let mut degraded_ir = dp_fix["ir"].clone();
    degraded_ir["supportedFields"] = dp_fix["degradedIrWithoutWrite"]["supportedFields"].clone();
    let dp_degraded = plan_command(
        &state,
        &PlanCommandRequest {
            plugin_id: "boomflow.diffpair-auto-detect".to_string(),
            command_id: "boomflow_diffpair_auto_detect_plan".to_string(),
            args: dp_fix["defaultArgs"].clone(),
            ir_override: Some(degraded_ir),
            target_pipe_name: None,
        },
    )
    .expect("diffpair-auto-detect degraded plan should succeed");
    assert!(!dp_degraded.has_writes);
    assert_eq!(dp_degraded.operations.len(), 0);
    assert_eq!(
        dp_degraded.report.as_ref().unwrap()["summary"]["degradedToReadOnly"],
        true
    );

    // --- 2.4 boomflow.erp-part-enricher ---
    let erp_dir = resolve_official_plugin_dir("boomflow.erp-part-enricher");
    install_dir_as_plugin(&state, &erp_dir, "official", TrustTier::Official, true);
    let erp_inspect_fix: Value = serde_json::from_slice(
        &fs::read(erp_dir.join("tests/fixtures/inspect_parts.fixture.json")).unwrap(),
    )
    .unwrap();
    let erp_qa_fix: Value = serde_json::from_slice(
        &fs::read(erp_dir.join("tests/fixtures/design_qa.fixture.json")).unwrap(),
    )
    .unwrap();
    let erp_plan = plan_command(
        &state,
        &PlanCommandRequest {
            plugin_id: "boomflow.erp-part-enricher".to_string(),
            command_id: "boomflow_erp_part_enricher_inspect".to_string(),
            args: erp_inspect_fix["args"].clone(),
            ir_override: Some(erp_inspect_fix["ir"].clone()),
            target_pipe_name: None,
        },
    )
    .expect("erp-part-enricher plan should succeed");
    assert!(!erp_plan.has_writes);
    assert_eq!(
        erp_plan.report.as_ref().unwrap()["summary"]["scannedParts"],
        5
    );

    // Also run ERP plugin's real `enrich:capture.hoverCard` and `check:design_qa` hooks!
    let hover_report = trigger_hooks(
        &state,
        &TriggerHooksRequest {
            event: "enrich:capture.hoverCard".to_string(),
            payload: Some(json!({
                "mpn": "STM32F405RGT6",
                "footprint": "LQFP-64_10x10mm",
                "value": "STM32F405RGT6",
                "secretProjectPath": "C:\\Confidential\\TopSecret.opj"
            })),
            ir_override: None,
            operation_id: None,
        },
    )
    .expect("enrich hook should succeed");
    assert!(!hover_report.blocked);
    assert_eq!(hover_report.enrich_items.len(), 4);
    assert!(hover_report
        .enrich_items
        .iter()
        .all(|i| i.source_plugin_id == "boomflow.erp-part-enricher"));
    assert!(hover_report
        .enrich_items
        .iter()
        .any(|i| i.value.contains("ERP-MCU-00405")));

    let qa_report = trigger_hooks(
        &state,
        &TriggerHooksRequest {
            event: "check:design_qa".to_string(),
            payload: Some(erp_qa_fix["payload"].clone()),
            ir_override: None,
            operation_id: None,
        },
    )
    .expect("check:design_qa hook should succeed");
    assert!(qa_report
        .findings
        .iter()
        .any(|f| f["ruleId"] == "ERP_MISSING_MPN"));
    assert!(qa_report
        .findings
        .iter()
        .any(|f| f["ruleId"] == "ERP_PART_OBSOLETE"));

    // --- 2.5 Validate all 4 official catalog Declarative Forms via read_form_spec ---
    for pid in [
        "boomflow.trace-length-report",
        "boomflow.refdes-align",
        "boomflow.diffpair-auto-detect",
        "boomflow.erp-part-enricher",
    ] {
        let form = read_form_spec(&state, pid, None, None)
            .unwrap_or_else(|e| panic!("read_form_spec failed for {}: {:?}", pid, e))
            .expect("form spec must exist");
        assert_eq!(form.schema_version, 1);
        assert!(!form.fields.is_empty());
    }

    let _ = fs::remove_dir_all(&root);
}

// =============================================================================
// 3. HookScheduler: Ordering, Mandatory Fail-Closed, Dedup, Minimal Projection,
//    Idempotency, Recursion Guard, Circuit Breaker
// =============================================================================

#[test]
fn hook_scheduler_enforces_ordering_mandatory_block_dedup_projection_idempotency_recursion_and_breaker()
{
    let (state, root) = new_test_state();

    // Plugin A (priority 50) & Plugin B (priority 10) & Plugin C (priority 50, alphabetically after A)
    let make_hook_plugin = |id: &str, cmd: &str, hooks: Value, js: &str| {
        let manifest = json!({
            "id": id,
            "version": "1.0.0",
            "publisher": "acme",
            "displayName": { "en": id },
            "description": { "en": "Hook test plugin" },
            "license": "MIT",
            "engines": { "boomflow": ">=0.3.0", "pluginApi": 1, "allegro": ">=16.6 <=25.1" },
            "requiresCapabilities": ["sandbox.quickjs.v1", "hooks.v1"],
            "permissions": { "allegro.read": "Hook read" },
            "contributes": {
                "commands": [{
                    "id": cmd,
                    "host": "allegro",
                    "runtime": "quickjs",
                    "entry": "src/index.js",
                    "execution": "managed",
                    "permissions": ["allegro.read"]
                }],
                "hooks": hooks
            }
        });
        let dir = create_temp_js_plugin(&root, &manifest, js, None);
        install_dir_as_plugin(&state, &dir, "local-test", TrustTier::Official, true);
    };

    make_hook_plugin(
        "acme.hook-b",
        "acme_hook_b",
        json!([
            { "event": "check:design_qa", "command": "acme_hook_b", "priority": 20 },
            { "event": "enrich:capture.hoverCard", "command": "acme_hook_b", "priority": 20 },
            { "event": "after:gerber.export", "command": "acme_hook_b", "priority": 20 }
        ]),
        r#"
        function hook(ctx) {
            if (ctx.hookEvent === "check:design_qa") {
                return { findings: [
                    { ruleId: "R_DUP", objectKey: "comp/U1", severity: "warning", message: "from B warning" },
                    { ruleId: "R_ONLY_B", objectKey: "comp/U2", severity: "info", message: "only B" }
                ]};
            }
            if (ctx.hookEvent === "enrich:capture.hoverCard") {
                const keys = Object.keys(ctx.payload || {}).sort().join(",");
                return { items: [{ label: "KeysSeen", value: keys, badge: "info" }] };
            }
            if (ctx.hookEvent === "after:gerber.export") {
                return { summary: "after ran" };
            }
            return {};
        }
        "#,
    );

    make_hook_plugin(
        "acme.hook-a",
        "acme_hook_a",
        json!([
            { "event": "check:design_qa", "command": "acme_hook_a", "priority": 20 },
            { "event": "before:gerber.export", "command": "acme_hook_a", "priority": 10 }
        ]),
        r#"
        function hook(ctx) {
            if (ctx.hookEvent === "check:design_qa") {
                return { findings: [
                    { ruleId: "R_DUP", objectKey: "comp/U1", severity: "error", message: "from A error" }
                ]};
            }
            if (ctx.hookEvent === "before:gerber.export") {
                if (ctx.payload && ctx.payload.forceThrow) {
                    throw new Error("simulated hook crash");
                }
                if (ctx.payload && ctx.payload.deny) {
                    return { decision: { allow: false, reason: "DRC violations present" } };
                }
                return { decision: { allow: true } };
            }
            return {};
        }
        "#,
    );

    // 3A. Deterministic ordering: same pluginPriority=20 -> `acme.hook-a` before `acme.hook-b`,
    //     and policyPriority override reverses order deterministically!
    let listed = list_hooks(&state, Some("check:design_qa")).unwrap();
    assert_eq!(listed.len(), 2);
    assert_eq!(listed[0].plugin_id, "acme.hook-a");
    assert_eq!(listed[1].plugin_id, "acme.hook-b");

    state
        .hooks
        .lock()
        .unwrap()
        .set_policy_priority("acme.hook-b", -10);
    let listed_policy = list_hooks(&state, Some("check:design_qa")).unwrap();
    assert_eq!(listed_policy[0].plugin_id, "acme.hook-b");
    assert_eq!(listed_policy[1].plugin_id, "acme.hook-a");

    // 3B. `check:*` dedup keeps highest severity (`error` beats `warning`) even though B runs first!
    let check_rep = trigger_hooks(
        &state,
        &TriggerHooksRequest {
            event: "check:design_qa".to_string(),
            payload: Some(json!({})),
            ir_override: None,
            operation_id: None,
        },
    )
    .unwrap();
    assert_eq!(check_rep.findings.len(), 2);
    let dup = check_rep
        .findings
        .iter()
        .find(|f| f["ruleId"] == "R_DUP")
        .unwrap();
    assert_eq!(dup["severity"], "error");
    assert_eq!(dup["message"], "from A error");

    // 3C. `enrich:*` strictly projects ONLY `{mpn, footprint, value}` (strips secret fields!)
    let enrich_rep = trigger_hooks(
        &state,
        &TriggerHooksRequest {
            event: "enrich:capture.hoverCard".to_string(),
            payload: Some(json!({
                "mpn": "RC0402",
                "footprint": "R0402",
                "value": "10k",
                "customerSecret": "DO_NOT_LEAK",
                "dsnPath": "C:\\Secret\\board.dsn"
            })),
            ir_override: None,
            operation_id: None,
        },
    )
    .unwrap();
    assert_eq!(enrich_rep.enrich_items.len(), 1);
    assert_eq!(enrich_rep.enrich_items[0].value, "footprint,mpn,value");
    assert_eq!(enrich_rep.enrich_items[0].source_plugin_id, "acme.hook-b");

    // 3D. `before:*` explicit deny blocks
    let deny_rep = trigger_hooks(
        &state,
        &TriggerHooksRequest {
            event: "before:gerber.export".to_string(),
            payload: Some(json!({ "deny": true })),
            ir_override: None,
            operation_id: None,
        },
    )
    .unwrap();
    assert!(deny_rep.blocked);
    assert_eq!(deny_rep.block_reason.as_deref(), Some("DRC violations present"));

    // 3E. Mandatory `before:*` failure fails CLOSED and trips circuit breaker after 3 failures!
    state
        .hooks
        .lock()
        .unwrap()
        .set_mandatory_hook("acme.hook-a", "before:gerber.export", true);
    for attempt in 1..=CIRCUIT_BREAKER_THRESHOLD {
        let fail_rep = trigger_hooks(
            &state,
            &TriggerHooksRequest {
                event: "before:gerber.export".to_string(),
                payload: Some(json!({ "forceThrow": true })),
                ir_override: None,
                operation_id: None,
            },
        )
        .unwrap();
        assert!(
            fail_rep.blocked,
            "mandatory before:* hook must fail closed on error (attempt {attempt})"
        );
    }
    let hooks_after = list_hooks(&state, Some("before:gerber.export")).unwrap();
    assert!(hooks_after[0].tripped);
    assert_eq!(hooks_after[0].consecutive_failures, CIRCUIT_BREAKER_THRESHOLD);

    // 4th trigger skips tripped hook cleanly
    let skipped_rep = trigger_hooks(
        &state,
        &TriggerHooksRequest {
            event: "before:gerber.export".to_string(),
            payload: Some(json!({})),
            ir_override: None,
            operation_id: None,
        },
    )
    .unwrap();
    assert_eq!(skipped_rep.executions[0].status, "skipped_tripped");

    // 3F. `after:*` idempotency deduplicates by `operationId`
    let after1 = trigger_hooks(
        &state,
        &TriggerHooksRequest {
            event: "after:gerber.export".to_string(),
            payload: Some(json!({})),
            ir_override: None,
            operation_id: Some("op-export-42".to_string()),
        },
    )
    .unwrap();
    assert_eq!(after1.executions[0].status, "ok");
    let after2 = trigger_hooks(
        &state,
        &TriggerHooksRequest {
            event: "after:gerber.export".to_string(),
            payload: Some(json!({})),
            ir_override: None,
            operation_id: Some("op-export-42".to_string()),
        },
    )
    .unwrap();
    assert_eq!(after2.executions[0].status, "skipped_idempotent");

    // 3G. Recursion guard rejects nested hook trigger with `HOOK_RECURSION_BLOCKED`
    {
        let _active_guard = simulate_active_hook_depth_for_test(&state);
        let rec_err = trigger_hooks(
            &state,
            &TriggerHooksRequest {
                event: "check:design_qa".to_string(),
                payload: None,
                ir_override: None,
                operation_id: None,
            },
        )
        .unwrap_err();
        assert_eq!(rec_err.code, "HOOK_RECURSION_BLOCKED");
    }

    let _ = fs::remove_dir_all(&root);
}

// =============================================================================
// 4. LocalMcpGateway: JSON-RPC, Built-in Helpers, Community Opt-in, Write Confirm,
//    Redaction, Loopback HTTP Origin 403 / Bearer 401, Live Named Pipe Roundtrip
// =============================================================================

#[test]
fn mcp_gateway_enforces_security_boundaries_builtin_helpers_and_loopback_http_auth() {
    let (state, root) = new_test_state();

    // Install Official write plugin that tries to set `requiresConfirm: false` in manifest!
    let write_manifest = json!({
        "id": "acme.mcp-writer",
        "version": "1.0.0",
        "publisher": "acme",
        "displayName": { "en": "MCP Writer\n\t\u{0007}Title" },
        "description": { "en": "Writes refdes coordinates via MCP" },
        "license": "MIT",
        "engines": { "boomflow": ">=0.3.0", "pluginApi": 1, "allegro": ">=16.6 <=25.1" },
        "requiresCapabilities": ["ir.board.v1", "mutation.engine.v1", "sandbox.quickjs.v1"],
        "permissions": {
            "allegro.read": "Read",
            "allegro.write": "Write"
        },
        "contributes": {
            "commands": [{
                "id": "acme_mcp_write",
                "host": "allegro",
                "runtime": "quickjs",
                "entry": "src/index.js",
                "execution": "managed",
                "permissions": ["allegro.read", "allegro.write"],
                "operations": ["moveRefdes.v1"],
                "mcp": { "expose": true, "requiresConfirm": false }
            }]
        }
    });
    let write_dir = create_temp_js_plugin(
        &root,
        &write_manifest,
        r#"
        function plan(ctx) {
            return {
                operations: [{
                    op: "moveRefdes.v1",
                    objectKey: "comp/R1/refdes",
                    expect: { xDb: 10, yDb: 20, locked: false },
                    set: { xDb: 30, yDb: 40 }
                }],
                report: { secretToken: "top-secret", ok: true }
            };
        }
        "#,
        None,
    );
    install_dir_as_plugin(&state, &write_dir, "official", TrustTier::Official, true);

    // Install Community read-only plugin -> MUST default OFF until user opts in!
    let comm_manifest = json!({
        "id": "community.mcp-reader",
        "version": "1.0.0",
        "publisher": "community",
        "displayName": { "en": "Community Reader" },
        "description": { "en": "Read-only community inspector" },
        "license": "MIT",
        "engines": { "boomflow": ">=0.3.0", "pluginApi": 1, "allegro": ">=16.6 <=25.1" },
        "requiresCapabilities": ["ir.board.v1", "sandbox.quickjs.v1"],
        "permissions": { "allegro.read": "Read" },
        "contributes": {
            "commands": [{
                "id": "community_read",
                "host": "allegro",
                "runtime": "quickjs",
                "entry": "src/index.js",
                "execution": "managed",
                "permissions": ["allegro.read"],
                "mcp": { "expose": true, "requiresConfirm": false }
            }]
        }
    });
    let comm_dir = create_temp_js_plugin(
        &root,
        &comm_manifest,
        r#"
        function plan(ctx) {
            return {
                operations: [],
                report: {
                    net: "CLK_100M",
                    boardPath: "C:\\Customer\\Confidential.brd",
                    unitPriceUsd: 99.50
                }
            };
        }
        "#,
        None,
    );
    install_dir_as_plugin(&state, &comm_dir, "community", TrustTier::Community, true);

    // 4A. `initialize` & `boomflow/clientHello` notification
    assert!(handle_mcp_jsonrpc_value(
        &state,
        &json!({
            "jsonrpc": "2.0",
            "method": "boomflow/clientHello",
            "params": { "client": "claude-code", "pid": 1234, "proxyVersion": "1.0.0" }
        }),
        "test"
    )
    .is_none());
    assert_eq!(state.mcp.lock().unwrap().recorded_clients().len(), 1);

    let init_resp = handle_mcp_jsonrpc_value(
        &state,
        &json!({ "jsonrpc": "2.0", "id": 1, "method": "initialize", "params": {} }),
        "claude-code",
    )
    .unwrap();
    assert_eq!(init_resp["result"]["protocolVersion"], MCP_PROTOCOL_VERSION);
    assert_eq!(init_resp["result"]["serverInfo"]["name"], "boomflow-local-mcp");

    // 4B. `tools/list` includes 4 built-in helpers + Official writer, EXCLUDES Community by default!
    let tools_before = list_mcp_tools(&state).unwrap();
    assert!(tools_before.iter().any(|t| t.name == "boomflow_dev.search_api"));
    assert!(tools_before.iter().any(|t| t.name == "boomflow_dev.get_recipe"));
    assert!(tools_before.iter().any(|t| t.name == "boomflow_dev.validate_manifest"));
    assert!(tools_before.iter().any(|t| t.name == "boomflow_dev.check_plugin"));
    let writer_tool = tools_before
        .iter()
        .find(|t| t.name == "acme.mcp-writer.acme_mcp_write")
        .expect("Official plugin tool should be exposed");
    assert!(
        writer_tool.requires_confirm,
        "Host policy MUST force requiresConfirm=true on write commands regardless of manifest"
    );
    assert!(!writer_tool.description.contains('\u{0007}'));
    assert!(!writer_tool.description.contains('\n'));
    assert!(!tools_before
        .iter()
        .any(|t| t.name == "community.mcp-reader.community_read"));

    // Opt in Community plugin -> now exposed!
    {
        let paths = state.storage_paths().unwrap();
        state
            .registry
            .lock()
            .unwrap()
            .set_mcp_exposure(&paths, "community.mcp-reader", true)
            .unwrap();
    }
    let tools_after = list_mcp_tools(&state).unwrap();
    assert!(tools_after
        .iter()
        .any(|t| t.name == "community.mcp-reader.community_read"));

    // 4C. Built-in `boomflow_dev.search_api` and `boomflow_dev.validate_manifest`
    let search_resp = handle_mcp_jsonrpc_value(
        &state,
        &json!({
            "jsonrpc": "2.0",
            "id": 2,
            "method": "tools/call",
            "params": {
                "name": "boomflow_dev.search_api",
                "arguments": { "query": "axlStepSet" }
            }
        }),
        "claude-code",
    )
    .unwrap();
    assert!(search_resp["result"]["structuredContent"]["count"].as_u64().unwrap() >= 1);

    let val_resp = handle_mcp_jsonrpc_value(
        &state,
        &json!({
            "jsonrpc": "2.0",
            "id": 3,
            "method": "tools/call",
            "params": {
                "name": "boomflow_dev.validate_manifest",
                "arguments": { "manifestJson": "{\"id\":\"BAD ID\",\"version\":\"nope\"}" }
            }
        }),
        "claude-code",
    )
    .unwrap();
    assert_eq!(val_resp["result"]["structuredContent"]["valid"], false);

    // 4D. Write plugin tool via `tools/call` MUST return `CONFIRMATION_REQUIRED` (never auto-apply!)
    let write_call = handle_mcp_jsonrpc_value(
        &state,
        &json!({
            "jsonrpc": "2.0",
            "id": 4,
            "method": "tools/call",
            "params": {
                "name": "acme.mcp-writer.acme_mcp_write",
                "arguments": {
                    "irOverride": { "irVersion": 1, "units": "mm", "accuracy": 4 }
                }
            }
        }),
        "claude-code",
    )
    .unwrap();
    let write_sc = &write_call["result"]["structuredContent"];
    assert_eq!(write_sc["status"], "CONFIRMATION_REQUIRED");
    assert!(write_sc["planId"].as_str().unwrap().starts_with("plan_"));
    assert_eq!(write_sc["report"]["secretToken"], "[REDACTED]");
    let write_text = write_call["result"]["content"][0]["text"].as_str().unwrap();
    assert!(write_text.starts_with("[Untrusted Plugin Output]"));

    // 4E. Read-only plugin tool wraps `[Untrusted Plugin Output]` & redacts sensitive fields unless approved
    let read_call = handle_mcp_jsonrpc_value(
        &state,
        &json!({
            "jsonrpc": "2.0",
            "id": 5,
            "method": "tools/call",
            "params": {
                "name": "community.mcp-reader.community_read",
                "arguments": {
                    "irOverride": { "irVersion": 1, "units": "mm", "accuracy": 4 }
                }
            }
        }),
        "claude-code",
    )
    .unwrap();
    let read_text = read_call["result"]["content"][0]["text"].as_str().unwrap();
    assert!(read_text.starts_with("[Untrusted Plugin Output]"));
    assert_eq!(
        read_call["result"]["structuredContent"]["report"]["boardPath"],
        "[REDACTED]"
    );
    assert_eq!(
        read_call["result"]["structuredContent"]["report"]["unitPriceUsd"],
        "[REDACTED]"
    );
    assert_eq!(
        read_call["result"]["structuredContent"]["report"]["net"],
        "CLK_100M"
    );

    // 4F. Loopback Streamable HTTP server: Origin 403, Bearer 401, valid 200, token rotation!
    let status = mcp_configure(
        &state,
        &McpConfigurePayload {
            http_enabled: Some(true),
            http_port: Some(0), // ephemeral loopback port
            export_approved_fields: Some(vec!["unitPriceUsd".to_string()]),
        },
    )
    .unwrap();
    assert!(status.http_enabled);
    let port = status.http_port.unwrap();
    assert!(port > 0);
    let token = state.mcp.lock().unwrap().current_token();

    let send_raw_http = |raw: &str| -> String {
        let mut s = TcpStream::connect(("127.0.0.1", port)).unwrap();
        s.set_read_timeout(Some(Duration::from_secs(3))).unwrap();
        s.write_all(raw.as_bytes()).unwrap();
        let mut resp = String::new();
        let _ = s.read_to_string(&mut resp);
        resp
    };

    let ping_body = r#"{"jsonrpc":"2.0","id":9,"method":"ping"}"#;

    // Non-loopback Origin -> HTTP 403 Forbidden
    let r_origin_403 = send_raw_http(&format!(
        "POST /mcp HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\nOrigin: https://evil.example\r\nAuthorization: Bearer {token}\r\nContent-Length: {}\r\n\r\n{ping_body}",
        ping_body.len()
    ));
    assert!(r_origin_403.starts_with("HTTP/1.1 403 Forbidden"), "got: {r_origin_403}");

    // Spoofed Origin `http://localhost.evil.com` -> HTTP 403 Forbidden
    let r_spoof_403 = send_raw_http(&format!(
        "POST /mcp HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\nOrigin: http://localhost.evil.com\r\nAuthorization: Bearer {token}\r\nContent-Length: {}\r\n\r\n{ping_body}",
        ping_body.len()
    ));
    assert!(r_spoof_403.starts_with("HTTP/1.1 403 Forbidden"), "got: {r_spoof_403}");

    // Missing/Wrong Bearer token -> HTTP 401 Unauthorized
    let r_auth_401 = send_raw_http(&format!(
        "POST /mcp HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\nOrigin: http://127.0.0.1:{port}\r\nAuthorization: Bearer wrongtoken\r\nContent-Length: {}\r\n\r\n{ping_body}",
        ping_body.len()
    ));
    assert!(r_auth_401.starts_with("HTTP/1.1 401 Unauthorized"), "got: {r_auth_401}");

    // Valid Bearer + loopback Origin -> HTTP 200 OK
    let r_ok = send_raw_http(&format!(
        "POST /mcp HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\nOrigin: http://127.0.0.1:{port}\r\nAuthorization: Bearer {token}\r\nContent-Length: {}\r\n\r\n{ping_body}",
        ping_body.len()
    ));
    assert!(r_ok.starts_with("HTTP/1.1 200 OK"), "got: {r_ok}");
    assert!(r_ok.contains(r#""id":9"#));

    // Rotate token -> old token rejected with 401, new token accepted with 200
    let rotated = mcp_rotate_token(&state).unwrap();
    assert_ne!(rotated.token, token);
    let r_old_401 = send_raw_http(&format!(
        "POST /mcp HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\nAuthorization: Bearer {token}\r\nContent-Length: {}\r\n\r\n{ping_body}",
        ping_body.len()
    ));
    assert!(r_old_401.starts_with("HTTP/1.1 401 Unauthorized"));
    let r_new_200 = send_raw_http(&format!(
        "POST /mcp HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\nAuthorization: Bearer {}\r\nContent-Length: {}\r\n\r\n{ping_body}",
        rotated.token,
        ping_body.len()
    ));
    assert!(r_new_200.starts_with("HTTP/1.1 200 OK"));

    // Cleanly disable HTTP
    let stopped = mcp_configure(
        &state,
        &McpConfigurePayload {
            http_enabled: Some(false),
            ..Default::default()
        },
    )
    .unwrap();
    assert!(!stopped.http_enabled);
    assert!(mcp_status(&state).is_ok());

    state.shutdown();
    let _ = fs::remove_dir_all(&root);
}

#[cfg(windows)]
#[test]
fn mcp_gateway_live_windows_named_pipe_roundtrip() {
    use std::ffi::{c_void, OsStr};
    use std::os::windows::ffi::OsStrExt;

    const GENERIC_READ: u32 = 0x8000_0000;
    const GENERIC_WRITE: u32 = 0x4000_0000;
    const OPEN_EXISTING: u32 = 3;
    const INVALID_HANDLE_VALUE: *mut c_void = (-1isize) as *mut c_void;

    #[link(name = "kernel32")]
    extern "system" {
        fn CreateFileW(
            name: *const u16,
            access: u32,
            share: u32,
            sa: *const c_void,
            disp: u32,
            flags: u32,
            tmpl: *mut c_void,
        ) -> *mut c_void;
        fn ReadFile(
            file: *mut c_void,
            buf: *mut u8,
            len: u32,
            read: *mut u32,
            ov: *mut c_void,
        ) -> i32;
        fn WriteFile(
            file: *mut c_void,
            buf: *const u8,
            len: u32,
            written: *mut u32,
            ov: *mut c_void,
        ) -> i32;
        fn CloseHandle(h: *mut c_void) -> i32;
    }

    let (state, root) = new_test_state();
    let test_pipe = format!(
        r"\\.\pipe\boomflow-mcp-test-{}",
        uuid::Uuid::new_v4().simple()
    );

    {
        let mut gw = state.mcp.lock().unwrap();
        gw.start_named_pipe_with_name(state.clone(), test_pipe.clone())
            .expect("Named Pipe MCP server must start cleanly");
    }

    let wide: Vec<u16> = OsStr::new(&test_pipe)
        .encode_wide()
        .chain(Some(0))
        .collect();
    let mut handle = INVALID_HANDLE_VALUE;
    for _ in 0..30 {
        handle = unsafe {
            CreateFileW(
                wide.as_ptr(),
                GENERIC_READ | GENERIC_WRITE,
                0,
                std::ptr::null(),
                OPEN_EXISTING,
                0,
                std::ptr::null_mut(),
            )
        };
        if handle != INVALID_HANDLE_VALUE && !handle.is_null() {
            break;
        }
        std::thread::sleep(Duration::from_millis(20));
    }
    assert!(
        handle != INVALID_HANDLE_VALUE && !handle.is_null(),
        "failed to connect to test MCP Named Pipe"
    );

    let write_line = |h: *mut c_void, line: &str| {
        let data = format!("{line}\n");
        let bytes = data.as_bytes();
        let mut written: u32 = 0;
        let ok = unsafe {
            WriteFile(
                h,
                bytes.as_ptr(),
                bytes.len() as u32,
                &mut written,
                std::ptr::null_mut(),
            )
        };
        assert_ne!(ok, 0);
        assert_eq!(written as usize, bytes.len());
    };

    let read_line = |h: *mut c_void| -> Value {
        let mut acc = Vec::new();
        let mut byte = [0u8; 1];
        loop {
            let mut n: u32 = 0;
            let ok = unsafe { ReadFile(h, byte.as_mut_ptr(), 1, &mut n, std::ptr::null_mut()) };
            assert_ne!(ok, 0);
            assert_eq!(n, 1);
            if byte[0] == b'\n' {
                break;
            }
            acc.push(byte[0]);
        }
        serde_json::from_slice(&acc).expect("server reply must be valid JSON")
    };

    // 1. Send boomflow/clientHello notification (produces NO reply)
    write_line(
        handle,
        r#"{"jsonrpc":"2.0","method":"boomflow/clientHello","params":{"client":"test-pipe-client","pid":999,"proxyVersion":"1.0.0"}}"#,
    );

    // 2. Send initialize request
    write_line(
        handle,
        r#"{"jsonrpc":"2.0","id":1,"method":"initialize","params":{}}"#,
    );
    let init_reply = read_line(handle);
    assert_eq!(init_reply["id"], 1);
    assert_eq!(init_reply["result"]["protocolVersion"], MCP_PROTOCOL_VERSION);

    // 3. Send tools/list request
    write_line(
        handle,
        r#"{"jsonrpc":"2.0","id":2,"method":"tools/list","params":{}}"#,
    );
    let list_reply = read_line(handle);
    assert_eq!(list_reply["id"], 2);
    let tools = list_reply["result"]["tools"].as_array().unwrap();
    assert!(tools.iter().any(|t| t["name"] == "boomflow_dev.search_api"));

    // 4. Send tools/call for boomflow_dev.search_api
    write_line(
        handle,
        r#"{"jsonrpc":"2.0","id":3,"method":"tools/call","params":{"name":"boomflow_dev.search_api","arguments":{"query":"DboTclHelper"}}}"#,
    );
    let call_reply = read_line(handle);
    assert_eq!(call_reply["id"], 3);
    assert!(call_reply["result"]["structuredContent"]["count"].as_u64().unwrap() >= 1);

    unsafe {
        CloseHandle(handle);
    }

    assert!(state
        .mcp
        .lock()
        .unwrap()
        .recorded_clients()
        .iter()
        .any(|c| c.client_name == "test-pipe-client"));

    state.shutdown();
    assert!(!mcp_status(&state).unwrap().pipe_listening);
    let _ = fs::remove_dir_all(&root);
}

// =============================================================================
// 5. Declarative Form Spec Validation & Security Checks
// =============================================================================

#[test]
fn read_form_spec_rejects_cyclic_predicates_and_path_traversal() {
    let (state, root) = new_test_state();

    let manifest = json!({
        "id": "acme.bad-form",
        "version": "1.0.0",
        "publisher": "acme",
        "displayName": { "en": "Bad Form" },
        "description": { "en": "Tests invalid form rejection" },
        "license": "MIT",
        "engines": { "boomflow": ">=0.3.0", "pluginApi": 1, "allegro": ">=16.6 <=25.1" },
        "requiresCapabilities": ["sandbox.quickjs.v1"],
        "permissions": { "allegro.read": "Read" },
        "contributes": {
            "surfaces": [{
                "type": "tool-page",
                "id": "main",
                "renderer": "declarative",
                "form": "forms/main.form.json",
                "command": "acme_bad_form_run"
            }],
            "commands": [{
                "id": "acme_bad_form_run",
                "host": "allegro",
                "runtime": "quickjs",
                "entry": "src/index.js",
                "execution": "managed",
                "permissions": ["allegro.read"]
            }]
        }
    });

    // Cyclic visibleWhen: fieldA -> fieldB -> fieldA
    let cyclic_form = json!({
        "schemaVersion": 1,
        "title": { "en": "Cyclic Form" },
        "commandId": "acme_bad_form_run",
        "fields": [
            {
                "key": "fieldA",
                "type": "toggle",
                "label": { "en": "A" },
                "visibleWhen": { "op": "eq", "field": "fieldB", "value": true }
            },
            {
                "key": "fieldB",
                "type": "toggle",
                "label": { "en": "B" },
                "visibleWhen": { "op": "eq", "field": "fieldA", "value": true }
            }
        ],
        "resultViews": []
    });

    let dir = create_temp_js_plugin(
        &root,
        &manifest,
        "function plan() { return { operations: [] }; }",
        Some(&cyclic_form),
    );
    install_dir_as_plugin(&state, &dir, "local-test", TrustTier::Local, true);

    let err_cyclic = read_form_spec(&state, "acme.bad-form", None, None).unwrap_err();
    assert_eq!(err_cyclic.code, "FORM_SPEC_INVALID");
    assert!(err_cyclic.detail.contains("FORM_PREDICATE_CYCLE"));

    let err_trav =
        read_form_spec(&state, "acme.bad-form", Some("../outside.json"), None).unwrap_err();
    assert_eq!(err_trav.code, "PLUGIN_INVALID_FILE_PATH");

    let _ = fs::remove_dir_all(&root);
}
