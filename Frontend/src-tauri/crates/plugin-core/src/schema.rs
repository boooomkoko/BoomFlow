use serde_json::{json, Value};

use crate::manifest::CANONICAL_SCHEMA_URL;

pub const IR_BOARD_SCHEMA_URL: &str = "https://flow.boooom.cn/schemas/ir-board/v1.json";
pub const IR_SCHEMATIC_SCHEMA_URL: &str = "https://flow.boooom.cn/schemas/ir-schematic/v1.json";
pub const MUTATION_OPS_SCHEMA_URL: &str = "https://flow.boooom.cn/schemas/mutation-ops/v1.json";
pub const DECLARATIVE_FORM_SCHEMA_URL: &str =
    "https://flow.boooom.cn/schemas/declarative-form/v1.json";

/// Generate the canonical BoomFlow Plugin Manifest v1 JSON Schema (Draft 2020-12).
///
/// Every property and `$defs` entry includes rich `description` and `examples` tailored for
/// AI coding agents (Claude Code, Cursor, Antigravity, Codex, Trae) and IDE IntelliSense.
pub fn canonical_manifest_json_schema() -> Value {
    json!({
        "$schema": "https://json-schema.org/draft/2020-12/schema",
        "$id": CANONICAL_SCHEMA_URL,
        "title": "BoomFlow Plugin Manifest v1",
        "description": "Canonical Manifest v1 contract for BoomFlow EDA plugins (Cadence Allegro / OrCAD Capture / Standalone). Sandbox plugins should prefer QuickJS-ng (runtime='quickjs') over read-only IR + MutationOps; WASM (runtime='wasm') is reserved for future heavy-compute workloads. Native SKILL/Tcl/process plugins execute with full user privileges and require explicit consent.",
        "type": "object",
        "additionalProperties": false,
        "required": [
            "id",
            "version",
            "publisher",
            "displayName",
            "description",
            "engines"
        ],
        "properties": root_properties(),
        "$defs": schema_defs()
    })
}

fn root_properties() -> Value {
    json!({
        "$schema": {
            "type": "string",
            "format": "uri",
            "description": "Canonical JSON Schema URI for editor validation and AI tooling.",
            "examples": [CANONICAL_SCHEMA_URL]
        },
        "id": {
            "type": "string",
            "pattern": "^[a-z0-9][a-z0-9-]{1,30}\\.[a-z0-9][a-z0-9-]{1,40}$",
            "description": "Globally unique plugin identifier formatted as '<publisher>.<plugin-name>' using lowercase ASCII letters, digits, and hyphens. The prefix before '.' MUST exactly match 'publisher'.",
            "examples": ["acme.teardrop", "acme.refdes-align", "boomflow.fab-jlcpcb"]
        },
        "version": {
            "type": "string",
            "pattern": "^(0|[1-9]\\d*)\\.(0|[1-9]\\d*)\\.(0|[1-9]\\d*)(?:-((?:0|[1-9]\\d*|\\d*[a-zA-Z-][0-9a-zA-Z-]*)(?:\\.(?:0|[1-9]\\d*|\\d*[a-zA-Z-][0-9a-zA-Z-]*))*))?(?:\\+([0-9a-zA-Z-]+(?:\\.[0-9a-zA-Z-]+)*))?$",
            "description": "Strict Semantic Versioning 2.0 string (MAJOR.MINOR.PATCH with optional prerelease/build metadata).",
            "examples": ["1.0.0", "1.2.0", "0.3.0-beta.1"]
        },
        "publisher": {
            "type": "string",
            "pattern": "^[a-z0-9][a-z0-9-]{1,30}$",
            "description": "Short lowercase ASCII publisher handle matching the prefix of 'id'. In public catalogs this binds to an immutable GitHub user/org ID.",
            "examples": ["acme", "boomflow"]
        },
        "displayName": {
            "$ref": "#/$defs/LocalizedText",
            "description": "Human-readable plugin display name shown in BoomFlow Marketplace, tool sidebar, and consent dialogs.",
            "examples": [
                { "zh": "泪滴管理", "en": "Teardrop Manager" },
                { "zh": "位号对齐", "en": "Refdes Align" }
            ]
        },
        "description": {
            "$ref": "#/$defs/LocalizedText",
            "description": "Concise single-sentence summary of what the plugin does.",
            "examples": [
                { "zh": "一键预览并添加/移除泪滴，支持按网络过滤", "en": "Preview and add/remove teardrops by net" }
            ]
        },
        "license": {
            "type": "string",
            "minLength": 1,
            "description": "SPDX license identifier declaring distribution rights (Cadence proprietary files are strictly forbidden).",
            "examples": ["MIT", "Apache-2.0", "BSD-3-Clause"]
        },
        "repository": {
            "type": "string",
            "format": "uri",
            "description": "Source repository URL used for reproducible builds and provenance verification.",
            "examples": ["https://github.com/acme/boomflow-teardrop"]
        },
        "icon": {
            "type": "string",
            "description": "Package-relative path to a 1:1 PNG icon (>=128x128 px). Path traversal is forbidden.",
            "examples": ["icon.png"]
        },
        "engines": {
            "$ref": "#/$defs/EnginesSpec",
            "description": "Minimum BoomFlow host version, Plugin API major version, and supported Cadence SPB host version ranges."
        },
        "requiresCapabilities": {
            "type": "array",
            "items": { "type": "string", "minLength": 1 },
            "uniqueItems": true,
            "default": [],
            "description": "Hard package-level host capabilities required before activation (e.g. 'allegro.ir.v1', 'allegro.tx_undo', 'allegro.snapshot', 'command.plan_apply', 'ops.moveRefdes.v1', 'allegro.native.skill'). Missing capabilities disable execution rather than silently downgrading.",
            "examples": [
                ["allegro.ir.v1", "allegro.tx_undo", "allegro.snapshot", "command.plan_apply", "ops.moveRefdes.v1"],
                ["allegro.native.skill", "allegro.tx_undo", "allegro.snapshot"]
            ]
        },
        "activation": {
            "type": "array",
            "items": { "type": "string", "minLength": 1 },
            "uniqueItems": true,
            "default": [],
            "description": "Lazy activation triggers controlling when BoomFlow loads this plugin.",
            "examples": [
                ["onTool", "onCommand:acme_teardrop_add"],
                ["onAsset", "onHook:check:design_qa"]
            ]
        },
        "permissions": {
            "$ref": "#/$defs/PermissionSet",
            "description": "Package-level permission ceiling with user-facing reasons and optional path scopes or network domains. Every command's permissions MUST be a subset of this ceiling."
        },
        "contributes": {
            "$ref": "#/$defs/ContributesSpec",
            "description": "Orthogonal extension contributions: surfaces, commands, hooks, restricted JSON assets, and EDA menus."
        },
        "configSchema": {
            "type": "string",
            "description": "Optional package-relative path to the JSON Schema validating persistent plugin settings.",
            "examples": ["schemas/config.schema.json"]
        },
        "dataVersion": {
            "type": "integer",
            "minimum": 1,
            "description": "Independent schema generation number for persistent plugin data in $pluginData, decoupled from code SemVer.",
            "examples": [1]
        }
    })
}

