# BoomFlow Plugin Development Rules (v1)

These rules apply to all AI coding agents and human contributors working on this BoomFlow plugin.

## 0. Always Fetch Latest SDK & Rules First
- Before designing, writing, or modifying plugin code, ALWAYS fetch the latest canonical online docs from `https://flow.boooom.cn/docs/plugin-sdk/` (`SKILL.md`, `AGENTS.template.md`, `llms.txt`, `llms-full.txt`, `cookbook.md`, `spb-api-matrix.v1.json`) and schemas from `https://flow.boooom.cn/schemas/`.
- If the live online specification differs from any local scaffolded or cached file, ALWAYS follow the live online version (fall back to local files only in offline/air-gapped environments).
- Users can refresh the local Agent Skill at any time via `npx skills add boooomkoko/BoomFlow`.

## 1. Architecture & Sandbox First
- Read `docs/plugin-sdk/llms.txt` (or call MCP `search_api` / `get_recipe`) before writing EDA code.
- Prefer **managed sandbox logic** (`runtime: "quickjs"`, `execution: "managed"`) reading Canonical EDA IR and proposing `MutationOps` over writing raw native SKILL/Tcl.
- `runtime: "wasm"` is reserved for future heavy-compute sandbox workloads; default to `quickjs` for v1 plugins.
- Managed commands MUST NOT declare `applyFunction` or use `skill`/`tcl`/`process` runtimes. The BoomFlow host owns `Plan -> Preview -> Apply`.
- Keep package-level `permissions` minimal with clear single-sentence reasons; every command's `permissions` must be a strict subset of package permissions.

## 2. Allegro SKILL Rules (SPB 16.6 - 25.1)
- All `.il` / `.ils` source files MUST be pure 7-bit ASCII (including comments). Put Chinese/English UI labels in `locales/zh.json` and `locales/en.json`.
- Prefix every global `procedure` / `defun` / `defvar` with `<publisher>_<name>_` (replace `-` with `_`). Prefer `.ils` lexical closures.
- Prefix every Allegro `nativeCommand` with `bf_<publisher>_`. NEVER shadow Allegro core reserved commands (`move`, `route`, `delete`, `add`, `copy`, `slide`, `spin`, `mirror`, `save`, `open`, `exit`, `quit`, `undo`, `redo`, `oops`, `done`, `cancel`).
- Before calling any `axl*` API, check `spb-api-matrix.v1.json` for minimum SPB version, license tier, `arglist`, and version-sensitive `@key` flags (e.g. `axlStepSet` and `axlPDFExport` are unavailable in 16.6; `axlSaveDesign` invalidates all dbids and must never run inside a transaction).
- Express lengths with unit-bearing structures (`{"type":"length","value":10,"unit":"mil"}`) and convert with `bf_to_db_units` / `bf_from_db_units`.
- Avoid `shell`, `system`, `sh`, `ipcBeginProcess`, `axlShell`, `axlHttp`, `evalstring`, `eval`, and dynamic `load` unless strictly required and explicitly justified.

## 3. OrCAD Capture Tcl Rules (SPB 16.6 - 25.1)
- All `.tcl` source files MUST be pure 7-bit ASCII (including comments).
- Wrap all procs and variables inside `namespace eval ::BoomFlowPlugin::<publisher>_<name> { ... }`. Top-level `source` may only declare procs/variables (no init side effects).
- Maintain Tcl 8.4 compatibility when supporting SPB 16.6: NEVER use `{*}` argument expansion or `clock milliseconds`.
- Use BoomFlow managed DBO iterators (`::BoomFlowPlugin::withParts`, `::BoomFlowPlugin::withProps`). NEVER call `DboTclHelper_sReleaseAllCreatedPtrs` (global pointer wipe) or `DboTclHelper_sDeleteCString` on borrowed pointers.
- Distinguish instance vs Occurrence overrides explicitly on hierarchical designs.

## 4. Cancellation, Idempotency & Recovery
- Poll `bf_should_cancel()` at safe checkpoints inside long loops.
- Never assume every EDA host/version supports `interactive_undo`; declare honest transaction/backup requests and let the host negotiate capabilities.
- When a write returns `Unknown`, query operation status via `operationId`; NEVER blindly retry write mutations.

## 5. WebUI Isolation & Viewport Rules
- Only files under `ui/` are served by `bfplugin://` inside an opaque `sandbox="allow-scripts"` iframe with `connect-src 'none'`.
- Persist state exclusively via `@boomflow/sdk` `bf.storage`. NEVER use `localStorage`, `sessionStorage`, or `indexedDB`.
- NEVER connect to `localhost`, `127.0.0.1`, `ipc:`, `tauri://`, or `__TAURI_INTERNALS__`.
- Trigger declared commands exclusively via `@boomflow/sdk`: use `bf.command.plan(commandId, args)` + `bf.command.requestApply(planId)` for managed QuickJS commands (host confirms writes via `PlanPreviewDialog`), `bf.view.highlight(objectKeys)` for read-only EDA highlight/zoom, `bf.command.invoke(commandId, args, options)` for declared native OrCAD Capture Tcl / Allegro SKILL commands (or read-only managed commands), `bf.command.cancel()` to signal `bf_should_cancel()`, `bf.dialog.openFile/saveFile` & scoped `bf.fs.*` (`$designDir`/`$pluginData`/`$tempDir`) for file I/O, `bf.eda.*` for live EDA sessions/events, `bf.pick.*` for canvas picking, `bf.clipboard.*`, `bf.ui.toast()`, `bf.locale.*`, and `bf.host.openExternal/revealInExplorer`. Cross-plugin calls and undeclared commands are always rejected by the host.
- BoomFlow v0.4.5+ mounts `renderer: "webui"` surfaces at **full workbench width and full available viewport height by default** (no fixed `540px` height ceiling and no `1024px` width cap). Style `html, body { height: 100%; margin: 0; }` and adapt responsively from `400px` compact sidebar up to maximized/4K desktop windows. Only set `layout: { flexFill: false }` or `{ fullWidth: false }` when explicitly opting into host-scrolled or centered-width layouts.

## 6. Verification Gate
- After every change, run `bfpm check --json` and resolve every `error` diagnostic.
- Review any permission diff proposed by `bfpm check --fix` explicitly before packing with `bfpm pack`.
