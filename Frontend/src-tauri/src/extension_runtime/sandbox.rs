//! Sandbox runtime abstraction (`SandboxRuntime`) for `logic.sandbox` managed plugins.
//!
//! Architecture decision (v6 finalized):
//! - Primary engine: **QuickJS-ng** (`PluginRuntime::Quickjs`) backed by `plugin-sandbox`
//!   (`rquickjs`) with strict memory/stack/wall-clock interrupt budgets, zero JIT RWX pages,
//!   deep-frozen IR context, and zero host/FS/network/process escape bindings.
//! - Reserved engine: **Extism / Wasmtime** (`PluginRuntime::Wasm`) registered behind the exact
//!   same trait so compute-heavy WASM plugins can plug in at P4 with zero manifest breakage.

use std::collections::HashMap;

use plugin_core::PluginRuntime;
pub use plugin_sandbox::{SandboxExecRequest, SandboxExecResult, SandboxResourceBudget};
use serde::{Deserialize, Serialize};

use crate::error::{CommandError, CommandResult};

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SandboxEngineStatus {
    pub runtime: PluginRuntime,
    pub engine_name: String,
    pub priority: String,
    pub enabled: bool,
    pub notes: String,
}

/// Engine-agnostic contract implemented by QuickJS-ng (primary, P2) and Wasmtime/Extism (reserved, P4).
pub trait SandboxRuntime: Send + Sync {
    fn runtime_kind(&self) -> PluginRuntime;
    fn engine_name(&self) -> &'static str;
    fn priority_label(&self) -> &'static str;
    fn is_enabled(&self) -> bool;
    fn status_notes(&self) -> &'static str;

    fn execute_managed(&self, req: &SandboxExecRequest) -> CommandResult<SandboxExecResult>;
}

/// Production QuickJS-ng managed sandbox engine backed by `plugin_sandbox::execute_quickjs`.
pub struct QuickJsNgRuntime;

impl SandboxRuntime for QuickJsNgRuntime {
    fn runtime_kind(&self) -> PluginRuntime {
        PluginRuntime::Quickjs
    }

    fn engine_name(&self) -> &'static str {
        "QuickJS-ng"
    }

    fn priority_label(&self) -> &'static str {
        "primary"
    }

    fn is_enabled(&self) -> bool {
        true
    }

    fn status_notes(&self) -> &'static str {
        "Active primary managed sandbox engine (QuickJS-ng, zero JIT RWX, strict memory/stack/wall-clock interrupt budgets)."
    }

    fn execute_managed(&self, req: &SandboxExecRequest) -> CommandResult<SandboxExecResult> {
        plugin_sandbox::execute_quickjs(req)
            .map_err(|err| CommandError::new(err.code, err.message, err.detail))
    }
}

pub struct WasmExtismRuntimeStub;

impl SandboxRuntime for WasmExtismRuntimeStub {
    fn runtime_kind(&self) -> PluginRuntime {
        PluginRuntime::Wasm
    }

    fn engine_name(&self) -> &'static str {
        "Extism / Wasmtime"
    }

    fn priority_label(&self) -> &'static str {
        "reserved"
    }

    fn is_enabled(&self) -> bool {
        false
    }

    fn status_notes(&self) -> &'static str {
        "Reserved WASM compute sandbox interface for P4 high-throughput geometry plugins."
    }

    fn execute_managed(&self, req: &SandboxExecRequest) -> CommandResult<SandboxExecResult> {
        Err(CommandError::new(
            "SANDBOX_WASM_RESERVED_P4",
            "WASM sandbox runtime is reserved for P4 activation.",
            format!("plugin={} command={}", req.plugin_id, req.command_id),
        ))
    }
}

pub struct SandboxRegistry {
    engines: HashMap<PluginRuntime, Box<dyn SandboxRuntime>>,
}

impl Default for SandboxRegistry {
    fn default() -> Self {
        let mut reg = Self {
            engines: HashMap::new(),
        };
        reg.register(Box::new(QuickJsNgRuntime));
        reg.register(Box::new(WasmExtismRuntimeStub));
        reg
    }
}

impl SandboxRegistry {
    pub fn new() -> Self {
        Self::default()
    }

    pub fn register(&mut self, engine: Box<dyn SandboxRuntime>) {
        self.engines.insert(engine.runtime_kind(), engine);
    }

    pub fn get(&self, kind: PluginRuntime) -> Option<&dyn SandboxRuntime> {
        self.engines.get(&kind).map(|b| b.as_ref())
    }

    pub fn statuses(&self) -> Vec<SandboxEngineStatus> {
        let order = [PluginRuntime::Quickjs, PluginRuntime::Wasm];
        order
            .into_iter()
            .filter_map(|k| self.engines.get(&k))
            .map(|e| SandboxEngineStatus {
                runtime: e.runtime_kind(),
                engine_name: e.engine_name().to_string(),
                priority: e.priority_label().to_string(),
                enabled: e.is_enabled(),
                notes: e.status_notes().to_string(),
            })
            .collect()
    }
}