fn schema_defs() -> Value {
    json!({
        "LocalizedText": {
            "description": "Localized text map with 'zh' and 'en' keys (additional BCP-47 locale keys allowed), or a fallback plain string.",
            "oneOf": [
                {
                    "type": "object",
                    "properties": {
                        "zh": { "type": "string", "minLength": 1, "description": "Simplified Chinese text." },
                        "en": { "type": "string", "minLength": 1, "description": "English text." }
                    },
                    "additionalProperties": { "type": "string" },
                    "minProperties": 1
                },
                { "type": "string", "minLength": 1 }
            ],
            "examples": [{ "zh": "位号对齐", "en": "Refdes Align" }]
        },
        "EnginesSpec": {
            "type": "object",
            "additionalProperties": false,
            "required": ["boomflow", "pluginApi"],
            "description": "Version compatibility constraints for BoomFlow and Cadence SPB hosts.",
            "properties": {
                "boomflow": {
                    "type": "string",
                    "minLength": 1,
                    "description": "Required BoomFlow desktop version range.",
                    "examples": [">=0.4.0"]
                },
                "pluginApi": {
                    "type": "integer",
                    "const": 1,
                    "description": "BoomFlow Plugin API major version (must be 1 for Manifest v1).",
                    "examples": [1]
                },
                "allegro": {
                    "type": ["string", "null"],
                    "description": "Supported Cadence Allegro / OrCAD PCB Editor SPB range (e.g. '>=16.6 <=25.1'), or null if Allegro is not targeted.",
                    "examples": [">=16.6 <=25.1", ">=17.2 <=25.1", null]
                },
                "capture": {
                    "type": ["string", "null"],
                    "description": "Supported Cadence OrCAD Capture CIS SPB range (e.g. '>=16.6 <=25.1'), or null if Capture is not targeted.",
                    "examples": [">=16.6 <=25.1", null]
                }
            },
            "examples": [
                { "boomflow": ">=0.4.0", "pluginApi": 1, "allegro": ">=16.6 <=25.1", "capture": null }
            ]
        },
        "ScopedPermission": {
            "type": "object",
            "additionalProperties": false,
            "required": ["reason"],
            "description": "Scoped permission object combining a concise user-facing reason with bounded filesystem scopes or network hostnames.",
            "properties": {
                "reason": {
                    "type": "string",
                    "minLength": 1,
                    "description": "Single-sentence explanation shown in the BoomFlow consent dialog.",
                    "examples": ["导出变更报告", "Query ERP part inventory"]
                },
                "scope": {
                    "type": "array",
                    "items": {
                        "type": "string",
                        "enum": ["$designDir", "$pluginData", "$tempDir"]
                    },
                    "minItems": 1,
                    "uniqueItems": true,
                    "description": "Allowed host-managed directory scopes for fs.read / fs.write.",
                    "examples": [["$designDir", "$pluginData"]]
                },
                "domains": {
                    "type": "array",
                    "items": { "type": "string", "minLength": 1 },
                    "uniqueItems": true,
                    "description": "Allowed destination hostnames for host-proxied network access (bare hostnames only, no URL scheme or loopback).",
                    "examples": [["api.erp.example.com"]]
                }
            }
        },
        "PermissionGrant": {
            "description": "Permission declaration: false to explicitly deny, a concise reason string, or a scoped object with reason + scope/domains.",
            "oneOf": [
                {
                    "type": "boolean",
                    "const": false,
                    "description": "Explicitly declares the plugin does not request this permission."
                },
                {
                    "type": "string",
                    "minLength": 1,
                    "description": "Grants the permission with a user-facing reason sentence."
                },
                { "$ref": "#/$defs/ScopedPermission" }
            ],
            "examples": [
                false,
                "读取当前板卡叠层、网络与焊盘",
                { "reason": "导出变更报告", "scope": ["$designDir", "$pluginData"] }
            ]
        },
        "PermissionSet": permission_set_def(),
        "PluginRuntime": {
            "type": "string",
            "enum": ["none", "quickjs", "wasm", "skill", "tcl", "process"],
            "description": "Execution runtime. 'quickjs' (QuickJS-ng) is the primary managed sandbox runtime; 'wasm' is reserved for future heavy-compute sandbox modules; 'skill'/'tcl'/'process' are full-privilege native runtimes.",
            "examples": ["quickjs", "skill", "tcl", "wasm", "none"]
        },
        "ExecutionMode": {
            "type": "string",
            "enum": ["managed", "native"],
            "description": "2-mode execution contract: 'managed' (host Plan -> Preview -> Apply over read-only IR & MutationOps) vs 'native' (full-privilege EDA/OS code with explicit user consent).",
            "examples": ["managed", "native"]
        },
        "PluginHost": {
            "type": "string",
            "enum": ["allegro", "capture", "standalone"],
            "description": "Target EDA host or standalone BoomFlow runtime.",
            "examples": ["allegro", "capture", "standalone"]
        },
        "SurfaceType": {
            "type": "string",
            "enum": ["tool-page", "slot", "headless"],
            "description": "Where the UI surface mounts inside BoomFlow.",
            "examples": ["tool-page", "slot", "headless"]
        },
        "SurfaceRenderer": {
            "type": "string",
            "enum": ["declarative", "webui", "none"],
            "description": "UI rendering engine: host-rendered shadcn 'declarative' forms (preferred), sandboxed iframe 'webui', or 'none'.",
            "examples": ["declarative", "webui", "none"]
        },
        "TransactionMode": {
            "type": "string",
            "enum": ["interactive_undo", "db", "none"],
            "description": "Requested EDA transaction guarantee. Effective support is determined by host capability negotiation.",
            "examples": ["interactive_undo", "db", "none"]
        },
        "BackupMode": {
            "type": "string",
            "enum": ["on_first_write", "onFirstWrite", "none"],
            "description": "Requested pre-write recovery snapshot policy ('on_first_write' canonical; 'onFirstWrite' accepted as compatibility alias).",
            "examples": ["on_first_write", "none"]
        },
        "SurfaceLayout": {
            "type": "object",
            "additionalProperties": false,
            "description": "Layout flags matching BoomFlow frontend ToolLayoutSpec.",
            "properties": {
                "flexFill": {
                    "type": "boolean",
                    "default": false,
                    "description": "Stretch the tool view to fill available viewport height."
                },
                "fullWidth": {
                    "type": "boolean",
                    "description": "Expand view across full workbench width (must draw a 4-sided Card/border frame)."
                },
                "dockedFooter": {
                    "type": "boolean",
                    "description": "Pin the action footer to the bottom of the tool view."
                }
            },
            "examples": [{ "flexFill": false }]
        },
        "SurfaceContribution": surface_def(),
        "McpExposeSpec": {
            "type": "object",
            "additionalProperties": false,
            "description": "Local MCP Gateway exposure preferences. Host policy always enforces final confirmation for writes.",
            "properties": {
                "expose": {
                    "type": "boolean",
                    "default": false,
                    "description": "Whether the command may be listed by Local MCP Gateway (Community plugins remain opt-in)."
                },
                "requiresConfirm": {
                    "type": "boolean",
                    "default": true,
                    "description": "Advisory confirmation flag (host always requires explicit user confirmation for writes)."
                }
            },
            "examples": [{ "expose": false, "requiresConfirm": true }]
        },
        "CommandContribution": command_def(),
        "HookContribution": hook_def(),
        "AssetContribution": asset_def(),
        "MenuContribution": {
            "type": "object",
            "additionalProperties": false,
            "required": ["path", "command"],
            "description": "EDA menu item binding to a declared plugin command.",
            "properties": {
                "path": {
                    "type": "string",
                    "minLength": 1,
                    "description": "Slash-delimited menu path inside the EDA host.",
                    "examples": ["BoomFlow/Route", "BoomFlow/Checks"]
                },
                "command": {
                    "type": "string",
                    "minLength": 1,
                    "description": "Command ID declared under contributes.commands.",
                    "examples": ["acme_teardrop_add"]
                }
            }
        },
        "ContributesSpec": contributes_def()
    })
}

