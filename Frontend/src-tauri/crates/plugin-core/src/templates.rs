use std::fs;
use std::path::Path;
use std::sync::OnceLock;

use regex::Regex;
use serde::{Deserialize, Serialize};

use crate::error::PluginCoreError;
use crate::manifest::{
    AssetContribution, BackupMode, CommandContribution, ContributesSpec, EnginesSpec,
    ExecutionMode, LocalizedText, McpExposeSpec, PermissionGrant, PermissionSet, PluginHost,
    PluginManifest, PluginRuntime, SurfaceContribution, SurfaceLayout, SurfaceRenderer,
    SurfaceType, TransactionMode, CANONICAL_SCHEMA_URL, MANIFEST_FILENAME, PLUGIN_API_VERSION,
};

/// Supported starter templates for `bfpm init` and `scaffold_plugin`.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum PluginTemplateKind {
    Asset,
    LogicQuickJs,
    LogicWasm,
    ScriptSkill,
    ScriptTcl,
    Declarative,
    WebUi,
}

impl PluginTemplateKind {
    pub const ALL: &'static [PluginTemplateKind] = &[
        Self::Asset,
        Self::LogicQuickJs,
        Self::LogicWasm,
        Self::ScriptSkill,
        Self::ScriptTcl,
        Self::Declarative,
        Self::WebUi,
    ];

    pub fn as_str(self) -> &'static str {
        match self {
            Self::Asset => "asset",
            Self::LogicQuickJs => "logic-quickjs",
            Self::LogicWasm => "logic-wasm",
            Self::ScriptSkill => "script-skill",
            Self::ScriptTcl => "script-tcl",
            Self::Declarative => "declarative",
            Self::WebUi => "webui",
        }
    }

    /// Parse template kind from canonical names or convenient aliases (`logic.sandbox`, `skill`, etc.).
    pub fn parse_loose(raw: &str) -> Result<Self, PluginCoreError> {
        match raw.trim().to_ascii_lowercase().as_str() {
            "asset" | "asset.colortheme" => Ok(Self::Asset),
            "logic-quickjs" | "logic.quickjs" | "logic.sandbox" | "quickjs" | "sandbox" => {
                Ok(Self::LogicQuickJs)
            }
            "logic-wasm" | "logic.wasm" | "wasm" => Ok(Self::LogicWasm),
            "script-skill" | "script.skill" | "skill" => Ok(Self::ScriptSkill),
            "script-tcl" | "script.tcl" | "tcl" => Ok(Self::ScriptTcl),
            "declarative" | "tool.declarative" | "form" => Ok(Self::Declarative),
            "webui" | "web-ui" | "tool.webui" | "ui" => Ok(Self::WebUi),
            other => Err(PluginCoreError::InvalidArgument {
                message: format!(
                    "unknown template '{}'; expected one of: asset, logic-quickjs, logic-wasm, script-skill, script-tcl, declarative, webui",
                    other
                ),
            }),
        }
    }
}

