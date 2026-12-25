import { create } from "zustand";
import { toast } from "sonner";
import {
  boomflowApi,
  isNativeBridgeAvailable
} from "@/features/boomflow/api/boomflow-api";
import type {
  AppFormState,
  AutoDetectAllegroResult,
  BridgeStatus,
  CaptureBridgeStatus,
  CloseAction,
  InstallResult,
  LcscCadenceEnv,
  LogEntry,
  LogType,
  ResolvedError
} from "@/features/boomflow/types";
import {
  resolveError
} from "@/features/boomflow/utils";
import i18n from "@/i18n";

// ── 默认值 ──

const MAX_LOG_ENTRIES = 500;

// ── Store 类型 ──

interface AppState {
  // 桥接可用性
  bridgeAvailable: boolean;

  // 设置
  form: AppFormState;
  setForm: (updater: AppFormState | ((prev: AppFormState) => AppFormState)) => void;

  // 忙碌状态（工具执行锁；后台桥接安装使用独立 bridgeSetupBusy，避免锁死首页与窗口控制）
  busy: boolean;
  setBusy: (busy: boolean) => void;
  bridgeSetupBusy: boolean;

  // 窗口状态
  alwaysOnTop: boolean;
  closeConfirmOpen: boolean;

  // 日志
  logs: LogEntry[];
  appendLog: (message: string, type?: LogType) => void;
  clearLogs: () => void;

  // 桥接状态
  bridgeStatus: BridgeStatus | null;
  captureBridgeStatus: CaptureBridgeStatus | null;

  // Cadence 多版本环境状态
  cadenceEnv: LcscCadenceEnv | null;
  cadenceEnvLoading: boolean;

  // ── Actions ──
  loadSettings: () => Promise<AppFormState>;
  saveSettings: () => Promise<void>;
  setCloseAction: (action: CloseAction) => Promise<void>;
  refreshCadenceEnv: (opts?: { silent?: boolean }) => Promise<LcscCadenceEnv | null>;
  switchCadenceVersion: (root: string) => Promise<LcscCadenceEnv | null>;
  loadWindowState: () => Promise<void>;
  openCloseConfirmDialog: () => void;
  setCloseConfirmOpen: (open: boolean) => void;
  confirmCloseAction: (choice: "tray" | "quit", remember: boolean) => Promise<void>;
  closeWindow: () => Promise<void>;
  hideToTray: () => Promise<void>;
  quitApp: () => Promise<void>;
  minimizeWindow: () => Promise<void>;
  toggleAlwaysOnTop: () => Promise<void>;

  // 自动检测
  autoDetectAllegro: (opts?: { silent?: boolean; persist?: boolean; preferredPath?: string }) => Promise<AutoDetectAllegroResult | null>;
  autoDetectCapture: (opts?: { silent?: boolean; persist?: boolean; preferredPath?: string }) => Promise<AutoDetectAllegroResult | null>;

  // 文件选择
  pickExecutable: () => Promise<string | null>;
  pickCaptureExecutable: () => Promise<string | null>;
  pickDirectory: () => Promise<string | null>;

  // 桥接状态刷新
  refreshBridgeStatus: (opts?: { silent?: boolean }) => Promise<void>;
  setAllegroBridgeTargetPort: (port: number | null) => Promise<void>;
  setCaptureActiveDesign: (path: string | null) => Promise<void>;
  setBridgeStatus: (s: BridgeStatus | null) => void;
  setCaptureBridgeStatus: (s: CaptureBridgeStatus | null) => void;

  // Settings 页面操作
  setupBridge: (opts?: {
    cadenceRoot?: string;
    allegroExe?: string;
    captureExe?: string;
    skipAutoDetect?: boolean;
  }) => Promise<InstallResult | null>;

}

// ── 辅助 ──

function createBridgeUnavailableError(actionLabel: string): ResolvedError {
  return {
    code: "ELECTRON_API_UNAVAILABLE",
    message: `${actionLabel} requires the BoomFlow desktop bridge.`,
    detail: "Run this UI inside the BoomFlow desktop app."
  };
}

