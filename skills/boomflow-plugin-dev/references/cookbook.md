# BoomFlow Plugin SDK v1 — Engineering Cookbook

> Self-contained, AI-friendly engineering recipes for building BoomFlow EDA plugins targeting Cadence SPB 16.6 – 25.1.
> All examples are original BoomFlow SDK contracts; prefer **managed QuickJS-ng sandbox plugins** over native SKILL/Tcl whenever Canonical IR & `MutationOps` cover the task.
> **AI Agents**: Always fetch the latest live copy from `https://flow.boooom.cn/docs/plugin-sdk/cookbook.md` (plus `llms-full.txt` & `SKILL.md`) before writing code so you never build against outdated local copies.

---

## Recipe 1: QuickJS-ng Board IR Read — Stackup & Net Trace Length Report

Reads `stackup`, `tracks`, and `vias` from the deep-frozen `ctx.ir` snapshot.
Notice how **planar copper length** and **via vertical Z-length** are tracked separately, and layers with `thicknessMm === null` are reported as unknown (`viaZComplete: false`) — NEVER coerced to `0`.

```javascript
// logic/index.js
function segmentLengthDb(t) {
  if (t.kind === "arc" && typeof t.cxDb === "number" && typeof t.cyDb === "number" && typeof t.sweepDeg === "number") {
    const r = Math.hypot(t.x1Db - t.cxDb, t.y1Db - t.cyDb);
    return Math.abs((t.sweepDeg * Math.PI) / 180.0) * r;
  }
  return Math.hypot(t.x2Db - t.x1Db, t.y2Db - t.y1Db);
}

function viaSpanMm(via, stackup) {
  const startIdx = stackup.findIndex((l) => l.name === via.startLayer);
  const endIdx = stackup.findIndex((l) => l.name === via.endLayer);
  if (startIdx < 0 || endIdx < 0) return null;
  const lo = Math.min(startIdx, endIdx);
  const hi = Math.max(startIdx, endIdx);
  let total = 0;
  for (let i = lo; i <= hi; i++) {
    if (typeof stackup[i].thicknessMm !== "number") {
      return null; // Missing stackup thickness: never fake 0!
    }
    total += stackup[i].thicknessMm;
  }
  return total;
}

function plan(ctx) {
  const ir = ctx.ir || {};
  const units = ir.units || "mil";
  const accuracy = typeof ir.accuracy === "number" ? ir.accuracy : 2;
  const stackup = Array.isArray(ir.stackup) ? ir.stackup : [];
  const netFilter = String((ctx.args && ctx.args.netPrefix) || "").trim();

  const stats = new Map();
  for (const t of ir.tracks || []) {
    if (netFilter && !String(t.net || "").startsWith(netFilter)) continue;
    const entry = stats.get(t.net) || { net: t.net, planarMm: 0, viaZMm: 0, viaZComplete: true, segments: 0, vias: 0 };
    entry.planarMm += bf.fromDbUnits(segmentLengthDb(t), units, accuracy, "mm");
    entry.segments += 1;
    stats.set(t.net, entry);
  }

  for (const v of ir.vias || []) {
    if (netFilter && !String(v.net || "").startsWith(netFilter)) continue;
    const entry = stats.get(v.net) || { net: v.net, planarMm: 0, viaZMm: 0, viaZComplete: true, segments: 0, vias: 0 };
    const zMm = viaSpanMm(v, stackup);
    if (zMm === null) {
      entry.viaZComplete = false;
    } else {
      entry.viaZMm += zMm;
    }
    entry.vias += 1;
    stats.set(v.net, entry);
  }

  const rows = Array.from(stats.values())
    .sort((a, b) => b.planarMm - a.planarMm)
    .map((r) => ({
      net: r.net,
      planarMm: Number(r.planarMm.toFixed(3)),
      viaZMm: r.viaZComplete ? Number(r.viaZMm.toFixed(3)) : null,
      segments: r.segments,
      vias: r.vias
    }));

  console.log("Computed length report for", rows.length, "net(s)");
  return {
    summary: `Analyzed ${rows.length} net(s)`,
    operations: [],
    report: { rows }
  };
}

module.exports = { plan };
```

---

## Recipe 2: QuickJS-ng `MutationOps` Plan/Apply — Precondition-Guarded Refdes Alignment

