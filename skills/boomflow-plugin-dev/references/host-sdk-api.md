# BoomFlow Native Host SDK Reference (`bf_sdk.il` & `bf_sdk.tcl`)

> Auto-extracted directly from `Cadence/allegro/tools/bf_sdk.il` and `Cadence/capture/tools/bf_sdk.tcl`.
> Use these host helpers ONLY when writing `execution: "native"` Allegro SKILL or OrCAD Capture Tcl plugins (prefer managed QuickJS-ng + Canonical IR whenever possible).

## Allegro SKILL Host Helpers (`bf_sdk.il`)

All `.il` / `.ils` files MUST remain pure 7-bit ASCII (including comments). Prefix all plugin global functions with `<publisher>_<name>_`.

```skill
bf_json_escape(s)
bf_json_encode_string(s)
bf_json_encode_value(val @optional depth)
bf_ok(dataJson)
bf_err(code msg @optional detail)
bf_json_obj_has(obj key)
bf_json_obj_get(obj key @optional defaultVal)
bf_json_obj_keys(obj)
bf_json_parse_hex4(st)
bf_json_parse(text)
bf_should_cancel()
bf_progress(pct msg)
bf_get_design_units()
bf_to_db_units(val unit)
bf_from_db_units(dbVal targetUnit @optional accuracy)
bf_cleanup_interactive_state()
bf_with_transaction(fn)
bf_snapshot_backup(backupPath @optional operationId)
bf_introspect_api_matrix(@optional outPath)
```

### Key Usage Reminders
- Poll `bf_should_cancel()` inside long loops and report progress with `bf_progress(pct msg)`.
- Always convert units via `bf_to_db_units(val unit)` / `bf_from_db_units(dbVal targetUnit)` and inspect active board units via `bf_get_design_units()`.
- Wrap modifying operations with `bf_with_transaction(fn)` and never call `axlSaveDesign` inside a transaction.
- Return structured payloads via `bf_ok(dataJson)` or `bf_err(code msg detail)`.

## OrCAD Capture Tcl Host Helpers (`bf_sdk.tcl`)

All `.tcl` files MUST remain pure 7-bit ASCII and Tcl 8.4 compatible (SPB 16.6 — no `{*}`, no `clock milliseconds`). Wrap plugin procs inside `namespace eval ::BoomFlowPlugin::<publisher>_<name> { ... }`.

```tcl
::BoomFlowPlugin::jsonEscape {value}
::BoomFlowPlugin::jsonString {value}
::BoomFlowPlugin::jsonArray {jsonItems}
::BoomFlowPlugin::jsonObject {pairs}
::BoomFlowPlugin::ok {{dataJson "null"}
::BoomFlowPlugin::err {code message {detailJson ""}
::BoomFlowPlugin::jsonParseTyped {text}
::BoomFlowPlugin::jsonUnwrap {node}
::BoomFlowPlugin::jsonParse {text}
::BoomFlowPlugin::isValidHandle {handle}
::BoomFlowPlugin::isValidRequestId {reqId}
::BoomFlowPlugin::isValidPluginId {pluginId}
::BoomFlowPlugin::expectedPluginNamespace {pluginId}
::BoomFlowPlugin::isValidPluginProc {pluginId procName}
::BoomFlowPlugin::shouldCancel {}
::BoomFlowPlugin::progress {pct message}
::BoomFlowPlugin::getPageGridInfo {{pageObj ""}
::BoomFlowPlugin::convertUnits {val fromUnit toUnit}
::BoomFlowPlugin::toDocUnits {val unit {gridInfo ""}
::BoomFlowPlugin::fromDocUnits {docVal targetUnit {gridInfo ""}
::BoomFlowPlugin::computeEffectivePropsSnapshot {instPropsKv occPropsKv hierPath {readOnlyKv ""}
::BoomFlowPlugin::withParts {callbackProc {optionsKv ""}
::BoomFlowPlugin::withProps {targetSpec callbackProc {optionsKv ""}
::BoomFlowPlugin::bf_should_cancel {}
```

### Key Usage Reminders
- Always traverse schematic objects with managed DBO iterators (`::BoomFlowPlugin::withParts`, `::BoomFlowPlugin::withProps`); NEVER call `DboTclHelper_sReleaseAllCreatedPtrs` or `DboTclHelper_sDeleteCString`.
- Poll `::BoomFlowPlugin::shouldCancel` (or `::BoomFlowPlugin::bf_should_cancel`) in long loops.
- Use `::BoomFlowPlugin::ok` and `::BoomFlowPlugin::err` for structured responses.
