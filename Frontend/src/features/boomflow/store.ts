import { create } from "zustand";
import { toast } from "sonner";
import {
  boomflowApi,
  isNativeBridgeAvailable
} from "@/features/boomflow/api/boomflow-api";
import { COMPACT_WINDOW_WIDTH } from "@/features/boomflow/constants";
import type {
  AppFormState,
  AutoDetectAllegroResult,
  BridgeStatus,
  CaptureBridgeStatus,
  CloseAction,
  EdgeHideEdge,
  EdgeHideStateSnapshot,
  EdgeHideTrigger,
  InstallResult,
  LcscCadenceEnv,
  LogEntry,
  LogType,
  ResolvedError,
  SettingsState
} from "@/features/boomflow/types";
import {
  getLogicalWindowWidth,
  resolveError
} from "@/features/boomflow/utils";
import i18n from "@/i18n";

// ── 默认值 ──

const MAX_LOG_ENTRIES = 500;
const WIDE_WINDOW_WIDTH = 1120;
const WIDE_STATE_THRESHOLD_PX = COMPACT_WINDOW_WIDTH + 80;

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
  edgeHideState: EdgeHideStateSnapshot;
  closeConfirmOpen: boolean;
  windowWidthPhase: "gliding" | "settling" | "revealing" | null;
  windowWidthDirection: "expanding" | "collapsing" | null;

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
  applyExternalSettings: (settings: Partial<SettingsState>) => void;
  setCloseAction: (action: CloseAction) => Promise<void>;
  setPluginMarketplaceEnabled: (enabled: boolean) => Promise<void>;
  updateEdgeAutoHideSettings: (
    patch: Partial<
      Pick<
        AppFormState,
        | "edgeAutoHide"
        | "edgeAutoHideEdges"
        | "edgeAutoHideTrigger"
        | "edgeAutoHideDelayMs"
        | "edgeAutoHideOnlyCompact"
      >
    >
  ) => Promise<void>;
  setEdgeHideState: (state: EdgeHideStateSnapshot) => void;
  revealEdgeHiddenWindow: () => Promise<void>;
  undockEdgeHiddenWindow: () => Promise<void>;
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
  toggleWindowWidth: () => Promise<void>;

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

function normalizeEdgeHideEdges(value: unknown): EdgeHideEdge[] {
  if (!Array.isArray(value)) return ["left", "right", "top"];
  const set = new Set<EdgeHideEdge>();
  for (const item of value) {
    const lower = String(item || "").trim().toLowerCase();
    if (lower === "left" || lower === "right" || lower === "top") {
      set.add(lower);
    }
  }
  const ordered: EdgeHideEdge[] = [];
  if (set.has("left")) ordered.push("left");
  if (set.has("right")) ordered.push("right");
  if (set.has("top")) ordered.push("top");
  return ordered;
}

function normalizeEdgeHideTrigger(value: string | null | undefined): EdgeHideTrigger {
  return String(value || "").trim().toLowerCase() === "click" ? "click" : "hover";
}

function normalizeEdgeHideDelayMs(value: unknown): number {
  const num = Number(value);
  if (!Number.isFinite(num)) return 320;
  return Math.min(3000, Math.max(80, Math.round(num)));
}

