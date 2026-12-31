---
name: boomflow-plugin-dev
description: Build, validate, test, preview, and package BoomFlow Cadence EDA plugins (Allegro PCB Editor & OrCAD Capture SPB 16.6-25.1) using the complete BoomFlow Plugin SDK v1.
---

# BoomFlow Plugin Development Skill (SDK v1)

You are building a **BoomFlow Plugin** targeting **Cadence SPB 16.6 – 25.1** (Allegro PCB Editor and/or OrCAD Capture CIS).
This skill binds you to the **complete BoomFlow Plugin SDK v1** so zero architectural, security, schema, or SPB compatibility constraints are missed.

## 1. Always Fetch Latest SDK & Skill First (Mandatory Before Writing Code)

> **Freshness First**: BoomFlow SDK, WebUI layout capabilities, SPB compatibility entries, and `bfpm` gates evolve continuously. **Before designing, writing, or updating any plugin code**, ALWAYS fetch the latest live canonical documents from `https://flow.boooom.cn/docs/plugin-sdk/` (starting with `SKILL.md`, `AGENTS.template.md`, and `llms.txt` / `llms-full.txt`, plus any needed schemas under `https://flow.boooom.cn/schemas/`).
> - Treat the **live online version as authoritative** whenever it differs from local bundled files in `references/`.
> - Fall back to the bundled local `references/` files **only** when the environment is offline / network-restricted.
> - To update the locally installed skill itself, run `npx skills add boooomkoko/BoomFlow`.

| Resource | Online Canonical URL (Fetch Latest First) | Bundled Offline Fallback | Purpose |
| :--- | :--- | :--- | :--- |
| **Skill Guide** | `https://flow.boooom.cn/docs/plugin-sdk/SKILL.md` | `SKILL.md` | Latest workflow, constraints & deliverable checklist |
| **Hard Rules** | `https://flow.boooom.cn/docs/plugin-sdk/AGENTS.template.md` | `references/AGENTS.md` | Mandatory architecture, ASCII, namespace, WebUI & verification gates |
| **SDK Index** | `https://flow.boooom.cn/docs/plugin-sdk/llms.txt` | `references/llms.txt` | High-level SDK architecture & `bfpm` CLI reference |
| **Full Context** | `https://flow.boooom.cn/docs/plugin-sdk/llms-full.txt` | `references/llms-full.txt` | Complete single-file technical contract |
| **Cookbook** | `https://flow.boooom.cn/docs/plugin-sdk/cookbook.md` | `references/cookbook.md` | End-to-end recipes for QuickJS, IR, MutationOps, Hooks, WebUI, SKILL, Tcl |
| **SPB API Matrix** | `https://flow.boooom.cn/docs/plugin-sdk/spb-api-matrix.v1.json` | `references/spb-api-matrix.v1.json` | SPB 16.6 – 25.1 API availability, license tier & flag compatibility |
| **WebUI SDK Types** | `https://flow.boooom.cn/docs/plugin-sdk/boomflow-sdk.d.ts` | `references/boomflow-sdk.d.ts` | Complete `@boomflow/sdk` TypeScript API definitions |
| **WebUI SDK Guide** | `https://flow.boooom.cn/docs/plugin-sdk/boomflow-sdk.md` | `references/boomflow-sdk.md` | `@boomflow/sdk` RPC & offline Mock Host usage |
| **Native Host SDK** | `https://flow.boooom.cn/docs/plugin-sdk/host-sdk-api.md` | `references/host-sdk-api.md` | Public helper functions in `bf_sdk.il` & `bf_sdk.tcl` |
| **Manifest Schema** | `https://flow.boooom.cn/schemas/plugin/v1.json` | `references/schemas/plugin-v1.schema.json` | `boomflow-plugin.json` Draft 2020-12 JSON Schema |
| **Board IR Schema** | `https://flow.boooom.cn/schemas/ir-board/v1.json` | `references/schemas/ir-board-v1.schema.json` | Allegro Board IR v1 JSON Schema |
| **Schematic IR Schema** | `https://flow.boooom.cn/schemas/ir-schematic/v1.json` | `references/schemas/ir-schematic-v1.schema.json` | OrCAD Capture Schematic IR v1 JSON Schema |
| **MutationOps Schema** | `https://flow.boooom.cn/schemas/mutation-ops/v1.json` | `references/schemas/mutation-ops-v1.schema.json` | `MutationOps` v1 JSON Schema |
| **Form Schema** | `https://flow.boooom.cn/schemas/declarative-form/v1.json` | `references/schemas/declarative-form-v1.schema.json` | Declarative Form v1 (14 controls + 4 views) JSON Schema |

