import assert from "node:assert/strict";
import test from "node:test";

import { BoomFlowRpcError } from "../dist/index.js";
import { createMockHost } from "../dist/mock-host.js";

function flushMicrotasks(ticks = 5) {
  let p = Promise.resolve();
  for (let i = 0; i < ticks; i += 1) {
    p = p.then(() => undefined);
  }
  return p;
}

test("1. valid handshake, bf.host.info(), and live bf.theme.onChange() CSS token sync", async () => {
  const initialTheme = {
    mode: "light",
    styleClass: "style-nova",
    vars: {
      "--background": "#ffffff",
      "--foreground": "#09090b",
      "--card": "#ffffff",
      "--card-foreground": "#09090b",
      "--border": "#e4e4e7",
      "--primary": "#18181b",
      "--primary-foreground": "#fafafa",
      "--secondary": "#f4f4f5",
      "--muted": "#f4f4f5",
      "--muted-foreground": "#71717a",
      "--destructive": "#ef4444",
      "--radius": "0.5rem",
    },
  };

  const host = createMockHost({
    pluginId: "boomflow.bom-netlist-diff",
    pluginVersion: "1.0.0",
    theme: initialTheme,
  });

  const { client, document: mockDoc } = host.createClient();
  const observedThemes = [];
  const unsubscribe = client.theme.onChange((next) => {
    observedThemes.push(next);
  });

  const handshake = await client.ready();
  assert.equal(handshake.pluginId, "boomflow.bom-netlist-diff");
  assert.equal(handshake.pluginVersion, "1.0.0");
  assert.equal(handshake.mountGeneration, 1);
  assert.equal(client.isReady(), true);

  // Verify CSS vars and classes synced on document.documentElement
  assert.equal(mockDoc.documentElement.classList.contains("light"), true);
  assert.equal(mockDoc.documentElement.classList.contains("style-nova"), true);
  assert.equal(mockDoc.getCssVar("--background"), "#ffffff");
  assert.equal(mockDoc.getCssVar("--primary"), "#18181b");
  assert.equal(mockDoc.getCssVar("--radius"), "0.5rem");

  // Verify bf.host.info() RPC roundtrip
  const hostInfo = await client.host.info();
  assert.equal(hostInfo.pluginId, "boomflow.bom-netlist-diff");
  assert.equal(hostInfo.pluginVersion, "1.0.0");
  assert.equal(hostInfo.platform, "mock-host");
  assert.ok(Array.isArray(hostInfo.capabilities));

  // Push live theme update (dark + style-luma)
  const darkTheme = {
    mode: "dark",
    styleClass: "style-luma",
    vars: {
      "--background": "#09090b",
      "--foreground": "#fafafa",
      "--card": "#18181b",
      "--card-foreground": "#fafafa",
      "--border": "#27272a",
      "--primary": "#38bdf8",
      "--primary-foreground": "#09090b",
      "--secondary": "#27272a",
      "--muted": "#27272a",
      "--muted-foreground": "#a1a1aa",
      "--destructive": "#f87171",
      "--radius": "0.75rem",
    },
  };
  host.setTheme(darkTheme);
  await flushMicrotasks();

  const currentTheme = client.theme.get();
  assert.equal(currentTheme.mode, "dark");
  assert.equal(currentTheme.styleClass, "style-luma");
  assert.equal(mockDoc.documentElement.classList.contains("dark"), true);
  assert.equal(mockDoc.documentElement.classList.contains("light"), false);
  assert.equal(mockDoc.documentElement.classList.contains("style-luma"), true);
  assert.equal(mockDoc.documentElement.classList.contains("style-nova"), false);
  assert.equal(mockDoc.getCssVar("--background"), "#09090b");
  assert.equal(mockDoc.getCssVar("--primary"), "#38bdf8");
  assert.equal(mockDoc.getCssVar("--radius"), "0.75rem");
  assert.ok(observedThemes.some((t) => t.mode === "dark" && t.styleClass === "style-luma"));

  // Verify bf.log() reaches host
  await client.log("info", "Theme synced cleanly", { mode: "dark" });
  const logs = host.getLogs();
  assert.equal(logs.length, 1);
  assert.equal(logs[0].level, "info");
  assert.equal(logs[0].message, "Theme synced cleanly");

  unsubscribe();
  client.destroy();
  host.destroy();
});