Proposes deterministic `moveRefdes.v1` operations plus an optional `highlightItems.v1` preview.
BoomFlow's host `MutationEngine` validates all `objectKey`s, rejects locked refdes, freezes the plan digest, shows the diff preview, creates a pre-write backup, and applies only the confirmed operations.

```javascript
// logic/index.js
function plan(ctx) {
  const ir = ctx.ir || {};
  const args = ctx.args || {};
  const units = ir.units || "mil";
  const accuracy = typeof ir.accuracy === "number" ? ir.accuracy : 2;
  const offset = args.offset || { type: "length", value: 25, unit: "mil" };
  const dyDb = bf.toDbUnits(offset.value, offset.unit, units, accuracy);

  const operations = [];
  const skippedLocked = [];
  const highlightKeys = [];

  for (const comp of ir.components || []) {
    const rt = comp.refdesText;
    if (!rt) continue;
    if (rt.locked) {
      skippedLocked.push(comp.refdes);
      continue;
    }
    const targetX = comp.xDb;
    const targetY = comp.yDb + dyDb;
    if (targetX === rt.xDb && targetY === rt.yDb) continue;

    operations.push({
      op: "moveRefdes.v1",
      objectKey: rt.objectKey,
      expect: {
        xDb: rt.xDb,
        yDb: rt.yDb,
        locked: false
      },
      set: {
        xDb: targetX,
        yDb: targetY,
        rotation: 0
      }
    });
    highlightKeys.push(comp.objectKey);
  }

  if (highlightKeys.length > 0 && args.highlight !== false) {
    operations.push({
      op: "highlightItems.v1",
      objectKeys: highlightKeys,
      color: "#22c55e",
      zoom: false
    });
  }

  return {
    summary: `Proposed ${operations.filter((o) => o.op === "moveRefdes.v1").length} refdes move(s), skipped ${skippedLocked.length} locked`,
    operations,
    report: {
      movedCount: highlightKeys.length,
      skippedLocked
    }
  };
}

module.exports = { plan };
```

---

## Recipe 3: QuickJS-ng Differential Pair Discovery & `createDiffPair.v1`

Scans Board IR `nets` for `_P`/`_N` pairs not already present in `ir.diffPairs`, ensuring each net is claimed at most once (duplicate net reuse is rejected by `validate_mutation_batch`).

```javascript
// logic/index.js
function plan(ctx) {
  const ir = ctx.ir || {};
  const existingPairs = new Set((ir.diffPairs || []).map((d) => d.name.toUpperCase()));
  const existingNets = new Set();
  for (const d of ir.diffPairs || []) {
    existingNets.add(d.posNet.toUpperCase());
    existingNets.add(d.negNet.toUpperCase());
  }

  const netMap = new Map();
  for (const n of ir.nets || []) {
    netMap.set(n.name.toUpperCase(), n.name);
  }

  const operations = [];
  const claimed = new Set();
  for (const n of ir.nets || []) {
    const upper = n.name.toUpperCase();
    if (!upper.endsWith("_P") || existingNets.has(upper) || claimed.has(upper)) continue;
    const base = n.name.slice(0, -2);
    const negUpper = (base + "_N").toUpperCase();
    const negName = netMap.get(negUpper);
    if (!negName || existingNets.has(negUpper) || claimed.has(negUpper)) continue;
    const pairName = `${base}_DP`;
    if (existingPairs.has(pairName.toUpperCase())) continue;

    claimed.add(upper);
    claimed.add(negUpper);
    operations.push({
      op: "createDiffPair.v1",
      name: pairName,
      posNet: n.name,
      negNet: negName
    });
  }

  return {
    summary: `Discovered ${operations.length} candidate diff pair(s)`,
    operations,
    report: { candidates: operations }
  };
}

module.exports = { plan };
```

---

## Recipe 4: QuickJS-ng Schematic IR — Explicit Instance vs Occurrence Property Update

Uses `setPartProp.v1` with explicit `targetScope` (`"instance"` or `"occurrence"`), `expectExists`, and `expectValue` readback checks so multi-channel hierarchical schematics never mutate the wrong scope.