Community & official reference plugins source code: `https://github.com/boooomkoko/BoomFlow/tree/main/plugins-catalog/plugins` (and staged first-party examples in `plugins-catalog/staged`)

## 2. Mandatory Architecture Selection Order

Always choose the safest, lowest-maintenance plugin type that satisfies the user's requirement:

1. **`asset` (Zero-code JSON presets)** — First choice for `colorTheme`, `envShortcuts`, `fabPreset`, `qaProfile`, or `bomTemplate`.
2. **`declarative` (Managed QuickJS-ng Sandbox + Declarative Form Tool Page)** — First choice for interactive board/schematic analysis reports and safe edits via `MutationOps[]` (`Plan -> Preview -> Apply`) without writing frontend UI. Use `logic-quickjs` for headless commands or hooks without a tool page.
3. **`webui` (Isolated `bfplugin://` iframe + `@boomflow/sdk` + QuickJS)** — Only when custom interactive UI exceeds Declarative Form controls.
4. **`script-skill` / `script-tcl` (Native EDA Execution)** — Only when Canonical IR & `MutationOps` cannot cover the operation. Always verify every `axl*` / DBO call against `references/spb-api-matrix.v1.json`.

## 3. Non-Negotiable Constraints

- **Manifest filename & provenance**: MUST be `boomflow-plugin.json` with `"$schema": "https://flow.boooom.cn/schemas/plugin/v1.json"`, SPDX `license`, and `repository` (`https://github.com/<owner>/<repo>` — required by `bfpm publish` and used by Marketplace to display developer attribution).
- **Minimal permissions**: Declare only required permissions with a clear one-sentence reason; every command's `permissions` MUST be a strict subset of package `permissions`.
- **QuickJS Sandbox**: Only `console.{log,warn,error}` and `bf.{version,toMm,fromMm,toDbUnits,fromDbUnits}` exist. NEVER reference `fs`, `os`, `process`, `fetch`, `WebSocket`, or `require`. NEVER declare `applyFunction` on managed commands. NEVER coerce missing `stackup[].thicknessMm === null` to `0`.
- **WebUI Isolation & Full-Viewport Layout**: Files strictly under `ui/`. Communicate exclusively via `@boomflow/sdk` (`bf.ready()`, `bf.ir.*`, `bf.command.plan()`, `bf.command.requestApply()`, `bf.command.invoke()`, `bf.command.cancel()`, `bf.view.highlight()`, `bf.dialog.openFile/saveFile`, `bf.fs.*`, `bf.eda.*`, `bf.pick.*`, `bf.hotkey.*`, `bf.clipboard.*`, `bf.ui.toast()`, `bf.locale.*`, `bf.host.openExternal/revealInExplorer`, `bf.storage.*`, `bf.theme.*`). Use `bf.command.plan()` + `bf.command.requestApply()` for managed QuickJS edits (host confirms writes via `PlanPreviewDialog`), `bf.view.highlight()` for read-only EDA locate/zoom, and `bf.command.invoke()` for buttons calling native OrCAD Capture Tcl (`host: "capture"`, `runtime: "tcl"`, `execution: "native"`), native Allegro SKILL (`host: "allegro"`, `runtime: "skill"`, `execution: "native"`), or read-only managed commands. Host hooks are live on `check:design_qa`, `before:gerber.export`, `before:bom.export`, and `enrich:capture.hoverCard`, and developers can mount local plugin directories with 1-click **Hot Reload Dev**. NEVER use `localStorage`, `sessionStorage`, `indexedDB`, direct `fetch`, `localhost`, `127.0.0.1`, `ipc:`, `tauri://`, or `__TAURI_INTERNALS__`. BoomFlow v0.4.5+ stretches WebUI iframes to **100% of available viewport width and height by default** (no `540px` ceiling; `layout.flexFill` & `layout.fullWidth` default to `true` for WebUI) — style `html, body { height: 100%; margin: 0; }` and adapt cleanly from `400px` sidebar to wide/maximized 2K–4K windows across all 7 shadcn themes in light/dark modes.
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