fn permission_set_def() -> Value {
    json!({
        "type": "object",
        "additionalProperties": false,
        "description": "Package-level permission ceiling. Omitted keys default to denied.",
        "properties": {
            "allegro.read": {
                "$ref": "#/$defs/PermissionGrant",
                "description": "Read Allegro board metadata, stackup, nets, components, pads, traces, or selection."
            },
            "allegro.write": {
                "$ref": "#/$defs/PermissionGrant",
                "description": "Modify Allegro board objects via managed MutationOps or native SKILL."
            },
            "capture.read": {
                "$ref": "#/$defs/PermissionGrant",
                "description": "Read OrCAD Capture project, DSN schematics, pages, parts, or properties."
            },
            "capture.write": {
                "$ref": "#/$defs/PermissionGrant",
                "description": "Modify OrCAD Capture schematic parts/properties via managed MutationOps or native Tcl."
            },
            "fs.read": {
                "$ref": "#/$defs/PermissionGrant",
                "description": "Read files via host proxy within approved directory scopes."
            },
            "fs.write": {
                "$ref": "#/$defs/PermissionGrant",
                "description": "Write files via host proxy within approved directory scopes ($designDir, $pluginData, $tempDir)."
            },
            "network": {
                "$ref": "#/$defs/PermissionGrant",
                "description": "Host-proxied outbound HTTP(S) access restricted to declared domains."
            },
            "clipboard": {
                "$ref": "#/$defs/PermissionGrant",
                "description": "Read or write the OS clipboard via host API."
            },
            "process": {
                "$ref": "#/$defs/PermissionGrant",
                "description": "Spawn OS child processes or load native binaries (.exe/.dll/.bat/.ps1). Marks plugin as high-risk or critical_opaque."
            }
        },
        "examples": [
            {
                "allegro.read": "读取当前板卡叠层、网络与焊盘",
                "allegro.write": "在当前设计中添加或移除泪滴",
                "fs.write": { "reason": "导出变更报告", "scope": ["$designDir", "$pluginData"] },
                "network": false,
                "clipboard": false,
                "process": false
            }
        ]
    })
}

fn surface_def() -> Value {
    json!({
        "type": "object",
        "additionalProperties": false,
        "required": ["type", "id", "renderer"],
        "description": "Declares a tool page, workbench slot, or headless entry surface.",
        "properties": {
            "type": { "$ref": "#/$defs/SurfaceType" },
            "id": {
                "type": "string",
                "minLength": 1,
                "description": "Surface identifier unique within this plugin.",
                "examples": ["main"]
            },
            "icon": {
                "type": "string",
                "description": "Lucide icon name used in navigation and home tiles.",
                "examples": ["droplet", "align-left", "cpu"]
            },
            "category": {
                "type": "string",
                "description": "Primary EDA category for grouping in BoomFlow.",
                "examples": ["allegro", "capture", "general"]
            },
            "workflowGroup": {
                "type": "string",
                "description": "Workflow sidebar group (defaults to 'ext' if omitted).",
                "examples": ["route", "silkscreen", "qa", "ext"]
            },
            "searchAliases": {
                "type": "string",
                "description": "Space-separated keywords/pinyin aliases for command palette search.",
                "examples": ["td leidi 泪滴"]
            },
            "slot": {
                "type": "string",
                "description": "Target host workbench slot ID when type='slot'.",
                "examples": ["capture.hoverCard"]
            },
            "layout": { "$ref": "#/$defs/SurfaceLayout" },
            "renderer": { "$ref": "#/$defs/SurfaceRenderer" },
            "form": {
                "type": "string",
                "description": "Package-relative path to declarative form schema (required when renderer='declarative').",
                "examples": ["forms/main.form.json"]
            },
            "entry": {
                "type": "string",
                "description": "Package-relative HTML entry inside 'ui/' (required when renderer='webui'; only ui/ is served by bfplugin://).",
                "examples": ["ui/index.html"]
            },
            "command": {
                "type": "string",
                "description": "Command ID from contributes.commands invoked by this surface.",
                "examples": ["acme_refdes_align"]
            }
        }
    })
}

fn command_def() -> Value {
    json!({
        "type": "object",
        "additionalProperties": false,
        "required": ["id", "host", "runtime", "execution"],
        "description": "Callable plugin command routed through BoomFlow CommandInvoker.",
        "properties": {
            "id": {
                "type": "string",
                "pattern": "^[a-z0-9][a-z0-9_-]{1,63}$",
                "description": "Unique command identifier within this plugin.",
                "examples": ["acme_refdes_align", "acme_teardrop_add"]
            },
            "host": { "$ref": "#/$defs/PluginHost" },
            "runtime": { "$ref": "#/$defs/PluginRuntime" },
            "entry": {
                "type": "string",
                "description": "Package-relative entry file path (required unless runtime='none').",
                "examples": ["logic/index.js", "skill/teardrop.il", "tcl/bom_check.tcl"]
            },
            "execution": { "$ref": "#/$defs/ExecutionMode" },
            "permissions": {
                "type": "array",
                "items": {
                    "type": "string",
                    "enum": [
                        "allegro.read",
                        "allegro.write",
                        "capture.read",
                        "capture.write",
                        "fs.read",
                        "fs.write",
                        "network",
                        "clipboard",
                        "process"
                    ]
                },
                "uniqueItems": true,
                "default": [],
                "description": "Subset of top-level permissions required by this command.",
                "examples": [["allegro.read", "allegro.write"]]
            },
            "function": {
                "type": "string",
                "description": "Entry function name for native SKILL or Tcl commands (must follow namespace prefix rules).",
                "examples": ["acme_teardrop_apply"]
            },
            "applyFunction": {
                "type": "string",
                "description": "FORBIDDEN on managed commands. Host MutationEngine exclusively owns Apply for managed execution."
            },
            "params": {
                "type": "string",
                "description": "Package-relative path to the command's JSON Schema parameter definition.",
                "examples": ["schemas/align.params.json"]
            },
            "ir": {
                "type": "array",
                "items": { "type": "string" },
                "uniqueItems": true,
                "description": "Read-only Canonical EDA IR slices requested by a managed command.",
                "examples": [["designMeta", "components", "selection"]]
            },
            "operations": {
                "type": "array",
                "items": { "type": "string" },
                "uniqueItems": true,
                "description": "Versioned MutationOps this managed command may propose (non-readonly ops require write permission).",
                "examples": [["moveRefdes.v1"], ["highlightItems.v1"]]
            },
            "requiresCapabilities": {
                "type": "array",
                "items": { "type": "string" },
                "uniqueItems": true,
                "description": "Optional command-level capability tightening beyond package requiresCapabilities.",
                "examples": [["form.pick_in_canvas"]]
            },
            "transaction": { "$ref": "#/$defs/TransactionMode" },
            "backup": { "$ref": "#/$defs/BackupMode" },
            "timeoutMs": {
                "type": "integer",
                "minimum": 1,
                "maximum": 300000,
                "description": "Requested command execution timeout in milliseconds (host clamps to policy limits).",
                "examples": [30000]
            },
            "nativeCommand": {
                "type": "string",
                "pattern": "^bf_[a-z0-9_]{2,61}$",
                "description": "Optional Allegro interactive command name. MUST start with 'bf_<publisher>_' and MUST NOT collide with Allegro core commands (move, route, delete, undo, etc.).",
                "examples": ["bf_acme_teardrop"]
            },
            "mcp": { "$ref": "#/$defs/McpExposeSpec" }
        }
    })
}