function normalizeOptionalPath(value: string | null | undefined): string {
  return String(value || "").trim();
}

function normalizeCloseAction(value: string | null | undefined): CloseAction {
  const lower = String(value || "").trim().toLowerCase();
  if (lower === "tray" || lower === "quit") return lower;
  return "ask";
}

function deriveCadenceRootFromExecutable(executablePath: string): string {
  const normalized = normalizeOptionalPath(executablePath).replace(/\\/g, "/");
  if (!normalized) return "";

  const parts = normalized.split("/");
  const spbIndex = parts.findIndex((part) => /^(?:SPB|OrCAD)[_-]?\d+(?:\.\d+)?(?:[_-]Lite)?$/i.test(part));
  if (spbIndex >= 0) {
    return parts.slice(0, spbIndex + 1).join("\\");
  }

  const toolsIndex = parts.findIndex((part) => part.toLowerCase() === "tools");
  if (toolsIndex > 0) {
    return parts.slice(0, toolsIndex).join("\\");
  }

  return parts.length > 1 ? parts.slice(0, -1).join("\\") : "";
}

// ── Store 创建 ──

const STORE_SINGLETON_KEY = "__boomflowAppStoreSingleton__";

function createAppStore() {
  return create<AppState>((set, get) => {
  let allegroRefreshInFlight: Promise<void> | null = null;
  let allegroRefreshQueued = false;
  let allegroStatusGeneration = 0;

  let captureRefreshInFlight: Promise<void> | null = null;
  let captureRefreshQueued = false;
  let captureStatusGeneration = 0;

  let setupBridgeInFlight: Promise<InstallResult | null> | null = null;

  function logError(resolved: ResolvedError): void {
    const { appendLog } = get();
    appendLog(`[error][${resolved.code}] ${resolved.message}`);
    if (resolved.detail) appendLog(`[error-detail] ${resolved.detail}`);
  }

  function ensureBridgeOrNotify(actionLabel: string): boolean {
    if (get().bridgeAvailable) return true;
    const error = createBridgeUnavailableError(actionLabel);
    get().appendLog(`[warn] ${error.message}`);
    toast.info(i18n.t("store:bridgeUnavailable"), { description: error.message });
    return false;
  }

  async function refreshAllegroStatus(silent: boolean): Promise<void> {
    if (allegroRefreshInFlight) {
      allegroRefreshQueued = true;
      return allegroRefreshInFlight;
    }

    const run = (async () => {
      try {
        do {
          allegroRefreshQueued = false;
          const generation = allegroStatusGeneration;
          try {
            const status = await boomflowApi.getBridgeStatus();
            if (generation === allegroStatusGeneration) {
              set({ bridgeStatus: status });
            }
          } catch (error) {
            allegroRefreshQueued = false;
            if (!silent && generation === allegroStatusGeneration) {
              logError(resolveError(error, "BRIDGE_STATUS_ERROR"));
            }
          }
        } while (allegroRefreshQueued);
      } finally {
        allegroRefreshInFlight = null;
      }
    })();

    allegroRefreshInFlight = run;
    return run;
  }

  async function refreshCaptureStatus(silent: boolean): Promise<void> {
    if (captureRefreshInFlight) {
      captureRefreshQueued = true;
      return captureRefreshInFlight;
    }

    const run = (async () => {
      try {
        do {
          captureRefreshQueued = false;
          const generation = captureStatusGeneration;
          try {
            const status = await boomflowApi.getCaptureBridgeStatus();
            if (generation === captureStatusGeneration) {
              set({ captureBridgeStatus: status });
            }
          } catch (error) {
            captureRefreshQueued = false;
            if (!silent && generation === captureStatusGeneration) {
              logError(resolveError(error, "CAPTURE_BRIDGE_STATUS_ERROR"));
            }
          }
        } while (captureRefreshQueued);
      } finally {
        captureRefreshInFlight = null;
      }
    })();

    captureRefreshInFlight = run;
    return run;
  }

  return {
    // ── 初始状态 ──
    bridgeAvailable: isNativeBridgeAvailable(),
    form: { cadenceRoot: "", allegroExe: "", captureExe: "", aiProvider: "claude", aiBaseUrl: "", aiApiKey: "", aiModel: "", closeAction: "ask" },
    busy: false,
    bridgeSetupBusy: false,
    alwaysOnTop: false,
    closeConfirmOpen: false,
    logs: [],
    bridgeStatus: null,
    captureBridgeStatus: null,
    cadenceEnv: null,
    cadenceEnvLoading: false,

    // ── Setters ──
    setForm: (updater) =>
      set((s) => ({
        form: typeof updater === "function" ? updater(s.form) : updater
      })),
    setBusy: (busy) => set({ busy }),
    setBridgeStatus: (s) => set({ bridgeStatus: s }),
    setCaptureBridgeStatus: (s) => set({ captureBridgeStatus: s }),

    // ── 日志 ──
    appendLog: (message, type = "system") =>
      set((s) => {
        const entry: LogEntry = { timestamp: Date.now(), type, message };
        const next = [...s.logs, entry];
        return { logs: next.length > MAX_LOG_ENTRIES ? next.slice(-MAX_LOG_ENTRIES) : next };
      }),
    clearLogs: () => set({ logs: [] }),

    // ── Settings ──
    loadSettings: async () => {
      const settings = await boomflowApi.getSettings();
      const form: AppFormState = {
        cadenceRoot: settings.cadenceRoot || "",
        allegroExe: settings.allegroExe || "",
        captureExe: settings.captureExe || "",
        aiProvider: ["claude","openai","doubao","qwen","zhipu","custom"].includes(settings.aiProvider) ? settings.aiProvider : "claude",
        aiBaseUrl: settings.aiBaseUrl || "",
        aiApiKey: settings.aiApiKey || "",
        aiModel: settings.aiModel || "",
        closeAction: normalizeCloseAction(settings.closeAction)
      };
      set({ form });
      void get().refreshCadenceEnv({ silent: true });
      return form;
    },
    refreshCadenceEnv: async ({ silent = false } = {}) => {
      if (!get().bridgeAvailable) return null;
      set({ cadenceEnvLoading: true });
      try {
        const env = await boomflowApi.getCadenceEnv();
        set({ cadenceEnv: env });
        return env;
      } catch (error) {
        if (!silent) {
          logError(resolveError(error, "CADENCE_ENV_ERROR"));
        }
        return null;
      } finally {
        set({ cadenceEnvLoading: false });
      }
    },
    switchCadenceVersion: async (root) => {
      if (!ensureBridgeOrNotify("Switch Cadence version")) return null;
      const trimmed = normalizeOptionalPath(root);
      if (!trimmed) return null;
      set({ cadenceEnvLoading: true });
      try {
        const env = await boomflowApi.switchCadenceVersion({ root: trimmed });
        set((s) => ({
          cadenceEnv: env,
          form: {
            ...s.form,
            cadenceRoot: env.root || trimmed,
            allegroExe: env.allegroExe || "",
            captureExe: env.captureExe || ""
          }
        }));
        get().appendLog(`[cadence] Switched active Cadence version to ${env.version || env.root} (${env.root})`);
        void get().refreshBridgeStatus({ silent: true });
        return env;
      } catch (error) {
        const resolved = resolveError(error, "SWITCH_CADENCE_VERSION_ERROR");
        logError(resolved);
        throw resolved;
      } finally {
        set({ cadenceEnvLoading: false });
      }
    },
    saveSettings: async () => {
      const { form } = get();
      await boomflowApi.saveSettings({
        cadenceRoot: form.cadenceRoot.trim(),
        allegroExe: form.allegroExe.trim(),
        captureExe: form.captureExe.trim(),
        aiProvider: form.aiProvider,
        aiBaseUrl: form.aiBaseUrl.trim(),
        aiApiKey: form.aiApiKey.trim(),
        aiModel: form.aiModel.trim(),
        closeAction: normalizeCloseAction(form.closeAction)
      });
    },
    setCloseAction: async (action: CloseAction) => {
      const normalized = normalizeCloseAction(action);
      const previous = get().form.closeAction;
      set((s) => ({
        form: { ...s.form, closeAction: normalized }
      }));
      if (!get().bridgeAvailable) return;
      try {
        await boomflowApi.saveSettings({ closeAction: normalized });
      } catch (error) {
        set((s) => ({
          form: { ...s.form, closeAction: previous }
        }));
        logError(resolveError(error, "SAVE_SETTINGS_ERROR"));
      }
    },
    loadWindowState: async () => {
      const state = await boomflowApi.getWindowState();
      set({ alwaysOnTop: Boolean(state.alwaysOnTop) });
    },
    // ── 窗口操作 ──
    openCloseConfirmDialog: () => set({ closeConfirmOpen: true }),
    setCloseConfirmOpen: (open: boolean) => set({ closeConfirmOpen: open }),
    confirmCloseAction: async (choice: "tray" | "quit", remember: boolean) => {
      set({ closeConfirmOpen: false });
      if (remember) {
        await get().setCloseAction(choice);
      }
      if (choice === "tray") {
        await get().hideToTray();
      } else {
        await get().quitApp();
      }
    },
    closeWindow: async () => {
      const action = normalizeCloseAction(get().form.closeAction);
      if (action === "ask") {
        set({ closeConfirmOpen: true });
        return;
      }
      if (!get().bridgeAvailable) return;
      if (action === "tray") {
        await get().hideToTray();
        return;
      }
      await get().quitApp();
    },
    hideToTray: async () => {
      if (!get().bridgeAvailable) return;
      try {
        await boomflowApi.hideToTray();
      } catch (error) {
        logError(resolveError(error, "WINDOW_HIDE_ERROR"));
      }
    },
    quitApp: async () => {
      if (!get().bridgeAvailable) return;
      try {
        await boomflowApi.quitApp();
      } catch (error) {
        logError(resolveError(error, "WINDOW_CLOSE_ERROR"));
      }
    },
    minimizeWindow: async () => {
      if (!get().bridgeAvailable) return;
      try {
        await boomflowApi.minimizeWindow();
      } catch (error) {
        logError(resolveError(error, "WINDOW_MINIMIZE_ERROR"));
      }
    },
    toggleAlwaysOnTop: async () => {
      if (!get().bridgeAvailable) return;
      try {
        const state = await boomflowApi.setAlwaysOnTop(!get().alwaysOnTop);
        set({ alwaysOnTop: Boolean(state.alwaysOnTop) });
      } catch (error) {
        logError(resolveError(error, "WINDOW_TOPMOST_ERROR"));
      }
    },

    // ── 自动检测 ──
    autoDetectAllegro: async ({ silent = false, persist = true, preferredPath = "" } = {}) => {
      const { form, appendLog } = get();
      try {
        const result = await boomflowApi.autoDetectAllegro({
          preferredPath: String(preferredPath || form.allegroExe || "").trim(),
          timeoutMs: 9000
        });
        if (result.found && result.path) {
          set((s) => ({ form: { ...s.form, allegroExe: result.path ?? "" } }));
          if (persist) await boomflowApi.saveSettings({ allegroExe: result.path });
          if (!silent) appendLog(`[detect] Allegro executable detected: ${result.path}`);
        } else if (!silent) {
          appendLog("[detect] No Allegro executable detected automatically.");
        }
        return result;
      } catch (error) {
        if (!silent) logError(resolveError(error, "AUTO_DETECT_ALLEGRO_ERROR"));
        return null;
      }
    },
    autoDetectCapture: async ({ silent = false, persist = true, preferredPath = "" } = {}) => {
      const { form, appendLog } = get();
      try {
        const result = await boomflowApi.autoDetectCapture({
          preferredPath: String(preferredPath || form.captureExe || "").trim(),
          timeoutMs: 9000
        });
        if (result.found && result.path) {
          set((s) => ({ form: { ...s.form, captureExe: result.path ?? "" } }));
          if (persist) await boomflowApi.saveSettings({ captureExe: result.path });
          if (!silent) appendLog(`[detect] Capture executable detected: ${result.path}`);
        } else if (!silent) {
          appendLog("[detect] No Capture executable detected automatically.");
        }
        return result;
      } catch (error) {
        if (!silent) logError(resolveError(error, "AUTO_DETECT_CAPTURE_ERROR"));
        return null;
      }
    },

    // ── 文件选择 ──
    pickExecutable: async () => {
      const selected = await boomflowApi.pickExecutable();
      if (selected) set((s) => ({ form: { ...s.form, allegroExe: selected } }));
      return selected;
    },
    pickCaptureExecutable: async () => {
      const selected = await boomflowApi.pickExecutable();
      if (selected) set((s) => ({ form: { ...s.form, captureExe: selected } }));
      return selected;
    },
    pickDirectory: async () => {
      return await boomflowApi.pickDirectory();
    },

    // ── 桥接状态 ──
    refreshBridgeStatus: async ({ silent = false } = {}) => {
      if (!get().bridgeAvailable) return;
      await Promise.allSettled([
        refreshAllegroStatus(silent),
        refreshCaptureStatus(silent)
      ]);
    },

    // ── 资源更新 ──
    setAllegroBridgeTargetPort: async (port) => {
      if (!ensureBridgeOrNotify("Select Allegro session")) return;
      const previousStatus = get().bridgeStatus;
      const previousSelectedPort = previousStatus?.selectedPort ?? null;

      if (previousSelectedPort === port) {
        return;
      }

      allegroStatusGeneration += 1;
      if (previousStatus) {
        set({
          bridgeStatus: {
            ...previousStatus,
            selectedPort: port
          }
        });
      }

      try {
        const status = await boomflowApi.setAllegroBridgeTargetPort({ port });
        allegroStatusGeneration += 1;
        set({ bridgeStatus: status });
      } catch (error) {
        if (previousStatus) {
          set({ bridgeStatus: previousStatus });
        }
        const resolved = resolveError(error, "BRIDGE_STATUS_ERROR");
        logError(resolved);
        throw resolved;
      }
    },

    setCaptureActiveDesign: async (path) => {
      if (!ensureBridgeOrNotify("Select Capture design")) return;
      const previousStatus = get().captureBridgeStatus;
      const previousSelected = previousStatus?.selectedDesign ?? null;

      if (previousSelected === path) {
        return;
      }

      captureStatusGeneration += 1;
      if (previousStatus) {
        set({
          captureBridgeStatus: {
            ...previousStatus,
            selectedDesign: path
          }
        });
      }

      try {
        const status = await boomflowApi.setCaptureActiveDesign({ path });
        captureStatusGeneration += 1;
        set({ captureBridgeStatus: status });
      } catch (error) {
        if (previousStatus) {
          set({ captureBridgeStatus: previousStatus });
        }
        const resolved = resolveError(error, "CAPTURE_BRIDGE_STATUS_ERROR");
        logError(resolved);
        throw resolved;
      }
    },

    setupBridge: async (opts = {}) => {
      if (!ensureBridgeOrNotify("Setup bridge")) return null;
      const hasExplicitOverride = Boolean(
        normalizeOptionalPath(opts.cadenceRoot) ||
        normalizeOptionalPath(opts.allegroExe) ||
        normalizeOptionalPath(opts.captureExe)
      );
      while (setupBridgeInFlight) {
        if (!hasExplicitOverride) {
          return setupBridgeInFlight;
        }
        await setupBridgeInFlight.catch(() => null);
      }

      const task = (async (): Promise<InstallResult | null> => {
        const { autoDetectAllegro, autoDetectCapture, appendLog } = get();
        set({ bridgeSetupBusy: true });
        try {
          const form = get().form;
          const requestedCadenceRoot = normalizeOptionalPath(opts.cadenceRoot) || form.cadenceRoot.trim();
          const requestedAllegroExe = normalizeOptionalPath(opts.allegroExe) || form.allegroExe.trim();
          const requestedCaptureExe = normalizeOptionalPath(opts.captureExe) || form.captureExe.trim();

          const pathIsUnderRoot = (candidate: string, root: string): boolean => {
            const normCand = candidate.trim().replace(/\//g, "\\").replace(/\\+$/, "").toLowerCase();
            const normRoot = root.trim().replace(/\//g, "\\").replace(/\\+$/, "").toLowerCase();
            if (!normCand || !normRoot) return false;
            return normCand === normRoot || normCand.startsWith(`${normRoot}\\`);
          };

          let allegroResult: AutoDetectAllegroResult | null = null;
          let captureResult: AutoDetectAllegroResult | null = null;
          if (!opts.skipAutoDetect) {
            const allegroPreferredPath = requestedCadenceRoot || requestedAllegroExe;
            const capturePreferredPath = requestedCadenceRoot || requestedCaptureExe;
            [allegroResult, captureResult] = await Promise.all([
              autoDetectAllegro({ silent: true, persist: false, preferredPath: allegroPreferredPath }),
              autoDetectCapture({ silent: true, persist: false, preferredPath: capturePreferredPath })
            ]);
          }

          // When a specific Cadence root was requested, keep EXEs strictly scoped to that root
          // so we never mix Allegro from one SPB version with Capture from another.
          const detectedAllegro =
            allegroResult?.found && allegroResult.path
              ? !requestedCadenceRoot || pathIsUnderRoot(allegroResult.path, requestedCadenceRoot)
                ? allegroResult.path
                : ""
              : "";
          const detectedCapture =
            captureResult?.found && captureResult.path
              ? !requestedCadenceRoot || pathIsUnderRoot(captureResult.path, requestedCadenceRoot)
                ? captureResult.path
                : ""
              : "";

          const allegroExe =
            detectedAllegro ||
            (!requestedCadenceRoot || pathIsUnderRoot(requestedAllegroExe, requestedCadenceRoot)
              ? requestedAllegroExe
              : "");
          const captureExe =
            detectedCapture ||
            (!requestedCadenceRoot || pathIsUnderRoot(requestedCaptureExe, requestedCadenceRoot)
              ? requestedCaptureExe
              : "");

          const cadenceRoot =
            requestedCadenceRoot ||
            deriveCadenceRootFromExecutable(allegroExe) ||
            deriveCadenceRootFromExecutable(captureExe) ||
            form.cadenceRoot.trim();

          if (allegroExe) appendLog(`[setup] Allegro target: ${allegroExe}`);
          else appendLog("[setup] Allegro not found for target root.");
          if (captureExe) appendLog(`[setup] Capture target: ${captureExe}`);
          else appendLog("[setup] Capture not found for target root.");
          if (cadenceRoot) appendLog(`[setup] Cadence root: ${cadenceRoot}`);

          // Validate & install first; backend persists settings ONLY after target verification
          // and hook installation succeed (never overwriting saved settings on invalid targets).
          const installResult = await boomflowApi.runInstall({
            cadenceRoot: cadenceRoot || undefined,
            allegroExe: allegroExe || undefined,
            captureExe: captureExe || undefined
          });
          await get().loadSettings();
          await get().refreshCadenceEnv({ silent: true });
          return installResult;
        } catch (error) {
          const resolved = resolveError(error, "SETUP_BRIDGE_ERROR");
          appendLog(`[setup] Bridge setup failed: ${resolved.message}`);
          throw resolved;
        } finally {
          set({ bridgeSetupBusy: false });
        }
      })();

      setupBridgeInFlight = task;
      try {
        return await task;
      } finally {
        if (setupBridgeInFlight === task) {
          setupBridgeInFlight = null;
        }
      }
    }
  };
  });
}

type AppStoreHook = ReturnType<typeof createAppStore>;

export const useAppStore: AppStoreHook = (() => {
  if (import.meta.env.DEV && typeof globalThis !== "undefined") {
    const host = globalThis as Record<string, unknown>;
    const existing = host[STORE_SINGLETON_KEY] as AppStoreHook | undefined;
    if (existing) {
      return existing;
    }
    const created = createAppStore();
    host[STORE_SINGLETON_KEY] = created;
    return created;
  }
  return createAppStore();
})();