/// Canonical single-source AI engineering rules synchronized across `AGENTS.md`, `CLAUDE.md`,
/// `SKILL.md`, `.cursor/rules/boomflow-plugin.mdc`, `.trae/rules/boomflow-plugin.md`, and
/// `docs/plugin-sdk/AGENTS.template.md`.
pub fn canonical_agents_rules_markdown() -> &'static str {
    concat!(
        "# BoomFlow Plugin Development Rules (v1)\n\n",
        "These rules apply to all AI coding agents and human contributors working on this BoomFlow plugin.\n\n",
        "## 0. Always Fetch Latest SDK & Rules First\n",
        "- Before designing, writing, or modifying plugin code, ALWAYS fetch the latest canonical online docs from `https://flow.boooom.cn/docs/plugin-sdk/` (`SKILL.md`, `AGENTS.template.md`, `llms.txt`, `llms-full.txt`, `cookbook.md`, `spb-api-matrix.v1.json`) and schemas from `https://flow.boooom.cn/schemas/`.\n",
        "- If the live online specification differs from any local scaffolded or cached file, ALWAYS follow the live online version (fall back to local files only in offline/air-gapped environments).\n",
        "- Users can refresh the local Agent Skill at any time via `npx skills add boooomkoko/BoomFlow`.\n\n",
        "## 1. Architecture & Sandbox First\n",
        "- Read `docs/plugin-sdk/llms.txt` (or call MCP `search_api` / `get_recipe`) before writing EDA code.\n",
        "- Prefer **managed sandbox logic** (`runtime: \"quickjs\"`, `execution: \"managed\"`) reading Canonical EDA IR and proposing `MutationOps` over writing raw native SKILL/Tcl.\n",
        "- `runtime: \"wasm\"` is reserved for future heavy-compute sandbox workloads; default to `quickjs` for v1 plugins.\n",
        "- Managed commands MUST NOT declare `applyFunction` or use `skill`/`tcl`/`process` runtimes. The BoomFlow host owns `Plan -> Preview -> Apply`.\n",
        "- Keep package-level `permissions` minimal with clear single-sentence reasons; every command's `permissions` must be a strict subset of package permissions.\n\n",
        "## 2. Allegro SKILL Rules (SPB 16.6 - 25.1)\n",
        "- All `.il` / `.ils` source files MUST be pure 7-bit ASCII (including comments). Put Chinese/English UI labels in `locales/zh.json` and `locales/en.json`.\n",
        "- Prefix every global `procedure` / `defun` / `defvar` with `<publisher>_<name>_` (replace `-` with `_`). Prefer `.ils` lexical closures.\n",
        "- Prefix every Allegro `nativeCommand` with `bf_<publisher>_`. NEVER shadow Allegro core reserved commands (`move`, `route`, `delete`, `add`, `copy`, `slide`, `spin`, `mirror`, `save`, `open`, `exit`, `quit`, `undo`, `redo`, `oops`, `done`, `cancel`).\n",
        "- Before calling any `axl*` API, check `spb-api-matrix.v1.json` for minimum SPB version, license tier, `arglist`, and version-sensitive `@key` flags (e.g. `axlStepSet` and `axlPDFExport` are unavailable in 16.6; `axlSaveDesign` invalidates all dbids and must never run inside a transaction).\n",
        "- Express lengths with unit-bearing structures (`{\"type\":\"length\",\"value\":10,\"unit\":\"mil\"}`) and convert with `bf_to_db_units` / `bf_from_db_units`.\n",
        "- Avoid `shell`, `system`, `sh`, `ipcBeginProcess`, `axlShell`, `axlHttp`, `evalstring`, `eval`, and dynamic `load` unless strictly required and explicitly justified.\n\n",
        "## 3. OrCAD Capture Tcl Rules (SPB 16.6 - 25.1)\n",
        "- All `.tcl` source files MUST be pure 7-bit ASCII (including comments).\n",
        "- Wrap all procs and variables inside `namespace eval ::BoomFlowPlugin::<publisher>_<name> { ... }`. Top-level `source` may only declare procs/variables (no init side effects).\n",
        "- Maintain Tcl 8.4 compatibility when supporting SPB 16.6: NEVER use `{*}` argument expansion or `clock milliseconds`.\n",
        "- Use BoomFlow managed DBO iterators (`::BoomFlowPlugin::withParts`, `::BoomFlowPlugin::withProps`). NEVER call `DboTclHelper_sReleaseAllCreatedPtrs` (global pointer wipe) or `DboTclHelper_sDeleteCString` on borrowed pointers.\n",
        "- Distinguish instance vs Occurrence overrides explicitly on hierarchical designs.\n\n",
        "## 4. Cancellation, Idempotency & Recovery\n",
        "- Poll `bf_should_cancel()` at safe checkpoints inside long loops.\n",
        "- Never assume every EDA host/version supports `interactive_undo`; declare honest transaction/backup requests and let the host negotiate capabilities.\n",
        "- When a write returns `Unknown`, query operation status via `operationId`; NEVER blindly retry write mutations.\n\n",
        "## 5. WebUI Isolation & Viewport Rules\n",
        "- Only files under `ui/` are served by `bfplugin://` inside an opaque `sandbox=\"allow-scripts\"` iframe with `connect-src 'none'`.\n",
        "- Persist state exclusively via `@boomflow/sdk` `bf.storage`. NEVER use `localStorage`, `sessionStorage`, or `indexedDB`.\n",
        "- NEVER connect to `localhost`, `127.0.0.1`, `ipc:`, `tauri://`, or `__TAURI_INTERNALS__`.\n",
        "- Trigger declared commands exclusively via `@boomflow/sdk`: use `bf.command.plan(commandId, args)` + `bf.command.requestApply(planId)` for managed QuickJS commands (host confirms writes via `PlanPreviewDialog`), `bf.view.highlight(objectKeys)` for read-only EDA highlight/zoom, `bf.command.invoke(commandId, args, options)` for declared native OrCAD Capture Tcl / Allegro SKILL commands (or read-only managed commands), `bf.command.cancel()` to signal `bf_should_cancel()`, `bf.dialog.openFile/saveFile` & scoped `bf.fs.*` (`$designDir`/`$pluginData`/`$tempDir`) for file I/O, `bf.eda.*` for live EDA sessions/events, `bf.pick.*` for canvas picking, `bf.clipboard.*`, `bf.ui.toast()`, `bf.locale.*`, and `bf.host.openExternal/revealInExplorer`. Cross-plugin calls and undeclared commands are always rejected by the host.\n",
        "- BoomFlow v0.4.5+ mounts `renderer: \"webui\"` surfaces at **full workbench width and full available viewport height by default** (no fixed `540px` height ceiling and no `1024px` width cap). Style `html, body { height: 100%; margin: 0; }` and adapt responsively from `400px` compact sidebar up to maximized/4K desktop windows. Only set `layout: { flexFill: false }` or `{ fullWidth: false }` when explicitly opting into host-scrolled or centered-width layouts.\n\n",
        "## 6. Verification Gate\n",
        "- After every change, run `bfpm check --json` and resolve every `error` diagnostic.\n",
        "- Review any permission diff proposed by `bfpm check --fix` explicitly before packing with `bfpm pack`.\n"
    )
}

fn publisher_ident_re() -> &'static Regex {
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| Regex::new(r"^[a-z0-9][a-z0-9-]{1,30}$").unwrap())
}

fn plugin_name_re() -> &'static Regex {
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| Regex::new(r"^[a-z0-9][a-z0-9-]{1,40}$").unwrap())
}