fn hook_def() -> Value {
    json!({
        "type": "object",
        "additionalProperties": false,
        "required": ["event", "command"],
        "description": "Pipeline or enrichment hook bound to a managed command.",
        "properties": {
            "event": {
                "type": "string",
                "pattern": "^(before|after|enrich|check):[a-zA-Z0-9._-]+$",
                "description": "Standardized hook event name.",
                "examples": ["check:design_qa", "before:gerber.export", "enrich:capture.hoverCard"]
            },
            "command": {
                "type": "string",
                "description": "Managed command ID invoked when the hook fires.",
                "examples": ["acme_qa_check"]
            },
            "schemaVersion": {
                "type": "integer",
                "minimum": 1,
                "description": "Hook payload contract version.",
                "examples": [1]
            },
            "priority": {
                "type": "integer",
                "description": "Ordering priority (lower runs first within the same trust tier).",
                "examples": [100]
            },
            "timeoutMs": {
                "type": "integer",
                "minimum": 1,
                "maximum": 60000,
                "description": "Maximum hook execution time in milliseconds.",
                "examples": [5000]
            },
            "projection": {
                "type": "array",
                "items": { "type": "string" },
                "description": "Minimal input field projection required by the hook (e.g. ['mpn', 'footprint', 'value']).",
                "examples": [["mpn", "footprint", "value"]]
            }
        }
    })
}

fn asset_def() -> Value {
    json!({
        "type": "object",
        "additionalProperties": false,
        "required": ["slot", "id", "path"],
        "description": "Restricted read-only JSON data preset registered into AssetRegistry<Slot>.",
        "properties": {
            "slot": {
                "type": "string",
                "enum": ["colorTheme", "envShortcuts", "fabPreset", "qaProfile", "bomTemplate"],
                "description": "Target built-in asset slot.",
                "examples": ["colorTheme", "fabPreset", "qaProfile"]
            },
            "id": {
                "type": "string",
                "minLength": 1,
                "description": "Asset identifier unique within the slot.",
                "examples": ["dark-high-contrast", "jlcpcb-4layer"]
            },
            "path": {
                "type": "string",
                "pattern": "^assets/.+\\.json$",
                "description": "Package-relative path to the validated JSON asset under 'assets/'.",
                "examples": ["assets/dark-theme.json"]
            },
            "displayName": { "$ref": "#/$defs/LocalizedText" },
            "description": { "$ref": "#/$defs/LocalizedText" }
        }
    })
}

fn contributes_def() -> Value {
    json!({
        "type": "object",
        "additionalProperties": false,
        "description": "All extension contributions declared by this plugin.",
        "properties": {
            "surfaces": {
                "type": "array",
                "items": { "$ref": "#/$defs/SurfaceContribution" },
                "default": [],
                "description": "UI surfaces (tool pages, workbench slots, or headless entries)."
            },
            "commands": {
                "type": "array",
                "items": { "$ref": "#/$defs/CommandContribution" },
                "default": [],
                "description": "Callable commands executed via BoomFlow CommandInvoker."
            },
            "hooks": {
                "type": "array",
                "items": { "$ref": "#/$defs/HookContribution" },
                "default": [],
                "description": "Managed pipeline/check/enrich hooks."
            },
            "assets": {
                "type": "array",
                "items": { "$ref": "#/$defs/AssetContribution" },
                "default": [],
                "description": "Restricted read-only JSON presets (no embedded executable code)."
            },
            "allegroMenus": {
                "type": "array",
                "items": { "$ref": "#/$defs/MenuContribution" },
                "default": [],
                "description": "Allegro menu items invoking declared commands."
            },
            "captureMenus": {
                "type": "array",
                "items": { "$ref": "#/$defs/MenuContribution" },
                "default": [],
                "description": "OrCAD Capture Accessories menu items invoking declared commands."
            }
        }
    })
}

