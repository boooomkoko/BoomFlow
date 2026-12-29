# BoomFlow Plugin Development Rules (v1)

These rules apply to all AI coding agents and human contributors working on this BoomFlow plugin.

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

## 5. WebUI Isolation Rules
- Only files under `ui/` are served by `bfplugin://` inside an opaque `sandbox="allow-scripts"` iframe with `connect-src 'none'`.
- Persist state exclusively via `@boomflow/sdk` `bf.storage`. NEVER use `localStorage`, `sessionStorage`, or `indexedDB`.
- NEVER connect to `localhost`, `127.0.0.1`, `ipc:`, `tauri://`, or `__TAURI_INTERNALS__`.

## 6. Verification Gate
- After every change, run `bfpm check --json` and resolve every `error` diagnostic.
- Review any permission diff proposed by `bfpm check --fix` explicitly before packing with `bfpm pack`.