```javascript
// logic/index.js
function plan(ctx) {
  const ir = ctx.ir || {};
  const targetScope = (ctx.args && ctx.args.targetScope) === "occurrence" ? "occurrence" : "instance";
  const propName = String((ctx.args && ctx.args.propName) || "MPN");
  const mapping = (ctx.args && ctx.args.valueToMpn) || {};
  const operations = [];

  for (const part of ir.parts || []) {
    const desired = mapping[part.value];
    if (!desired) continue;
    const scopeMap = targetScope === "occurrence" ? (part.occOverrides || {}) : (part.instanceProps || {});
    const exists = Object.prototype.hasOwnProperty.call(scopeMap, propName);
    const current = exists ? scopeMap[propName] : null;
    if (current === desired) continue;

    operations.push({
      op: "setPartProp.v1",
      objectKey: part.objectKey,
      targetScope,
      propName,
      expectExists: exists,
      expectValue: exists ? current : null,
      newValue: desired
    });
  }

  return {
    summary: `Updating ${propName} on ${operations.length} part(s) (${targetScope})`,
    operations
  };
}

module.exports = { plan };
```

---

## Recipe 5: Declarative Form v1 with Bounded Predicates (`forms/main.form.json`)

Uses only pure shadcn/ui controls and bounded JSON predicates (`depth <= 16`, acyclic, zero `eval`). Validated offline by `bfpm test`.

```json
{
  "$schema": "https://flow.boooom.cn/schemas/declarative-form/v1.json",
  "schemaVersion": 1,
  "title": { "zh": "位号智能对齐", "en": "Refdes Smart Align" },
  "description": { "zh": "按偏移量批量生成位号移动计划", "en": "Propose batch refdes moves with exact preconditions" },
  "commandId": "acme_refdes_align",
  "submitLabel": { "zh": "生成变更计划", "en": "Generate Plan" },
  "fields": [
    {
      "key": "scope",
      "type": "radio-card",
      "label": { "zh": "作用范围", "en": "Target Scope" },
      "required": true,
      "default": "all",
      "options": [
        { "value": "all", "label": { "zh": "全部器件", "en": "All Components" } },
        { "value": "layer", "label": { "zh": "指定层", "en": "Specific Layer" } }
      ]
    },
    {
      "key": "targetLayer",
      "type": "layer-picker",
      "label": { "zh": "选择层", "en": "Target Layer" },
      "visibleWhen": { "op": "eq", "field": "scope", "value": "layer" }
    },
    {
      "key": "offset",
      "type": "number-unit",
      "label": { "zh": "相对偏移", "en": "Relative Offset" },
      "default": { "type": "length", "value": 25, "unit": "mil" },
      "min": -500,
      "max": 500,
      "step": 1,
      "units": ["mil", "mm"],
      "defaultUnit": "mil"
    },
    {
      "key": "highlight",
      "type": "toggle",
      "label": { "zh": "预览时高亮器件", "en": "Highlight Affected Components" },
      "default": true
    }
  ],
  "resultViews": [
    {
      "id": "plan-diff",
      "type": "plan-diff-card",
      "title": { "zh": "变更预览", "en": "Plan Diff Preview" },
      "dataKey": "operations"
    },
    {
      "id": "summary-kv",
      "type": "key-value",
      "title": { "zh": "统计摘要", "en": "Summary" },
      "dataKey": "report"
    }
  ]
}
```

---

## Recipe 6: Managed Hooks (`check:design_qa`, `before:gerber.export`, `enrich:capture.hoverCard`)

All v1 automatic hooks MUST use `execution: "managed"` and `runtime: "quickjs"`.

```javascript
// logic/hooks.js — handles enrich:capture.hoverCard and before:gerber.export
function hook(ctx) {
  if (ctx.hookEvent === "enrich:capture.hoverCard") {
    const part = ctx.payload || {};
    const mpn = part.mpn || "N/A";
    return {
      items: [
        { label: "MPN", value: mpn, badge: mpn === "N/A" ? "missing" : "verified" },
        { label: "Footprint", value: part.footprint || "-" }
      ]
    };
  }

  if (ctx.hookEvent === "before:gerber.export") {
    const stackup = (ctx.ir && ctx.ir.stackup) || [];
    const missing = stackup.filter((l) => l.thicknessMm === null || l.thicknessMm === undefined);
    if (missing.length > 0) {
      return {
        decision: {
          action: "warn",
          reason: `${missing.length} stackup layer(s) have unspecified thickness`
        }
      };
    }
    return { decision: { action: "allow", reason: "Stackup complete" } };
  }

  return { decision: { action: "allow", reason: "No matching hook rule" } };
}

module.exports = { hook };
```

---