/// Generate the canonical BoomFlow Board IR v1 JSON Schema (Draft 2020-12).
pub fn ir_board_v1_schema() -> Value {
    json!({
        "$schema": "https://json-schema.org/draft/2020-12/schema",
        "$id": IR_BOARD_SCHEMA_URL,
        "title": "BoomFlow Canonical Board IR v1",
        "description": "Immutable, permission-projected Allegro PCB Board IR snapshot passed to managed QuickJS/WASM sandbox plugins. Raw dbid/pointer handles are strictly forbidden; missing physical metrics such as stackup thicknessMm MUST remain null.",
        "type": "object",
        "additionalProperties": false,
        "required": [
            "irVersion",
            "snapshotId",
            "sessionId",
            "designIdentity",
            "documentEpoch",
            "designRevision",
            "revisionSource",
            "units",
            "accuracy",
            "designMeta",
            "complete"
        ],
        "properties": {
            "irVersion": {
                "type": "integer",
                "const": 1,
                "description": "Canonical IR contract version (must be 1).",
                "examples": [1]
            },
            "snapshotId": {
                "type": "string",
                "minLength": 1,
                "description": "Unique identifier of this immutable IR snapshot.",
                "examples": ["snap_91"]
            },
            "sessionId": {
                "type": "string",
                "minLength": 1,
                "description": "Authenticated EDA bridge session identifier.",
                "examples": ["allegro_7"]
            },
            "designIdentity": {
                "type": "string",
                "minLength": 1,
                "description": "Stable logical identity for the open PCB design instance.",
                "examples": ["board_42"]
            },
            "documentEpoch": {
                "type": "integer",
                "minimum": 0,
                "description": "Monotonic open/reopen generation counter; reopening the same file path increments documentEpoch.",
                "examples": [3]
            },
            "designRevision": {
                "type": "integer",
                "minimum": 0,
                "description": "Board revision counter observed or reported by the EDA host.",
                "examples": [97]
            },
            "revisionSource": {
                "type": "string",
                "enum": ["host", "observed"],
                "description": "Whether designRevision comes from an authoritative host counter ('host') or bridge-observed changes ('observed').",
                "examples": ["observed", "host"]
            },
            "units": {
                "$ref": "#/$defs/LengthUnit",
                "description": "Design database base length unit reported by axlDBGetDesignUnits()."
            },
            "accuracy": {
                "type": "integer",
                "minimum": 0,
                "maximum": 9,
                "description": "Decimal places of database unit accuracy (1 design unit = 10^accuracy DB ticks).",
                "examples": [2, 4]
            },
            "designMeta": {
                "$ref": "#/$defs/BoardDesignMeta",
                "description": "Board metadata including name, origin, and outline bounding box."
            },
            "stackup": {
                "type": "array",
                "default": [],
                "items": { "$ref": "#/$defs/StackupLayer" },
                "description": "Ordered physical PCB stackup layers. Missing thicknessMm MUST be null, never 0."
            },
            "nets": {
                "type": "array",
                "default": [],
                "items": { "$ref": "#/$defs/BoardNet" },
                "description": "Projected board nets."
            },
            "components": {
                "type": "array",
                "default": [],
                "items": { "$ref": "#/$defs/BoardComponent" },
                "description": "Projected placed components and optional refdes text geometry."
            },
            "vias": {
                "type": "array",
                "default": [],
                "items": { "$ref": "#/$defs/BoardVia" },
                "description": "Projected vias with start/end layer span and padstack name."
            },
            "tracks": {
                "type": "array",
                "default": [],
                "items": { "$ref": "#/$defs/BoardTrack" },
                "description": "Projected line and arc copper routing segments."
            },
            "diffPairs": {
                "type": "array",
                "default": [],
                "items": { "$ref": "#/$defs/BoardDiffPair" },
                "description": "Projected differential pair definitions."
            },
            "selection": {
                "type": "array",
                "default": [],
                "items": { "$ref": "#/$defs/ObjectKey" },
                "description": "Logical objectKeys currently selected in the Allegro canvas."
            },
            "supportedFields": {
                "type": "array",
                "default": [],
                "items": { "type": "string" },
                "description": "Explicit list of IR slices populated in this snapshot; omitted slices must not be treated as empty.",
                "examples": [["designMeta", "stackup", "components", "vias", "tracks"]]
            },
            "complete": {
                "type": "boolean",
                "description": "Whether all requested IR slices were collected cleanly without truncation or drift.",
                "examples": [true]
            }
        },
        "$defs": {
            "LengthUnit": {
                "type": "string",
                "enum": ["mil", "mm", "inch", "um", "cm"],
                "description": "Canonical EDA physical length unit.",
                "examples": ["mil", "mm"]
            },
            "ObjectKey": {
                "type": "string",
                "minLength": 1,
                "maxLength": 256,
                "pattern": "^(?![Dd][Bb][Ii][Dd]:)(?![Pp][Tt][Rr]:)(?!0[xX])[^\\s\\\\]+$",
                "description": "Typed logical object key scoped to documentEpoch. MUST NOT contain raw dbid:, ptr:, 0x handles, whitespace, or '..'.",
                "examples": ["component_201/refdes_text_1", "net/USB_DP", "via_42"]
            },
            "BoardDesignMeta": {
                "type": "object",
                "additionalProperties": false,
                "required": ["boardName"],
                "description": "Board-level metadata from Allegro.",
                "properties": {
                    "boardName": { "type": "string", "minLength": 1, "examples": ["mainboard.brd"] },
                    "boardPath": { "type": ["string", "null"] },
                    "originDb": {
                        "type": "array",
                        "prefixItems": [{ "type": "number" }, { "type": "number" }],
                        "minItems": 2,
                        "maxItems": 2,
                        "default": [0, 0]
                    },
                    "outlineBboxDb": {
                        "type": ["array", "null"],
                        "prefixItems": [
                            { "type": "number" },
                            { "type": "number" },
                            { "type": "number" },
                            { "type": "number" }
                        ],
                        "minItems": 4,
                        "maxItems": 4
                    },
                    "spbVersion": { "type": ["string", "null"], "examples": ["17.4", "24.1"] }
                }
            },
            "StackupLayer": {
                "type": "object",
                "additionalProperties": false,
                "required": ["index", "name", "layerType"],
                "description": "Single ordered stackup layer; thicknessMm MUST be null when unconfigured.",
                "properties": {
                    "index": { "type": "integer", "minimum": 0 },
                    "name": { "type": "string", "minLength": 1, "examples": ["TOP", "GND1", "BOTTOM"] },
                    "subclass": { "type": ["string", "null"], "examples": ["ETCH/TOP"] },
                    "layerType": { "type": "string", "examples": ["conductor", "plane", "dielectric"] },
                    "material": { "type": ["string", "null"], "examples": ["Copper", "FR-4"] },
                    "isPositive": { "type": ["boolean", "null"] },
                    "thicknessMm": {
                        "type": ["number", "null"],
                        "minimum": 0,
                        "description": "Physical thickness in millimeters, or null if unknown (NEVER fake 0).",
                        "examples": [0.035, 0.2, null]
                    }
                }
            },
            "BoardNet": {
                "type": "object",
                "additionalProperties": false,
                "required": ["objectKey", "name"],
                "properties": {
                    "objectKey": { "$ref": "#/$defs/ObjectKey" },
                    "name": { "type": "string", "minLength": 1, "examples": ["USB_DP", "GND"] },
                    "pinCount": { "type": ["integer", "null"], "minimum": 0 },
                    "isPower": { "type": ["boolean", "null"] },
                    "diffPair": { "type": ["string", "null"] }
                }
            },
            "RefdesTextInfo": {
                "type": "object",
                "additionalProperties": false,
                "required": ["objectKey", "xDb", "yDb", "rotation", "layer", "locked"],
                "properties": {
                    "objectKey": { "$ref": "#/$defs/ObjectKey" },
                    "xDb": { "type": "number" },
                    "yDb": { "type": "number" },
                    "rotation": { "type": "number" },
                    "layer": { "type": "string", "minLength": 1 },
                    "locked": { "type": "boolean" },
                    "textBlock": { "type": ["string", "null"] }
                }
            },
            "BoardComponent": {
                "type": "object",
                "additionalProperties": false,
                "required": ["objectKey", "refdes", "footprint", "xDb", "yDb", "rotation", "layer"],
                "properties": {
                    "objectKey": { "$ref": "#/$defs/ObjectKey" },
                    "refdes": { "type": "string", "minLength": 1, "examples": ["R1", "U10"] },
                    "footprint": { "type": "string", "examples": ["R0603", "QFN32"] },
                    "xDb": { "type": "number" },
                    "yDb": { "type": "number" },
                    "rotation": { "type": "number" },
                    "layer": { "type": "string", "examples": ["TOP", "BOTTOM"] },
                    "mirrored": { "type": ["boolean", "null"] },
                    "refdesText": {
                        "oneOf": [
                            { "$ref": "#/$defs/RefdesTextInfo" },
                            { "type": "null" }
                        ]
                    }
                }
            },
            "BoardVia": {
                "type": "object",
                "additionalProperties": false,
                "required": ["objectKey", "net", "xDb", "yDb", "startLayer", "endLayer", "padstack"],
                "properties": {
                    "objectKey": { "$ref": "#/$defs/ObjectKey" },
                    "net": { "type": "string" },
                    "xDb": { "type": "number" },
                    "yDb": { "type": "number" },
                    "startLayer": { "type": "string", "examples": ["TOP"] },
                    "endLayer": { "type": "string", "examples": ["BOTTOM"] },
                    "padstack": { "type": "string", "examples": ["VIA_8_16"] }
                }
            },
            "BoardTrack": {
                "type": "object",
                "additionalProperties": false,
                "required": ["objectKey", "net", "layer", "kind", "x1Db", "y1Db", "x2Db", "y2Db", "widthDb"],
                "properties": {
                    "objectKey": { "$ref": "#/$defs/ObjectKey" },
                    "net": { "type": "string" },
                    "layer": { "type": "string", "examples": ["TOP", "INNER1"] },
                    "kind": { "type": "string", "enum": ["line", "arc"] },
                    "x1Db": { "type": "number" },
                    "y1Db": { "type": "number" },
                    "x2Db": { "type": "number" },
                    "y2Db": { "type": "number" },
                    "cxDb": { "type": ["number", "null"] },
                    "cyDb": { "type": ["number", "null"] },
                    "sweepDeg": { "type": ["number", "null"] },
                    "widthDb": { "type": "number", "minimum": 0 }
                }
            },
            "BoardDiffPair": {
                "type": "object",
                "additionalProperties": false,
                "required": ["objectKey", "name", "posNet", "negNet"],
                "properties": {
                    "objectKey": { "$ref": "#/$defs/ObjectKey" },
                    "name": { "type": "string", "examples": ["USB_DP_PAIR"] },
                    "posNet": { "type": "string", "examples": ["USB_P"] },
                    "negNet": { "type": "string", "examples": ["USB_N"] },
                    "constraintSet": { "type": ["string", "null"] }
                }
            }
        }
    })
}

