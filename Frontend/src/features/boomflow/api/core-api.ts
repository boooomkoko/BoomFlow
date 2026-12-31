import { invoke, isTauri } from "@tauri-apps/api/core";
import { getCurrentWindow } from "@tauri-apps/api/window";
import { open, save } from "@tauri-apps/plugin-dialog";
import { openUrl } from "@tauri-apps/plugin-opener";

import { bindApiMethod, bindSubscriptionMethod } from "@/features/boomflow/api/transport";
import type { BridgeEventEnvelope } from "@/features/boomflow/generated";
import type {
  AutoDetectAllegroOptions,
  AutoDetectAllegroResult,
  BridgeCommandResult,
  BridgeStatus,
  CaptureBridgeStatus,
  DiagnoseResult,
  EdgeHideEdge,
  EdgeHideStateSnapshot,
  ExportDiagnosticBundlePayload,
  ExportDiagnosticBundleResult,
  InstallResult,
  LcscCadenceEnv,
  ResourceUpdateStatus,
  RunInstallPayload,
  SaveTempSilkBmpResult,
  SetWindowAppearancePayload,
  SetWindowSizePayload,
  SettingsState,
  SystemFontFamiliesResult,
  WindowAppearanceResult,
  WindowState
} from "@/features/boomflow/types";

const DEFAULT_GITHUB_RELEASES_URL = "https://github.com/boooomkoko/BoomFlow/releases";

async function getTauriWindowState(): Promise<WindowState> {
  const alwaysOnTop = await getCurrentWindow().isAlwaysOnTop();
  return { alwaysOnTop };
}

async function setTauriAlwaysOnTop(value: boolean): Promise<WindowState> {
  const currentWindow = getCurrentWindow();
  await currentWindow.setAlwaysOnTop(value);
  return { alwaysOnTop: await currentWindow.isAlwaysOnTop() };
}

async function minimizeTauriWindow(): Promise<void> {
  await getCurrentWindow().minimize();
}

async function closeTauriWindow(): Promise<void> {
  await getCurrentWindow().close();
}

async function pickExecutableTauri(): Promise<string | null> {
  const selected = await open({
    multiple: false,
    filters: [
      { name: "Executable", extensions: ["exe"] },
      { name: "All Files", extensions: ["*"] }
    ]
  });
  return typeof selected === "string" ? selected : null;
}

async function pickBmpTauri(): Promise<string | null> {
  const selected = await open({
    multiple: false,
    filters: [
      { name: "BMP Image", extensions: ["bmp"] },
      { name: "All Files", extensions: ["*"] }
    ]
  });
  return typeof selected === "string" ? selected : null;
}

async function pickSilkImageTauri(): Promise<string | null> {
  const selected = await open({
    multiple: false,
    filters: [
      {
        name: "Image / SVG",
        extensions: ["svg", "png", "jpg", "jpeg", "bmp", "gif", "webp", "ico", "tif", "tiff"]
      },
      { name: "All Files", extensions: ["*"] }
    ]
  });
  return typeof selected === "string" ? selected : null;
}

async function pickDirectoryTauri(): Promise<string | null> {
  const selected = await open({
    directory: true,
    multiple: false
  });
  return typeof selected === "string" ? selected : null;
}

async function pickOlbFileTauri(): Promise<string | null> {
  const selected = await open({
    multiple: false,
    filters: [
      { name: "OrCAD Library", extensions: ["olb"] },
      { name: "All Files", extensions: ["*"] }
    ]
  });
  return typeof selected === "string" ? selected : null;
}

async function pickSkillFileTauri(): Promise<string | null> {
  const selected = await open({
    multiple: false,
    filters: [
      { name: "Allegro SKILL (.il / .ile / .cxt)", extensions: ["il", "ile", "eil", "cxt"] },
      { name: "All Files", extensions: ["*"] }
    ]
  });
  return typeof selected === "string" ? selected : null;
}