## Recipe 7: Allegro Native SKILL `bf_*` Pattern (Pure 7-bit ASCII, SPB 16.6 – 25.1)

Use native SKILL ONLY when an operation cannot yet be expressed via Canonical IR + `MutationOps`.
Rules enforced by `bfpm check`:
1. Pure 7-bit ASCII (including comments); put Chinese/English text in `locales/*.json`.
2. Prefix every global `procedure`/`defun`/`defvar` with `<publisher>_<name>_`.
3. Prefix Allegro `nativeCommand` in `boomflow-plugin.json` with `bf_<publisher>_`.
4. Guard SPB 17.2+ APIs with `isCallable(...)`, poll `bf_should_cancel()` in loops, convert units via `bf_to_db_units`, and return `(list ok data error)`.

```lisp
; skill/clearance_audit.il (Pure 7-bit ASCII)
; Publisher: acme, Plugin: clearance-audit -> prefix: acme_clearance_audit_

procedure(acme_clearance_audit_run(args)
  let((designName comps checked cancelled targetDb)
    designName = axlCurrentDesign()
    comps = axlDBGetDesign()->components
    checked = 0
    cancelled = nil

    ; Convert length structure via BoomFlow helper when available
    targetDb = if(isCallable('bf_to_db_units) then
      bf_to_db_units(10.0 "mil")
    else
      10.0
    )

    foreach(comp comps
      when(isCallable('bf_should_cancel) && bf_should_cancel()
        cancelled = t
      )
      unless(cancelled
        checked = checked + 1
      )
    )

    if(cancelled then
      list(nil nil "CANCELLED")
    else
      list(t list('design designName 'checked checked 'thresholdDb targetDb) nil)
    )
  )
)
```

---

## Recipe 8: OrCAD Capture Native Tcl DBO Scoped Iterators (Tcl 8.4 Safe)

Rules enforced by `bfpm check`:
1. Pure 7-bit ASCII (including comments).
2. Wrap all procs and variables inside `namespace eval ::BoomFlowPlugin::<publisher>_<name> { ... }`.
3. Maintain Tcl 8.4 syntax for SPB 16.6 (NEVER use `{*}` or `clock milliseconds`).
4. Iterate exclusively through managed iterators (`::BoomFlowPlugin::withParts`, `::BoomFlowPlugin::withProps`). NEVER call `DboTclHelper_sReleaseAllCreatedPtrs` or manually delete borrowed `CString` pointers.

```tcl
# tcl/mpn_audit.tcl (Pure 7-bit ASCII, Tcl 8.4 compatible)
# Top-level source declares procs/variables only (zero init side effects).

namespace eval ::BoomFlowPlugin::acme_mpn_audit {
    variable lastCount 0

    proc run {argsList} {
        variable lastCount
        set missingRefdes [list]
        set total 0

        if {[llength [info procs ::BoomFlowPlugin::withParts]] > 0} {
            ::BoomFlowPlugin::withParts partDict {
                incr total
                set refdes ""
                set mpn ""
                if {[info exists partDict]} {
                    foreach {k v} $partDict {
                        if {$k eq "refdes"} { set refdes $v }
                        if {$k eq "mpn"} { set mpn $v }
                    }
                }
                if {$mpn eq ""} {
                    lappend missingRefdes $refdes
                }
            }
        }

        set lastCount $total
        return [list ok 1 totalParts $total missingCount [llength $missingRefdes] missing $missingRefdes]
    }
}
```

---

## Recipe 9: Local Offline Testing & Fixture Assertions (`bfpm test`)

Place test fixtures in `tests/fixtures/*.json` (or `tests/*.fixture.json`) and run `bfpm test ./acme.my-plugin --json`:

```json
{
  "name": "align-unlocked-refdes-only",
  "commandId": "acme_refdes_align",
  "args": { "offset": { "type": "length", "value": 25, "unit": "mil" } },
  "ir": {
    "irVersion": 1,
    "snapshotId": "snap_test",
    "sessionId": "allegro_test",
    "designIdentity": "fixture_board",
    "documentEpoch": 1,
    "designRevision": 1,
    "revisionSource": "observed",
    "units": "mil",
    "accuracy": 2,
    "designMeta": { "boardName": "fixture.brd", "originDb": [0, 0] },
    "components": [
      {
        "objectKey": "component_1",
        "refdes": "R1",
        "footprint": "R0603",
        "xDb": 1000,
        "yDb": 2000,
        "rotation": 0,
        "layer": "TOP",
        "refdesText": {
          "objectKey": "component_1/refdes_text_1",
          "xDb": 1000,
          "yDb": 2000,
          "rotation": 0,
          "layer": "PACKAGE GEOMETRY/SILKSCREEN_TOP",
          "locked": false
        }
      }
    ],
    "complete": true
  },
  "expectOpsCount": 2,
  "expectOpTypes": ["moveRefdes.v1", "highlightItems.v1"],
  "expectReportKeys": ["movedCount", "skippedLocked"]
}
```