/// Generate the canonical BoomFlow Schematic IR v1 JSON Schema (Draft 2020-12).
pub fn ir_schematic_v1_schema() -> Value {
    json!({
        "$schema": "https://json-schema.org/draft/2020-12/schema",
        "$id": IR_SCHEMATIC_SCHEMA_URL,
        "title": "BoomFlow Canonical Schematic IR v1",
        "description": "Immutable, permission-projected OrCAD Capture Schematic IR snapshot preserving hierarchical occurrence identity (objectId, occId, schOccId, hierPath) and property provenance.",
        "type": "object",
        "additionalProperties": false,
        "required": [
            "irVersion",
            "snapshotId",
            "sessionId",
            "designIdentity",
            "documentEpoch",
            "designRevision",
            "projectMeta",
            "dsnPath",
            "rootSchematic",
            "complete"
        ],
        "properties": {
            "irVersion": { "type": "integer", "const": 1, "examples": [1] },
            "snapshotId": { "type": "string", "minLength": 1, "examples": ["snap_sch_1"] },
            "sessionId": { "type": "string", "minLength": 1, "examples": ["capture_2"] },
            "designIdentity": { "type": "string", "minLength": 1, "examples": ["dsn_9"] },
            "documentEpoch": { "type": "integer", "minimum": 0, "examples": [1] },
            "designRevision": { "type": "integer", "minimum": 0, "examples": [5] },
            "revisionSource": {
                "type": "string",
                "enum": ["host", "observed"],
                "default": "observed"
            },
            "projectMeta": { "$ref": "#/$defs/SchematicProjectMeta" },
            "dsnPath": {
                "type": "string",
                "minLength": 1,
                "description": "Logical or normalized DSN identifier/path for the active schematic.",
                "examples": ["mainboard.dsn"]
            },
            "rootSchematic": {
                "type": "string",
                "minLength": 1,
                "description": "Root schematic folder name inside the DSN.",
                "examples": ["SCHEMATIC1"]
            },
            "pages": {
                "type": "array",
                "default": [],
                "items": { "$ref": "#/$defs/SchematicPage" }
            },
            "parts": {
                "type": "array",
                "default": [],
                "items": { "$ref": "#/$defs/SchematicPart" }
            },
            "selection": {
                "type": "array",
                "default": [],
                "items": { "$ref": "#/$defs/ObjectKey" }
            },
            "supportedFields": {
                "type": "array",
                "default": [],
                "items": { "type": "string" },
                "examples": [["projectMeta", "pages", "parts", "selection"]]
            },
            "complete": { "type": "boolean", "examples": [true] }
        },
        "$defs": {
            "ObjectKey": {
                "type": "string",
                "minLength": 1,
                "maxLength": 256,
                "pattern": "^(?![Dd][Bb][Ii][Dd]:)(?![Pp][Tt][Rr]:)(?!0[xX])[^\\s\\\\]+$",
                "description": "Typed logical object key scoped to documentEpoch (never raw DBO pointer).",
                "examples": ["part/U1#occ_1", "page/SCHEMATIC1/PAGE1"]
            },
            "PropSource": {
                "type": "string",
                "enum": ["instance", "occurrence", "library", "inherited"],
                "description": "Provenance of an effective property value in a hierarchical schematic."
            },
            "SchematicProjectMeta": {
                "type": "object",
                "additionalProperties": false,
                "required": ["projectName"],
                "properties": {
                    "projectName": { "type": "string", "minLength": 1, "examples": ["mainboard.opj"] },
                    "projectPath": { "type": ["string", "null"] },
                    "gridMil": { "type": ["number", "null"], "examples": [100.0] },
                    "spbVersion": { "type": ["string", "null"], "examples": ["17.4"] }
                }
            },
            "SchematicPage": {
                "type": "object",
                "additionalProperties": false,
                "required": ["objectKey", "schematicName", "pageName"],
                "properties": {
                    "objectKey": { "$ref": "#/$defs/ObjectKey" },
                    "schematicName": { "type": "string", "examples": ["SCHEMATIC1"] },
                    "pageName": { "type": "string", "examples": ["PAGE1"] },
                    "pageNumber": { "type": ["integer", "null"], "minimum": 1 }
                }
            },
            "SchematicPart": {
                "type": "object",
                "additionalProperties": false,
                "required": ["objectKey", "objectId", "hierPath", "refdes"],
                "description": "Hierarchical part instance/occurrence with explicit instanceProps, occOverrides, effectiveProps, and propSources.",
                "properties": {
                    "objectKey": { "$ref": "#/$defs/ObjectKey" },
                    "objectId": { "type": "string", "minLength": 1 },
                    "occId": { "type": ["string", "null"] },
                    "schOccId": { "type": ["string", "null"] },
                    "hierPath": { "type": "string", "examples": ["/SCHEMATIC1/CH1"] },
                    "pageName": { "type": ["string", "null"], "examples": ["PAGE1"] },
                    "refdes": { "type": "string", "minLength": 1, "examples": ["U1", "R12"] },
                    "value": { "type": ["string", "null"], "examples": ["10k"] },
                    "footprint": { "type": ["string", "null"], "examples": ["R0603"] },
                    "mpn": { "type": ["string", "null"], "examples": ["RC0603FR-0710KL"] },
                    "instanceProps": {
                        "type": "object",
                        "additionalProperties": { "type": "string" },
                        "default": {}
                    },
                    "occOverrides": {
                        "type": "object",
                        "additionalProperties": { "type": "string" },
                        "default": {}
                    },
                    "effectiveProps": {
                        "type": "object",
                        "additionalProperties": { "type": "string" },
                        "default": {}
                    },
                    "propSources": {
                        "type": "object",
                        "additionalProperties": { "$ref": "#/$defs/PropSource" },
                        "default": {}
                    }
                }
            }
        }
    })
}