test("2. wrong channelToken, stale mountGeneration, and invalid source are strictly rejected", async () => {
  const rejections = [];
  const host = createMockHost({
    pluginId: "boomflow.security-test",
    pluginVersion: "1.0.0",
    channelToken: "token_gen_1",
    mountGeneration: 2,
  });

  const { client, document: mockDoc } = host.createClient({
    onSecurityReject: (info) => rejections.push(info.reason),
  });

  await client.ready();
  const baselineBg = mockDoc.getCssVar("--background");

  // (a) Spoofed bf:theme with wrong channelToken must be rejected
  host.injectSpoofedMessage({
    type: "bf:theme",
    channelToken: "evil_wrong_token",
    mountGeneration: 2,
    theme: {
      mode: "dark",
      styleClass: "style-mira",
      vars: { "--background": "#ff00ff" },
    },
  });
  await flushMicrotasks();
  assert.equal(mockDoc.getCssVar("--background"), baselineBg);
  assert.ok(rejections.includes("MISMATCHED_CHANNEL_TOKEN"));

  // (b) Spoofed bf:theme with stale mountGeneration (1 < 2) must be rejected
  host.injectSpoofedMessage({
    type: "bf:theme",
    channelToken: "token_gen_1",
    mountGeneration: 1,
    theme: {
      mode: "dark",
      styleClass: "style-mira",
      vars: { "--background": "#00ff00" },
    },
  });
  await flushMicrotasks();
  assert.equal(mockDoc.getCssVar("--background"), baselineBg);
  assert.ok(rejections.includes("STALE_MOUNT_GENERATION"));

  // (c) Spoofed bf:init with stale mountGeneration (1 < 2) must be rejected
  host.injectSpoofedMessage({
    type: "bf:init",
    channelToken: "old_token",
    mountGeneration: 1,
    pluginId: "evil.plugin",
    pluginVersion: "9.9.9",
  });
  await flushMicrotasks();
  assert.equal(client.getSessionInfo().pluginId, "boomflow.security-test");
  assert.equal(client.getSessionInfo().mountGeneration, 2);

  // (d) Spoofed bf:theme from an untrusted window source (not window.parent) must be rejected
  host.injectSpoofedMessage(
    {
      type: "bf:theme",
      channelToken: "token_gen_1",
      mountGeneration: 2,
      theme: {
        mode: "dark",
        styleClass: "style-vega",
        vars: { "--background": "#123456" },
      },
    },
    { source: { fakeWindow: true } }
  );
  await flushMicrotasks();
  assert.equal(mockDoc.getCssVar("--background"), baselineBg);
  assert.ok(rejections.includes("INVALID_SOURCE"));

  // (e) Mock Host must also reject plugin RPC carrying mismatched token or stale generation
  const beforeHostRejects = host.getStats().hostRejectedCount;
  host.sendRawFromPlugin({
    type: "bf:rpc",
    reqId: "spoof_req_1",
    channelToken: "wrong_token",
    mountGeneration: 2,
    method: "bf.host.info",
    params: {},
  });
  host.sendRawFromPlugin({
    type: "bf:rpc",
    reqId: "spoof_req_2",
    channelToken: "token_gen_1",
    mountGeneration: 1,
    method: "bf.host.info",
    params: {},
  });
  await flushMicrotasks();
  assert.equal(host.getStats().hostRejectedCount, beforeHostRejects + 2);

  // (f) After host remount (generation 3), old generation 2 messages are rejected while gen 3 works
  const nextMount = host.remount({ channelToken: "token_gen_3" });
  await flushMicrotasks();
  assert.equal(nextMount.mountGeneration, 3);
  assert.equal(client.getSessionInfo().mountGeneration, 3);

  host.injectSpoofedMessage({
    type: "bf:theme",
    channelToken: "token_gen_1",
    mountGeneration: 2,
    theme: { mode: "dark", styleClass: "style-lyra", vars: { "--background": "#abcdef" } },
  });
  await flushMicrotasks();
  assert.equal(mockDoc.getCssVar("--background"), baselineBg);
  assert.ok(client.getRejectedCount() >= 5);

  const infoAfterRemount = await client.host.info();
  assert.equal(infoAfterRemount.pluginId, "boomflow.security-test");

  client.destroy();
  host.destroy();
});