async function pickEnvFileTauri(): Promise<string | null> {
  const selected = await open({
    multiple: false,
    filters: [{ name: "Allegro env / All Files", extensions: ["*"] }]
  });
  return typeof selected === "string" ? selected : null;
}

async function pickPcbFileTauri(): Promise<string | null> {
  const selected = await open({
    multiple: false,
    filters: [
      { name: "Allegro PCB / iBOM JSON", extensions: ["brd", "mcm", "sip", "json"] },
      { name: "Allegro PCB (.brd)", extensions: ["brd", "mcm", "sip"] },
      { name: "iBOM JSON (.json)", extensions: ["json"] },
      { name: "All Files", extensions: ["*"] }
    ]
  });
  return typeof selected === "string" ? selected : null;
}

async function pickDsnFileTauri(): Promise<string | null> {
  const selected = await open({
    multiple: false,
    filters: [
      { name: "OrCAD Capture Schematic (.dsn)", extensions: ["dsn"] },
      { name: "All Files", extensions: ["*"] }
    ]
  });
  return typeof selected === "string" ? selected : null;
}

async function pickSaveHtmlPathTauri(defaultPath?: unknown): Promise<string | null> {
  const selected = await save({
    defaultPath: typeof defaultPath === "string" && defaultPath.trim() ? defaultPath : "ibom.html",
    filters: [{ name: "Interactive HTML BOM", extensions: ["html", "htm"] }]
  });
  return typeof selected === "string" ? selected : null;
}

async function pickSaveJsonPathTauri(defaultPath?: unknown): Promise<string | null> {
  const selected = await save({
    defaultPath: typeof defaultPath === "string" && defaultPath.trim() ? defaultPath : "ibom.json",
    filters: [{ name: "iBOM JSON", extensions: ["json"] }]
  });
  return typeof selected === "string" ? selected : null;
}

async function pickSaveDiagnosticZipPathTauri(defaultPath?: unknown): Promise<string | null> {
  const selected = await save({
    defaultPath:
      typeof defaultPath === "string" && defaultPath.trim()
        ? defaultPath
        : "boomflow-diagnostic.zip",
    filters: [{ name: "ZIP Archive", extensions: ["zip"] }]
  });
  return typeof selected === "string" ? selected : null;
}

async function writeTextFileTauri(payload?: unknown): Promise<void> {
  const p = payload as { path: string; content: string };
  await invoke<void>("write_text_file", { path: p.path, content: p.content });
}

async function openExternalUrlDirect(url: string): Promise<void> {
  const trimmed = String(url || "").trim();
  if (!trimmed) {
    return;
  }
  if (isTauri()) {
    await openUrl(trimmed);
    return;
  }
  window.open(trimmed, "_blank", "noopener,noreferrer");
}

export const EMPTY_CADENCE_ENV: LcscCadenceEnv = {
  detected: false,
  version: "",
  root: "",
  allegroExe: "",
  captureExe: "",
  hasOlbTcl: false,
  hasAllegro: false,
  hasCapture: false,
  activeRoot: "",
  systemDefaultRoot: "",
  installations: []
};