/// Generate the canonical BoomFlow MutationOps v1 JSON Schema (Draft 2020-12).
pub fn mutation_ops_v1_schema() -> Value {
    json!({
        "$schema": "https://json-schema.org/draft/2020-12/schema",
        "$id": MUTATION_OPS_SCHEMA_URL,
        "title": "BoomFlow MutationOps v1",
        "description": "Typed, precondition-guarded EDA mutation operations proposed by managed sandbox plugins and validated, frozen, previewed, and applied by BoomFlow's host MutationEngine.",
        "type": "array",
        "items": { "$ref": "#/$defs/MutationOp" },
        "examples": [
            [
                {
                    "op": "moveRefdes.v1",
                    "objectKey": "component_201/refdes_text_1",
                    "expect": { "xDb": 1000, "yDb": 1200, "locked": false },
                    "set": { "xDb": 1050, "yDb": 1200 }
                }
            ]
        ],
        "$defs": {
            "ObjectKey": {
                "type": "string",
                "minLength": 1,
                "maxLength": 256,
                "pattern": "^(?![Dd][Bb][Ii][Dd]:)(?![Pp][Tt][Rr]:)(?!0[xX])[^\\s\\\\]+$",
                "description": "Logical objectKey from Canonical IR (raw dbid:/ptr:/0x handles forbidden)."
            },
            "MutationOp": {
                "oneOf": [
                    { "$ref": "#/$defs/MoveRefdesV1" },
                    { "$ref": "#/$defs/CreateViaV1" },
                    { "$ref": "#/$defs/AddKeepoutV1" },
                    { "$ref": "#/$defs/CreateDiffPairV1" },
                    { "$ref": "#/$defs/SetPartPropV1" },
                    { "$ref": "#/$defs/HighlightItemsV1" }
                ]
            },
            "MoveRefdesV1": {
                "type": "object",
                "additionalProperties": false,
                "required": ["op", "objectKey", "expect", "set"],
                "description": "Move an unlocked Allegro refdes text object guarded by exact pre-move coordinates/lock precondition.",
                "properties": {
                    "op": { "const": "moveRefdes.v1" },
                    "objectKey": { "$ref": "#/$defs/ObjectKey" },
                    "expect": {
                        "type": "object",
                        "additionalProperties": false,
                        "required": ["xDb", "yDb", "locked"],
                        "properties": {
                            "xDb": { "type": "number" },
                            "yDb": { "type": "number" },
                            "rotation": { "type": ["number", "null"] },
                            "layer": { "type": ["string", "null"] },
                            "locked": { "type": "boolean", "const": false }
                        }
                    },
                    "set": {
                        "type": "object",
                        "additionalProperties": false,
                        "required": ["xDb", "yDb"],
                        "properties": {
                            "xDb": { "type": "number" },
                            "yDb": { "type": "number" },
                            "rotation": { "type": ["number", "null"] },
                            "layer": { "type": ["string", "null"], "minLength": 1 }
                        }
                    }
                },
                "examples": [{
                    "op": "moveRefdes.v1",
                    "objectKey": "component_201/refdes_text_1",
                    "expect": { "xDb": 1000, "yDb": 1200, "locked": false },
                    "set": { "xDb": 1050, "yDb": 1200 }
                }]
            },
            "CreateViaV1": {
                "type": "object",
                "additionalProperties": false,
                "required": ["op", "net", "padstack", "xDb", "yDb", "startLayer", "endLayer"],
                "description": "Create a via on an existing net using an approved padstack and valid layer span.",
                "properties": {
                    "op": { "const": "createVia.v1" },
                    "net": { "type": "string", "minLength": 1, "examples": ["GND"] },
                    "padstack": { "type": "string", "minLength": 1, "examples": ["VIA_8_16"] },
                    "xDb": { "type": "number" },
                    "yDb": { "type": "number" },
                    "startLayer": { "type": "string", "minLength": 1, "examples": ["TOP"] },
                    "endLayer": { "type": "string", "minLength": 1, "examples": ["BOTTOM"] }
                }
            },
            "AddKeepoutV1": {
                "type": "object",
                "additionalProperties": false,
                "required": ["op", "layer", "keepoutType", "polygonDb"],
                "description": "Add a polygonal keepout area with at least 3 finite [xDb, yDb] vertices.",
                "properties": {
                    "op": { "const": "addKeepout.v1" },
                    "layer": { "type": "string", "minLength": 1, "examples": ["ALL", "TOP"] },
                    "keepoutType": { "type": "string", "minLength": 1, "examples": ["ROUTE_KEEPOUT", "VIA_KEEPOUT"] },
                    "polygonDb": {
                        "type": "array",
                        "minItems": 3,
                        "items": {
                            "type": "array",
                            "prefixItems": [{ "type": "number" }, { "type": "number" }],
                            "minItems": 2,
                            "maxItems": 2
                        }
                    },
                    "net": { "type": ["string", "null"] }
                }
            },
            "CreateDiffPairV1": {
                "type": "object",
                "additionalProperties": false,
                "required": ["op", "name", "posNet", "negNet"],
                "description": "Create a differential pair linking two distinct existing nets.",
                "properties": {
                    "op": { "const": "createDiffPair.v1" },
                    "name": { "type": "string", "minLength": 1, "examples": ["USB_DP_PAIR"] },
                    "posNet": { "type": "string", "minLength": 1, "examples": ["USB_P"] },
                    "negNet": { "type": "string", "minLength": 1, "examples": ["USB_N"] }
                }
            },
            "SetPartPropV1": {
                "type": "object",
                "additionalProperties": false,
                "required": ["op", "objectKey", "targetScope", "propName", "expectExists"],
                "description": "Set or delete a Capture schematic part property on an explicit instance or occurrence scope.",
                "properties": {
                    "op": { "const": "setPartProp.v1" },
                    "objectKey": { "$ref": "#/$defs/ObjectKey" },
                    "targetScope": { "type": "string", "enum": ["instance", "occurrence"] },
                    "propName": { "type": "string", "minLength": 1, "examples": ["MPN", "PCB Footprint"] },
                    "expectValue": { "type": ["string", "null"] },
                    "expectExists": { "type": "boolean" },
                    "newValue": { "type": ["string", "null"] }
                }
            },
            "HighlightItemsV1": {
                "type": "object",
                "additionalProperties": false,
                "required": ["op", "objectKeys"],
                "description": "Read-only temporary canvas highlight (does not mutate design database or require write permission).",
                "properties": {
                    "op": { "const": "highlightItems.v1" },
                    "objectKeys": {
                        "type": "array",
                        "minItems": 1,
                        "items": { "$ref": "#/$defs/ObjectKey" }
                    },
                    "color": { "type": ["string", "null"], "examples": ["#22c55e", "yellow"] },
                    "zoom": { "type": "boolean", "default": false }
                }
            }
        }
    })
}

