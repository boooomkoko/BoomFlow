// @boomflow/sdk/mock-host — Zero-dependency offline BoomFlow Desktop WebUI Host simulator.
// Simulates BoomFlow's strict postMessage handshake (channelToken + mountGeneration),
// isolated & quota-enforced bf.storage, Board/Schematic IR snapshots, theme sync, and command planning.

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
      // Called by plugin -> delivered to hostWindow listeners with source = pluginWindow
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
      // Called by host -> delivered to pluginWindow listeners with source = hostWindow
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
    typeof options.hostVersion === "string" ? options.hostVersion : "0.3.28-mock";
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
  let boardIr = options.boardIr ? cloneJson(options.boardIr) : cloneJson(DEFAULT_BOARD_IR);
  let schematicIr = options.schematicIr
    ? cloneJson(options.schematicIr)
    : cloneJson(DEFAULT_SCHEMATIC_IR);

  const planHandler = typeof options.planHandler === "function" ? options.planHandler : null;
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

  const logs = [];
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
          platform: "mock-host",
          capabilities: [
            "ui.webui.iframe.v1",
            "ir.board.v1",
            "ir.schematic.v1",
            "sandbox.quickjs.v1",
          ],
        };

      case "bf.storage.get": {
        const key = String(p.key ?? "");
        if (!key) {
          throw { code: "INVALID_KEY", message: "Storage key must be non-empty" };
        }
        const entry = storageMap.get(key);
        return entry ? JSON.parse(entry.serialized) : null;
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