export const coreApi = {
  getSettings: bindApiMethod<[], SettingsState>("getSettings", {
    command: "get_settings",
    useFallback: true,
    fallbackValue: {
      cadenceRoot: "",
      allegroExe: "",
      captureExe: "",
      aiProvider: "claude" as const,
      aiBaseUrl: "",
      aiApiKey: "",
      aiModel: "",
      closeAction: "ask" as const,
      pluginMarketplaceEnabled: true,
      edgeAutoHide: true,
      edgeAutoHideEdges: ["left", "right", "top"] as EdgeHideEdge[],
      edgeAutoHideTrigger: "hover" as const,
      edgeAutoHideDelayMs: 320,
      edgeAutoHideOnlyCompact: true
    }
  }),
  saveSettings: bindApiMethod<[Partial<SettingsState>], void>("saveSettings", {
    command: "save_settings",
    argKey: "patch"
  }),
  getCadenceEnv: bindApiMethod<[], LcscCadenceEnv>("getCadenceEnv", {
    command: "get_cadence_env",
    useFallback: true,
    fallbackValue: EMPTY_CADENCE_ENV
  }),
  switchCadenceVersion: bindApiMethod<[{ root: string }], LcscCadenceEnv>("switchCadenceVersion", {
    command: "switch_cadence_version",
    argKey: "payload"
  }),
  autoDetectAllegro: bindApiMethod<[AutoDetectAllegroOptions], AutoDetectAllegroResult>(
    "autoDetectAllegro",
    { command: "auto_detect_allegro", argKey: "payload" }
  ),
  autoDetectCapture: bindApiMethod<[AutoDetectAllegroOptions], AutoDetectAllegroResult>(
    "autoDetectCapture",
    { command: "auto_detect_capture", argKey: "payload" }
  ),
  getSystemFontFamilies: bindApiMethod<[], SystemFontFamiliesResult>("getSystemFontFamilies", {
    command: "get_system_font_families",
    useFallback: true,
    fallbackValue: { fonts: [] }
  }),
  pickExecutable: bindApiMethod<[], string | null>("pickExecutable", {
    useFallback: true,
    fallbackValue: null,
    tauriFallback: pickExecutableTauri
  }),
  pickBmp: bindApiMethod<[], string | null>("pickBmp", {
    useFallback: true,
    fallbackValue: null,
    tauriFallback: pickBmpTauri
  }),
  pickSilkImage: bindApiMethod<[], string | null>("pickSilkImage", {
    useFallback: true,
    fallbackValue: null,
    tauriFallback: pickSilkImageTauri
  }),
  pickDirectory: bindApiMethod<[], string | null>("pickDirectory", {
    useFallback: true,
    fallbackValue: null,
    tauriFallback: pickDirectoryTauri
  }),
  pickOlbFile: bindApiMethod<[], string | null>("pickOlbFile", {
    useFallback: true,
    fallbackValue: null,
    tauriFallback: pickOlbFileTauri
  }),
  pickSkillFile: bindApiMethod<[], string | null>("pickSkillFile", {
    useFallback: true,
    fallbackValue: null,
    tauriFallback: pickSkillFileTauri
  }),
  pickEnvFile: bindApiMethod<[], string | null>("pickEnvFile", {
    useFallback: true,
    fallbackValue: null,
    tauriFallback: pickEnvFileTauri
  }),
  pickPcbFile: bindApiMethod<[], string | null>("pickPcbFile", {
    useFallback: true,
    fallbackValue: null,
    tauriFallback: pickPcbFileTauri
  }),
  pickDsnFile: bindApiMethod<[], string | null>("pickDsnFile", {
    useFallback: true,
    fallbackValue: null,
    tauriFallback: pickDsnFileTauri
  }),
  pickSaveHtmlPath: bindApiMethod<[string?], string | null>("pickSaveHtmlPath", {
    useFallback: true,
    fallbackValue: null,
    tauriFallback: pickSaveHtmlPathTauri
  }),
  pickSaveJsonPath: bindApiMethod<[string?], string | null>("pickSaveJsonPath", {
    useFallback: true,
    fallbackValue: null,
    tauriFallback: pickSaveJsonPathTauri
  }),
  pickSaveDiagnosticZipPath: bindApiMethod<[string?], string | null>("pickSaveDiagnosticZipPath", {
    useFallback: true,
    fallbackValue: null,
    tauriFallback: pickSaveDiagnosticZipPathTauri
  }),
  writeTextFile: bindApiMethod<[{ path: string; content: string }], void>("writeTextFile", {
    tauriFallback: writeTextFileTauri
  }),
  getWindowState: bindApiMethod<[], WindowState>("getWindowState", {
    command: "get_window_state",
    useFallback: true,
    fallbackValue: { alwaysOnTop: false },
    tauriFallback: getTauriWindowState
  }),
  setAlwaysOnTop: bindApiMethod<[boolean], WindowState>("setAlwaysOnTop", {
    command: "set_always_on_top",
    argKey: "value",
    tauriFallback: (...args) => setTauriAlwaysOnTop(Boolean(args[0]))
  }),
  getEdgeHideState: bindApiMethod<[], EdgeHideStateSnapshot>("getEdgeHideState", {
    command: "get_edge_hide_state",
    useFallback: true,
    fallbackValue: {
      enabled: true,
      phase: "idle",
      edge: null,
      trigger: "hover",
      suspended: false
    }
  }),
  setEdgeHideHold: bindApiMethod<[boolean], void>("setEdgeHideHold", {
    command: "set_edge_hide_hold",
    argKey: "held",
    useFallback: true,
    fallbackValue: undefined
  }),
  revealEdgeHiddenWindow: bindApiMethod<[], void>("revealEdgeHiddenWindow", {
    command: "reveal_edge_hidden_window",
    useFallback: true,
    fallbackValue: undefined
  }),
  undockEdgeHiddenWindow: bindApiMethod<[], void>("undockEdgeHiddenWindow", {
    command: "undock_edge_hidden_window",
    useFallback: true,
    fallbackValue: undefined
  }),
  minimizeWindow: bindApiMethod<[], void>("minimizeWindow", {
    command: "minimize_window",
    tauriFallback: () => minimizeTauriWindow()
  }),
  closeWindow: bindApiMethod<[], void>("closeWindow", {
    command: "close_window",
    tauriFallback: () => closeTauriWindow()
  }),
  hideToTray: bindApiMethod<[], void>("hideToTray", {
    command: "hide_to_tray",
    useFallback: true,
    fallbackValue: undefined
  }),
  quitApp: bindApiMethod<[], void>("quitApp", {
    command: "quit_app",
    useFallback: true,
    fallbackValue: undefined
  }),
  setTrayLanguage: bindApiMethod<[string], void>("setTrayLanguage", {
    command: "set_tray_language",
    argKey: "language",
    useFallback: true,
    fallbackValue: undefined
  }),
  setWindowSize: bindApiMethod<[SetWindowSizePayload], void>("setWindowSize", {
    command: "set_window_size",
    argKey: "payload",
    useFallback: true,
    fallbackValue: undefined
  }),
  setWindowZoom: bindApiMethod<[number], void>("setWindowZoom", {
    command: "set_window_zoom",
    argKey: "value",
    useFallback: true,
    fallbackValue: undefined
  }),
  setWindowAppearance: bindApiMethod<[SetWindowAppearancePayload], WindowAppearanceResult>(
    "setWindowAppearance",
    {
      command: "set_window_appearance",
      argKey: "payload",
      useFallback: true,
      fallbackValue: {
        nativeShadow: false,
        nativeCorners: false,
        nativeBorder: false,
        cornerRadiusPx: 0
      }
    }
  ),
  getResourceUpdateStatus: bindApiMethod<[], ResourceUpdateStatus>("getResourceUpdateStatus", {
    command: "get_resource_update_status",
    useFallback: true,
    fallbackValue: {
      enabled: false,
      phase: "disabled",
      message: "App updater is unavailable in browser preview mode.",
      reason: "browser-preview",
      currentVersion: import.meta.env.PACKAGE_VERSION,
      releaseUrl: DEFAULT_GITHUB_RELEASES_URL,
      currentReleaseUrl: DEFAULT_GITHUB_RELEASES_URL,
      canCheck: false,
      canDownload: false,
      canApply: false
    }
  }),
  checkForResourceUpdates: bindApiMethod<[], ResourceUpdateStatus>("checkForResourceUpdates", {
    command: "check_for_resource_updates",
    useFallback: true,
    fallbackValue: {
      enabled: false,
      phase: "disabled",
      message: "App updater is unavailable in browser preview mode.",
      reason: "browser-preview",
      canCheck: false,
      canDownload: false,
      canApply: false
    }
  }),
  downloadResourceUpdate: bindApiMethod<[], ResourceUpdateStatus>("downloadResourceUpdate", {
    command: "download_resource_update",
    useFallback: true,
    fallbackValue: {
      enabled: false,
      phase: "disabled",
      message: "App updater is unavailable in browser preview mode.",
      reason: "browser-preview",
      canCheck: false,
      canDownload: false,
      canApply: false
    }
  }),
  applyResourceUpdate: bindApiMethod<[], ResourceUpdateStatus>("applyResourceUpdate", {
    command: "apply_resource_update",
    useFallback: true,
    fallbackValue: {
      enabled: false,
      phase: "disabled",
      message: "App updater is unavailable in browser preview mode.",
      reason: "browser-preview",
      canCheck: false,
      canDownload: false,
      canApply: false
    }
  }),
  saveTempSilkBmp: bindApiMethod<[{ bytes: number[] }], SaveTempSilkBmpResult>("saveTempSilkBmp", {
    command: "save_temp_silk_bmp",
    argKey: "payload"
  }),
  diagnose: bindApiMethod<[], DiagnoseResult>("diagnose", { command: "diagnose" }),
  exportDiagnosticBundle: bindApiMethod<
    [ExportDiagnosticBundlePayload],
    ExportDiagnosticBundleResult
  >("exportDiagnosticBundle", {
    command: "export_diagnostic_bundle",
    argKey: "payload"
  }),
  getBridgeStatus: bindApiMethod<[], BridgeStatus>("getBridgeStatus", {
    command: "get_bridge_status"
  }),
  setAllegroBridgeTargetPort: bindApiMethod<[{ port?: number | null }], BridgeStatus>(
    "setAllegroBridgeTargetPort",
    { command: "set_allegro_bridge_target_port", argKey: "payload" }
  ),
  getCaptureBridgeStatus: bindApiMethod<[], CaptureBridgeStatus>("getCaptureBridgeStatus", {
    command: "get_capture_bridge_status"
  }),
  setCaptureActiveDesign: bindApiMethod<[{ path?: string | null }], CaptureBridgeStatus>(
    "setCaptureActiveDesign",
    { command: "set_capture_active_design", argKey: "payload" }
  ),
  runInstall: bindApiMethod<[RunInstallPayload?], InstallResult>("runInstall", {
    command: "run_install",
    argKey: "payload"
  }),
  capturePing: bindApiMethod<[], BridgeCommandResult>("capturePing", {
    command: "capture_ping"
  }),
  openLocalPath: bindApiMethod<[{ path: string }], void>("openLocalPath", {
    command: "open_local_path",
    argKey: "payload"
  }),
  openExternalUrl: openExternalUrlDirect,
  onLog: bindSubscriptionMethod<unknown>("onLog", "allegro:log"),
  onResourceUpdateStatus: bindSubscriptionMethod<unknown>(
    "onResourceUpdateStatus",
    "resource-update:status"
  ),
  onAllegroBridgeEvent: bindSubscriptionMethod<BridgeEventEnvelope>(
    "onAllegroBridgeEvent",
    "bridge://allegro-event"
  ),
  onCaptureBridgeEvent: bindSubscriptionMethod<BridgeEventEnvelope>(
    "onCaptureBridgeEvent",
    "bridge://capture-event"
  ),
  onCloseConfirmRequested: bindSubscriptionMethod<unknown>(
    "onCloseConfirmRequested",
    "window://close-confirm-requested"
  ),
  onEdgeHideState: bindSubscriptionMethod<EdgeHideStateSnapshot>(
    "onEdgeHideState",
    "window://edge-hide-state"
  ),
  onSettingsUpdated: bindSubscriptionMethod<Partial<SettingsState>>(
    "onSettingsUpdated",
    "settings://updated"
  )
};