/// Generate the canonical BoomFlow Declarative Form v1 JSON Schema (Draft 2020-12).
pub fn declarative_form_v1_schema() -> Value {
    json!({
        "$schema": "https://json-schema.org/draft/2020-12/schema",
        "$id": DECLARATIVE_FORM_SCHEMA_URL,
        "title": "BoomFlow Declarative Form v1",
        "description": "Host-rendered pure shadcn/ui declarative form specification supporting all 14 generic/EDA controls, 4 structured result views, and strictly bounded (depth <= 16, acyclic) JSON predicates.",
        "type": "object",
        "additionalProperties": false,
        "required": ["schemaVersion", "title", "commandId", "fields"],
        "properties": {
            "$schema": {
                "type": "string",
                "format": "uri",
                "examples": [DECLARATIVE_FORM_SCHEMA_URL]
            },
            "schemaVersion": {
                "type": "integer",
                "const": 1,
                "description": "Declarative Form schema version (must be 1).",
                "examples": [1]
            },
            "title": { "$ref": "#/$defs/LocalizedText" },
            "description": { "$ref": "#/$defs/LocalizedText" },
            "commandId": {
                "type": "string",
                "pattern": "^[a-z0-9][a-z0-9_-]{1,63}$",
                "description": "Command ID declared in boomflow-plugin.json triggered on submit.",
                "examples": ["acme_refdes_align"]
            },
            "submitLabel": { "$ref": "#/$defs/LocalizedText" },
            "fields": {
                "type": "array",
                "items": { "$ref": "#/$defs/FormFieldSpec" },
                "description": "Ordered form input controls rendered by BoomFlow."
            },
            "resultViews": {
                "type": "array",
                "default": [],
                "items": { "$ref": "#/$defs/ResultViewSpec" },
                "description": "Structured result panels rendered below or alongside the form."
            }
        },
        "$defs": {
            "LocalizedText": {
                "oneOf": [
                    {
                        "type": "object",
                        "properties": {
                            "zh": { "type": "string", "minLength": 1 },
                            "en": { "type": "string", "minLength": 1 }
                        },
                        "additionalProperties": { "type": "string" },
                        "minProperties": 1
                    },
                    { "type": "string", "minLength": 1 }
                ]
            },
            "LengthUnit": {
                "type": "string",
                "enum": ["mil", "mm", "inch", "um", "cm"]
            },
            "FormControlType": {
                "type": "string",
                "enum": [
                    "text",
                    "number",
                    "number-unit",
                    "select",
                    "toggle",
                    "radio-card",
                    "file",
                    "table",
                    "layer-picker",
                    "net-picker",
                    "refdes-picker",
                    "subclass-picker",
                    "pick-in-canvas",
                    "capture-page-picker"
                ],
                "description": "Standardized BoomFlow declarative input control types."
            },
            "ResultViewType": {
                "type": "string",
                "enum": ["result-table", "plan-diff-card", "log", "key-value"],
                "description": "Standardized BoomFlow declarative result view types."
            },
            "FormOptionSpec": {
                "type": "object",
                "additionalProperties": false,
                "required": ["value", "label"],
                "properties": {
                    "value": { "type": "string" },
                    "label": { "$ref": "#/$defs/LocalizedText" },
                    "description": { "$ref": "#/$defs/LocalizedText" }
                }
            },
            "FormPredicate": {
                "description": "Bounded JSON predicate (max nesting depth 16; no eval or arbitrary expressions).",
                "oneOf": [
                    {
                        "type": "object",
                        "additionalProperties": false,
                        "required": ["op", "field", "value"],
                        "properties": {
                            "op": { "enum": ["eq", "neq"] },
                            "field": { "type": "string", "minLength": 1 },
                            "value": {}
                        }
                    },
                    {
                        "type": "object",
                        "additionalProperties": false,
                        "required": ["op", "field", "values"],
                        "properties": {
                            "op": { "const": "in" },
                            "field": { "type": "string", "minLength": 1 },
                            "values": { "type": "array" }
                        }
                    },
                    {
                        "type": "object",
                        "additionalProperties": false,
                        "required": ["op", "field", "value"],
                        "properties": {
                            "op": { "enum": ["gt", "gte", "lt", "lte"] },
                            "field": { "type": "string", "minLength": 1 },
                            "value": { "type": "number" }
                        }
                    },
                    {
                        "type": "object",
                        "additionalProperties": false,
                        "required": ["op", "predicates"],
                        "properties": {
                            "op": { "enum": ["and", "or"] },
                            "predicates": {
                                "type": "array",
                                "items": { "$ref": "#/$defs/FormPredicate" }
                            }
                        }
                    },
                    {
                        "type": "object",
                        "additionalProperties": false,
                        "required": ["op", "predicate"],
                        "properties": {
                            "op": { "const": "not" },
                            "predicate": { "$ref": "#/$defs/FormPredicate" }
                        }
                    }
                ]
            },
            "FormFieldSpec": {
                "type": "object",
                "additionalProperties": false,
                "required": ["key", "type", "label"],
                "properties": {
                    "key": { "type": "string", "pattern": "^[a-zA-Z_][a-zA-Z0-9_-]{0,63}$" },
                    "type": { "$ref": "#/$defs/FormControlType" },
                    "label": { "$ref": "#/$defs/LocalizedText" },
                    "description": { "$ref": "#/$defs/LocalizedText" },
                    "placeholder": { "$ref": "#/$defs/LocalizedText" },
                    "required": { "type": "boolean", "default": false },
                    "default": {},
                    "min": { "type": "number" },
                    "max": { "type": "number" },
                    "step": { "type": "number", "exclusiveMinimum": 0 },
                    "units": {
                        "type": "array",
                        "items": { "$ref": "#/$defs/LengthUnit" }
                    },
                    "defaultUnit": { "$ref": "#/$defs/LengthUnit" },
                    "options": {
                        "type": "array",
                        "items": { "$ref": "#/$defs/FormOptionSpec" }
                    },
                    "multiple": { "type": "boolean" },
                    "accept": { "type": "array", "items": { "type": "string" } },
                    "visibleWhen": { "$ref": "#/$defs/FormPredicate" },
                    "disabledWhen": { "$ref": "#/$defs/FormPredicate" }
                }
            },
            "ResultTableColumn": {
                "type": "object",
                "additionalProperties": false,
                "required": ["key", "label"],
                "properties": {
                    "key": { "type": "string", "minLength": 1 },
                    "label": { "$ref": "#/$defs/LocalizedText" },
                    "highlightObjectKey": { "type": "boolean", "default": false }
                }
            },
            "ResultViewSpec": {
                "type": "object",
                "additionalProperties": false,
                "required": ["id", "type"],
                "properties": {
                    "id": { "type": "string", "minLength": 1 },
                    "type": { "$ref": "#/$defs/ResultViewType" },
                    "title": { "$ref": "#/$defs/LocalizedText" },
                    "dataKey": { "type": "string" },
                    "columns": {
                        "type": "array",
                        "items": { "$ref": "#/$defs/ResultTableColumn" }
                    }
                }
            }
        }
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn canonical_schema_is_draft_2020_12_and_has_rich_defs() {
        let schema = canonical_manifest_json_schema();
        assert_eq!(
            schema["$schema"],
            "https://json-schema.org/draft/2020-12/schema"
        );
        assert_eq!(schema["$id"], CANONICAL_SCHEMA_URL);
        assert!(schema["properties"]["id"]["examples"].is_array());
        assert!(schema["$defs"]["PluginRuntime"]["enum"]
            .as_array()
            .unwrap()
            .iter()
            .any(|v| v == "quickjs"));
        assert!(schema["$defs"]["PluginRuntime"]["enum"]
            .as_array()
            .unwrap()
            .iter()
            .any(|v| v == "wasm"));
        assert_eq!(
            schema["$defs"]["ExecutionMode"]["enum"],
            json!(["managed", "native"])
        );
    }

    #[test]
    fn p2_schemas_are_draft_2020_12_with_expected_ids_and_controls() {
        let board = ir_board_v1_schema();
        assert_eq!(board["$schema"], "https://json-schema.org/draft/2020-12/schema");
        assert_eq!(board["$id"], IR_BOARD_SCHEMA_URL);
        assert_eq!(
            board["$defs"]["StackupLayer"]["properties"]["thicknessMm"]["type"],
            json!(["number", "null"])
        );

        let sch = ir_schematic_v1_schema();
        assert_eq!(sch["$id"], IR_SCHEMATIC_SCHEMA_URL);
        assert!(sch["$defs"]["SchematicPart"]["properties"]["occOverrides"].is_object());

        let ops = mutation_ops_v1_schema();
        assert_eq!(ops["$id"], MUTATION_OPS_SCHEMA_URL);
        assert_eq!(ops["$defs"]["MutationOp"]["oneOf"].as_array().unwrap().len(), 6);

        let form = declarative_form_v1_schema();
        assert_eq!(form["$id"], DECLARATIVE_FORM_SCHEMA_URL);
        assert_eq!(
            form["$defs"]["FormControlType"]["enum"].as_array().unwrap().len(),
            14
        );
        assert_eq!(
            form["$defs"]["ResultViewType"]["enum"].as_array().unwrap().len(),
            4
        );
    }
}
