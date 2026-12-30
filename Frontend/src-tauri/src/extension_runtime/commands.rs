//! Tauri IPC command handlers for BoomFlow Extension Runtime (P0 + P1 + P2 + P3).

use std::path::PathBuf;

use base64::{engine::general_purpose::STANDARD as BASE64_STANDARD, Engine as _};
use plugin_core::TrustTier;
use serde::Deserialize;
use tauri::{AppHandle, Manager};

use crate::{
    bridge_pipe::{
        discover_all_v2_sessions, BridgeDiscoveryRecord, NamedPipeV2Client,
        DEFAULT_PIPE_CONNECT_TIMEOUT_MS,
    },
    error::{CommandError, CommandResult},
    util::run_blocking_command,
};

use super::{
    assets::{AssetUninstallRefCheckDto, RegisteredAssetDto},
    catalog::CatalogSourceDto,
    fs_proxy::{MAX_DIALOG_READ_BYTES, MAX_DIALOG_WRITE_BYTES},
    hooks::{
        list_hooks, trigger_hooks, HookExecutionReportDto, RegisteredHookDto, TriggerHooksRequest,
    },
    invoker::{
        cancel_inflight_command, invoke_plugin_command, PluginInvokePayload, PluginInvokeResult,
    },
    journal::{atomic_write_bytes, OperationStatus},
    marketplace::{
        install_from_marketplace, list_marketplace_items, refresh_marketplace,
        MarketplaceListResponse,
    },
    mcp_gateway::{
        list_mcp_tools, mcp_configure, mcp_rotate_token, mcp_status, McpConfigurePayload,
        McpGatewayStatusDto, McpRotateTokenResult, McpToolInfoDto,
    },
    mutation_engine::{
        apply_plan, discard_plan, highlight_items_direct, plan_command, read_form_spec,
        DeclarativeFormSpecDto, PlanCommandRequest, PluginApplyResultDto, PluginPlanDto,
    },
    paths::is_reparse_point,
    pick_session::{cancel_pick, start_pick, PickCancelRequest, PickStartRequest, PickStartResultDto},
    registry::{InstalledPluginRecord, LocalPluginInspection, RevocationEntry},
    virtual_form::{export_virtual_form_draft, ExportDraftRequest, VirtualFormDraftDto},
    webui::{
        authenticate_webui_session, handle_webui_rpc, PluginLogEntryDto, WebUiMountDto,
        WebUiRpcPayload, WebUiSessionManager,
    },
    ExtensionRuntimeState, PluginRuntimeOverview, SAFE_MODE_ARG,
};

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PluginPathPayload {
    pub path: String,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PluginEnablePayload {
    pub plugin_id: String,
    #[serde(default)]
    pub consent_confirmed: bool,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PluginIdPayload {
    pub plugin_id: String,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PluginMcpPayload {
    pub plugin_id: String,
    pub enabled: bool,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PluginUninstallPayload {
    pub plugin_id: String,
    #[serde(default)]
    pub delete_data: bool,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PluginSafeModePayload {
    pub enabled: bool,
    #[serde(default)]
    pub reason: Option<String>,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PluginReconcilePayload {
    pub operation_id: String,
    pub target_status: OperationStatus,
    #[serde(default)]
    pub reason: String,
    #[serde(default)]
    pub pipe_name: Option<String>,
    #[serde(default)]
    pub drop_queued: bool,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PluginRevocationBatchPayload {
    pub serial: u64,
    pub entries: Vec<RevocationEntry>,
}

#[derive(Debug, Clone, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MarketplaceListPayload {
    #[serde(default)]
    pub query: Option<String>,
    #[serde(default)]
    pub category: Option<String>,
    #[serde(default)]
    pub source_id: Option<String>,
}

#[derive(Debug, Clone, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MarketplaceRefreshPayload {
    #[serde(default)]
    pub source_id: Option<String>,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MarketplaceInstallPayload {
    pub source_id: String,
    pub plugin_id: String,
    #[serde(default)]
    pub version: Option<String>,
    #[serde(default)]
    pub consent_confirmed: bool,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AddCatalogSourcePayload {
    #[serde(default)]
    pub id: Option<String>,
    pub name: String,
    pub index_url: String,
    #[serde(default)]
    pub fallback_url: Option<String>,
    #[serde(default)]
    pub public_key: Option<String>,
    #[serde(default)]
    pub source_type: Option<String>,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RemoveCatalogSourcePayload {
    #[serde(alias = "id")]
    pub source_id: String,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SetCatalogSourceEnabledPayload {
    #[serde(alias = "id")]
    pub source_id: String,
    pub enabled: bool,
}

#[derive(Debug, Clone, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AssetListPayload {
    #[serde(default)]
    pub slot: Option<String>,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PluginReadFormSpecPayload {
    pub plugin_id: String,
    #[serde(default)]
    pub form_path: Option<String>,
    #[serde(default)]
    pub command_id: Option<String>,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PluginApplyPlanPayload {
    pub plan_id: String,
    pub confirm_plan_digest: String,
    #[serde(default)]
    pub operation_id: Option<String>,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PluginDiscardPlanPayload {
    pub plan_id: String,
}

#[derive(Debug, Clone, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PluginListHooksPayload {
    #[serde(default)]
    pub event: Option<String>,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WebUiMountPayload {
    pub plugin_id: String,
    #[serde(default)]
    pub surface_id: Option<String>,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WebUiUnmountPayload {
    pub session_nonce: String,
}

#[derive(Debug, Clone, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PluginGetLogsPayload {
    #[serde(default)]
    pub plugin_id: Option<String>,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PluginHighlightItemsPayload {
    pub plugin_id: String,
    pub host: String,
    pub object_keys: Vec<String>,
    #[serde(default)]
    pub color: Option<String>,
    #[serde(default = "default_true")]
    pub zoom: bool,
    #[serde(default)]
    pub target_pipe_name: Option<String>,
}

fn default_true() -> bool {
    true
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PluginCancelCommandPayload {
    pub plugin_id: String,
    #[serde(default)]
    pub operation_id: Option<String>,
    #[serde(default)]
    pub request_id: Option<String>,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WebUiReadPickedFilesPayload {
    pub session_nonce: String,
    pub channel_token: String,
    pub mount_generation: u64,
    pub paths: Vec<String>,
    #[serde(default = "default_true")]
    pub read_content: bool,
    #[serde(default)]
    pub encoding: Option<String>,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WebUiSaveDialogFilePayload {
    pub session_nonce: String,
    pub channel_token: String,
    pub mount_generation: u64,
    pub path: String,
    pub content: String,
    #[serde(default)]
    pub encoding: Option<String>,
}

#[tauri::command]
pub async fn plugin_get_runtime_overview(app: AppHandle) -> CommandResult<PluginRuntimeOverview> {
    run_blocking_command(move || {
        let state = app.state::<ExtensionRuntimeState>();
        Ok(state.overview())
    })
    .await
}

#[tauri::command]
pub async fn plugin_set_safe_mode(
    app: AppHandle,
    payload: PluginSafeModePayload,
) -> CommandResult<PluginRuntimeOverview> {
    run_blocking_command(move || {
        let state = app.state::<ExtensionRuntimeState>();
        state.set_safe_mode(payload.enabled, payload.reason);
        Ok(state.overview())
    })
    .await
}

#[tauri::command]
pub async fn plugin_restart_in_safe_mode(app: AppHandle) -> CommandResult<()> {
    let exe = std::env::current_exe().map_err(|err| {
        CommandError::new(
            "SAFE_MODE_RESTART_FAILED",
            "Failed to resolve BoomFlow executable path for Safe Mode restart.",
            err.to_string(),
        )
    })?;
    std::process::Command::new(exe)
        .arg(SAFE_MODE_ARG)
        .spawn()
        .map_err(|err| {
            CommandError::new(
                "SAFE_MODE_RESTART_FAILED",
                "Failed to spawn BoomFlow in Safe Mode.",
                err.to_string(),
            )
        })?;
    crate::lifecycle::request_app_quit(&app);
    Ok(())
}

#[tauri::command]
pub async fn plugin_inspect_local_bfpkg(
    app: AppHandle,
    payload: PluginPathPayload,
) -> CommandResult<LocalPluginInspection> {
    run_blocking_command(move || {
        let state = app.state::<ExtensionRuntimeState>();
        let reg = state.registry.lock().map_err(|_| {
            CommandError::new("PLUGIN_REGISTRY_LOCKED", "Plugin registry lock poisoned.", "")
        })?;
        reg.inspect_local_bfpkg(&PathBuf::from(&payload.path))
    })
    .await
}

#[tauri::command]
pub async fn plugin_install_local_bfpkg(
    app: AppHandle,
    payload: PluginPathPayload,
) -> CommandResult<InstalledPluginRecord> {
    run_blocking_command(move || {
        let state = app.state::<ExtensionRuntimeState>();
        let paths = state.storage_paths()?;
        let mut reg = state.registry.lock().map_err(|_| {
            CommandError::new("PLUGIN_REGISTRY_LOCKED", "Plugin registry lock poisoned.", "")
        })?;
        reg.install_bfpkg(
            &paths,
            &PathBuf::from(&payload.path),
            "local",
            "local-import",
            TrustTier::Local,
        )
    })
    .await
}

#[tauri::command]
pub async fn plugin_enable(
    app: AppHandle,
    payload: PluginEnablePayload,
) -> CommandResult<InstalledPluginRecord> {
    run_blocking_command(move || {
        let state = app.state::<ExtensionRuntimeState>();
        let paths = state.storage_paths()?;
        let mut reg = state.registry.lock().map_err(|_| {
            CommandError::new("PLUGIN_REGISTRY_LOCKED", "Plugin registry lock poisoned.", "")
        })?;
        let enabled = reg.enable_plugin(&paths, &payload.plugin_id, payload.consent_confirmed)?;
        if let Ok(mut hooks) = state.hooks.lock() {
            hooks.reset_plugin_failures(&payload.plugin_id);
        }
        Ok(enabled)
    })
    .await
}

#[tauri::command]
pub async fn plugin_disable(
    app: AppHandle,
    payload: PluginIdPayload,
) -> CommandResult<serde_json::Value> {
    run_blocking_command(move || {
        let state = app.state::<ExtensionRuntimeState>();
        let paths = state.storage_paths()?;
        let mut reg = state.registry.lock().map_err(|_| {
            CommandError::new("PLUGIN_REGISTRY_LOCKED", "Plugin registry lock poisoned.", "")
        })?;
        let (record, needs_eda_restart) = reg.disable_plugin(&paths, &payload.plugin_id)?;
        drop(reg);
        if let Ok(mut webui) = state.webui.lock() {
            webui.revoke_plugin_sessions(&payload.plugin_id);
        }
        Ok(serde_json::json!({
            "plugin": record,
            "needsEdaRestart": needs_eda_restart,
        }))
    })
    .await
}

#[tauri::command]
pub async fn plugin_set_mcp_exposure(
    app: AppHandle,
    payload: PluginMcpPayload,
) -> CommandResult<InstalledPluginRecord> {
    run_blocking_command(move || {
        let state = app.state::<ExtensionRuntimeState>();
        let paths = state.storage_paths()?;
        let mut reg = state.registry.lock().map_err(|_| {
            CommandError::new("PLUGIN_REGISTRY_LOCKED", "Plugin registry lock poisoned.", "")
        })?;
        reg.set_mcp_exposure(&paths, &payload.plugin_id, payload.enabled)
    })
    .await
}

#[tauri::command]
pub async fn plugin_uninstall(
    app: AppHandle,
    payload: PluginUninstallPayload,
) -> CommandResult<bool> {
    run_blocking_command(move || {
        let state = app.state::<ExtensionRuntimeState>();
        let paths = state.storage_paths()?;
        {
            let mut reg = state.registry.lock().map_err(|_| {
                CommandError::new("PLUGIN_REGISTRY_LOCKED", "Plugin registry lock poisoned.", "")
            })?;
            reg.uninstall_plugin(&paths, &payload.plugin_id, payload.delete_data)?;
        }
        if let Ok(mut assets) = state.assets.lock() {
            let _ = assets.remove_plugin_refs(&payload.plugin_id);
        }
        if let Ok(mut hooks) = state.hooks.lock() {
            hooks.reset_plugin_failures(&payload.plugin_id);
        }
        if let Ok(mut webui) = state.webui.lock() {
            webui.revoke_plugin_sessions(&payload.plugin_id);
        }
        Ok(true)
    })
    .await
}

#[tauri::command]
pub async fn plugin_invoke_command(
    app: AppHandle,
    payload: PluginInvokePayload,
) -> CommandResult<PluginInvokeResult> {
    run_blocking_command(move || {
        let state = app.state::<ExtensionRuntimeState>();
        invoke_plugin_command(&state, &payload)
    })
    .await
}

#[tauri::command]
pub async fn plugin_reconcile_operation(
    app: AppHandle,
    payload: PluginReconcilePayload,
) -> CommandResult<serde_json::Value> {
    run_blocking_command(move || {
        let state = app.state::<ExtensionRuntimeState>();
        let mut bridge_resp = serde_json::Value::Null;
        if let Some(ref pipe_name) = payload.pipe_name {
            let mut client =
                NamedPipeV2Client::connect(pipe_name, DEFAULT_PIPE_CONNECT_TIMEOUT_MS)?;
            let req_id = format!("rec_{}", uuid::Uuid::new_v4().simple());
            bridge_resp = client.send_reconcile(
                &req_id,
                Some(&payload.operation_id),
                &payload.reason,
                payload.drop_queued,
            )?;
        }
        let updated = {
            let mut journal = state.journal.lock().map_err(|_| {
                CommandError::new("JOURNAL_LOCKED", "Recovery journal lock poisoned.", "")
            })?;
            journal.update_status(&payload.operation_id, payload.target_status, &payload.reason)?
        };
        Ok(serde_json::json!({
            "operation": updated,
            "bridgeResponse": bridge_resp,
        }))
    })
    .await
}

#[tauri::command]
pub async fn plugin_apply_revocations(
    app: AppHandle,
    payload: PluginRevocationBatchPayload,
) -> CommandResult<Vec<String>> {
    run_blocking_command(move || {
        let state = app.state::<ExtensionRuntimeState>();
        let paths = state.storage_paths()?;
        let revoked = {
            let mut reg = state.registry.lock().map_err(|_| {
                CommandError::new("PLUGIN_REGISTRY_LOCKED", "Plugin registry lock poisoned.", "")
            })?;
            reg.apply_revocations(&paths, payload.serial, payload.entries)?
        };
        if !revoked.is_empty() {
            if let Ok(mut webui) = state.webui.lock() {
                for pid in &revoked {
                    webui.revoke_plugin_sessions(pid);
                }
            }
        }
        Ok(revoked)
    })
    .await
}

#[tauri::command]
pub async fn plugin_discover_v2_bridges(
    app: AppHandle,
) -> CommandResult<Vec<BridgeDiscoveryRecord>> {
    run_blocking_command(move || {
        let state = app.state::<ExtensionRuntimeState>();
        let paths = state.storage_paths()?;
        Ok(discover_all_v2_sessions(&paths.discovery_dir))
    })
    .await
}

#[tauri::command]
pub async fn plugin_marketplace_list(
    app: AppHandle,
    payload: Option<MarketplaceListPayload>,
) -> CommandResult<MarketplaceListResponse> {
    run_blocking_command(move || {
        let state = app.state::<ExtensionRuntimeState>();
        let p = payload.unwrap_or_default();
        list_marketplace_items(
            &state,
            p.query.as_deref(),
            p.category.as_deref(),
            p.source_id.as_deref(),
        )
    })
    .await
}

#[tauri::command]
pub async fn plugin_marketplace_refresh(
    app: AppHandle,
    payload: Option<MarketplaceRefreshPayload>,
) -> CommandResult<MarketplaceListResponse> {
    run_blocking_command(move || {
        let state = app.state::<ExtensionRuntimeState>();
        let p = payload.unwrap_or_default();
        refresh_marketplace(&state, p.source_id.as_deref())
    })
    .await
}

#[tauri::command]
pub async fn plugin_marketplace_install(
    app: AppHandle,
    payload: MarketplaceInstallPayload,
) -> CommandResult<InstalledPluginRecord> {
    run_blocking_command(move || {
        let state = app.state::<ExtensionRuntimeState>();
        install_from_marketplace(
            &state,
            &payload.source_id,
            &payload.plugin_id,
            payload.version.as_deref(),
            payload.consent_confirmed,
        )
    })
    .await
}

#[tauri::command]
pub async fn plugin_marketplace_add_source(
    app: AppHandle,
    payload: AddCatalogSourcePayload,
) -> CommandResult<CatalogSourceDto> {
    run_blocking_command(move || {
        let state = app.state::<ExtensionRuntimeState>();
        let _ = state.storage_paths()?;
        let mut cat = state.catalog.lock().map_err(|_| {
            CommandError::new("CATALOG_LOCK_POISONED", "Catalog client lock poisoned.", "")
        })?;
        cat.add_source(
            payload.id,
            payload.name,
            payload.index_url,
            payload.fallback_url,
            payload.public_key,
            payload.source_type,
        )
    })
    .await
}

#[tauri::command]
pub async fn plugin_marketplace_remove_source(
    app: AppHandle,
    payload: RemoveCatalogSourcePayload,
) -> CommandResult<bool> {
    run_blocking_command(move || {
        let state = app.state::<ExtensionRuntimeState>();
        let _ = state.storage_paths()?;
        let mut cat = state.catalog.lock().map_err(|_| {
            CommandError::new("CATALOG_LOCK_POISONED", "Catalog client lock poisoned.", "")
        })?;
        cat.remove_source(&payload.source_id)
    })
    .await
}

#[tauri::command]
pub async fn plugin_marketplace_set_source_enabled(
    app: AppHandle,
    payload: SetCatalogSourceEnabledPayload,
) -> CommandResult<CatalogSourceDto> {
    run_blocking_command(move || {
        let state = app.state::<ExtensionRuntimeState>();
        let _ = state.storage_paths()?;
        let mut cat = state.catalog.lock().map_err(|_| {
            CommandError::new("CATALOG_LOCK_POISONED", "Catalog client lock poisoned.", "")
        })?;
        cat.set_source_enabled(&payload.source_id, payload.enabled)
    })
    .await
}

#[tauri::command]
pub async fn plugin_assets_list(
    app: AppHandle,
    payload: Option<AssetListPayload>,
) -> CommandResult<Vec<RegisteredAssetDto>> {
    run_blocking_command(move || {
        let state = app.state::<ExtensionRuntimeState>();
        let p = payload.unwrap_or_default();
        let plugins = {
            let reg = state.registry.lock().map_err(|_| {
                CommandError::new("PLUGIN_REGISTRY_LOCKED", "Plugin registry lock poisoned.", "")
            })?;
            reg.list_plugins()
        };
        let assets = state.assets.lock().map_err(|_| {
            CommandError::new("ASSET_REGISTRY_LOCKED", "Asset registry lock poisoned.", "")
        })?;
        Ok(assets.list_registered_assets(&plugins, p.slot.as_deref()))
    })
    .await
}

#[tauri::command]
pub async fn plugin_assets_check_uninstall_refs(
    app: AppHandle,
    payload: PluginIdPayload,
) -> CommandResult<AssetUninstallRefCheckDto> {
    run_blocking_command(move || {
        let state = app.state::<ExtensionRuntimeState>();
        let assets = state.assets.lock().map_err(|_| {
            CommandError::new("ASSET_REGISTRY_LOCKED", "Asset registry lock poisoned.", "")
        })?;
        Ok(assets.check_uninstall_refs(&payload.plugin_id))
    })
    .await
}

#[tauri::command]
pub async fn plugin_read_form_spec(
    app: AppHandle,
    payload: PluginReadFormSpecPayload,
) -> CommandResult<Option<DeclarativeFormSpecDto>> {
    run_blocking_command(move || {
        let state = app.state::<ExtensionRuntimeState>();
        read_form_spec(
            &state,
            &payload.plugin_id,
            payload.form_path.as_deref(),
            payload.command_id.as_deref(),
        )
    })
    .await
}

#[tauri::command]
pub async fn plugin_plan_command(
    app: AppHandle,
    payload: PlanCommandRequest,
) -> CommandResult<PluginPlanDto> {
    run_blocking_command(move || {
        let state = app.state::<ExtensionRuntimeState>();
        plan_command(&state, &payload)
    })
    .await
}

#[tauri::command]
pub async fn plugin_apply_plan(
    app: AppHandle,
    payload: PluginApplyPlanPayload,
) -> CommandResult<PluginApplyResultDto> {
    run_blocking_command(move || {
        let state = app.state::<ExtensionRuntimeState>();
        apply_plan(
            &state,
            &payload.plan_id,
            &payload.confirm_plan_digest,
            payload.operation_id.as_deref(),
        )
    })
    .await
}

#[tauri::command]
pub async fn plugin_discard_plan(
    app: AppHandle,
    payload: PluginDiscardPlanPayload,
) -> CommandResult<bool> {
    run_blocking_command(move || {
        let state = app.state::<ExtensionRuntimeState>();
        Ok(discard_plan(&state, &payload.plan_id))
    })
    .await
}

#[tauri::command]
pub async fn plugin_start_pick(
    app: AppHandle,
    payload: PickStartRequest,
) -> CommandResult<PickStartResultDto> {
    run_blocking_command(move || {
        let state = app.state::<ExtensionRuntimeState>();
        start_pick(&state, &payload)
    })
    .await
}

#[tauri::command]
pub async fn plugin_cancel_pick(
    app: AppHandle,
    payload: PickCancelRequest,
) -> CommandResult<bool> {
    run_blocking_command(move || {
        let state = app.state::<ExtensionRuntimeState>();
        cancel_pick(&state, &payload.pick_id)
    })
    .await
}

#[tauri::command]
pub async fn plugin_list_hooks(
    app: AppHandle,
    payload: Option<PluginListHooksPayload>,
) -> CommandResult<Vec<RegisteredHookDto>> {
    run_blocking_command(move || {
        let state = app.state::<ExtensionRuntimeState>();
        let p = payload.unwrap_or_default();
        list_hooks(&state, p.event.as_deref())
    })
    .await
}

#[tauri::command]
pub async fn plugin_trigger_hooks(
    app: AppHandle,
    payload: TriggerHooksRequest,
) -> CommandResult<HookExecutionReportDto> {
    run_blocking_command(move || {
        let state = app.state::<ExtensionRuntimeState>();
        trigger_hooks(&state, &payload)
    })
    .await
}

#[tauri::command]
pub async fn plugin_mcp_status(app: AppHandle) -> CommandResult<McpGatewayStatusDto> {
    run_blocking_command(move || {
        let state = app.state::<ExtensionRuntimeState>();
        mcp_status(&state)
    })
    .await
}

#[tauri::command]
pub async fn plugin_mcp_configure(
    app: AppHandle,
    payload: McpConfigurePayload,
) -> CommandResult<McpGatewayStatusDto> {
    run_blocking_command(move || {
        let state = app.state::<ExtensionRuntimeState>();
        mcp_configure(&state, &payload)
    })
    .await
}

#[tauri::command]
pub async fn plugin_mcp_rotate_token(app: AppHandle) -> CommandResult<McpRotateTokenResult> {
    run_blocking_command(move || {
        let state = app.state::<ExtensionRuntimeState>();
        mcp_rotate_token(&state)
    })
    .await
}

#[tauri::command]
pub async fn plugin_mcp_list_tools(app: AppHandle) -> CommandResult<Vec<McpToolInfoDto>> {
    run_blocking_command(move || {
        let state = app.state::<ExtensionRuntimeState>();
        list_mcp_tools(&state)
    })
    .await
}

#[tauri::command]
pub async fn plugin_export_draft(
    app: AppHandle,
    payload: ExportDraftRequest,
) -> CommandResult<VirtualFormDraftDto> {
    run_blocking_command(move || {
        let state = app.state::<ExtensionRuntimeState>();
        export_virtual_form_draft(
            &state,
            &payload.host,
            payload.plugin_id.as_deref(),
            payload.target_pipe_name.as_deref(),
        )
    })
    .await
}

#[tauri::command]
pub async fn plugin_webui_mount(
    app: AppHandle,
    payload: WebUiMountPayload,
) -> CommandResult<WebUiMountDto> {
    run_blocking_command(move || {
        let state = app.state::<ExtensionRuntimeState>();
        WebUiSessionManager::mount(&state, &payload.plugin_id, payload.surface_id.as_deref())
    })
    .await
}

#[tauri::command]
pub async fn plugin_webui_unmount(
    app: AppHandle,
    payload: WebUiUnmountPayload,
) -> CommandResult<bool> {
    run_blocking_command(move || {
        let state = app.state::<ExtensionRuntimeState>();
        let mut mgr = state.webui.lock().map_err(|_| {
            CommandError::new("WEBUI_LOCK_POISONED", "WebUI session lock poisoned.", "")
        })?;
        Ok(mgr.unmount(&payload.session_nonce))
    })
    .await
}

#[tauri::command]
pub async fn plugin_webui_rpc(
    app: AppHandle,
    payload: WebUiRpcPayload,
) -> CommandResult<serde_json::Value> {
    run_blocking_command(move || {
        let state = app.state::<ExtensionRuntimeState>();
        handle_webui_rpc(&state, &payload)
    })
    .await
}

#[tauri::command]
pub async fn plugin_get_logs(
    app: AppHandle,
    payload: Option<PluginGetLogsPayload>,
) -> CommandResult<Vec<PluginLogEntryDto>> {
    run_blocking_command(move || {
        let state = app.state::<ExtensionRuntimeState>();
        let p = payload.unwrap_or_default();
        let logs = state.logs.lock().map_err(|_| {
            CommandError::new("PLUGIN_LOGS_LOCKED", "Plugin log store lock poisoned.", "")
        })?;
        Ok(logs.get_logs(p.plugin_id.as_deref()))
    })
    .await
}

#[tauri::command]
pub async fn plugin_highlight_items(
    app: AppHandle,
    payload: PluginHighlightItemsPayload,
) -> CommandResult<PluginApplyResultDto> {
    run_blocking_command(move || {
        let state = app.state::<ExtensionRuntimeState>();
        highlight_items_direct(
            &state,
            &payload.plugin_id,
            &payload.host,
            payload.object_keys,
            payload.color,
            payload.zoom,
            payload.target_pipe_name.as_deref(),
        )
    })
    .await
}

#[tauri::command]
pub async fn plugin_cancel_command(
    app: AppHandle,
    payload: PluginCancelCommandPayload,
) -> CommandResult<serde_json::Value> {
    run_blocking_command(move || {
        let state = app.state::<ExtensionRuntimeState>();
        let target = payload
            .operation_id
            .as_deref()
            .or(payload.request_id.as_deref());
        cancel_inflight_command(&state, &payload.plugin_id, target)
    })
    .await
}

#[tauri::command]
pub async fn plugin_webui_read_picked_files(
    app: AppHandle,
    payload: WebUiReadPickedFilesPayload,
) -> CommandResult<serde_json::Value> {
    run_blocking_command(move || {
        let state = app.state::<ExtensionRuntimeState>();
        let (_session, _record) = authenticate_webui_session(
            &state,
            &payload.session_nonce,
            &payload.channel_token,
            payload.mount_generation,
            "bf.dialog.openFile",
        )?;

        if payload.paths.len() > 64 {
            return Err(CommandError::new(
                "DIALOG_TOO_MANY_FILES",
                "At most 64 files may be opened in a single bf.dialog.openFile call.",
                format!("{}", payload.paths.len()),
            ));
        }

        let norm_enc = payload
            .encoding
            .as_deref()
            .unwrap_or("utf8")
            .trim()
            .to_ascii_lowercase();
        let mut files = Vec::new();
        for raw_path in &payload.paths {
            let p = PathBuf::from(raw_path.trim());
            if !p.is_file() || is_reparse_point(&p) {
                return Err(CommandError::new(
                    "DIALOG_FILE_INVALID",
                    "Picked file does not exist or is a symlink.",
                    raw_path.clone(),
                ));
            }
            let meta = std::fs::metadata(&p).map_err(|err| {
                CommandError::new(
                    "DIALOG_FILE_STAT_FAILED",
                    "Failed to inspect picked file.",
                    err.to_string(),
                )
            })?;
            let size_bytes = meta.len();
            let name = p
                .file_name()
                .map(|n| n.to_string_lossy().to_string())
                .unwrap_or_default();
            let clean_path = p.to_string_lossy().replace('\\', "/");

            if !payload.read_content {
                files.push(serde_json::json!({
                    "name": name,
                    "path": clean_path,
                    "sizeBytes": size_bytes,
                }));
                continue;
            }
            if size_bytes as usize > MAX_DIALOG_READ_BYTES {
                return Err(CommandError::new(
                    "DIALOG_FILE_TOO_LARGE",
                    "Picked file exceeds the 16 MiB bf.dialog.openFile read limit.",
                    format!("{name} ({size_bytes} bytes)"),
                ));
            }
            let bytes = std::fs::read(&p).map_err(|err| {
                CommandError::new(
                    "DIALOG_FILE_READ_FAILED",
                    "Failed to read picked file.",
                    err.to_string(),
                )
            })?;
            let (content, out_enc) = if norm_enc == "base64" {
                (BASE64_STANDARD.encode(&bytes), "base64")
            } else {
                match String::from_utf8(bytes.clone()) {
                    Ok(text) => (text, "utf8"),
                    Err(_) => (BASE64_STANDARD.encode(&bytes), "base64"),
                }
            };
            files.push(serde_json::json!({
                "name": name,
                "path": clean_path,
                "sizeBytes": bytes.len(),
                "encoding": out_enc,
                "content": content,
            }));
        }

        Ok(serde_json::json!({
            "canceled": false,
            "files": files,
        }))
    })
    .await
}

#[tauri::command]
pub async fn plugin_webui_save_dialog_file(
    app: AppHandle,
    payload: WebUiSaveDialogFilePayload,
) -> CommandResult<serde_json::Value> {
    run_blocking_command(move || {
        let state = app.state::<ExtensionRuntimeState>();
        let (_session, _record) = authenticate_webui_session(
            &state,
            &payload.session_nonce,
            &payload.channel_token,
            payload.mount_generation,
            "bf.dialog.saveFile",
        )?;

        let target = PathBuf::from(payload.path.trim());
        if payload.path.trim().is_empty() || payload.path.contains('\0') {
            return Err(CommandError::new(
                "DIALOG_SAVE_INVALID_PATH",
                "Save file path must not be empty.",
                "",
            ));
        }
        if target.exists() && is_reparse_point(&target) {
            return Err(CommandError::new(
                "DIALOG_SAVE_REPARSE_BLOCKED",
                "Refused to overwrite a symlink or junction.",
                payload.path.clone(),
            ));
        }

        let norm_enc = payload
            .encoding
            .as_deref()
            .unwrap_or("utf8")
            .trim()
            .to_ascii_lowercase();
        let bytes = if norm_enc == "base64" {
            BASE64_STANDARD
                .decode(payload.content.trim())
                .map_err(|err| {
                    CommandError::new(
                        "DIALOG_SAVE_INVALID_BASE64",
                        "Failed to decode base64 payload for saveFile.",
                        err.to_string(),
                    )
                })?
        } else {
            payload.content.as_bytes().to_vec()
        };
        if bytes.len() > MAX_DIALOG_WRITE_BYTES {
            return Err(CommandError::new(
                "DIALOG_FILE_TOO_LARGE",
                "Save payload exceeds the 32 MiB bf.dialog.saveFile write limit.",
                format!("{} bytes", bytes.len()),
            ));
        }

        atomic_write_bytes(&target, &bytes)?;

        if let Ok(canon) = std::fs::canonicalize(&target) {
            if let Ok(mut mgr) = state.webui.lock() {
                mgr.register_saved_path(&payload.session_nonce, canon);
            }
        }

        let clean_path = target.to_string_lossy().replace('\\', "/");
        Ok(serde_json::json!({
            "canceled": false,
            "path": clean_path,
            "bytesWritten": bytes.len(),
        }))
    })
    .await
}

#[tauri::command]
pub async fn plugin_install_dev_dir(
    app: AppHandle,
    payload: PluginPathPayload,
) -> CommandResult<InstalledPluginRecord> {
    run_blocking_command(move || {
        let state = app.state::<ExtensionRuntimeState>();
        let paths = state.storage_paths()?;
        let mut reg = state.registry.lock().map_err(|_| {
            CommandError::new("PLUGIN_REGISTRY_LOCKED", "Plugin registry lock poisoned.", "")
        })?;
        reg.install_dev_dir(&paths, &PathBuf::from(payload.path.trim()))
    })
    .await
}

#[tauri::command]
pub async fn plugin_reload_dev_dir(
    app: AppHandle,
    payload: PluginIdPayload,
) -> CommandResult<serde_json::Value> {
    run_blocking_command(move || {
        let state = app.state::<ExtensionRuntimeState>();
        let paths = state.storage_paths()?;
        let (record, requires_consent) = {
            let mut reg = state.registry.lock().map_err(|_| {
                CommandError::new("PLUGIN_REGISTRY_LOCKED", "Plugin registry lock poisoned.", "")
            })?;
            reg.reload_dev_dir(&paths, &payload.plugin_id)?
        };
        if let Ok(mut webui) = state.webui.lock() {
            webui.revoke_plugin_sessions(&payload.plugin_id);
        }
        if let Ok(mut hooks) = state.hooks.lock() {
            hooks.reset_plugin_failures(&payload.plugin_id);
        }
        Ok(serde_json::json!({
            "plugin": record,
            "requiresConsent": requires_consent,
        }))
    })
    .await
}