/// Scaffold a complete, check-clean BoomFlow Plugin v1 project into `dest_dir`,
/// including synchronized multi-agent AI rule files (`AGENTS.md`, `CLAUDE.md`, `SKILL.md`,
/// `.cursor/rules/boomflow-plugin.mdc`, `.trae/rules/boomflow-plugin.md`).
///
/// Returns the sorted list of relative file paths created.
pub fn scaffold_plugin(
    dest_dir: &Path,
    template: PluginTemplateKind,
    publisher: &str,
    name: &str,
) -> Result<Vec<String>, PluginCoreError> {
    if !publisher_ident_re().is_match(publisher) {
        return Err(PluginCoreError::InvalidArgument {
            message: format!(
                "invalid publisher '{}'; must match ^[a-z0-9][a-z0-9-]{{1,30}}$",
                publisher
            ),
        });
    }
    if !plugin_name_re().is_match(name) {
        return Err(PluginCoreError::InvalidArgument {
            message: format!(
                "invalid plugin name '{}'; must match ^[a-z0-9][a-z0-9-]{{1,40}}$",
                name
            ),
        });
    }

    let manifest_target = dest_dir.join(MANIFEST_FILENAME);
    if manifest_target.exists() {
        return Err(PluginCoreError::TargetAlreadyExists {
            path: manifest_target.to_string_lossy().to_string(),
        });
    }

    fs::create_dir_all(dest_dir)
        .map_err(|e| PluginCoreError::io_err(format!("creating {}", dest_dir.display()), e))?;

    let plugin_id = format!("{}.{}", publisher, name);
    let sym_prefix = format!("{}_{}", publisher.replace('-', "_"), name.replace('-', "_"));
    let cmd_id = format!("{}_run", sym_prefix);
    let native_cmd = format!("bf_{}_{}", publisher.replace('-', "_"), name.replace('-', "_"));

    let mut created: Vec<String> = Vec::new();
    let mut write_file_bytes = |rel: &str, bytes: &[u8]| -> Result<(), PluginCoreError> {
        let full = dest_dir.join(rel);
        if let Some(p) = full.parent() {
            fs::create_dir_all(p)
                .map_err(|e| PluginCoreError::io_err(format!("creating {}", p.display()), e))?;
        }
        fs::write(&full, bytes)
            .map_err(|e| PluginCoreError::io_err(format!("writing {}", rel), e))?;
        created.push(rel.to_string());
        Ok(())
    };

    // Build manifest + template-specific files
    let manifest = match template {
        PluginTemplateKind::Asset => {
            let asset_rel = format!("assets/{}.json", name);
            let asset_json = serde_json::json!({
                "schemaVersion": 1,
                "slot": "colorTheme",
                "name": format!("{} Color Theme", name),
                "layers": {
                    "ETCH/TOP": "#ef4444",
                    "ETCH/BOTTOM": "#3b82f6",
                    "PACKAGE GEOMETRY/SILKSCREEN_TOP": "#f8fafc"
                }
            });
            write_file_bytes(
                &asset_rel,
                format!("{}\n", serde_json::to_string_pretty(&asset_json).unwrap()).as_bytes(),
            )?;

            PluginManifest {
                schema: Some(CANONICAL_SCHEMA_URL.to_string()),
                id: plugin_id.clone(),
                version: "0.1.0".to_string(),
                publisher: publisher.to_string(),
                display_name: LocalizedText::new(format!("{} 预设", name), format!("{} Preset", name)),
                description: LocalizedText::new(
                    "受限只读数据资产预设（安装仅注册，应用前预览差异）",
                    "Restricted read-only JSON data asset preset",
                ),
                license: Some("MIT".to_string()),
                repository: None,
                icon: None,
                engines: EnginesSpec {
                    boomflow: ">=0.4.0".to_string(),
                    plugin_api: PLUGIN_API_VERSION,
                    allegro: Some(">=16.6 <=25.1".to_string()),
                    capture: None,
                },
                requires_capabilities: vec!["assets.colorTheme.v1".to_string()],
                activation: vec!["onAsset".to_string()],
                permissions: PermissionSet::default(),
                contributes: ContributesSpec {
                    assets: vec![AssetContribution {
                        slot: "colorTheme".to_string(),
                        id: name.to_string(),
                        path: asset_rel,
                        display_name: Some(LocalizedText::new(
                            format!("{} 配色", name),
                            format!("{} Colors", name),
                        )),
                        description: Some(LocalizedText::new(
                            "高对比度 PCB 配色预设",
                            "High-contrast PCB color preset",
                        )),
                    }],
                    ..Default::default()
                },
                config_schema: None,
                data_version: None,
            }
        }

        PluginTemplateKind::LogicQuickJs => {
            let params_rel = "schemas/run.params.json";
            write_file_bytes(params_rel, default_params_schema_json().as_bytes())?;
            let js_src = concat!(
                "// BoomFlow Managed QuickJS-ng Plugin Entry\n",
                "// Reads read-only Canonical Board IR and returns a report or MutationOps proposal.\n",
                "function plan(ctx) {\n",
                "  const ir = ctx.ir || {};\n",
                "  const args = ctx.args || {};\n",
                "  const components = Array.isArray(ir.components) ? ir.components : [];\n",
                "  const limit = typeof args.limit === 'number' ? args.limit : 50;\n",
                "  return {\n",
                "    summary: `Analyzed ${components.length} component(s)`,\n",
                "    operations: [],\n",
                "    report: {\n",
                "      totalComponents: components.length,\n",
                "      rows: components.slice(0, limit).map((c) => ({\n",
                "        objectKey: c.objectKey || '',\n",
                "        refdes: c.refdes || '',\n",
                "        footprint: c.footprint || c.package || ''\n",
                "      }))\n",
                "    }\n",
                "  };\n",
                "}\n",
                "module.exports = { plan };\n"
            );
            write_file_bytes("logic/index.js", js_src.as_bytes())?;
            let fixture_json = serde_json::json!({
                "name": "sample_board_components",
                "commandId": cmd_id,
                "description": "Offline Board IR v1 fixture for bfpm test",
                "args": { "limit": 50 },
                "expectOpsCount": 0,
                "expectReportKeys": ["totalComponents", "rows"],
                "ir": {
                    "irVersion": 1,
                    "units": "mm",
                    "accuracy": 4,
                    "designMeta": { "boardName": "sample.brd", "spbVersion": "24.1" },
                    "components": [
                        { "objectKey": "comp/R1", "refdes": "R1", "footprint": "R0603", "xDb": 1000, "yDb": 1000, "rotation": 0, "layer": "TOP" },
                        { "objectKey": "comp/C1", "refdes": "C1", "footprint": "C0603", "xDb": 2000, "yDb": 1000, "rotation": 0, "layer": "TOP" }
                    ]
                }
            });
            write_file_bytes(
                "tests/fixtures/sample_board.fixture.json",
                format!("{}\n", serde_json::to_string_pretty(&fixture_json).unwrap()).as_bytes(),
            )?;

            PluginManifest {
                schema: Some(CANONICAL_SCHEMA_URL.to_string()),
                id: plugin_id.clone(),
                version: "0.1.0".to_string(),
                publisher: publisher.to_string(),
                display_name: LocalizedText::new(
                    format!("{} 沙箱分析", name),
                    format!("{} QuickJS Logic", name),
                ),
                description: LocalizedText::new(
                    "基于 QuickJS-ng 沙箱和只读 Board IR 的受控插件",
                    "Managed QuickJS-ng sandbox plugin over read-only Board IR",
                ),
                license: Some("MIT".to_string()),
                repository: None,
                icon: None,
                engines: EnginesSpec {
                    boomflow: ">=0.4.0".to_string(),
                    plugin_api: PLUGIN_API_VERSION,
                    allegro: Some(">=16.6 <=25.1".to_string()),
                    capture: None,
                },
                requires_capabilities: vec![
                    "allegro.ir.v1".to_string(),
                    "command.plan_apply".to_string(),
                ],
                activation: vec![format!("onCommand:{}", cmd_id)],
                permissions: PermissionSet {
                    allegro_read: Some(PermissionGrant::Reason(
                        "Read current Allegro board metadata and components".to_string(),
                    )),
                    network: Some(PermissionGrant::Flag(false)),
                    process: Some(PermissionGrant::Flag(false)),
                    ..Default::default()
                },
                contributes: ContributesSpec {
                    surfaces: vec![SurfaceContribution {
                        surface_type: SurfaceType::Headless,
                        id: "main".to_string(),
                        icon: Some("cpu".to_string()),
                        category: Some("allegro".to_string()),
                        workflow_group: Some("ext".to_string()),
                        search_aliases: Some(name.to_string()),
                        slot: None,
                        layout: None,
                        renderer: SurfaceRenderer::None,
                        form: None,
                        entry: None,
                        command: Some(cmd_id.clone()),
                    }],
                    commands: vec![CommandContribution {
                        id: cmd_id,
                        host: PluginHost::Allegro,
                        runtime: PluginRuntime::Quickjs,
                        entry: Some("logic/index.js".to_string()),
                        execution: ExecutionMode::Managed,
                        permissions: vec!["allegro.read".to_string()],
                        function: None,
                        apply_function: None,
                        params: Some(params_rel.to_string()),
                        ir: vec!["designMeta".to_string(), "components".to_string()],
                        operations: vec![],
                        requires_capabilities: vec![],
                        transaction: Some(TransactionMode::None),
                        backup: Some(BackupMode::None),
                        timeout_ms: Some(15000),
                        native_command: None,
                        mcp: Some(McpExposeSpec {
                            expose: false,
                            requires_confirm: true,
                        }),
                    }],
                    ..Default::default()
                },
                config_schema: None,
                data_version: None,
            }
        }

        PluginTemplateKind::LogicWasm => {
            let params_rel = "schemas/run.params.json";
            write_file_bytes(params_rel, default_params_schema_json().as_bytes())?;
            // Minimal valid empty WASM binary module (\0asm + version 1)
            write_file_bytes("logic/plugin.wasm", b"\0asm\x01\x00\x00\x00")?;
            write_file_bytes(
                "logic/README.md",
                b"# WASM Sandbox Module (Reserved Runtime)\n\nCompile your Rust/Extism plugin to `wasm32-unknown-unknown` and place the artifact at `logic/plugin.wasm`.\nNote: `quickjs` is the primary v1 sandbox runtime; `wasm` is reserved for future heavy-compute workloads.\n",
            )?;

            PluginManifest {
                schema: Some(CANONICAL_SCHEMA_URL.to_string()),
                id: plugin_id.clone(),
                version: "0.1.0".to_string(),
                publisher: publisher.to_string(),
                display_name: LocalizedText::new(
                    format!("{} WASM 模块", name),
                    format!("{} WASM Logic", name),
                ),
                description: LocalizedText::new(
                    "预留 WASM 沙箱扩展位模板",
                    "Managed WASM sandbox plugin template (reserved runtime)",
                ),
                license: Some("MIT".to_string()),
                repository: None,
                icon: None,
                engines: EnginesSpec {
                    boomflow: ">=0.4.0".to_string(),
                    plugin_api: PLUGIN_API_VERSION,
                    allegro: Some(">=16.6 <=25.1".to_string()),
                    capture: None,
                },
                requires_capabilities: vec![
                    "allegro.ir.v1".to_string(),
                    "sandbox.wasm.v1".to_string(),
                ],
                activation: vec![format!("onCommand:{}", cmd_id)],
                permissions: PermissionSet {
                    allegro_read: Some(PermissionGrant::Reason(
                        "Read current Allegro board IR snapshot".to_string(),
                    )),
                    network: Some(PermissionGrant::Flag(false)),
                    process: Some(PermissionGrant::Flag(false)),
                    ..Default::default()
                },
                contributes: ContributesSpec {
                    surfaces: vec![SurfaceContribution {
                        surface_type: SurfaceType::Headless,
                        id: "main".to_string(),
                        icon: Some("box".to_string()),
                        category: Some("allegro".to_string()),
                        workflow_group: Some("ext".to_string()),
                        search_aliases: Some(name.to_string()),
                        slot: None,
                        layout: None,
                        renderer: SurfaceRenderer::None,
                        form: None,
                        entry: None,
                        command: Some(cmd_id.clone()),
                    }],
                    commands: vec![CommandContribution {
                        id: cmd_id,
                        host: PluginHost::Allegro,
                        runtime: PluginRuntime::Wasm,
                        entry: Some("logic/plugin.wasm".to_string()),
                        execution: ExecutionMode::Managed,
                        permissions: vec!["allegro.read".to_string()],
                        function: None,
                        apply_function: None,
                        params: Some(params_rel.to_string()),
                        ir: vec!["designMeta".to_string(), "components".to_string()],
                        operations: vec![],
                        requires_capabilities: vec![],
                        transaction: Some(TransactionMode::None),
                        backup: Some(BackupMode::None),
                        timeout_ms: Some(30000),
                        native_command: None,
                        mcp: Some(McpExposeSpec {
                            expose: false,
                            requires_confirm: true,
                        }),
                    }],
                    ..Default::default()
                },
                config_schema: None,
                data_version: None,
            }
        }

        PluginTemplateKind::ScriptSkill => {
            let params_rel = "schemas/run.params.json";
            write_file_bytes(params_rel, default_params_schema_json().as_bytes())?;
            let entry_rel = format!("skill/{}.il", name);
            let fn_name = format!("{}_apply", sym_prefix);
            let skill_src = format!(
                "; BoomFlow Allegro Native SKILL Plugin (Pure 7-bit ASCII for SPB 16.6-25.1)\n\
                 ; Global symbols MUST start with {prefix}_\n\n\
                 procedure({fn_name}(args)\n\
                   let((designName count)\n\
                     if(isCallable('bf_should_cancel) && bf_should_cancel() then\n\
                       list(nil nil \"CANCELLED\")\n\
                     else\n\
                       designName = axlCurrentDesign()\n\
                       count = length(axlDBGetDesign()->components)\n\
                       list(t list('design designName 'componentCount count) nil)\n\
                     )\n\
                   )\n\
                 )\n",
                prefix = sym_prefix,
                fn_name = fn_name,
            );
            write_file_bytes(&entry_rel, skill_src.as_bytes())?;

            PluginManifest {
                schema: Some(CANONICAL_SCHEMA_URL.to_string()),
                id: plugin_id.clone(),
                version: "0.1.0".to_string(),
                publisher: publisher.to_string(),
                display_name: LocalizedText::new(
                    format!("{} SKILL 脚本", name),
                    format!("{} SKILL Script", name),
                ),
                description: LocalizedText::new(
                    "Allegro 原生 SKILL 插件（需完整权限确认，纯 ASCII 兼容 SPB 16.6-25.1）",
                    "Native Allegro SKILL plugin (pure ASCII, SPB 16.6-25.1)",
                ),
                license: Some("MIT".to_string()),
                repository: None,
                icon: None,
                engines: EnginesSpec {
                    boomflow: ">=0.4.0".to_string(),
                    plugin_api: PLUGIN_API_VERSION,
                    allegro: Some(">=16.6 <=25.1".to_string()),
                    capture: None,
                },
                requires_capabilities: vec!["allegro.native.skill".to_string()],
                activation: vec![format!("onCommand:{}", cmd_id)],
                permissions: PermissionSet {
                    allegro_read: Some(PermissionGrant::Reason(
                        "Inspect active Allegro board design metadata and components".to_string(),
                    )),
                    network: Some(PermissionGrant::Flag(false)),
                    process: Some(PermissionGrant::Flag(false)),
                    ..Default::default()
                },
                contributes: ContributesSpec {
                    surfaces: vec![SurfaceContribution {
                        surface_type: SurfaceType::Headless,
                        id: "main".to_string(),
                        icon: Some("terminal".to_string()),
                        category: Some("allegro".to_string()),
                        workflow_group: Some("ext".to_string()),
                        search_aliases: Some(name.to_string()),
                        slot: None,
                        layout: None,
                        renderer: SurfaceRenderer::None,
                        form: None,
                        entry: None,
                        command: Some(cmd_id.clone()),
                    }],
                    commands: vec![CommandContribution {
                        id: cmd_id,
                        host: PluginHost::Allegro,
                        runtime: PluginRuntime::Skill,
                        entry: Some(entry_rel),
                        execution: ExecutionMode::Native,
                        permissions: vec!["allegro.read".to_string()],
                        function: Some(fn_name),
                        apply_function: None,
                        params: Some(params_rel.to_string()),
                        ir: vec![],
                        operations: vec![],
                        requires_capabilities: vec![],
                        transaction: Some(TransactionMode::None),
                        backup: Some(BackupMode::None),
                        timeout_ms: Some(30000),
                        native_command: Some(native_cmd),
                        mcp: Some(McpExposeSpec {
                            expose: false,
                            requires_confirm: true,
                        }),
                    }],
                    ..Default::default()
                },
                config_schema: None,
                data_version: None,
            }
        }

        PluginTemplateKind::ScriptTcl => {
            let params_rel = "schemas/run.params.json";
            write_file_bytes(params_rel, default_params_schema_json().as_bytes())?;
            let entry_rel = format!("tcl/{}.tcl", name);
            let ns = format!("::BoomFlowPlugin::{}", sym_prefix);
            let tcl_src = format!(
                "# BoomFlow OrCAD Capture Native Tcl Plugin (Pure 7-bit ASCII, Tcl 8.4 compatible)\n\
                 # Top-level source MUST only declare procs/variables inside the plugin namespace.\n\n\
                 namespace eval {ns} {{\n\
                     proc run {{argsDict}} {{\n\
                         set count 0\n\
                         if {{[llength [info procs ::BoomFlowPlugin::withParts]] > 0}} {{\n\
                             ::BoomFlowPlugin::withParts part {{\n\
                                 incr count\n\
                             }}\n\
                         }}\n\
                         return [list ok 1 partCount $count]\n\
                     }}\n\
                 }}\n",
                ns = ns,
            );
            write_file_bytes(&entry_rel, tcl_src.as_bytes())?;

            PluginManifest {
                schema: Some(CANONICAL_SCHEMA_URL.to_string()),
                id: plugin_id.clone(),
                version: "0.1.0".to_string(),
                publisher: publisher.to_string(),
                display_name: LocalizedText::new(
                    format!("{} Capture Tcl", name),
                    format!("{} Capture Tcl", name),
                ),
                description: LocalizedText::new(
                    "OrCAD Capture 原生 Tcl 插件（托管 DBO 迭代，兼容 Tcl 8.4）",
                    "Native OrCAD Capture Tcl plugin (managed DBO iterators, Tcl 8.4 safe)",
                ),
                license: Some("MIT".to_string()),
                repository: None,
                icon: None,
                engines: EnginesSpec {
                    boomflow: ">=0.4.0".to_string(),
                    plugin_api: PLUGIN_API_VERSION,
                    allegro: None,
                    capture: Some(">=16.6 <=25.1".to_string()),
                },
                requires_capabilities: vec!["capture.native.tcl".to_string()],
                activation: vec![format!("onCommand:{}", cmd_id)],
                permissions: PermissionSet {
                    capture_read: Some(PermissionGrant::Reason(
                        "Inspect active OrCAD Capture schematic parts".to_string(),
                    )),
                    network: Some(PermissionGrant::Flag(false)),
                    process: Some(PermissionGrant::Flag(false)),
                    ..Default::default()
                },
                contributes: ContributesSpec {
                    surfaces: vec![SurfaceContribution {
                        surface_type: SurfaceType::Headless,
                        id: "main".to_string(),
                        icon: Some("file-code".to_string()),
                        category: Some("capture".to_string()),
                        workflow_group: Some("ext".to_string()),
                        search_aliases: Some(name.to_string()),
                        slot: None,
                        layout: None,
                        renderer: SurfaceRenderer::None,
                        form: None,
                        entry: None,
                        command: Some(cmd_id.clone()),
                    }],
                    commands: vec![CommandContribution {
                        id: cmd_id,
                        host: PluginHost::Capture,
                        runtime: PluginRuntime::Tcl,
                        entry: Some(entry_rel),
                        execution: ExecutionMode::Native,
                        permissions: vec!["capture.read".to_string()],
                        function: Some(format!("{}::run", ns)),
                        apply_function: None,
                        params: Some(params_rel.to_string()),
                        ir: vec![],
                        operations: vec![],
                        requires_capabilities: vec![],
                        transaction: Some(TransactionMode::None),
                        backup: Some(BackupMode::None),
                        timeout_ms: Some(30000),
                        native_command: None,
                        mcp: Some(McpExposeSpec {
                            expose: false,
                            requires_confirm: true,
                        }),
                    }],
                    ..Default::default()
                },
                config_schema: None,
                data_version: None,
            }
        }

        PluginTemplateKind::Declarative => {
            let params_rel = "schemas/run.params.json";
            write_file_bytes(params_rel, default_params_schema_json().as_bytes())?;
            let form_json = serde_json::json!({
                "$schema": crate::schema::DECLARATIVE_FORM_SCHEMA_URL,
                "schemaVersion": 1,
                "title": { "zh": format!("{} 工具", name), "en": format!("{} Tool", name) },
                "description": {
                    "zh": "基于声明式表单与受控 QuickJS-ng 沙箱的插件",
                    "en": "Declarative form backed by managed QuickJS-ng sandbox logic"
                },
                "commandId": cmd_id,
                "submitLabel": { "zh": "执行分析", "en": "Run Analysis" },
                "fields": [
                    {
                        "key": "filterPrefix",
                        "type": "text",
                        "label": { "zh": "位号前缀", "en": "Refdes Prefix" },
                        "default": "R"
                    },
                    {
                        "key": "limit",
                        "type": "number",
                        "label": { "zh": "最大条数", "en": "Max Items" },
                        "default": 50,
                        "min": 1,
                        "max": 1000
                    }
                ],
                "resultViews": [
                    {
                        "id": "matches",
                        "type": "result-table",
                        "title": { "zh": "匹配结果", "en": "Matching Components" },
                        "dataKey": "rows",
                        "columns": [
                            {
                                "key": "refdes",
                                "label": { "zh": "位号", "en": "Refdes" },
                                "highlightObjectKey": true
                            },
                            {
                                "key": "footprint",
                                "label": { "zh": "封装", "en": "Footprint" }
                            }
                        ]
                    }
                ]
            });
            write_file_bytes(
                "forms/main.form.json",
                format!("{}\n", serde_json::to_string_pretty(&form_json).unwrap()).as_bytes(),
            )?;
            write_file_bytes(
                "logic/index.js",
                concat!(
                    "function plan(ctx) {\n",
                    "  const ir = ctx.ir || {};\n",
                    "  const args = ctx.args || {};\n",
                    "  const prefix = String(args.filterPrefix ?? '');\n",
                    "  const limit = typeof args.limit === 'number' ? args.limit : 50;\n",
                    "  const items = (ir.components || []).filter((c) => !prefix || String(c.refdes || '').startsWith(prefix));\n",
                    "  return {\n",
                    "    summary: `Matched ${items.length} component(s)`,\n",
                    "    operations: [],\n",
                    "    report: { rows: items.slice(0, limit) }\n",
                    "  };\n",
                    "}\n",
                    "module.exports = { plan };\n"
                ).as_bytes(),
            )?;
            let fixture_json = serde_json::json!({
                "name": "sample_board_filter",
                "commandId": cmd_id,
                "description": "Offline Board IR v1 fixture for declarative QuickJS tool",
                "args": { "filterPrefix": "R", "limit": 50 },
                "expectOpsCount": 0,
                "expectReportKeys": ["rows"],
                "ir": {
                    "irVersion": 1,
                    "units": "mm",
                    "accuracy": 4,
                    "designMeta": { "boardName": "sample.brd", "spbVersion": "24.1" },
                    "components": [
                        { "objectKey": "comp/R1", "refdes": "R1", "footprint": "R0603", "xDb": 1000, "yDb": 1000, "rotation": 0, "layer": "TOP" },
                        { "objectKey": "comp/C1", "refdes": "C1", "footprint": "C0603", "xDb": 2000, "yDb": 1000, "rotation": 0, "layer": "TOP" }
                    ]
                }
            });
            write_file_bytes(
                "tests/fixtures/sample_board.fixture.json",
                format!("{}\n", serde_json::to_string_pretty(&fixture_json).unwrap()).as_bytes(),
            )?;

            PluginManifest {
                schema: Some(CANONICAL_SCHEMA_URL.to_string()),
                id: plugin_id.clone(),
                version: "0.1.0".to_string(),
                publisher: publisher.to_string(),
                display_name: LocalizedText::new(
                    format!("{} 声明式工具", name),
                    format!("{} Declarative Tool", name),
                ),
                description: LocalizedText::new(
                    "宿主原生 shadcn 声明式表单 + QuickJS 受控逻辑",
                    "Host-rendered shadcn declarative form backed by managed QuickJS logic",
                ),
                license: Some("MIT".to_string()),
                repository: None,
                icon: None,
                engines: EnginesSpec {
                    boomflow: ">=0.4.0".to_string(),
                    plugin_api: PLUGIN_API_VERSION,
                    allegro: Some(">=16.6 <=25.1".to_string()),
                    capture: None,
                },
                requires_capabilities: vec![
                    "allegro.ir.v1".to_string(),
                    "command.plan_apply".to_string(),
                ],
                activation: vec!["onTool".to_string(), format!("onCommand:{}", cmd_id)],
                permissions: PermissionSet {
                    allegro_read: Some(PermissionGrant::Reason(
                        "Read Allegro components for filtering".to_string(),
                    )),
                    network: Some(PermissionGrant::Flag(false)),
                    process: Some(PermissionGrant::Flag(false)),
                    ..Default::default()
                },
                contributes: ContributesSpec {
                    surfaces: vec![SurfaceContribution {
                        surface_type: SurfaceType::ToolPage,
                        id: "main".to_string(),
                        icon: Some("sliders".to_string()),
                        category: Some("allegro".to_string()),
                        workflow_group: Some("ext".to_string()),
                        search_aliases: Some(name.to_string()),
                        slot: None,
                        layout: Some(SurfaceLayout::default()),
                        renderer: SurfaceRenderer::Declarative,
                        form: Some("forms/main.form.json".to_string()),
                        entry: None,
                        command: Some(cmd_id.clone()),
                    }],
                    commands: vec![CommandContribution {
                        id: cmd_id,
                        host: PluginHost::Allegro,
                        runtime: PluginRuntime::Quickjs,
                        entry: Some("logic/index.js".to_string()),
                        execution: ExecutionMode::Managed,
                        permissions: vec!["allegro.read".to_string()],
                        function: None,
                        apply_function: None,
                        params: Some(params_rel.to_string()),
                        ir: vec!["designMeta".to_string(), "components".to_string()],
                        operations: vec![],
                        requires_capabilities: vec![],
                        transaction: Some(TransactionMode::None),
                        backup: Some(BackupMode::None),
                        timeout_ms: Some(15000),
                        native_command: None,
                        mcp: Some(McpExposeSpec {
                            expose: false,
                            requires_confirm: true,
                        }),
                    }],
                    ..Default::default()
                },
                config_schema: None,
                data_version: None,
            }
        }

        PluginTemplateKind::WebUi => {
            let params_rel = "schemas/run.params.json";
            write_file_bytes(params_rel, default_params_schema_json().as_bytes())?;
            write_file_bytes(
                "logic/index.js",
                b"function plan(ctx) {\n  const components = (ctx.ir && Array.isArray(ctx.ir.components)) ? ctx.ir.components : [];\n  return { operations: [], report: { count: components.length, args: ctx.args || {} } };\n}\nmodule.exports = { plan };\n",
            )?;
            write_file_bytes(
                "ui/index.html",
                b"<!doctype html>\n<html lang=\"en\">\n<head>\n  <meta charset=\"utf-8\" />\n  <title>BoomFlow Plugin WebUI</title>\n</head>\n<body>\n  <main id=\"app\">BoomFlow Isolated WebUI</main>\n  <script type=\"module\" src=\"./app.js\"></script>\n</body>\n</html>\n",
            )?;
            write_file_bytes(
                "ui/app.js",
                b"// Sandboxed iframe WebUI entry -- use @boomflow/sdk (bf.storage / bf.rpc).\nconst root = document.getElementById('app');\nif (root) {\n  root.textContent = 'Ready (isolated bfplugin:// sandbox)';\n}\n",
            )?;

            PluginManifest {
                schema: Some(CANONICAL_SCHEMA_URL.to_string()),
                id: plugin_id.clone(),
                version: "0.1.0".to_string(),
                publisher: publisher.to_string(),
                display_name: LocalizedText::new(
                    format!("{} WebUI 工具", name),
                    format!("{} WebUI Tool", name),
                ),
                description: LocalizedText::new(
                    "隔离 iframe WebUI（仅服务 ui/，通过 @boomflow/sdk 通信）",
                    "Isolated iframe WebUI served strictly from ui/ via @boomflow/sdk",
                ),
                license: Some("MIT".to_string()),
                repository: None,
                icon: None,
                engines: EnginesSpec {
                    boomflow: ">=0.4.0".to_string(),
                    plugin_api: PLUGIN_API_VERSION,
                    allegro: Some(">=16.6 <=25.1".to_string()),
                    capture: None,
                },
                requires_capabilities: vec![
                    "allegro.ir.v1".to_string(),
                    "webui.sandbox.v1".to_string(),
                ],
                activation: vec!["onTool".to_string(), format!("onCommand:{}", cmd_id)],
                permissions: PermissionSet {
                    allegro_read: Some(PermissionGrant::Reason(
                        "Read Allegro board summary for WebUI visualization".to_string(),
                    )),
                    network: Some(PermissionGrant::Flag(false)),
                    process: Some(PermissionGrant::Flag(false)),
                    ..Default::default()
                },
                contributes: ContributesSpec {
                    surfaces: vec![SurfaceContribution {
                        surface_type: SurfaceType::ToolPage,
                        id: "main".to_string(),
                        icon: Some("layout-dashboard".to_string()),
                        category: Some("allegro".to_string()),
                        workflow_group: Some("ext".to_string()),
                        search_aliases: Some(name.to_string()),
                        slot: None,
                        layout: Some(SurfaceLayout {
                            flex_fill: true,
                            full_width: Some(true),
                            docked_footer: None,
                        }),
                        renderer: SurfaceRenderer::Webui,
                        form: None,
                        entry: Some("ui/index.html".to_string()),
                        command: Some(cmd_id.clone()),
                    }],
                    commands: vec![CommandContribution {
                        id: cmd_id,
                        host: PluginHost::Allegro,
                        runtime: PluginRuntime::Quickjs,
                        entry: Some("logic/index.js".to_string()),
                        execution: ExecutionMode::Managed,
                        permissions: vec!["allegro.read".to_string()],
                        function: None,
                        apply_function: None,
                        params: Some(params_rel.to_string()),
                        ir: vec!["designMeta".to_string(), "components".to_string()],
                        operations: vec![],
                        requires_capabilities: vec![],
                        transaction: Some(TransactionMode::None),
                        backup: Some(BackupMode::None),
                        timeout_ms: Some(15000),
                        native_command: None,
                        mcp: Some(McpExposeSpec {
                            expose: false,
                            requires_confirm: true,
                        }),
                    }],
                    ..Default::default()
                },
                config_schema: None,
                data_version: None,
            }
        }
    };

    // Write manifest
    let manifest_json = serde_json::to_string_pretty(&manifest).map_err(|e| {
        PluginCoreError::ManifestParse {
            message: format!("failed serializing template manifest: {}", e),
        }
    })?;
    write_file_bytes(MANIFEST_FILENAME, format!("{}\n", manifest_json).as_bytes())?;

    // Locales & README
    write_file_bytes(
        "locales/zh.json",
        format!(
            "{{\n  \"title\": \"{}\",\n  \"description\": \"{}\"\n}}\n",
            manifest.display_name.best("zh"),
            manifest.description.best("zh")
        )
        .as_bytes(),
    )?;
    write_file_bytes(
        "locales/en.json",
        format!(
            "{{\n  \"title\": \"{}\",\n  \"description\": \"{}\"\n}}\n",
            manifest.display_name.best("en"),
            manifest.description.best("en")
        )
        .as_bytes(),
    )?;
    write_file_bytes(
        "README.md",
        format!(
            "# {}\n\n{}\n\n## Development\n\n```pwsh\nbfpm check --json\nbfpm pack\n```\n",
            plugin_id,
            manifest.description.best("en")
        )
        .as_bytes(),
    )?;

    // Synchronized single-source AI rule files
    let rules = canonical_agents_rules_markdown();
    write_file_bytes("AGENTS.md", rules.as_bytes())?;
    write_file_bytes("CLAUDE.md", rules.as_bytes())?;
    write_file_bytes(
        "SKILL.md",
        format!(
            "---\nname: boomflow-plugin-{name}\ndescription: Engineering standards and SPB 16.6-25.1 safety rules for BoomFlow plugin {id}.\n---\n\n{rules}",
            name = name,
            id = plugin_id,
            rules = rules
        )
        .as_bytes(),
    )?;
    write_file_bytes(
        ".cursor/rules/boomflow-plugin.mdc",
        format!(
            "---\ndescription: BoomFlow Plugin v1 engineering rules for {id}\nalwaysApply: true\n---\n\n{rules}",
            id = plugin_id,
            rules = rules
        )
        .as_bytes(),
    )?;
    write_file_bytes(".trae/rules/boomflow-plugin.md", rules.as_bytes())?;

    created.sort();
    Ok(created)
}