test("3. bf.storage.set/get/list/delete/usage roundtrip and quota enforcement", async () => {
  const host = createMockHost({
    pluginId: "boomflow.storage-test",
    pluginVersion: "1.0.0",
    storageQuotaBytes: 128,
  });

  const { client } = host.createClient();
  await client.ready();

  // Empty initially
  assert.deepEqual(await client.storage.list(), []);
  assert.equal(await client.storage.get("prefs"), null);
  const initialUsage = await client.storage.usage();
  assert.equal(initialUsage.usedBytes, 0);
  assert.equal(initialUsage.quotaBytes, 128);
  assert.equal(initialUsage.keyCount, 0);

  // Set & get structured JSON value
  const setRes = await client.storage.set("prefs", {
    filter: "issues",
    ignoreDnp: true,
  });
  assert.equal(setRes.ok, true);
  assert.ok(setRes.usedBytes > 0 && setRes.usedBytes <= 128);

  const loaded = await client.storage.get("prefs");
  assert.deepEqual(loaded, { filter: "issues", ignoreDnp: true });

  await client.storage.set("lastTab", "mismatch");
  assert.deepEqual(await client.storage.list(), ["lastTab", "prefs"]);

  const midUsage = await client.storage.usage();
  assert.equal(midUsage.keyCount, 2);
  assert.equal(midUsage.remainingBytes, 128 - midUsage.usedBytes);

  // Quota exceeded error enforcement
  await assert.rejects(
    async () => {
      await client.storage.set("oversized", "x".repeat(200));
    },
    (err) => {
      assert.ok(err instanceof BoomFlowRpcError);
      assert.equal(err.code, "STORAGE_QUOTA_EXCEEDED");
      return true;
    }
  );

  // Storage remains clean after rejected write
  assert.equal(await client.storage.get("oversized"), null);
  assert.deepEqual(await client.storage.list(), ["lastTab", "prefs"]);

  // Delete frees quota
  const delRes = await client.storage.delete("prefs");
  assert.equal(delRes.deleted, true);
  assert.equal(await client.storage.get("prefs"), null);
  assert.deepEqual(await client.storage.list(), ["lastTab"]);

  const afterDelUsage = await client.storage.usage();
  assert.equal(afterDelUsage.keyCount, 1);
  assert.ok(afterDelUsage.usedBytes < midUsage.usedBytes);

  client.destroy();
  host.destroy();
});

