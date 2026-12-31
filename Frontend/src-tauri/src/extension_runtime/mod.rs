//! BoomFlow Extension Runtime (`extension_runtime`) — P0 Foundation + P1 Marketplace & Assets
//! + P2/P3 QuickJS-ng Sandbox, Versioned IR, MutationEngine, Hook Scheduler, Local MCP Gateway,
//! Async Pick Session Manager, and Virtual Form Draft Export.
//!
//! Coordinates:
//! - Secure pure-ASCII storage paths with Win32 Owner/Reparse-Point validation (`paths`)
//! - Dual-layer PluginRegistry with load-time SHA-256 verification (`registry`)
//! - 5-slot Non-Intrusive AssetRegistry with strict payload validation (`assets`)
//! - Signed Dual-Source CatalogClient with ETag, fallback, anti-rollback & revocations (`catalog`)
//! - Unified Marketplace listing & verified one-click `.bfpkg` installer (`marketplace`)
//! - Atomic Request Drop-box & out-of-band cancel flags (`dropbox`)
//! - RecoveryJournal, idempotency, and 3-second crash attribution (`journal`)
//! - SandboxRuntime trait with active QuickJS-ng (primary) and WASM (reserved) (`sandbox`)
//! - Versioned IR Service with bounded TTL cache & spill file reader (`ir_service`)
//! - MutationEngine & Frozen Plan Store for Plan -> Preview -> Apply (`mutation_engine`)
//! - Managed Hook Scheduler across `before:*`, `check:*`, `enrich:*`, `after:*` (`hooks`)
//! - Local MCP Gateway over Windows Named Pipe + optional loopback HTTP (`mcp_gateway`)
//! - Async Canvas Pick Session Manager & Virtual Form Draft Export (`pick_session`, `virtual_form`)
//! - Unified CommandInvoker & Tauri IPC commands (`invoker`, `commands`)
//! - Safe Mode startup detection (`--safe-mode`, `BOOMFLOW_SAFE_MODE=1`, or Shift key held)

pub mod assets;
pub mod catalog;
pub mod commands;
pub mod dropbox;
pub mod fs_proxy;
pub mod hooks;
pub mod hotkey;
pub mod invoker;
pub mod ir_service;
pub mod journal;
pub mod marketplace;
pub mod mcp_gateway;
pub mod mutation_engine;
pub mod net_proxy;
pub mod paths;
pub mod pick_session;
pub mod registry;
pub mod sandbox;
pub mod storage_proxy;
pub mod virtual_form;
pub mod webui;

#[cfg(test)]
mod p2_p3_tests;
#[cfg(test)]
mod p4_tests;

use std::{
    path::PathBuf,
    sync::{
        atomic::{AtomicBool, Ordering},
        Arc, Mutex,
    },
    time::Duration,
};

use serde::Serialize;
use serde_json::{json, Value};
use tauri::{AppHandle, Emitter, Manager};

use crate::{
    bridge_pipe::{discover_all_v2_sessions, BridgeDiscoveryRecord},
    error::{CommandError, CommandResult},
    runtime::RuntimeModule,
};

use self::{
    assets::AssetRegistry,
    catalog::CatalogClient,
    hooks::HookScheduler,
    ir_service::IrService,
    journal::{CrashAttributionRecord, RecoveryJournal, RecoveryJournalEntry},
    mcp_gateway::LocalMcpGateway,
    mutation_engine::PlanStore,
    paths::{resolve_plugin_storage_paths, PluginStoragePaths},
    pick_session::PickSessionManager,
    registry::{InstalledPluginRecord, PluginRegistry},
    sandbox::{SandboxEngineStatus, SandboxRegistry},
    webui::{PluginLogStore, WebUiSessionManager},
};

pub const SAFE_MODE_ARG: &str = "--safe-mode";
pub const SAFE_MODE_ENV: &str = "BOOMFLOW_SAFE_MODE";

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PluginRuntimeOverview {
    pub safe_mode: bool,
    pub safe_mode_reason: Option<String>,
    pub storage: Option<PluginStoragePaths>,
    pub storage_error: Option<String>,
    pub host_capabilities: Vec<String>,
    pub sandbox_engines: Vec<SandboxEngineStatus>,
    pub plugins: Vec<InstalledPluginRecord>,
    pub v2_bridge_sessions: Vec<BridgeDiscoveryRecord>,
    pub session_states: Vec<Value>,
    pub unresolved_operations: Vec<RecoveryJournalEntry>,
    pub crash_records: Vec<CrashAttributionRecord>,
    pub revocation_count: usize,
    pub highest_revocation_serial: u64,
}

