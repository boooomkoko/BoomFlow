// @boomflow/sdk/mock-host — Zero-dependency offline BoomFlow Desktop WebUI Host simulator.
// Simulates BoomFlow's strict postMessage handshake (channelToken + mountGeneration),
// isolated & quota-enforced bf.storage, scoped bf.fs, dialogs, clipboard, EDA sessions/events,
// canvas picking, Board/Schematic IR snapshots, theme/locale sync, and command planning/invocation.

import { createBoomFlowClient } from "./index.js";

const DEFAULT_STORAGE_QUOTA_BYTES = 1024 * 1024; // 1 MiB

const DEFAULT_THEME = {
  mode: "light",
  styleClass: "style-nova",
  vars: {
    "--background": "#ffffff",
    "--foreground": "#09090b",
    "--card": "#ffffff",
    "--card-foreground": "#09090b",
    "--popover": "#ffffff",
    "--popover-foreground": "#09090b",
    "--primary": "#18181b",
    "--primary-foreground": "#fafafa",
    "--secondary": "#f4f4f5",
    "--secondary-foreground": "#18181b",
    "--muted": "#f4f4f5",
    "--muted-foreground": "#71717a",
    "--accent": "#f4f4f5",
    "--accent-foreground": "#18181b",
    "--destructive": "#ef4444",
    "--border": "#e4e4e7",
    "--input": "#e4e4e7",
    "--ring": "#18181b",
    "--radius": "0.5rem",
  },
};

const DEFAULT_BOARD_IR = {
  irVersion: 1,
  snapshotId: "snap_brd_mock_1",
  sessionId: "allegro_mock_1",
  designIdentity: "mock_board_1",
  documentEpoch: 1,
  designRevision: 1,
  revisionSource: "observed",
  units: "mm",
  accuracy: 4,
  designMeta: {
    boardName: "mock_mainboard.brd",
    boardPath: null,
    originDb: [0, 0],
    outlineBboxDb: [0, 0, 100, 80],
    spbVersion: "17.4",
  },
  stackup: [],
  nets: [],
  components: [],
  vias: [],
  tracks: [],
  diffPairs: [],
  selection: [],
  supportedFields: ["designMeta", "components", "nets", "selection"],
  complete: true,
};

const DEFAULT_SCHEMATIC_IR = {
  irVersion: 1,
  snapshotId: "snap_sch_mock_1",
  sessionId: "capture_mock_1",
  designIdentity: "mock_dsn_1",
  documentEpoch: 1,
  designRevision: 1,
  revisionSource: "observed",
  projectMeta: {
    projectName: "mock_mainboard.opj",
    projectPath: null,
    gridMil: 100,
    spbVersion: "17.4",
  },
  dsnPath: "mock_mainboard.dsn",
  rootSchematic: "SCHEMATIC1",
  pages: [],
  parts: [],
  selection: [],
  supportedFields: ["projectMeta", "pages", "parts", "selection"],
  complete: true,
};

const utf8Encoder = new TextEncoder();

function measureUtf8Bytes(value) {
  return utf8Encoder.encode(String(value)).byteLength;
}

function cloneJson(value) {
  if (value === undefined) return null;
  return JSON.parse(JSON.stringify(value));
}

function generateToken() {
  if (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function") {
    return crypto.randomUUID().replace(/-/g, "");
  }
  return `tok_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 12)}`;
}

function projectIr(ir, projections, metadataKeys) {
  const full = cloneJson(ir);
  if (!Array.isArray(projections) || projections.length === 0) {
    return full;
  }
  const allow = new Set([...metadataKeys, ...projections]);
  const out = {};
  for (const [k, v] of Object.entries(full)) {
    if (allow.has(k)) {
      out[k] = v;
    }
  }
  out.supportedFields = projections.filter((p) => Object.prototype.hasOwnProperty.call(full, p));
  return out;
}