test("4. bf.ir.getBoard(), bf.ir.getSchematic(), bf.command.plan(), and bf.net.fetch() roundtrip", async () => {
  const boardIr = {
    irVersion: 1,
    snapshotId: "snap_brd_42",
    sessionId: "allegro_7",
    designIdentity: "board_main",
    documentEpoch: 3,
    designRevision: 18,
    revisionSource: "observed",
    units: "mm",
    accuracy: 4,
    designMeta: { boardName: "controller_rev2.brd", originDb: [0, 0], spbVersion: "17.4" },
    components: [
      {
        objectKey: "comp/R1",
        refdes: "R1",
        footprint: "R0603",
        xDb: 10,
        yDb: 20,
        rotation: 0,
        layer: "TOP",
      },
      {
        objectKey: "comp/U1",
        refdes: "U1",
        footprint: "QFN32",
        xDb: 30,
        yDb: 40,
        rotation: 90,
        layer: "TOP",
      },
    ],
    nets: [{ objectKey: "net/GND", name: "GND", pinCount: 12 }],
    tracks: [{ objectKey: "track/T1", net: "GND", layer: "TOP", kind: "line", x1Db: 0, y1Db: 0, x2Db: 5, y2Db: 0, widthDb: 0.2 }],
    selection: [],
    supportedFields: ["designMeta", "components", "nets", "tracks", "selection"],
    complete: true,
  };

  const schematicIr = {
    irVersion: 1,
    snapshotId: "snap_sch_19",
    sessionId: "capture_2",
    designIdentity: "dsn_main",
    documentEpoch: 2,
    designRevision: 9,
    revisionSource: "observed",
    projectMeta: { projectName: "controller_rev2.opj", gridMil: 100, spbVersion: "17.4" },
    dsnPath: "controller_rev2.dsn",
    rootSchematic: "SCHEMATIC1",
    pages: [{ objectKey: "page/SCHEMATIC1/P1", schematicName: "SCHEMATIC1", pageName: "P1", pageNumber: 1 }],
    parts: [
      {
        objectKey: "part/R1#occ_1",
        objectId: "obj_1",
        hierPath: "/SCHEMATIC1/P1",
        refdes: "R1",
        footprint: "R0603",
        value: "10k",
        mpn: "RC0603FR-0710KL",
      },
      {
        objectKey: "part/C1#occ_2",
        objectId: "obj_2",
        hierPath: "/SCHEMATIC1/P1",
        refdes: "C1",
        footprint: "C0402",
        value: "100nF",
        mpn: "CL05B104KO5NNNC",
      },
    ],
    selection: [],
    supportedFields: ["projectMeta", "pages", "parts", "selection"],
    complete: true,
  };

  const host = createMockHost({
    pluginId: "boomflow.bom-netlist-diff",
    pluginVersion: "1.0.0",
    boardIr,
    schematicIr,
    planHandler: (commandId, args, ctx) => {
      assert.equal(commandId, "boomflow_bom_netlist_diff_compare");
      assert.equal(args.schematicIr.snapshotId, "snap_sch_19");
      return {
        planId: "plan_mock_99",
        commandId,
        snapshotId: ctx.boardIr.snapshotId,
        operations: [
          { op: "highlightItems.v1", objectKeys: ["comp/U1"], color: "#ef4444", zoom: true },
        ],
        report: {
          boardSnapshotId: ctx.boardIr.snapshotId,
          schematicSnapshotId: args.schematicIr.snapshotId,
          missingInPcb: ["C1"],
          extraInPcb: ["U1"],
        },
      };
    },
  });

  const { client } = host.createClient();
  await client.ready();

  // Projected Board IR fetch
  const brd = await client.ir.getBoard(["designMeta", "components"]);
  assert.equal(brd.snapshotId, "snap_brd_42");
  assert.equal(brd.components.length, 2);
  assert.equal(brd.tracks, undefined);

  // Projected Schematic IR fetch
  const sch = await client.ir.getSchematic(["projectMeta", "parts"]);
  assert.equal(sch.snapshotId, "snap_sch_19");
  assert.equal(sch.parts.length, 2);
  assert.equal(sch.pages, undefined);

  // Managed command plan roundtrip binding both snapshots
  const plan = await client.command.plan("boomflow_bom_netlist_diff_compare", {
    schematicIr: sch,
    ignoreDnp: true,
  });
  assert.equal(plan.planId, "plan_mock_99");
  assert.equal(plan.operations.length, 1);
  assert.equal(plan.operations[0].op, "highlightItems.v1");
  assert.equal(plan.report.boardSnapshotId, "snap_brd_42");
  assert.equal(plan.report.schematicSnapshotId, "snap_sch_19");

  // Default network proxy denial when network permission is not enabled
  await assert.rejects(
    async () => {
      await client.net.fetch("https://api.example.com/parts");
    },
    (err) => {
      assert.ok(err instanceof BoomFlowRpcError);
      assert.equal(err.code, "PERMISSION_DENIED");
      return true;
    }
  );

  client.destroy();
  host.destroy();
});