#[derive(Clone)]
pub struct ExtensionRuntimeState {
    safe_mode: Arc<AtomicBool>,
    safe_mode_reason: Arc<Mutex<Option<String>>>,
    storage: Arc<Mutex<Option<PluginStoragePaths>>>,
    storage_error: Arc<Mutex<Option<String>>>,
    resource_roots: Arc<Mutex<Vec<PathBuf>>>,
    hotkey_emitter: Arc<Mutex<Option<hotkey::HotkeyEmitter>>>,
    pub registry: Arc<Mutex<PluginRegistry>>,
    pub journal: Arc<Mutex<RecoveryJournal>>,
    pub sandboxes: Arc<Mutex<SandboxRegistry>>,
    pub assets: Arc<Mutex<AssetRegistry>>,
    pub catalog: Arc<Mutex<CatalogClient>>,
    pub ir: Arc<Mutex<IrService>>,
    pub plans: Arc<Mutex<PlanStore>>,
    pub hooks: Arc<Mutex<HookScheduler>>,
    pub picks: Arc<Mutex<PickSessionManager>>,
    pub mcp: Arc<Mutex<LocalMcpGateway>>,
    pub webui: Arc<Mutex<WebUiSessionManager>>,
    pub logs: Arc<Mutex<PluginLogStore>>,
}

impl Default for ExtensionRuntimeState {
    fn default() -> Self {
        let (safe_mode, reason) = detect_startup_safe_mode();
        Self {
            safe_mode: Arc::new(AtomicBool::new(safe_mode)),
            safe_mode_reason: Arc::new(Mutex::new(reason)),
            storage: Arc::new(Mutex::new(None)),
            storage_error: Arc::new(Mutex::new(None)),
            resource_roots: Arc::new(Mutex::new(Vec::new())),
            hotkey_emitter: Arc::new(Mutex::new(None)),
            registry: Arc::new(Mutex::new(PluginRegistry::default())),
            journal: Arc::new(Mutex::new(RecoveryJournal::default())),
            sandboxes: Arc::new(Mutex::new(SandboxRegistry::new())),
            assets: Arc::new(Mutex::new(AssetRegistry::default())),
            catalog: Arc::new(Mutex::new(CatalogClient::default())),
            ir: Arc::new(Mutex::new(IrService::default())),
            plans: Arc::new(Mutex::new(PlanStore::new())),
            hooks: Arc::new(Mutex::new(HookScheduler::new())),
            picks: Arc::new(Mutex::new(PickSessionManager::new())),
            mcp: Arc::new(Mutex::new(LocalMcpGateway::new())),
            webui: Arc::new(Mutex::new(WebUiSessionManager::new())),
            logs: Arc::new(Mutex::new(PluginLogStore::new())),
        }
    }
}

impl ExtensionRuntimeState {
    pub fn new() -> Self {
        Self::default()
    }

    pub fn is_safe_mode(&self) -> bool {
        self.safe_mode.load(Ordering::SeqCst)
    }

    pub fn set_safe_mode(&self, enabled: bool, reason: Option<String>) {
        self.safe_mode.store(enabled, Ordering::SeqCst);
        if enabled {
            if let Ok(mut webui) = self.webui.lock() {
                webui.revoke_all_sessions();
            }
        }
        if let Ok(mut guard) = self.safe_mode_reason.lock() {
            *guard = if enabled {
                reason.or_else(|| Some("Enabled manually by user".to_string()))
            } else {
                None
            };
        }
    }

    pub fn resource_roots(&self) -> Vec<PathBuf> {
        self.resource_roots
            .lock()
            .map(|g| g.clone())
            .unwrap_or_default()
    }

    pub fn hotkey_emitter(&self) -> Option<hotkey::HotkeyEmitter> {
        self.hotkey_emitter
            .lock()
            .ok()
            .and_then(|g| g.clone())
    }