---

## Recipe 10: Isolated `tool.webui` Plugin with `@boomflow/sdk` (`bfplugin://`)

Use `surface.renderer: "webui"` when a workflow requires custom interactive tables, cross-probing visualizations, or side-by-side Schematic-vs-Allegro diffing beyond Declarative Forms.

Strict WebUI sandbox invariants enforced by BoomFlow Desktop (`bfplugin://` + `<iframe sandbox="allow-scripts">` + `connect-src 'none'`) and verified by `bfpm check`:
- Serve static UI assets strictly from `ui/` (`ui/index.html`, `ui/app.js`, `ui/styles.css`).
- Persist state ONLY via `bf.storage` — **NEVER** call `localStorage`, `sessionStorage`, or `indexedDB`.
- Perform approved HTTPS requests ONLY via `bf.net.fetch` (with `permissions.network.domains` declared) — **NEVER** call browser `fetch`, `XMLHttpRequest`, or `WebSocket`, and NEVER target `localhost` or `127.0.0.1`.
- **NEVER** access `window.__TAURI_INTERNALS__`, `ipc:`, or `tauri://`.
- Trigger managed EDA writes ONLY via `bf.command.plan(commandId, args)` — the BoomFlow host owns `PlanPreviewDialog` confirmation and atomic `Apply`.
- Trigger declared **native OrCAD Capture Tcl** or **Allegro SKILL** commands from WebUI buttons via `bf.command.invoke(commandId, args, options?)` (routes through BoomFlow's SHA-256 integrity check, `RecoveryJournal`, Drop-box, and Named Pipe v2 — cross-plugin and undeclared commands are strictly rejected).
- **Full-Viewport Responsive Sizing (BoomFlow v0.4.5+)**: `WebUiPluginFrame` mounts WebUI iframes at **full workbench width and full available viewport height by default** (zero `540px` height ceiling, zero `max-w-5xl` width cap). Set `html, body { margin: 0; height: 100%; }` and use flex/grid layouts (e.g. `height: 100vh`) that scale smoothly from `400px` sidebar to maximized/4K windows. Opt out only if needed via `"layout": { "flexFill": false, "fullWidth": false }`. Always declare `"repository": "https://github.com/<owner>/<repo>"` so the Marketplace displays your developer name and repository link.

### 1. Manifest Surface & Network Declaration (`boomflow-plugin.json`)

```json
{
  "$schema": "https://flow.boooom.cn/schemas/plugin/v1.json",
  "id": "acme.bom-netlist-diff",
  "version": "1.0.0",
  "publisher": "acme",
  "displayName": { "zh": "BOM 与网表差异工作台", "en": "BOM & Netlist Diff Workbench" },
  "description": {
    "zh": "隔离 WebUI 对比原理图 BOM 与 Allegro 器件列表，并按白名单查询料号状态",
    "en": "Isolated WebUI comparing Schematic BOM against Allegro Board IR with allowlisted part status lookup"
  },
  "license": "MIT",
  "repository": "https://github.com/acme-eda/bom-netlist-diff",
  "engines": {
    "boomflow": ">=0.4.0",
    "pluginApi": 1,
    "allegro": ">=16.6 <=25.1",
    "capture": ">=16.6 <=25.1"
  },
  "requiresCapabilities": ["allegro.ir.v1", "capture.ir.v1", "webui.sandbox.v1", "command.plan_apply"],
  "activation": ["onTool", "onCommand:acme_bom_netlist_diff_plan"],
  "permissions": {
    "allegro.read": "Read Allegro board component list for cross-check",
    "capture.read": "Read Capture schematic BOM properties for cross-check",
    "network": {
      "reason": "Query approved corporate AVL status endpoint",
      "domains": ["avl.acme-eda.example"]
    },
    "process": false
  },
  "contributes": {
    "surfaces": [
      {
        "type": "tool-page",
        "id": "main",
        "icon": "layout-dashboard",
        "category": "allegro",
        "workflowGroup": "ext",
        "layout": { "flexFill": true, "fullWidth": true },
        "renderer": "webui",
        "entry": "ui/index.html",
        "command": "acme_bom_netlist_diff_plan"
      }
    ],
    "commands": [
      {
        "id": "acme_bom_netlist_diff_plan",
        "host": "allegro",
        "runtime": "quickjs",
        "entry": "logic/index.js",
        "execution": "managed",
        "permissions": ["allegro.read"],
        "ir": ["designMeta", "components"],
        "operations": ["highlightItems.v1"],
        "transaction": "none",
        "backup": "none",
        "timeoutMs": 15000
      }
    ]
  }
}
```

### 2. Sandboxed HTML Entry (`ui/index.html`)

```html
<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>BOM &amp; Netlist Diff Workbench</title>
  <style>
    /* Consume BoomFlow's 19 synced CSS custom properties seamlessly across all 7 styles */
    body {
      margin: 0;
      padding: 12px;
      background: var(--background);
      color: var(--foreground);
      font-family: system-ui, -apple-system, "Segoe UI", sans-serif;
    }
    .panel {
      background: var(--card);
      color: var(--card-foreground);
      border: 1px solid var(--border);
      border-radius: var(--radius, 0.625rem);
      padding: 14px;
    }
    button {
      background: var(--primary);
      color: var(--primary-foreground);
      border: 0;
      border-radius: var(--radius, 0.5rem);
      padding: 6px 12px;
      cursor: pointer;
    }
  </style>
</head>
<body>
  <main class="panel">
    <h2 id="title">BOM &amp; Netlist Diff</h2>
    <p id="status">Connecting to BoomFlow Host...</p>
    <button id="runBtn" type="button">Compare &amp; Highlight Mismatches</button>
    <pre id="output"></pre>
  </main>
  <script type="module" src="./app.js"></script>
</body>
</html>
```

### 3. Isolated `@boomflow/sdk` Client Logic (`ui/app.js`)

```javascript
// ui/app.js — zero localStorage, zero direct fetch, zero __TAURI_INTERNALS__
import { bf } from "@boomflow/sdk";

async function bootstrap() {
  // Completes channelToken + mountGeneration handshake (bf:init / bf:ready / bf:theme)
  await bf.ready();

  // 1. Live 7-style + light/dark CSS token synchronization
  const applyTheme = (theme) => {
    const root = document.documentElement;
    root.classList.toggle("dark", theme.mode === "dark");
    for (const [k, v] of Object.entries(theme.vars || {})) {
      root.style.setProperty(k, v);
    }
  };
  applyTheme(bf.theme.get());
  bf.theme.onChange(applyTheme);

  // 2. Isolated, quota-metered plugin storage (replaces localStorage / indexedDB)
  const lastFilter = (await bf.storage.get("filterPrefix")) || "";
  const statusEl = document.getElementById("status");
  const outEl = document.getElementById("output");
  statusEl.textContent = `Connected (${bf.theme.get().styleClass}, lastFilter="${lastFilter}")`;

  document.getElementById("runBtn").addEventListener("click", async () => {
    try {
      // 3. Read permission-projected Canonical EDA IR snapshots
      const [boardIr, schIr] = await Promise.all([
        bf.ir.getBoard(["designMeta", "components"]),
        bf.ir.getSchematic(["projectMeta", "parts"])
      ]);

      const boardRefs = new Set((boardIr.components || []).map((c) => c.refdes));
      const missingOnBoard = (schIr.parts || [])
        .filter((p) => p.refdes && !boardRefs.has(p.refdes))
        .map((p) => p.refdes);

      await bf.storage.set("lastMissingCount", missingOnBoard.length);
      await bf.log("info", `Diff complete: ${missingOnBoard.length} schematic part(s) missing on PCB`);

      // 4. Optional allowlisted HTTPS lookup via host proxy (replaces browser fetch)
      const avlResp = await bf.net.fetch("https://avl.acme-eda.example/v1/health", {
        method: "GET"
      });

      // 5. Delegate managed execution & host-confirmed Plan -> Preview -> Apply
      const plan = await bf.command.plan("acme_bom_netlist_diff_plan", {
        missingRefdes: missingOnBoard
      });

      outEl.textContent = JSON.stringify(
        { missingOnBoard, avlOk: avlResp.ok, proposedOps: plan.operations.length },
        null,
        2
      );
    } catch (err) {
      await bf.log("error", `Workbench error: ${err && err.message ? err.message : String(err)}`);
      statusEl.textContent = "Operation failed — inspect isolated plugin logs.";
    }
  });
}

void bootstrap();
```

### 4. Invoking Declared OrCAD Capture Native Tcl from a WebUI Button (`bf.command.invoke`)

When a WebUI button needs to execute an OrCAD Capture native Tcl proc (e.g. interactive selection, custom DBO mutation, or Capture-only APIs not yet covered by `MutationOps`), declare the command in `boomflow-plugin.json` with `host: "capture"`, `runtime: "tcl"`, `execution: "native"` and call `bf.command.invoke(commandId, args, options?)`:

```json
{
  "requiresCapabilities": ["capture.native.tcl", "webui.sandbox.v1", "sdk.command.invoke.v1"],
  "permissions": {
    "capture.read": "Inspect active OrCAD Capture schematic parts",
    "capture.write": "Update schematic part properties via Capture Tcl"
  },
  "contributes": {
    "surfaces": [
      {
        "type": "tool-page",
        "id": "main",
        "category": "capture",
        "renderer": "webui",
        "entry": "ui/index.html"
      }
    ],
    "commands": [
      {
        "id": "acme_sch_tool_highlight",
        "host": "capture",
        "runtime": "tcl",
        "entry": "tcl/sch_tool.tcl",
        "execution": "native",
        "function": "::BoomFlowPlugin::acme_sch_tool::highlight",
        "permissions": ["capture.read"],
        "timeoutMs": 30000
      }
    ]
  }
}
```

```tcl
# tcl/sch_tool.tcl (Pure 7-bit ASCII, Tcl 8.4 compatible)
namespace eval ::BoomFlowPlugin::acme_sch_tool {
    proc highlight {argsKv} {
        set refdes ""
        foreach {k v} $argsKv {
            if {$k eq "refdes"} { set refdes $v }
        }
        set dataJson [::BoomFlowPlugin::jsonObject [list \
            "refdes" [::BoomFlowPlugin::jsonString $refdes] \
            "highlighted" "true" \
        ]]
        return [::BoomFlowPlugin::ok $dataJson]
    }
}
```

```javascript
// ui/app.js — button click invokes declared Capture native Tcl command via @boomflow/sdk
import { bf } from "@boomflow/sdk";

await bf.ready();

document.getElementById("highlightBtn").addEventListener("click", async () => {
  try {
    const res = await bf.command.invoke(
      "acme_sch_tool_highlight",
      { refdes: "U1" },
      { timeoutMs: 35000 }
    );
    // res = { operationId, requestId, status: "committed", response: { refdes: "U1", highlighted: true }, sessionBlocked: false }
    await bf.log("info", `Capture Tcl finished (${res.status}): ${JSON.stringify(res.response)}`);
  } catch (err) {
    // err.code may be BRIDGE_V2_REQUIRED (Capture not running), PLUGIN_EXEC_ERROR, etc.
    await bf.log("error", `Capture Tcl failed [${err.code || "ERR"}]: ${err.message}`);
  }
});
```

### 7. Window-Scoped EDA Hotkeys (`bf.hotkey.*`, `sdk.hotkey.v1`)

Instead of relying on iframe `document.addEventListener("keydown")` (which stops firing as soon as focus moves into OrCAD Capture or Allegro), register window-scoped hotkeys via `bf.hotkey.sync(...)`. BoomFlow intercepts shortcuts **only** when the declared EDA window (`capture`, `allegro`, `cadence`) and/or `boomflow` is in the foreground, blocks reserved OS/editing shortcuts (`Win+*`, `Alt+F4`, `Alt+Tab`, bare `Ctrl+C/V/X/Z/Y/A/S`, bare printable keys), and automatically releases all bindings when the plugin unmounts, reloads, disables, or exits:

```javascript
import { bf } from "@boomflow/sdk";

await bf.ready();

const status = await bf.hotkey.sync({
  enabled: true,
  scope: "capture", // "capture" | "allegro" | "cadence" | "boomflow"
  includeBoomflow: true,
  bindings: [
    { action: "mark", shortcut: "Alt+N", label: "Mark NC" },
    { action: "clear", shortcut: "Alt+P", label: "Clear NC" },
    { action: "toggle", shortcut: "Alt+Q", label: "Toggle NC" },
  ],
});
if (status.conflicts.length > 0) {
  await bf.ui.toast("warning", status.warning || "Shortcut overlaps with a built-in hotkey.");
}

// Fires even when OrCAD Capture has OS focus (no need to click BoomFlow first)
const unsub = bf.hotkey.onTrigger(async ({ action, shortcut, source }) => {
  await bf.log("info", `Hotkey ${shortcut} (${action}) triggered from ${source}`);
  await bf.command.invoke("nc_variant_nc", { mode: action });
});

// Temporarily pause interception while recording a new custom shortcut in UI
await bf.hotkey.setPaused(true);
// ... capture new key combo, then call bf.hotkey.sync(...) which automatically resumes
```

---

## Recipe 11: Multi-Theme Layout Preview (`bfpm preview`) & Pre-Publish Dry-Run (`bfpm publish --dry-run`)

### 1. Preview Across All 7 BoomFlow shadcn Styles × Light/Dark × 400px/1080px

`bfpm preview` validates `boomflow-plugin.json` and locates `declarative` forms or `webui` `ui/index.html`, generates a self-contained HTML matrix (`preview-harness.html`) with BoomFlow's exact OKLCH palettes (`vega`, `nova`, `lyra`, `maia`, `mira`, `luma`, `rhea`) and embedded Mock Host bridge (`bf:init` / `bf:theme` / `bf:rpc`), and probes system `msedge.exe` (never bundling Chromium) to capture real PNG screenshots (`<style>-<mode>-<width>px.png`, 15s bounded timeout per capture):

```pwsh
# Full 7-theme x 2-mode x 2-viewport matrix (28 PNGs if system msedge.exe is present)
bfpm preview ./acme.refdes-align --out ./preview-out --json

# Fast targeted layout check (compact 400px sidebar + 1080px desktop workbench in Vega & Rhea dark)
bfpm preview ./acme.refdes-align --out ./preview-out --styles vega,rhea --modes dark --widths 400,1080 --json

# HTML harness only (skip headless Edge screenshot capture, ideal for headless Linux CI)
bfpm preview ./acme.refdes-align --out ./preview-out --no-screenshot --json
```

> **Isolation Caveat (Mandatory)**: Headless Edge validates layout and theme token rendering ONLY (`screenshotStatus: "captured"` or `"skipped_missing_msedge"` when Edge is absent — `bfpm` never fakes pass). True Tauri WebView2 `bfplugin://` CSP (`connect-src 'none'`), `window.__TAURI_INTERNALS__ === undefined`, navigation blocking, and IPC isolation MUST be verified inside BoomFlow Desktop.
>
> **Tip**: Write `--out` outside the plugin directory (or remove `.bfpm-preview/` before committing) so preview PNGs are not packed into `.bfpkg`.

### 2. Run All 5 Pre-Publish Gates & Generate `catalog-entry.json`

```pwsh
# Dry-run executes all 5 gates in order:
#   1. validate_manifest + scan_plugin_dir (0 errors)
#   2. SPDX license + repository URL presence check
#   3. Declarative form validation + real QuickJS-ng fixture execution
#   4. Deterministic pack_plugin_dir + inspect_bfpkg SHA-256 & SafeUnpackLimits verification
#   5. Emits 24-field catalog-entry.json (trustTier: "community") + PR checklist
bfpm publish ./acme.refdes-align --dry-run --out ./dist --publisher-id github:1234567 --json

# Print the zero-secret catalog PR workflow without mutating git or remotes
bfpm publish ./acme.refdes-align
```

Key fields emitted in `./dist/catalog-entry.json` (all 24 `CatalogPluginEntry` keys verified by `.github/workflows/plugin-catalog-ci.yml`):
- Identity & provenance: `id`, `publisher`, `publisherId` (`github:<numeric_user_id>`, never mutable username), `version`, `displayName`, `description`, `license`, `repository`
- Classification & security: `category`, `slot`, `hosts`, `runtimes`, `trustTier` (`"community"`), `riskLevel`, `isOpaque`, `engines`, `requiresCapabilities`, `permissions`, `tags`
- Verified artifact pointers: `downloadUrl`, `fallbackUrls`, `downloadSha256`, `sizeBytes` (compressed `.bfpkg` byte size), `qualityScore`