test("5. Batch 1 & 2 WebUI SDK APIs: invoke, requestApply, cancel, highlight, dialog, fs, eda, pick, clipboard, toast, locale, external", async () => {
  const host = createMockHost({
    pluginId: "acme.capture-toolbox",
    pluginVersion: "1.2.0",
    locale: "zh",
    initialClipboard: "R1,R2,C3",
    initialFiles: {
      "$pluginData/seed.txt": "hello-seed",
    },
    invokeHandler: (commandId, args, ctx) => {
      assert.equal(commandId, "acme_capture_run_tcl");
      assert.equal(args.refdes, "U1");
      assert.equal(ctx.options.operationId, "op_custom_1");
      assert.equal(ctx.schematicIr.dsnPath, "mock_mainboard.dsn");
      return {
        operationId: "op_custom_1",
        requestId: "req_tcl_77",
        status: "committed",
        response: { updated: 2, refdes: "U1" },
        sessionBlocked: false,
      };
    },
    openFileHandler: (opts) => {
      assert.equal(opts.multiple, true);
      return {
        canceled: false,
        files: [{ name: "bom.csv", path: "D:/proj/bom.csv", sizeBytes: 11, encoding: "utf8", content: "RefDes,Qty\n" }],
      };
    },
  });

  const { client, document: mockDoc } = host.createClient();
  const localeEvents = [];
  const edaEvents = [];
  const pickEvents = [];
  const unsubLocale = client.locale.onChange((loc) => localeEvents.push(loc));
  const unsubEda = client.eda.onEvent((ev) => edaEvents.push(ev));
  const unsubPick = client.pick.onEvent((pk) => pickEvents.push(pk));

  const handshake = await client.ready();
  assert.equal(handshake.locale, "zh");
  assert.equal(client.locale.get(), "zh");
  assert.equal(mockDoc.getAttribute("lang"), "zh");
  assert.equal(client.eda.getContext().captureReady, true);

  const hostInfo = await client.host.info();
  for (const cap of [
    "sdk.command.invoke.v1",
    "sdk.command.apply.v1",
    "sdk.view.highlight.v1",
    "sdk.dialog.v1",
    "sdk.fs.v1",
    "sdk.eda.sessions.v1",
    "sdk.clipboard.v1",
    "sdk.pick.v1",
  ]) {
    assert.ok(hostInfo.capabilities.includes(cap), `missing capability ${cap}`);
  }

  // Native Capture Tcl invoke + cancel
  const inv = await client.command.invoke(
    "acme_capture_run_tcl",
    { refdes: "U1" },
    { operationId: "op_custom_1" }
  );
  assert.equal(inv.status, "committed");
  assert.equal(inv.response.updated, 2);

  const cancelRes = await client.command.cancel("op_custom_1");
  assert.equal(cancelRes.cancelled, true);

  // Managed plan + requestApply + read-only view highlight
  const plan = await client.command.plan("acme_plan_cmd", { dryRun: true });
  const applied = await client.command.requestApply(plan.planId);
  assert.equal(applied.approved, true);
  assert.equal(applied.status, "committed");

  const hl = await client.view.highlight(["part/U1"], { host: "capture", zoom: true });
  assert.equal(hl.status, "committed");

  // File open/save dialogs + scoped fs
  const opened = await client.dialog.openFile({ multiple: true });
  assert.equal(opened.canceled, false);
  assert.equal(opened.files[0].name, "bom.csv");

  const saved = await client.dialog.saveFile({ defaultName: "report.csv", content: "a,b\n1,2\n" });
  assert.equal(saved.canceled, false);
  assert.ok(saved.bytesWritten > 0);

  const writeRes = await client.fs.writeText("$pluginData/out.txt", "boomflow-v2");
  assert.equal(writeRes.bytesWritten, 11);
  const readRes = await client.fs.readText("$pluginData/out.txt");
  assert.equal(readRes.content, "boomflow-v2");
  const statRes = await client.fs.stat("$pluginData/out.txt");
  assert.equal(statRes.exists, true);
  const entries = await client.fs.listDir("$pluginData");
  assert.ok(entries.some((e) => e.name === "out.txt"));
  await assert.rejects(
    async () => {
      await client.fs.readText("C:/Windows/win.ini");
    },
    (err) => err instanceof BoomFlowRpcError && err.code === "FS_SCOPE_REQUIRED"
  );

  // EDA sessions + live push events
  const sessions = await client.eda.getSessions("capture");
  assert.equal(sessions.captureReady, true);
  assert.equal(sessions.sessions.length, 1);
  host.emitEdaEvent({
    host: "capture",
    event: "capture.select.part",
    ts: Date.now(),
    payload: { refdes: "U1" },
  });
  await flushMicrotasks();
  assert.equal(edaEvents.length, 1);
  assert.equal(edaEvents[0].payload.refdes, "U1");

  // Canvas pick start/event/cancel
  const pickStart = await client.pick.start("refdes", { prompt: "Pick IC" });
  assert.equal(pickStart.status, "picking");
  host.emitPickEvent({
    pluginId: "acme.capture-toolbox",
    pickId: pickStart.pickId,
    sessionId: pickStart.sessionId,
    mode: "refdes",
    documentEpoch: 1,
    status: "picked",
    event: "pick.result",
    data: { refdes: "U1" },
  });
  await flushMicrotasks();
  assert.equal(pickEvents.length, 1);
  assert.equal(pickEvents[0].data.refdes, "U1");
  const pickCancel = await client.pick.cancel(pickStart.pickId);
  assert.equal(pickCancel.cancelled, true);

  // Clipboard, Toast, Locale push, External HTTPS guard & Reveal
  assert.equal(await client.clipboard.readText(), "R1,R2,C3");
  await client.clipboard.writeText("U1,U2");
  assert.equal(await client.clipboard.readText(), "U1,U2");

  await client.ui.toast("success", "Done", "Updated 2 parts");
  assert.equal(host.getToasts().length, 1);
  assert.equal(host.getToasts()[0].level, "success");

  host.setLocale("en");
  await flushMicrotasks();
  assert.equal(client.locale.get(), "en");
  assert.deepEqual(localeEvents, ["en"]);

  const extOk = await client.host.openExternal("https://flow.boooom.cn/docs/");
  assert.equal(extOk.opened, true);
  await assert.rejects(
    async () => {
      await client.host.openExternal("file:///C:/Windows/win.ini");
    },
    (err) => err instanceof BoomFlowRpcError && err.code === "EXTERNAL_URL_SCHEME_FORBIDDEN"
  );
  const revOk = await client.host.revealInExplorer(saved.path);
  assert.equal(revOk.revealed, true);

  unsubLocale();
  unsubEda();
  unsubPick();
  client.destroy();
  host.destroy();
});