    pub fn initialize(&self, app: &AppHandle) {
        let app_clone = app.clone();
        let emitter: hotkey::HotkeyEmitter = Arc::new(move |evt| {
            let _ = app_clone.emit(hotkey::PLUGIN_HOTKEY_EVENT, evt);
        });
        if let Ok(mut guard) = self.hotkey_emitter.lock() {
            *guard = Some(emitter);
        }
        let resource_roots = collect_catalog_resource_roots(app);
        if let Ok(mut guard) = self.resource_roots.lock() {
            *guard = resource_roots.clone();
        }

        match resolve_plugin_storage_paths(app, None) {
            Ok(paths) => {
                // Sweep stale Drop-box artifacts left from crashed runs (> 5 min old).
                let swept = dropbox::sweep_stale_dropbox_files(
                    &paths.dropbox_dir,
                    Duration::from_secs(300),
                );
                if swept > 0 {
                    log::info!("[extension-runtime] swept {} stale dropbox files", swept);
                }
                let loaded_registry = PluginRegistry::load_from_paths(&paths);
                let loaded_journal = RecoveryJournal::load_or_new(paths.journal_file.clone());
                let loaded_assets =
                    AssetRegistry::load_or_new(paths.root_dir.join("asset-refs.json"));
                let loaded_catalog = CatalogClient::load_from_paths(&paths, resource_roots);
                if let Ok(mut guard) = self.registry.lock() {
                    *guard = loaded_registry;
                }
                if let Ok(mut guard) = self.journal.lock() {
                    *guard = loaded_journal;
                }
                if let Ok(mut guard) = self.assets.lock() {
                    *guard = loaded_assets;
                }
                if let Ok(mut guard) = self.catalog.lock() {
                    *guard = loaded_catalog;
                }
                if let Ok(mut guard) = self.storage.lock() {
                    *guard = Some(paths);
                }
                if let Ok(mut guard) = self.storage_error.lock() {
                    *guard = None;
                }
            }
            Err(err) => {
                log::warn!(
                    "[extension-runtime] failed to initialize plugin storage paths: {} ({})",
                    err.message,
                    err.detail
                );
                if let Ok(mut guard) = self.storage_error.lock() {
                    *guard = Some(format!("{} {}", err.message, err.detail));
                }
            }
        }

        // Start Local MCP Gateway Windows Named Pipe server automatically.
        if let Ok(mut gw) = self.mcp.lock() {
            if let Err(err) = gw.start_named_pipe(self.clone()) {
                log::warn!(
                    "[extension-runtime] local MCP named pipe failed to start: {} ({})",
                    err.message,
                    err.detail
                );
            } else {
                log::info!(
                    "[extension-runtime] local MCP named pipe listening on {}",
                    gw.pipe_name()
                );
            }
        }
    }

    pub fn shutdown(&self) {
        hotkey::clear_all_sessions();
        if let Ok(mut webui) = self.webui.lock() {
            webui.revoke_all_sessions();
        }
        if let Ok(mut gw) = self.mcp.lock() {
            gw.shutdown();
        }
        if let Ok(mut ir) = self.ir.lock() {
            ir.invalidate_all();
        }
        if let Ok(guard) = self.storage.lock() {
            if let Some(paths) = guard.as_ref() {
                let _ = dropbox::sweep_stale_dropbox_files(
                    &paths.dropbox_dir,
                    Duration::from_secs(0),
                );
            }
        }
    }

    pub fn storage_paths(&self) -> CommandResult<PluginStoragePaths> {
        let guard = self.storage.lock().map_err(|_| {
            CommandError::new("PLUGIN_STORAGE_LOCKED", "Storage path lock poisoned.", "")
        })?;
        guard.clone().ok_or_else(|| {
            let detail = self
                .storage_error
                .lock()
                .ok()
                .and_then(|e| e.clone())
                .unwrap_or_default();
            CommandError::new(
                "PLUGIN_STORAGE_UNAVAILABLE",
                "Plugin storage directory is not initialized.",
                detail,
            )
        })
    }

    #[cfg(test)]
    pub fn initialize_for_test(
        &self,
        paths: PluginStoragePaths,
        resource_roots: Vec<PathBuf>,
    ) {
        if let Ok(mut guard) = self.resource_roots.lock() {
            *guard = resource_roots.clone();
        }
        let loaded_registry = PluginRegistry::load_from_paths(&paths);
        let loaded_journal = RecoveryJournal::load_or_new(paths.journal_file.clone());
        let loaded_assets = AssetRegistry::load_or_new(paths.root_dir.join("asset-refs.json"));
        let loaded_catalog = CatalogClient::load_from_paths(&paths, resource_roots);
        if let Ok(mut guard) = self.registry.lock() {
            *guard = loaded_registry;
        }
        if let Ok(mut guard) = self.journal.lock() {
            *guard = loaded_journal;
        }
        if let Ok(mut guard) = self.assets.lock() {
            *guard = loaded_assets;
        }
        if let Ok(mut guard) = self.catalog.lock() {
            *guard = loaded_catalog;
        }
        if let Ok(mut guard) = self.storage.lock() {
            *guard = Some(paths);
        }
        if let Ok(mut guard) = self.storage_error.lock() {
            *guard = None;
        }
    }