function deriveCadenceRootFromExecutable(executablePath: string): string {
  const normalized = normalizeOptionalPath(executablePath).replace(/\\/g, "/");
  if (!normalized) return "";

  const parts = normalized.split("/");
  const spbIndex = parts.findIndex((part) =>
    /^(?:SPB|OrCAD(?:[_-]?X)?|Allegro(?:[_-]?X)?)[_-]?\d+(?:\.\d+)?(?:[_-]Lite)?$/i.test(part)
  );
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
  let windowWidthSeq = 0;
  let windowRevealTimer: number | null = null;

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
    form: {
      cadenceRoot: "",
      allegroExe: "",
      captureExe: "",
      aiProvider: "claude",
      aiBaseUrl: "",
      aiApiKey: "",
      aiModel: "",
      closeAction: "ask",
      pluginMarketplaceEnabled: true,
      edgeAutoHide: true,
      edgeAutoHideEdges: ["left", "right", "top"],
      edgeAutoHideTrigger: "hover",
      edgeAutoHideDelayMs: 320,
      edgeAutoHideOnlyCompact: true
    },
    busy: false,
    bridgeSetupBusy: false,
    alwaysOnTop: false,
    edgeHideState: {
      enabled: true,
      phase: "idle",
      edge: null,
      trigger: "hover",
      suspended: false
    },
    closeConfirmOpen: false,
    windowWidthPhase: null,
    windowWidthDirection: null,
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
        closeAction: normalizeCloseAction(settings.closeAction),
        pluginMarketplaceEnabled: Boolean(settings.pluginMarketplaceEnabled),
        edgeAutoHide: typeof settings.edgeAutoHide === "boolean" ? settings.edgeAutoHide : true,
        edgeAutoHideEdges: normalizeEdgeHideEdges(settings.edgeAutoHideEdges),
        edgeAutoHideTrigger: normalizeEdgeHideTrigger(settings.edgeAutoHideTrigger),
        edgeAutoHideDelayMs: normalizeEdgeHideDelayMs(settings.edgeAutoHideDelayMs),
        edgeAutoHideOnlyCompact:
          typeof settings.edgeAutoHideOnlyCompact === "boolean"
            ? settings.edgeAutoHideOnlyCompact
            : true
      };
      set({ form });
      void get().refreshCadenceEnv({ silent: true });
      return form;
    },
    applyExternalSettings: (settings) => {
      if (!settings || typeof settings !== "object") return;
      set((s) => ({
        form: {
          ...s.form,
          ...(typeof settings.closeAction === "string"
            ? { closeAction: normalizeCloseAction(settings.closeAction) }
            : {}),
          ...(typeof settings.pluginMarketplaceEnabled === "boolean"
            ? { pluginMarketplaceEnabled: settings.pluginMarketplaceEnabled }
            : {}),
          ...(typeof settings.edgeAutoHide === "boolean"
            ? { edgeAutoHide: settings.edgeAutoHide }
            : {}),
          ...(Array.isArray(settings.edgeAutoHideEdges)
            ? { edgeAutoHideEdges: normalizeEdgeHideEdges(settings.edgeAutoHideEdges) }
            : {}),
          ...(typeof settings.edgeAutoHideTrigger === "string"
            ? { edgeAutoHideTrigger: normalizeEdgeHideTrigger(settings.edgeAutoHideTrigger) }
            : {}),
          ...(typeof settings.edgeAutoHideDelayMs === "number"
            ? { edgeAutoHideDelayMs: normalizeEdgeHideDelayMs(settings.edgeAutoHideDelayMs) }
            : {}),
          ...(typeof settings.edgeAutoHideOnlyCompact === "boolean"
            ? { edgeAutoHideOnlyCompact: settings.edgeAutoHideOnlyCompact }
            : {})
        }
      }));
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
        closeAction: normalizeCloseAction(form.closeAction),
        pluginMarketplaceEnabled: Boolean(form.pluginMarketplaceEnabled),
        edgeAutoHide: Boolean(form.edgeAutoHide),
        edgeAutoHideEdges: normalizeEdgeHideEdges(form.edgeAutoHideEdges),
        edgeAutoHideTrigger: normalizeEdgeHideTrigger(form.edgeAutoHideTrigger),
        edgeAutoHideDelayMs: normalizeEdgeHideDelayMs(form.edgeAutoHideDelayMs),
        edgeAutoHideOnlyCompact: Boolean(form.edgeAutoHideOnlyCompact)
      });
    },
    updateEdgeAutoHideSettings: async (patch) => {
      const prevForm = get().form;
      const normalizedPatch: Partial<SettingsState> = {};
      if (typeof patch.edgeAutoHide === "boolean") {
        normalizedPatch.edgeAutoHide = patch.edgeAutoHide;
      }
      if (patch.edgeAutoHideEdges !== undefined) {
        normalizedPatch.edgeAutoHideEdges = normalizeEdgeHideEdges(patch.edgeAutoHideEdges);
      }
      if (patch.edgeAutoHideTrigger !== undefined) {
        normalizedPatch.edgeAutoHideTrigger = normalizeEdgeHideTrigger(patch.edgeAutoHideTrigger);
      }
      if (patch.edgeAutoHideDelayMs !== undefined) {
        normalizedPatch.edgeAutoHideDelayMs = normalizeEdgeHideDelayMs(patch.edgeAutoHideDelayMs);
      }
      if (typeof patch.edgeAutoHideOnlyCompact === "boolean") {
        normalizedPatch.edgeAutoHideOnlyCompact = patch.edgeAutoHideOnlyCompact;
      }
      set((s) => ({
        form: { ...s.form, ...normalizedPatch }
      }));
      if (!get().bridgeAvailable) return;
      try {
        await boomflowApi.saveSettings(normalizedPatch);
      } catch (error) {
        set({ form: prevForm });
        logError(resolveError(error, "SAVE_SETTINGS_ERROR"));
      }
    },
    setEdgeHideState: (edgeHideState) => set({ edgeHideState }),
    revealEdgeHiddenWindow: async () => {
      if (!get().bridgeAvailable) return;
      try {
        await boomflowApi.revealEdgeHiddenWindow();
      } catch (error) {
        logError(resolveError(error, "EDGE_HIDE_REVEAL_ERROR"));
      }
    },
    undockEdgeHiddenWindow: async () => {
      if (!get().bridgeAvailable) return;
      try {
        await boomflowApi.undockEdgeHiddenWindow();
      } catch (error) {
        logError(resolveError(error, "EDGE_HIDE_UNDOCK_ERROR"));
      }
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
    setPluginMarketplaceEnabled: async (enabled: boolean) => {
      const normalized = Boolean(enabled);
      const previous = get().form.pluginMarketplaceEnabled;
      set((s) => ({
        form: { ...s.form, pluginMarketplaceEnabled: normalized }
      }));
      if (!get().bridgeAvailable) return;
      try {
        await boomflowApi.saveSettings({ pluginMarketplaceEnabled: normalized });
      } catch (error) {
        set((s) => ({
          form: { ...s.form, pluginMarketplaceEnabled: previous }
        }));
        logError(resolveError(error, "SAVE_SETTINGS_ERROR"));
      }
    },
    loadWindowState: async () => {
      const [state, edgeHideState] = await Promise.all([
        boomflowApi.getWindowState(),
        boomflowApi.getEdgeHideState().catch(() => null)
      ]);
      set((s) => ({
        alwaysOnTop: Boolean(state.alwaysOnTop),
        edgeHideState: edgeHideState ?? s.edgeHideState
      }));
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
    toggleWindowWidth: async () => {
      if (!get().bridgeAvailable) return;
      const currentDirection = get().windowWidthDirection;
      const effectiveWide =
        currentDirection === "expanding"
          ? true
          : currentDirection === "collapsing"
            ? false
            : getLogicalWindowWidth() > WIDE_STATE_THRESHOLD_PX;
      const nextWide = !effectiveWide;
      const targetWidth = nextWide ? WIDE_WINDOW_WIDTH : COMPACT_WINDOW_WIDTH;
      const seq = ++windowWidthSeq;

      if (windowRevealTimer !== null) {
        window.clearTimeout(windowRevealTimer);
        windowRevealTimer = null;
      }

      const waitCompositorCommit = (minFrames: number, minMs: number) =>
        new Promise<void>((resolve) => {
          const startedAt = performance.now();
          let frames = 0;
          const step = () => {
            frames += 1;
            if (frames >= minFrames && performance.now() - startedAt >= minMs) {
              resolve();
              return;
            }
            window.requestAnimationFrame(step);
          };
          window.requestAnimationFrame(step);
        });

      const waitForViewportWidthSettle = (expectedWidth: number, startWidth: number) =>
        new Promise<number>((resolve) => {
          const startedAt = performance.now();
          let lastWidth = getLogicalWindowWidth();
          let stableSince = startedAt;
          let stableFrames = 0;

          const check = () => {
            const now = performance.now();
            const cur = getLogicalWindowWidth();
            if (Math.abs(cur - lastWidth) <= 1) {
              stableFrames += 1;
            } else {
              lastWidth = cur;
              stableSince = now;
              stableFrames = 0;
            }
            const stableMs = now - stableSince;
            const elapsed = now - startedAt;
            // Require both frame count and wall-clock stability so high-refresh monitors
            // (144Hz/240Hz/320Hz where 4 rAFs = 12ms) never resolve mid-resize.
            const reachedAndStable =
              Math.abs(cur - expectedWidth) <= 6 && stableFrames >= 2 && stableMs >= 16;
            const clampedAndStable =
              Math.abs(cur - startWidth) > 24 && stableFrames >= 4 && stableMs >= 85;
            if (reachedAndStable || clampedAndStable || elapsed >= 450) {
              resolve(cur);
              return;
            }
            window.requestAnimationFrame(check);
          };
          window.requestAnimationFrame(check);
        });

      // Wait until the single post-resize layout + heavy paint (and any follow-up effects /
      // ResizeObserver passes) finish and the main thread produces two consecutive clean frames
      // (<= 24ms each) so the opacity reveal runs at full refresh rate with zero jank.
      const waitForSettledPaint = () =>
        new Promise<void>((resolve) => {
          let firstPostCommitAt: number | null = null;
          let prevTime = performance.now();
          let frames = 0;
          let cleanFrames = 0;
          const step = () => {
            const now = performance.now();
            const dt = now - prevTime;
            prevTime = now;
            frames += 1;
            if (frames === 1) {
              // Anchor timeout AFTER the first heavy commit/paint frame finishes so a slow
              // 1000+ node workbench never trips the ceiling before post-paint clean frames.
              firstPostCommitAt = now;
              window.requestAnimationFrame(step);
              return;
            }
            if (dt <= 24) {
              cleanFrames += 1;
            } else {
              cleanFrames = 0;
            }
            const sinceFirstCommit = now - (firstPostCommitAt ?? now);
            if ((cleanFrames >= 2 && sinceFirstCommit >= 24) || sinceFirstCommit >= 450) {
              resolve();
              return;
            }
            window.requestAnimationFrame(step);
          };
          window.requestAnimationFrame(step);
        });

      const resolveDocumentBackgroundHex = () => {
        const fallback = document.documentElement.classList.contains("dark")
          ? "#0a0a0a"
          : "#ffffff";
        try {
          const computed = window.getComputedStyle(document.body).backgroundColor;
          const canvas = document.createElement("canvas");
          canvas.width = 1;
          canvas.height = 1;
          const ctx = canvas.getContext("2d");
          if (!ctx || !computed) return fallback;
          ctx.fillStyle = fallback;
          ctx.fillRect(0, 0, 1, 1);
          ctx.fillStyle = computed;
          ctx.fillRect(0, 0, 1, 1);
          const [r, g, b] = ctx.getImageData(0, 0, 1, 1).data;
          return `#${[r, g, b].map((v) => v.toString(16).padStart(2, "0")).join("")}`;
        } catch {
          return fallback;
        }
      };

      const initialWidth = getLogicalWindowWidth();

      // Phase 1 ("gliding"): opaque lightweight cover + content-visibility: hidden + frozen resize hooks.
      set({
        windowWidthPhase: "gliding",
        windowWidthDirection: nextWide ? "expanding" : "collapsing"
      });

      // Wait for at least 2 frames AND 16ms so WebView2's GPU compositor commits the opaque cover
      // to DirectComposition before the Win32 VSync glide begins.
      await waitCompositorCommit(2, 16);
      if (windowWidthSeq !== seq) return;

      const backgroundHex = resolveDocumentBackgroundHex();
      try {
        await boomflowApi.setWindowSize({
          width: nextWide ? WIDE_WINDOW_WIDTH : COMPACT_WINDOW_WIDTH,
          animate: true,
          durationMs: nextWide ? 185 : 170,
          easing: "easeInOut",
          backgroundHex
        });
      } catch {
        // Ignore outside desktop host
      }
      if (windowWidthSeq !== seq) return;

      // Wait until WebView2 / Blink has actually delivered the final viewport width to JS
      // (wry uses SWP_ASYNCWINDOWPOS, so IPC return can lead Blink innerWidth by 1-3 frames).
      await waitForViewportWidthSettle(targetWidth, initialWidth);
      if (windowWidthSeq !== seq) return;

      // Phase 2 ("settling"): keep the opaque cover on top while releasing content-visibility and
      // flipping responsive hooks via useLayoutEffect so heavy views lay out & paint ONCE hidden.
      set({ windowWidthPhase: "settling" });
      await waitForSettledPaint();
      if (windowWidthSeq !== seq) return;

      // Phase 3 ("revealing"): smoothly cross-fade the cover away over the already-painted final page.
      // Anchor the unmount timer after 1 rAF so the GPU compositor actually starts the 150ms fade.
      set({ windowWidthPhase: "revealing" });
      await waitCompositorCommit(1, 0);
      if (windowWidthSeq !== seq) return;
      windowRevealTimer = window.setTimeout(() => {
        windowRevealTimer = null;
        if (windowWidthSeq === seq) {
          set({ windowWidthPhase: null, windowWidthDirection: null });
        }
      }, 170);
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