test("10. bf.storage.get() unwraps desktop { key, found, value } envelope including falsy & nested objects", async () => {
  const host = createMockHost({
    pluginId: "boomflow.storage-envelope-test",
    pluginVersion: "1.0.0",
    storageQuotaBytes: 4096,
  });

  const { client } = host.createClient();
  await client.ready();

  // Raw RPC matches BoomFlow Desktop webui.rs shape
  const rawMissing = await client.rpc("bf.storage.get", { key: "missing" });
  assert.deepEqual(rawMissing, { key: "missing", found: false, value: null });
  assert.equal(await client.storage.get("missing"), null);

  // Falsy values round-trip cleanly without collapsing to null
  await client.storage.set("flag", false);
  await client.storage.set("zero", 0);
  await client.storage.set("empty", "");
  assert.equal(await client.storage.get("flag"), false);
  assert.equal(await client.storage.get("zero"), 0);
  assert.equal(await client.storage.get("empty"), "");

  // Stored object containing { key, found, value } survives intact
  const nested = { key: "nested", found: true, value: { path: "a.dsn", links: [1, 2] } };
  await client.storage.set("nested", nested);
  const rawNested = await client.rpc("bf.storage.get", { key: "nested" });
  assert.equal(rawNested.found, true);
  assert.deepEqual(await client.storage.get("nested"), nested);

  client.destroy();
  host.destroy();
});