    pub fn host_capabilities(&self) -> Vec<String> {
        vec![
            "bridge.named_pipe.v2".to_string(),
            "bridge.dropbox.v1".to_string(),
            "allegro.native.skill".to_string(),
            "allegro.tx_undo".to_string(),
            "allegro.snapshot".to_string(),
            "capture.native.tcl".to_string(),
            "capture.dbo_scoped".to_string(),
            "asset.registry.v1".to_string(),
            "assets.colorTheme.v1".to_string(),
            "assets.envShortcuts.v1".to_string(),
            "assets.fabPreset.v1".to_string(),
            "assets.qaProfile.v1".to_string(),
            "assets.bomTemplate.v1".to_string(),
            "sandbox.quickjs.v1".to_string(),
            "ir.board.v1".to_string(),
            "ir.schematic.v1".to_string(),
            "mutation.engine.v1".to_string(),
            "hooks.v1".to_string(),
            "mcp.gateway.v1".to_string(),
            "pick.async.v1".to_string(),
            "virtual_form.draft.v1".to_string(),
            "ops.moveRefdes.v1".to_string(),
            "ops.createVia.v1".to_string(),
            "ops.addKeepout.v1".to_string(),
            "ops.createDiffPair.v1".to_string(),
            "ops.setPartProp.v1".to_string(),
            "ops.highlightItems.v1".to_string(),
            "ui.webui.iframe.v1".to_string(),
            "webui.sandbox.v1".to_string(),
            "sdk.storage.v1".to_string(),
            "sdk.net_proxy.v1".to_string(),
            "sdk.command.invoke.v1".to_string(),
            "sdk.command.apply.v1".to_string(),
            "sdk.command.cancel.v1".to_string(),
            "sdk.view.highlight.v1".to_string(),
            "sdk.dialog.v1".to_string(),
            "sdk.fs.v1".to_string(),
            "sdk.eda.sessions.v1".to_string(),
            "sdk.eda.events.v1".to_string(),
            "sdk.clipboard.v1".to_string(),
            "sdk.ui.toast.v1".to_string(),
            "sdk.locale.v1".to_string(),
            "sdk.host.open_external.v1".to_string(),
            "sdk.pick.v1".to_string(),
            "sdk.hotkey.v1".to_string(),
            "dev.local_dir.v1".to_string(),
            "sandbox.wasm.reserved_p4".to_string(),
        ]
    }

    pub fn overview(&self) -> PluginRuntimeOverview {
        let storage = self.storage.lock().ok().and_then(|g| g.clone());
        let storage_error = self.storage_error.lock().ok().and_then(|g| g.clone());
        let safe_mode_reason = self.safe_mode_reason.lock().ok().and_then(|g| g.clone());
        let v2_bridge_sessions = storage
            .as_ref()
            .map(|p| discover_all_v2_sessions(&p.discovery_dir))
            .unwrap_or_default();

        let (plugins, session_states, revocation_count, highest_revocation_serial) =
            match self.registry.lock() {
                Ok(reg) => (
                    reg.list_plugins(),
                    reg.snapshot_session_states(),
                    reg.revocation_count(),
                    reg.highest_revocation_serial(),
                ),
                Err(_) => (Vec::new(), Vec::new(), 0, 0),
            };

        let (unresolved_operations, crash_records) = match self.journal.lock() {
            Ok(j) => (j.unresolved_operations(), j.crash_records()),
            Err(_) => (Vec::new(), Vec::new()),
        };

        let sandbox_engines = self
            .sandboxes
            .lock()
            .map(|s| s.statuses())
            .unwrap_or_default();

        PluginRuntimeOverview {
            safe_mode: self.is_safe_mode(),
            safe_mode_reason,
            storage,
            storage_error,
            host_capabilities: self.host_capabilities(),
            sandbox_engines,
            plugins,
            v2_bridge_sessions,
            session_states,
            unresolved_operations,
            crash_records,
            revocation_count,
            highest_revocation_serial,
        }
    }