function normalizeMockScopedPath(scopeOpt, rawPath) {
  const pathStr = String(rawPath ?? "").trim();
  if (typeof scopeOpt === "string" && scopeOpt.trim()) {
    const s = scopeOpt.trim();
    const rel = pathStr.startsWith(`${s}/`) ? pathStr.slice(s.length + 1) : pathStr;
    return rel ? `${s}/${rel}` : s;
  }
  for (const token of ["$designDir", "$pluginData", "$tempDir"]) {
    if (pathStr === token || pathStr.startsWith(`${token}/`)) {
      return pathStr;
    }
  }
  throw {
    code: "FS_SCOPE_REQUIRED",
    message: "Filesystem path must start with $designDir, $pluginData, or $tempDir",
    detail: pathStr,
  };
}

function createVirtualWindowPair() {
  const hostListeners = new Set();
  const pluginListeners = new Set();

  const dispatchAsync = (listeners, event) => {
    queueMicrotask(() => {
      for (const fn of Array.from(listeners)) {
        try {
          fn(event);
        } catch {
          // Keep message bus resilient like browser Window dispatch
        }
      }
    });
  };

  const hostWindow = {
    addEventListener(type, fn) {
      if (type === "message" && typeof fn === "function") {
        hostListeners.add(fn);
      }
    },
    removeEventListener(type, fn) {
      if (type === "message") {
        hostListeners.delete(fn);
      }
    },
    postMessage(data) {
      dispatchAsync(hostListeners, { data: cloneJson(data), source: pluginWindow, origin: "null" });
    },
  };

  const pluginWindow = {
    parent: hostWindow,
    addEventListener(type, fn) {
      if (type === "message" && typeof fn === "function") {
        pluginListeners.add(fn);
      }
    },
    removeEventListener(type, fn) {
      if (type === "message") {
        pluginListeners.delete(fn);
      }
    },
    postMessage(data) {
      dispatchAsync(pluginListeners, { data: cloneJson(data), source: hostWindow, origin: "null" });
    },
  };

  return { hostWindow, pluginWindow, hostListeners, pluginListeners, dispatchAsync };
}

export function createMockDocument() {
  const classes = new Set();
  const attrs = new Map();
  const styleVars = new Map();

  return {
    documentElement: {
      classList: {
        add(...tokens) {
          for (const t of tokens) {
            if (t) classes.add(t);
          }
        },
        remove(...tokens) {
          for (const t of tokens) {
            classes.delete(t);
          }
        },
        contains(token) {
          return classes.has(token);
        },
        [Symbol.iterator]() {
          return classes.values();
        },
      },
      style: {
        setProperty(name, value) {
          styleVars.set(name, String(value));
        },
        getPropertyValue(name) {
          return styleVars.get(name) || "";
        },
      },
      setAttribute(name, value) {
        attrs.set(name, String(value));
      },
      getAttribute(name) {
        return attrs.has(name) ? attrs.get(name) : null;
      },
    },
    getClasses: () => Array.from(classes),
    getCssVar: (name) => styleVars.get(name) || "",
    getAllCssVars: () => Object.fromEntries(styleVars.entries()),
    getAttribute: (name) => (attrs.has(name) ? attrs.get(name) : null),
  };
}