test("11. bf.hotkey.sync/setPaused/status/clear/onTrigger and spoofed bf:hotkey:event rejection", async () => {
  const rejections = [];
  const host = createMockHost({
    pluginId: "fyqflow.capture-nc-variant-bom",
    pluginVersion: "1.0.1",
  });

  const { client } = host.createClient({
    onSecurityReject: (info) => rejections.push(info.reason),
  });
  await client.ready();

  const info = await client.host.info();
  assert.ok(info.capabilities.includes("sdk.hotkey.v1"));

  const triggers = [];
  const unsub = client.hotkey.onTrigger((ev) => triggers.push(ev));

  const synced = await client.hotkey.sync({
    enabled: true,
    scope: "capture",
    includeBoomflow: true,
    bindings: [
      { action: "mark", shortcut: "Alt+N", label: "Mark NC" },
      { action: "clear", shortcut: "Alt+P", label: "Clear NC" },
      { action: "toggle", shortcut: "Alt+Q", label: "Toggle NC" },
    ],
  });
  assert.equal(synced.active, true);
  assert.equal(synced.scope, "capture");
  assert.equal(synced.boundCount, 3);
  assert.equal(synced.paused, false);

  // Legitimate host event reaches listener
  host.emitHotkeyEvent({ action: "mark", shortcut: "Alt+N", source: "capture" });
  await flushMicrotasks();
  assert.equal(triggers.length, 1);
  assert.equal(triggers[0].action, "mark");
  assert.equal(triggers[0].shortcut, "Alt+N");
  assert.equal(triggers[0].source, "capture");

  // Spoofed bf:hotkey:event with wrong channelToken must be rejected
  host.injectSpoofedMessage({
    type: "bf:hotkey:event",
    channelToken: "wrong_token",
    mountGeneration: host.mountGeneration,
    hotkey: { action: "clear", shortcut: "Alt+P", source: "capture", ts: Date.now() },
  });
  await flushMicrotasks();
  assert.equal(triggers.length, 1);
  assert.ok(rejections.includes("MISMATCHED_CHANNEL_TOKEN"));

  // Pause & status
  const paused = await client.hotkey.setPaused(true);
  assert.equal(paused.paused, true);
  assert.equal(paused.active, false);
  const queried = await client.hotkey.status();
  assert.equal(queried.paused, true);
  assert.equal(queried.boundCount, 3);

  // Invalid unscoped global scope rejected
  await assert.rejects(
    async () => {
      await client.hotkey.sync({
        enabled: true,
        scope: "global",
        bindings: [{ action: "mark", shortcut: "Alt+N" }],
      });
    },
    (err) => err instanceof BoomFlowRpcError && err.code === "HOTKEY_INVALID_SCOPE"
  );

  // Clear releases all bindings
  const cleared = await client.hotkey.clear();
  assert.equal(cleared.active, false);
  assert.equal(cleared.boundCount, 0);

  unsub();
  client.destroy();
  host.destroy();
});