    /// Produces a strictly allowlisted, redacted diagnostic JSON object for `diagnostics.rs`.
    /// NEVER includes customer design files, IR snapshots, private registry URLs, source code,
    /// request payloads, or credentials.
    pub fn sanitized_diagnostics_summary(&self) -> Value {
        let ov = self.overview();
        let plugins_summary: Vec<Value> = ov
            .plugins
            .iter()
            .map(|p| {
                json!({
                    "sourceId": p.source_id,
                    "pluginId": p.plugin_id,
                    "version": p.version,
                    "packageDigestPrefix": p.package_digest.chars().take(16).collect::<String>(),
                    "trustTier": p.trust_tier,
                    "riskLevel": p.risk_level,
                    "isOpaque": p.is_opaque,
                    "status": p.status,
                    "mcpEnabled": p.mcp_enabled,
                    "fileCount": p.file_hashes.len(),
                })
            })
            .collect();

        let unresolved_summary: Vec<Value> = ov
            .unresolved_operations
            .iter()
            .map(|op| {
                json!({
                    "operationId": op.operation_id,
                    "pluginId": op.plugin_id,
                    "pluginVersion": op.plugin_version,
                    "commandId": op.command_id,
                    "host": op.host,
                    "status": op.status,
                    "updatedAtMs": op.updated_at_ms,
                })
            })
            .collect();

        json!({
            "safeMode": ov.safe_mode,
            "safeModeReason": ov.safe_mode_reason,
            "storageMode": ov.storage.as_ref().map(|s| s.storage_mode.as_str()),
            "storageIsAsciiSafe": ov.storage.as_ref().map(|s| s.is_ascii_safe).unwrap_or(false),
            "storageSecurityVerified": ov.storage.as_ref().map(|s| s.security_verified).unwrap_or(false),
            "storageError": ov.storage_error,
            "hostCapabilities": ov.host_capabilities,
            "sandboxEngines": ov.sandbox_engines,
            "v2BridgeSessionCount": ov.v2_bridge_sessions.len(),
            "revocationCount": ov.revocation_count,
            "highestRevocationSerial": ov.highest_revocation_serial,
            "plugins": plugins_summary,
            "unresolvedOperations": unresolved_summary,
            "crashRecords": ov.crash_records,
        })
    }
}

pub struct ExtensionRuntimeModule;

impl RuntimeModule for ExtensionRuntimeModule {
    fn name(&self) -> &'static str {
        "extension-runtime"
    }

    fn on_setup(&self, app: &AppHandle) -> Result<(), String> {
        let state = app.state::<ExtensionRuntimeState>();
        state.initialize(app);
        Ok(())
    }

    fn on_shutdown(&self, app: &AppHandle) {
        app.state::<ExtensionRuntimeState>().shutdown();
    }
}

fn collect_catalog_resource_roots(app: &AppHandle) -> Vec<PathBuf> {
    let mut roots = Vec::new();
    let mut push_unique = |p: PathBuf| {
        if !roots.iter().any(|existing: &PathBuf| existing == &p) {
            roots.push(p);
        }
    };

    if let Ok(root) = crate::bridge::get_boomflow_root(app) {
        push_unique(root);
    }
    if let Ok(res_dir) = app.path().resource_dir() {
        let s = res_dir.to_string_lossy();
        let cleaned = s
            .strip_prefix("\\\\?\\")
            .map(PathBuf::from)
            .unwrap_or(res_dir);
        push_unique(cleaned);
    }
    if let Some(portable_root) = crate::portable::portable_root() {
        push_unique(portable_root);
    }
    if let Some(exe_dir) = crate::portable::current_exe_dir() {
        push_unique(exe_dir);
    }
    if cfg!(debug_assertions) {
        push_unique(
            PathBuf::from(env!("CARGO_MANIFEST_DIR"))
                .join("..")
                .join(".."),
        );
    }
    roots
}

fn detect_startup_safe_mode() -> (bool, Option<String>) {
    if std::env::args().any(|a| a == SAFE_MODE_ARG) {
        return (true, Some("Started with --safe-mode flag".to_string()));
    }
    if let Ok(val) = std::env::var(SAFE_MODE_ENV) {
        let lower = val.trim().to_ascii_lowercase();
        if matches!(lower.as_str(), "1" | "true" | "on" | "yes") {
            return (true, Some("Started with BOOMFLOW_SAFE_MODE=1".to_string()));
        }
    }
    #[cfg(windows)]
    {
        if is_shift_key_held_at_startup() {
            return (true, Some("Started with Shift key held".to_string()));
        }
    }
    (false, None)
}

#[cfg(windows)]
fn is_shift_key_held_at_startup() -> bool {
    const VK_SHIFT: i32 = 0x10;
    #[link(name = "user32")]
    extern "system" {
        fn GetAsyncKeyState(vkey: i32) -> i16;
    }
    // High bit set indicates the key is currently pressed down.
    (unsafe { GetAsyncKeyState(VK_SHIFT) } as u16 & 0x8000) != 0
}