fn default_params_schema_json() -> String {
    serde_json::to_string_pretty(&serde_json::json!({
        "$schema": "https://json-schema.org/draft/2020-12/schema",
        "title": "Command Parameters",
        "type": "object",
        "additionalProperties": false,
        "properties": {
            "limit": {
                "type": "integer",
                "minimum": 1,
                "maximum": 1000,
                "default": 50,
                "description": "Maximum number of items to include in results."
            }
        }
    }))
    .unwrap()
        + "\n"
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::scanner::scan_plugin_dir;

    #[test]
    fn all_scaffolded_templates_pass_scan_cleanly_and_generate_all_ai_rules() {
        for &kind in PluginTemplateKind::ALL {
            let dir = std::env::temp_dir().join(format!(
                "bf_plugin_core_tpl_{}_{}",
                kind.as_str(),
                uuid::Uuid::new_v4()
            ));
            let created = scaffold_plugin(&dir, kind, "acme", "demo-tool")
                .unwrap_or_else(|e| panic!("scaffold {:?} failed: {}", kind, e));

            // Verify all 5 synchronized AI rule files exist
            for rule_file in [
                "AGENTS.md",
                "CLAUDE.md",
                "SKILL.md",
                ".cursor/rules/boomflow-plugin.mdc",
                ".trae/rules/boomflow-plugin.md",
            ] {
                assert!(
                    created.iter().any(|p| p == rule_file),
                    "template {:?} missing AI rule file '{}'",
                    kind,
                    rule_file
                );
                assert!(dir.join(rule_file).is_file());
            }

            let report = scan_plugin_dir(&dir)
                .unwrap_or_else(|e| panic!("scan {:?} failed: {}", kind, e));
            assert!(
                report.ok,
                "template {:?} failed scan with diagnostics: {:?}",
                kind, report.diagnostics
            );
            assert!(
                report.is_ascii_clean,
                "template {:?} was not ASCII clean",
                kind
            );

            if kind == PluginTemplateKind::Declarative {
                let form_raw = fs::read_to_string(dir.join("forms/main.form.json")).unwrap();
                let form_spec: crate::form::DeclarativeFormSpec =
                    serde_json::from_str(&form_raw).unwrap();
                let form_diags = crate::form::validate_form_spec(&form_spec);
                assert!(
                    form_diags.is_empty(),
                    "Declarative template form failed validation: {:?}",
                    form_diags
                );
            }

            let _ = fs::remove_dir_all(&dir);
        }
    }

    #[test]
    fn docs_sdk_artifacts_stay_in_sync_with_code() {
        let crate_dir = Path::new(env!("CARGO_MANIFEST_DIR"));
        let sdk_dir = crate_dir.join("../../../../docs/plugin-sdk");
        assert!(sdk_dir.is_dir(), "expected docs/plugin-sdk at {}", sdk_dir.display());

        // 1. AGENTS.template.md matches canonical_agents_rules_markdown()
        let agents_md = fs::read_to_string(sdk_dir.join("AGENTS.template.md"))
            .unwrap()
            .replace("\r\n", "\n");
        assert_eq!(agents_md, canonical_agents_rules_markdown());

        // 2. All 5 canonical schemas in docs/plugin-sdk/schemas/ match their Rust generators
        let expected_schemas: [(&str, serde_json::Value); 5] = [
            (
                "schemas/plugin-v1.schema.json",
                crate::schema::canonical_manifest_json_schema(),
            ),
            (
                "schemas/ir-board-v1.schema.json",
                crate::schema::ir_board_v1_schema(),
            ),
            (
                "schemas/ir-schematic-v1.schema.json",
                crate::schema::ir_schematic_v1_schema(),
            ),
            (
                "schemas/mutation-ops-v1.schema.json",
                crate::schema::mutation_ops_v1_schema(),
            ),
            (
                "schemas/declarative-form-v1.schema.json",
                crate::schema::declarative_form_v1_schema(),
            ),
        ];
        for (rel, expected) in expected_schemas {
            let raw = fs::read_to_string(sdk_dir.join(rel))
                .unwrap_or_else(|e| panic!("failed reading {}: {}", rel, e));
            let actual: serde_json::Value = serde_json::from_str(&raw)
                .unwrap_or_else(|e| panic!("invalid JSON in {}: {}", rel, e));
            assert_eq!(actual, expected, "schema drift detected in {}", rel);
        }

        // 3. spb-api-matrix.v1.json matches SpbApiMatrix::builtin()
        let matrix_raw = fs::read_to_string(sdk_dir.join("spb-api-matrix.v1.json")).unwrap();
        let matrix: crate::scanner::SpbApiMatrix = serde_json::from_str(&matrix_raw).unwrap();
        assert_eq!(matrix, crate::scanner::SpbApiMatrix::builtin());
    }
}