export function createMockHost(options = {}) {
  const pluginId = typeof options.pluginId === "string" ? options.pluginId : "mock.plugin";
  const pluginVersion =
    typeof options.pluginVersion === "string" ? options.pluginVersion : "1.0.0";
  const surfaceId = typeof options.surfaceId === "string" ? options.surfaceId : "main";
  const hostVersion =
    typeof options.hostVersion === "string" ? options.hostVersion : "0.4.5-mock";
  const storageQuotaBytes =
    typeof options.storageQuotaBytes === "number" && options.storageQuotaBytes > 0
      ? Math.floor(options.storageQuotaBytes)
      : DEFAULT_STORAGE_QUOTA_BYTES;

  let channelToken =
    typeof options.channelToken === "string" && options.channelToken.trim()
      ? options.channelToken.trim()
      : generateToken();
  let mountGeneration =
    typeof options.mountGeneration === "number" && Number.isInteger(options.mountGeneration)
      ? options.mountGeneration
      : 1;

  let currentTheme = options.theme
    ? cloneJson(options.theme)
    : cloneJson(DEFAULT_THEME);
  let currentLocale = typeof options.locale === "string" && options.locale.trim()
    ? options.locale.trim()
    : "zh";
  let currentEdaContext = options.edaContext
    ? cloneJson(options.edaContext)
    : {
        allegroReady: true,
        captureReady: true,
        allegroDesign: "mock_mainboard.brd",
        captureDesign: "mock_mainboard.dsn",
      };
  const edaSessions = Array.isArray(options.edaSessions)
    ? cloneJson(options.edaSessions)
    : [
        {
          host: "allegro",
          bridge: "boomflow-allegro-bridge",
          instanceId: "allegro_mock_1",
          pipeName: "\\\\.\\pipe\\boomflow-mock-allegro-1",
          pid: 1001,
          designName: "mock_mainboard.brd",
          protocolVersion: 2,
          capabilities: ["named-pipe-v2", "dropbox-v1"],
        },
        {
          host: "capture",
          bridge: "boomflow-capture-bridge",
          instanceId: "capture_mock_1",
          pipeName: "\\\\.\\pipe\\boomflow-mock-capture-1",
          pid: 1002,
          designName: "mock_mainboard.dsn",
          protocolVersion: 2,
          capabilities: ["named-pipe-v2", "dropbox-v1"],
        },
      ];

  let boardIr = options.boardIr ? cloneJson(options.boardIr) : cloneJson(DEFAULT_BOARD_IR);
  let schematicIr = options.schematicIr
    ? cloneJson(options.schematicIr)
    : cloneJson(DEFAULT_SCHEMATIC_IR);

  const planHandler = typeof options.planHandler === "function" ? options.planHandler : null;
  const applyHandler = typeof options.applyHandler === "function" ? options.applyHandler : null;
  const invokeHandler = typeof options.invokeHandler === "function" ? options.invokeHandler : null;
  const openFileHandler =
    typeof options.openFileHandler === "function" ? options.openFileHandler : null;
  const saveFileHandler =
    typeof options.saveFileHandler === "function" ? options.saveFileHandler : null;
  const fetchHandler = typeof options.fetchHandler === "function" ? options.fetchHandler : null;

  const storageMap = new Map();
  let storageUsedBytes = 0;

  function computeEntryBytes(key, serializedValue) {
    return measureUtf8Bytes(key) + measureUtf8Bytes(serializedValue);
  }

  if (options.initialStorage && typeof options.initialStorage === "object") {
    for (const [k, v] of Object.entries(options.initialStorage)) {
      const serialized = JSON.stringify(v === undefined ? null : v);
      const entryBytes = computeEntryBytes(k, serialized);
      if (storageUsedBytes + entryBytes <= storageQuotaBytes) {
        storageMap.set(k, { serialized, bytes: entryBytes });
        storageUsedBytes += entryBytes;
      }
    }
  }

  const virtualFiles = new Map();
  if (options.initialFiles && typeof options.initialFiles === "object") {
    for (const [k, v] of Object.entries(options.initialFiles)) {
      virtualFiles.set(String(k), String(v ?? ""));
    }
  }

  let clipboardText = typeof options.initialClipboard === "string" ? options.initialClipboard : "";
  let hotkeyState = {
    enabled: false,
    paused: false,
    scope: "cadence",
    includeBoomflow: true,
    bindings: [],
  };
  const logs = [];
  const toasts = [];
  const stats = {
    readyReceived: 0,
    rpcHandled: 0,
    hostRejectedCount: 0,
  };

  let destroyed = false;
  const { hostWindow, pluginWindow, pluginListeners, dispatchAsync } = createVirtualWindowPair();

  function sendInit(overrides = {}) {
    if (destroyed) return;
    pluginWindow.postMessage({
      type: "bf:init",
      channelToken: overrides.channelToken ?? channelToken,
      mountGeneration: overrides.mountGeneration ?? mountGeneration,
      pluginId,
      pluginVersion,
      surfaceId,
      theme: overrides.theme ?? cloneJson(currentTheme),
      locale: overrides.locale ?? currentLocale,
      edaContext: overrides.edaContext ?? cloneJson(currentEdaContext),
    });
  }

  function sendTheme(nextTheme) {
    if (destroyed) return;
    currentTheme = cloneJson(nextTheme);
    pluginWindow.postMessage({
      type: "bf:theme",
      channelToken,
      mountGeneration,
      theme: cloneJson(currentTheme),
    });
  }

  function setLocale(nextLocale) {
    if (destroyed) return;
    currentLocale = String(nextLocale || "zh");
    pluginWindow.postMessage({
      type: "bf:locale",
      channelToken,
      mountGeneration,
      locale: currentLocale,
    });
  }

  function emitEdaEvent(evt) {
    if (destroyed) return;
    const cloned = cloneJson(evt);
    if (cloned && cloned.event === "eda.context.changed" && cloned.payload) {
      currentEdaContext = cloneJson(cloned.payload);
    }
    pluginWindow.postMessage({
      type: "bf:eda:event",
      channelToken,
      mountGeneration,
      event: cloned,
    });
  }

  function emitPickEvent(pick) {
    if (destroyed) return;
    pluginWindow.postMessage({
      type: "bf:pick:event",
      channelToken,
      mountGeneration,
      pick: cloneJson(pick),
    });
  }

  function emitHotkeyEvent(hotkey) {
    if (destroyed) return;
    pluginWindow.postMessage({
      type: "bf:hotkey:event",
      channelToken,
      mountGeneration,
      hotkey: cloneJson({
        ts: Date.now(),
        source: "capture",
        ...hotkey,
      }),
    });
  }

  function getHotkeyStatusSnapshot() {
    return {
      active: hotkeyState.enabled && !hotkeyState.paused && hotkeyState.bindings.length > 0,
      supported: true,
      paused: hotkeyState.paused,
      scope: hotkeyState.scope,
      includeBoomflow: hotkeyState.includeBoomflow,
      boundCount: hotkeyState.bindings.length,
      bindings: cloneJson(hotkeyState.bindings),
      conflicts: [],
      warning: null,
    };
  }

  function remount(nextOptions = {}) {
    mountGeneration += 1;
    channelToken =
      typeof nextOptions.channelToken === "string" && nextOptions.channelToken.trim()
        ? nextOptions.channelToken.trim()
        : generateToken();
    if (nextOptions.theme) {
      currentTheme = cloneJson(nextOptions.theme);
    }
    sendInit();
    return { channelToken, mountGeneration };
  }

  async function dispatchRpc(method, params) {
    const p = params && typeof params === "object" ? params : {};

    switch (method) {
      case "bf.host.info":
        return {
          pluginId,
          pluginVersion,
          surfaceId,
          hostVersion,
          locale: currentLocale,
          platform: "mock-host",
          capabilities: [
            "ui.webui.iframe.v1",
            "webui.sandbox.v1",
            "sdk.storage.v1",
            "sdk.net_proxy.v1",
            "sdk.command.invoke.v1",
            "sdk.command.apply.v1",
            "sdk.command.cancel.v1",
            "sdk.view.highlight.v1",
            "sdk.dialog.v1",
            "sdk.fs.v1",
            "sdk.eda.sessions.v1",
            "sdk.eda.events.v1",
            "sdk.clipboard.v1",
            "sdk.ui.toast.v1",
            "sdk.locale.v1",
            "sdk.host.open_external.v1",
            "sdk.pick.v1",
            "sdk.hotkey.v1",
            "ir.board.v1",
            "ir.schematic.v1",
            "sandbox.quickjs.v1",
            "allegro.native.skill",
            "capture.native.tcl",
          ],
        };

      case "bf.host.openExternal": {
        const url = String(p.url ?? "").trim();
        if (!url.startsWith("https://")) {
          throw {
            code: "EXTERNAL_URL_SCHEME_FORBIDDEN",
            message: "Only https:// URLs may be opened via bf.host.openExternal",
            detail: url,
          };
        }
        return { opened: true, url };
      }

      case "bf.host.revealInExplorer":
        return { revealed: true, path: String(p.path ?? "") };

      case "bf.ui.toast": {
        const entry = {
          level: String(p.level || "info"),
          message: String(p.message || ""),
          description: typeof p.description === "string" ? p.description : undefined,
          timestampMs: Date.now(),
        };
        toasts.push(entry);
        return { shown: true };
      }

      case "bf.clipboard.readText":
        return { text: clipboardText };

      case "bf.clipboard.writeText": {
        clipboardText = String(p.text ?? "");
        return { ok: true, bytesWritten: measureUtf8Bytes(clipboardText) };
      }

      case "bf.storage.get": {
        const key = String(p.key ?? "");
        if (!key) {
          throw { code: "INVALID_KEY", message: "Storage key must be non-empty" };
        }
        const entry = storageMap.get(key);
        return {
          key,
          found: Boolean(entry),
          value: entry ? JSON.parse(entry.serialized) : null,
        };
      }

      case "bf.storage.set": {
        const key = String(p.key ?? "");
        if (!key || key.length > 256) {
          throw {
            code: "INVALID_KEY",
            message: "Storage key must be 1..256 characters",
          };
        }
        const serialized = JSON.stringify(p.value === undefined ? null : p.value);
        const nextBytes = computeEntryBytes(key, serialized);
        const prevEntry = storageMap.get(key);
        const prevBytes = prevEntry ? prevEntry.bytes : 0;
        const projected = storageUsedBytes - prevBytes + nextBytes;

        if (projected > storageQuotaBytes) {
          throw {
            code: "STORAGE_QUOTA_EXCEEDED",
            message: `Storage quota exceeded (${projected} > ${storageQuotaBytes} bytes)`,
            detail: `key=${key}`,
          };
        }

        storageMap.set(key, { serialized, bytes: nextBytes });
        storageUsedBytes = projected;
        return {
          ok: true,
          key,
          usedBytes: storageUsedBytes,
          quotaBytes: storageQuotaBytes,
        };
      }

      case "bf.storage.delete": {
        const key = String(p.key ?? "");
        const prevEntry = storageMap.get(key);
        if (prevEntry) {
          storageMap.delete(key);
          storageUsedBytes -= prevEntry.bytes;
        }
        return {
          deleted: Boolean(prevEntry),
          usedBytes: storageUsedBytes,
          quotaBytes: storageQuotaBytes,
        };
      }

      case "bf.storage.list":
        return Array.from(storageMap.keys()).sort();

      case "bf.storage.usage":
        return {
          usedBytes: storageUsedBytes,
          quotaBytes: storageQuotaBytes,
          keyCount: storageMap.size,
          remainingBytes: Math.max(0, storageQuotaBytes - storageUsedBytes),
        };

      case "bf.dialog.openFile": {
        if (openFileHandler) {
          return await openFileHandler(cloneJson(p));
        }
        return { canceled: true, files: [] };
      }

      case "bf.dialog.saveFile": {
        if (saveFileHandler) {
          return await saveFileHandler(cloneJson(p));
        }
        const content = String(p.content ?? "");
        const defaultName = String(p.defaultName || "export.txt");
        return {
          canceled: false,
          path: `mock:/${defaultName}`,
          bytesWritten: measureUtf8Bytes(content),
        };
      }

      case "bf.fs.readText": {
        const scopedPath = normalizeMockScopedPath(p.scope, p.path);
        if (!virtualFiles.has(scopedPath)) {
          throw {
            code: "FS_FILE_NOT_FOUND",
            message: `Mock file not found: ${scopedPath}`,
            detail: scopedPath,
          };
        }
        const content = virtualFiles.get(scopedPath);
        return {
          scopedPath,
          content,
          encoding: String(p.encoding || "utf8"),
          sizeBytes: measureUtf8Bytes(content),
        };
      }

      case "bf.fs.writeText": {
        const scopedPath = normalizeMockScopedPath(p.scope, p.path);
        const content = String(p.content ?? "");
        virtualFiles.set(scopedPath, content);
        return {
          scopedPath,
          resolvedPath: scopedPath,
          bytesWritten: measureUtf8Bytes(content),
        };
      }

      case "bf.fs.listDir": {
        const prefix = normalizeMockScopedPath(p.scope, p.path || p.scope || "$pluginData");
        const normPrefix = prefix.endsWith("/") ? prefix : `${prefix}/`;
        const entries = [];
        for (const [k, v] of virtualFiles.entries()) {
          if (k.startsWith(normPrefix)) {
            const rest = k.slice(normPrefix.length);
            if (rest && !rest.includes("/")) {
              entries.push({
                name: rest,
                path: k,
                isDir: false,
                sizeBytes: measureUtf8Bytes(v),
              });
            }
          }
        }
        entries.sort((a, b) => a.name.localeCompare(b.name));
        return { entries };
      }

      case "bf.fs.stat": {
        const scopedPath = normalizeMockScopedPath(p.scope, p.path);
        const exists = virtualFiles.has(scopedPath);
        return {
          exists,
          isFile: exists,
          isDir: false,
          sizeBytes: exists ? measureUtf8Bytes(virtualFiles.get(scopedPath)) : 0,
          scopedPath,
        };
      }

      case "bf.eda.getSessions": {
        const hostFilter = typeof p.host === "string" ? p.host.trim().toLowerCase() : "";
        const filtered = hostFilter
          ? edaSessions.filter((s) => s.host === hostFilter)
          : edaSessions;
        return {
          allegroReady: edaSessions.some((s) => s.host === "allegro"),
          captureReady: edaSessions.some((s) => s.host === "capture"),
          sessions: cloneJson(filtered),
        };
      }

      case "bf.view.highlight": {
        const keys = Array.isArray(p.objectKeys) ? p.objectKeys : [];
        return {
          operationId: `mock_hl_${Date.now()}`,
          status: "committed",
          appliedCount: 1,
          failedCount: 0,
          objectKeys: keys,
          zoom: p.zoom !== false,
        };
      }

      case "bf.pick.start":
        return {
          pickId: `mock_pick_${Date.now()}`,
          status: "picking",
          sessionId: "allegro_mock_1",
          documentEpoch: 1,
          mode: String(p.mode || "symbol"),
        };

      case "bf.pick.cancel":
        return { cancelled: true, pickId: String(p.pickId ?? "") };

      case "bf.hotkey.sync": {
        const scopeRaw = typeof p.scope === "string" && p.scope.trim() ? p.scope.trim().toLowerCase() : "cadence";
        if (!["capture", "allegro", "cadence", "boomflow"].includes(scopeRaw)) {
          throw {
            code: "HOTKEY_INVALID_SCOPE",
            message: "Invalid plugin hotkey scope",
            detail: scopeRaw,
          };
        }
        const rawBindings = Array.isArray(p.bindings) ? p.bindings : [];
        const normalized = [];
        for (const item of rawBindings) {
          if (!item || typeof item !== "object") continue;
          const action = String(item.action ?? "").trim();
          const shortcut = String(item.shortcut ?? "").trim();
          if (!shortcut) continue;
          if (!action) {
            throw { code: "HOTKEY_INVALID_ACTION", message: "Hotkey action is required" };
          }
          const entry = { action, shortcut };
          if (typeof item.label === "string" && item.label.trim()) {
            entry.label = item.label.trim();
          }
          normalized.push(entry);
        }
        hotkeyState = {
          enabled: p.enabled === true,
          paused: false,
          scope: scopeRaw,
          includeBoomflow: scopeRaw === "boomflow" ? true : p.includeBoomflow !== false,
          bindings: normalized,
        };
        return getHotkeyStatusSnapshot();
      }

      case "bf.hotkey.clear":
        hotkeyState = {
          enabled: false,
          paused: false,
          scope: "cadence",
          includeBoomflow: true,
          bindings: [],
        };
        return getHotkeyStatusSnapshot();

      case "bf.hotkey.setPaused":
        hotkeyState = { ...hotkeyState, paused: Boolean(p.paused) };
        return getHotkeyStatusSnapshot();

      case "bf.hotkey.status":
        return getHotkeyStatusSnapshot();

      case "bf.ir.getBoard":
        return projectIr(boardIr, p.projections, [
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
          "supportedFields",
          "complete",
        ]);

      case "bf.ir.getSchematic":
        return projectIr(schematicIr, p.projections, [
          "irVersion",
          "snapshotId",
          "sessionId",
          "designIdentity",
          "documentEpoch",
          "designRevision",
          "revisionSource",
          "projectMeta",
          "dsnPath",
          "rootSchematic",
          "supportedFields",
          "complete",
        ]);

      case "bf.command.plan": {
        const commandId = String(p.commandId ?? "");
        if (!commandId) {
          throw { code: "INVALID_COMMAND", message: "commandId is required" };
        }
        const args = p.args && typeof p.args === "object" ? cloneJson(p.args) : {};
        if (planHandler) {
          return await planHandler(commandId, args, {
            pluginId,
            pluginVersion,
            boardIr: cloneJson(boardIr),
            schematicIr: cloneJson(schematicIr),
          });
        }
        return {
          planId: `mock_plan_${Date.now()}`,
          commandId,
          snapshotId: boardIr.snapshotId,
          hasWrites: false,
          operations: [],
          report: {
            mock: true,
            commandId,
            args,
          },
          logs: [],
          warnings: [],
        };
      }

      case "bf.command.requestApply": {
        const planId = String(p.planId ?? "");
        if (!planId) {
          throw { code: "WEBUI_RPC_INVALID_PARAMS", message: "planId is required" };
        }
        if (applyHandler) {
          return await applyHandler(planId, {
            operationId: typeof p.operationId === "string" ? p.operationId : undefined,
          });
        }
        return {
          approved: true,
          status: "committed",
          result: {
            operationId: typeof p.operationId === "string" ? p.operationId : `mock_apply_${Date.now()}`,
            planId,
            status: "committed",
            appliedCount: 1,
            failedCount: 0,
          },
        };
      }

      case "bf.command.invoke": {
        const commandId = String(p.commandId ?? "");
        if (!commandId) {
          throw { code: "INVALID_COMMAND", message: "commandId is required" };
        }
        const args = p.args && typeof p.args === "object" ? cloneJson(p.args) : {};
        const invokeOpts = {};
        if (typeof p.operationId === "string" && p.operationId.trim()) {
          invokeOpts.operationId = p.operationId.trim();
        }
        if (typeof p.expectedDesign === "string" && p.expectedDesign.trim()) {
          invokeOpts.expectedDesign = p.expectedDesign.trim();
        }
        if (typeof p.documentEpoch === "number") {
          invokeOpts.documentEpoch = p.documentEpoch;
        }
        if (typeof p.targetPipeName === "string" && p.targetPipeName.trim()) {
          invokeOpts.targetPipeName = p.targetPipeName.trim();
        }
        if (invokeHandler) {
          return await invokeHandler(commandId, args, {
            pluginId,
            pluginVersion,
            boardIr: cloneJson(boardIr),
            schematicIr: cloneJson(schematicIr),
            options: invokeOpts,
          });
        }
        return {
          operationId: invokeOpts.operationId || `mock_op_${Date.now()}`,
          requestId: `mock_req_${Date.now()}`,
          status: "committed",
          response: {
            mock: true,
            commandId,
            args,
          },
          sessionBlocked: false,
        };
      }

      case "bf.command.cancel":
        return {
          cancelled: true,
          cancelledCount: 1,
          requestIds: [typeof p.operationId === "string" ? p.operationId : "mock_req_1"],
        };

      case "bf.net.fetch": {
        const url = String(p.url ?? "");
        if (!fetchHandler) {
          throw {
            code: "PERMISSION_DENIED",
            message: "Network permission is not granted in Mock Host",
            detail: url,
          };
        }
        return await fetchHandler(url, p);
      }

      case "bf.log": {
        const entry = {
          level: String(p.level || "info"),
          message: String(p.message || ""),
          details: p.details !== undefined ? cloneJson(p.details) : undefined,
          timestampMs: Date.now(),
        };
        logs.push(entry);
        return { ok: true, count: logs.length };
      }

      default:
        throw {
          code: "UNKNOWN_RPC_METHOD",
          message: `Unsupported WebUI RPC method '${method}'`,
        };
    }
  }

  function handleHostMessage(event) {
    if (destroyed) return;
    if (event.source !== pluginWindow) {
      stats.hostRejectedCount += 1;
      return;
    }

    const data = event.data;
    if (!data || typeof data !== "object") return;

    if (data.type === "bf:request-init") {
      sendInit();
      return;
    }

    if (data.channelToken !== channelToken || data.mountGeneration !== mountGeneration) {
      stats.hostRejectedCount += 1;
      return;
    }

    if (data.type === "bf:ready") {
      stats.readyReceived += 1;
      sendTheme(currentTheme);
      return;
    }

    if (data.type === "bf:rpc") {
      const reqId = typeof data.reqId === "string" ? data.reqId : "";
      const method = typeof data.method === "string" ? data.method : "";
      if (!reqId || !method) {
        stats.hostRejectedCount += 1;
        return;
      }

      stats.rpcHandled += 1;
      const boundToken = channelToken;
      const boundGen = mountGeneration;

      Promise.resolve()
        .then(() => dispatchRpc(method, data.params))
        .then((result) => {
          if (destroyed || boundToken !== channelToken || boundGen !== mountGeneration) return;
          pluginWindow.postMessage({
            type: "bf:rpc:resp",
            reqId,
            channelToken: boundToken,
            mountGeneration: boundGen,
            ok: true,
            result: cloneJson(result),
          });
        })
        .catch((err) => {
          if (destroyed || boundToken !== channelToken || boundGen !== mountGeneration) return;
          const code =
            err && typeof err === "object" && typeof err.code === "string"
              ? err.code
              : "MOCK_HOST_RPC_ERROR";
          const message =
            err && typeof err === "object" && typeof err.message === "string"
              ? err.message
              : String(err);
          const detail =
            err && typeof err === "object" && typeof err.detail === "string"
              ? err.detail
              : undefined;
          pluginWindow.postMessage({
            type: "bf:rpc:resp",
            reqId,
            channelToken: boundToken,
            mountGeneration: boundGen,
            ok: false,
            error: { code, message, detail },
          });
        });
    }
  }

  hostWindow.addEventListener("message", handleHostMessage);

  function injectSpoofedMessage(payload, injectOptions = {}) {
    const source =
      injectOptions.source !== undefined ? injectOptions.source : hostWindow;
    dispatchAsync(pluginListeners, {
      data: cloneJson(payload),
      source,
      origin: injectOptions.origin ?? "null",
    });
  }

  function sendRawFromPlugin(payload) {
    hostWindow.postMessage(payload);
  }

  function createClient(clientOptions = {}) {
    const doc = clientOptions.document ?? createMockDocument();
    const client = createBoomFlowClient({
      ...clientOptions,
      selfWindow: pluginWindow,
      targetWindow: hostWindow,
      document: doc,
    });
    return { client, document: doc };
  }

  function destroy() {
    destroyed = true;
    hostWindow.removeEventListener("message", handleHostMessage);
  }

  return {
    hostWindow,
    pluginWindow,
    get channelToken() {
      return channelToken;
    },
    get mountGeneration() {
      return mountGeneration;
    },
    createClient,
    sendInit,
    setTheme: sendTheme,
    setLocale,
    emitEdaEvent,
    emitPickEvent,
    emitHotkeyEvent,
    setBoardIr(nextBoardIr) {
      boardIr = cloneJson(nextBoardIr);
    },
    setSchematicIr(nextSchematicIr) {
      schematicIr = cloneJson(nextSchematicIr);
    },
    remount,
    injectSpoofedMessage,
    sendRawFromPlugin,
    getLogs: () => cloneJson(logs),
    getToasts: () => cloneJson(toasts),
    getStorageSnapshot: () => {
      const out = {};
      for (const [k, v] of storageMap.entries()) {
        out[k] = JSON.parse(v.serialized);
      }
      return out;
    },
    getStorageUsage: () => ({
      usedBytes: storageUsedBytes,
      quotaBytes: storageQuotaBytes,
      keyCount: storageMap.size,
      remainingBytes: Math.max(0, storageQuotaBytes - storageUsedBytes),
    }),
    getStats: () => ({ ...stats }),
    destroy,
  };
}

export default createMockHost;
