---
name: boomflow-plugin-dev
description: Build, validate, test, preview, and package BoomFlow Cadence EDA plugins (Allegro PCB Editor & OrCAD Capture SPB 16.6-25.1) using the complete BoomFlow Plugin SDK v1.
---

# BoomFlow Plugin Development Skill (SDK v1)

You are building a **BoomFlow Plugin** targeting **Cadence SPB 16.6 – 25.1** (Allegro PCB Editor and/or OrCAD Capture CIS).
This skill binds you to the **complete BoomFlow Plugin SDK v1** so zero architectural, security, schema, or SPB compatibility constraints are missed.

## 1. Complete SDK References (Read Before Writing Code)

Read the bundled local files under `references/` next to this `SKILL.md` first. If any reference file is not present locally, fetch it from `https://flow.boooom.cn`:

| Resource | Bundled Path | Online Canonical URL | Purpose |
| :--- | :--- | :--- | :--- |
| **Hard Rules** | `references/AGENTS.md` | `https://flow.boooom.cn/docs/plugin-sdk/AGENTS.template.md` | Mandatory architecture, ASCII, namespace, WebUI & verification gates |
| **SDK Index** | `references/llms.txt` | `https://flow.boooom.cn/docs/plugin-sdk/llms.txt` | High-level SDK architecture & `bfpm` CLI reference |
| **Full Context** | `references/llms-full.txt` | `https://flow.boooom.cn/docs/plugin-sdk/llms-full.txt` | Complete single-file technical contract |
| **Cookbook** | `references/cookbook.md` | `https://flow.boooom.cn/docs/plugin-sdk/cookbook.md` | End-to-end recipes for QuickJS, IR, MutationOps, Hooks, WebUI, SKILL, Tcl |
| **SPB API Matrix** | `references/spb-api-matrix.v1.json` | `https://flow.boooom.cn/docs/plugin-sdk/spb-api-matrix.v1.json` | SPB 16.6 – 25.1 API availability, license tier & flag compatibility |
| **WebUI SDK Types** | `references/boomflow-sdk.d.ts` | `https://flow.boooom.cn/docs/plugin-sdk/boomflow-sdk.d.ts` | Complete `@boomflow/sdk` TypeScript API definitions |
| **WebUI SDK Guide** | `references/boomflow-sdk.md` | `https://flow.boooom.cn/docs/plugin-sdk/boomflow-sdk.md` | `@boomflow/sdk` RPC & offline Mock Host usage |
| **Native Host SDK** | `references/host-sdk-api.md` | `https://flow.boooom.cn/docs/plugin-sdk/host-sdk-api.md` | Public helper functions in `bf_sdk.il` & `bf_sdk.tcl` |
| **Manifest Schema** | `references/schemas/plugin-v1.schema.json` | `https://flow.boooom.cn/schemas/plugin/v1.json` | `boomflow-plugin.json` Draft 2020-12 JSON Schema |
| **Board IR Schema** | `references/schemas/ir-board-v1.schema.json` | `https://flow.boooom.cn/schemas/ir-board/v1.json` | Allegro Board IR v1 JSON Schema |
| **Schematic IR Schema** | `references/schemas/ir-schematic-v1.schema.json` | `https://flow.boooom.cn/schemas/ir-schematic/v1.json` | OrCAD Capture Schematic IR v1 JSON Schema |
| **MutationOps Schema** | `references/schemas/mutation-ops-v1.schema.json` | `https://flow.boooom.cn/schemas/mutation-ops/v1.json` | `MutationOps` v1 JSON Schema |
| **Form Schema** | `references/schemas/declarative-form-v1.schema.json` | `https://flow.boooom.cn/schemas/declarative-form/v1.json` | Declarative Form v1 (14 controls + 4 views) JSON Schema |

Official 13 reference plugins source code: `https://github.com/boooomkoko/BoomFlow/tree/main/plugins-catalog/plugins`

## 2. Mandatory Architecture Selection Order

Always choose the safest, lowest-maintenance plugin type that satisfies the user's requirement:

1. **`asset` (Zero-code JSON presets)** — First choice for `colorTheme`, `envShortcuts`, `fabPreset`, `qaProfile`, or `bomTemplate`.
2. **`declarative` (Managed QuickJS-ng Sandbox + Declarative Form Tool Page)** — First choice for interactive board/schematic analysis reports and safe edits via `MutationOps[]` (`Plan -> Preview -> Apply`) without writing frontend UI. Use `logic-quickjs` for headless commands or hooks without a tool page.
3. **`webui` (Isolated `bfplugin://` iframe + `@boomflow/sdk` + QuickJS)** — Only when custom interactive UI exceeds Declarative Form controls.
4. **`script-skill` / `script-tcl` (Native EDA Execution)** — Only when Canonical IR & `MutationOps` cannot cover the operation. Always verify every `axl*` / DBO call against `references/spb-api-matrix.v1.json`.

## 3. Non-Negotiable Constraints

- **Manifest filename**: MUST be `boomflow-plugin.json` with `"$schema": "https://flow.boooom.cn/schemas/plugin/v1.json"`.
- **Minimal permissions**: Declare only required permissions with a clear one-sentence reason; every command's `permissions` MUST be a strict subset of package `permissions`.
- **QuickJS Sandbox**: Only `console.{log,warn,error}` and `bf.{version,toMm,fromMm,toDbUnits,fromDbUnits}` exist. NEVER reference `fs`, `os`, `process`, `fetch`, `WebSocket`, or `require`. NEVER declare `applyFunction` on managed commands. NEVER coerce missing `stackup[].thicknessMm === null` to `0`.
- **WebUI Isolation**: Files strictly under `ui/`. Communicate exclusively via `@boomflow/sdk` (`bf.ready()`, `bf.ir.*`, `bf.command.plan()`, `bf.storage.*`, `bf.theme.*`). NEVER use `localStorage`, `sessionStorage`, `indexedDB`, direct `fetch`, `localhost`, `127.0.0.1`, `ipc:`, `tauri://`, or `__TAURI_INTERNALS__`. Must adapt cleanly to both `400px` sidebar and wide desktop widths across all 7 shadcn themes in light/dark modes.
- **Native SKILL & Tcl**: Pure **7-bit ASCII ONLY** in all `.il`, `.ils`, and `.tcl` files (including comments); put Chinese/English text in `locales/zh.json` and `locales/en.json`. Prefix SKILL globals with `<publisher>_<name>_` and Allegro `nativeCommand` with `bf_<publisher>_`; poll `bf_should_cancel()`. Wrap Capture Tcl inside `namespace eval ::BoomFlowPlugin::<publisher>_<name>`, keep strict **Tcl 8.4** compatibility (no `{*}`, no `clock milliseconds`), use managed DBO iterators, and NEVER call `DboTclHelper_sReleaseAllCreatedPtrs` or `DboTclHelper_sDeleteCString`.

## 4. Mandatory Build, Verification & Packaging Loop

Always run `bfpm` commands with `--json` and fix every `error` diagnostic before finishing:

```pwsh
# 1. Scaffold (if starting from scratch and bfpm is installed)
bfpm init --template <asset|declarative|logic-quickjs|webui|script-skill|script-tcl> --publisher <pub> --name <name> --json

# 2. Validate manifest, security rules, ASCII & SPB compatibility
bfpm check ./<plugin-dir> --json
bfpm check ./<plugin-dir> --fix --json

# 3. Run offline fixture tests (manifest + scan + forms + QuickJS assertions)
bfpm test ./<plugin-dir> --json

# 4. If plugin has WebUI, check 7-style x light/dark x 400px/1080px matrix
bfpm preview ./<plugin-dir> --no-screenshot --json

# 5. Deterministically pack and inspect .bfpkg
bfpm pack ./<plugin-dir> -o dist/<id>-<version>.bfpkg --json
bfpm inspect dist/<id>-<version>.bfpkg --json

# 6. Pre-publish 5-gate verification (before submitting to BoomFlow Marketplace)
bfpm publish ./<plugin-dir> --dry-run --out dist --publisher-id github:<NUMERIC_ID> --json
```

If `bfpm` is not yet installed on PATH and the user has Rust locally, install it from the repository via:
`cargo install --path BoomFlow/Frontend/src-tauri/crates/bfpm`

## 5. Deliverable Checklist

Before reporting completion to the user, verify:
1. `boomflow-plugin.json` passes schema validation with minimal permissions.
2. Clear `README.md` explains purpose, supported SPB versions, parameters, and limitations.
3. Offline fixture tests under `tests/fixtures/` pass.
4. `bfpm check --json` and `bfpm test --json` exit with 0 errors, and `.bfpkg` is packed ready for local import in BoomFlow Desktop (`插件市场 → 从本地 .bfpkg 安装`).
