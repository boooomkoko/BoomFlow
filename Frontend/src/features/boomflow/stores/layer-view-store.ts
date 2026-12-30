import { create } from "zustand";

import type {
  LayerViewContext,
  LayerViewHotkeyBindingInput,
  LayerViewHotkeyStatus
} from "@/features/boomflow/generated";

export type LayerHotkeyScope = "global" | "tool_only";
export type LayerHotkeyPresetId = "smart" | "alt_safe" | "numpad_only";
export type LayerHotkeyPresetSelection = LayerHotkeyPresetId | "custom";

export interface SavedLayerSnapshot {
  id: string;
  name: string;
  layerIndices: number[];
  extraLayers: string[];
}

export interface LayerViewPrefs {
  hotkeyEnabled: boolean;
  hotkeyScope: LayerHotkeyScope;
  hotkeyPreset: LayerHotkeyPresetSelection;
  includeRefPlane: boolean;
  syncActiveLayer: boolean;
  signalOnly: boolean;
  numpadPlusTen: boolean;
  respectAllegroEnv: boolean;
  bindings: LayerViewHotkeyBindingInput[];
  snapshots: SavedLayerSnapshot[];
}

const STORAGE_KEY = "boomflow-layer-view-prefs-v1";
const HOTKEY_DEFAULT_OFF_MIGRATION_KEY = "boomflow.layer-view.migrated.hotkeyDefaultOff.v1";

export const DEFAULT_LAYER_HOTKEY_BINDINGS: readonly LayerViewHotkeyBindingInput[] = [
  { action: "layer:0", shortcut: "1" },
  { action: "layer:1", shortcut: "2" },
  { action: "layer:2", shortcut: "3" },
  { action: "layer:3", shortcut: "4" },
  { action: "layer:4", shortcut: "5" },
  { action: "layer:5", shortcut: "6" },
  { action: "layer:6", shortcut: "7" },
  { action: "layer:7", shortcut: "8" },
  { action: "layer:8", shortcut: "9" },
  { action: "layer:bot", shortcut: "0" },
  { action: "step:prev", shortcut: "-" },
  { action: "step:next", shortcut: "=" },
  { action: "preset:swap", shortcut: "Alt+Q" },
  { action: "history:undo", shortcut: "Alt+Z" },
  { action: "preset:all_etch", shortcut: "~" },
  { action: "preset:global_on", shortcut: "Alt+A" },
  { action: "overlay:silk", shortcut: "Alt+S" },
  { action: "film:prev", shortcut: "Alt+[" },
  { action: "film:next", shortcut: "Alt+]" }
];

export const ALT_SAFE_LAYER_HOTKEY_BINDINGS: readonly LayerViewHotkeyBindingInput[] = [
  { action: "layer:0", shortcut: "Alt+1" },
  { action: "layer:1", shortcut: "Alt+2" },
  { action: "layer:2", shortcut: "Alt+3" },
  { action: "layer:3", shortcut: "Alt+4" },
  { action: "layer:4", shortcut: "Alt+5" },
  { action: "layer:5", shortcut: "Alt+6" },
  { action: "layer:6", shortcut: "Alt+7" },
  { action: "layer:7", shortcut: "Alt+8" },
  { action: "layer:8", shortcut: "Alt+9" },
  { action: "layer:bot", shortcut: "Alt+0" },
  { action: "step:prev", shortcut: "Alt+-" },
  { action: "step:next", shortcut: "Alt+=" },
  { action: "preset:swap", shortcut: "Alt+Q" },
  { action: "history:undo", shortcut: "Alt+Z" },
  { action: "preset:all_etch", shortcut: "Alt+~" },
  { action: "preset:global_on", shortcut: "Alt+A" },
  { action: "overlay:silk", shortcut: "Alt+S" },
  { action: "film:prev", shortcut: "Alt+[" },
  { action: "film:next", shortcut: "Alt+]" }
];

export const NUMPAD_ONLY_LAYER_HOTKEY_BINDINGS: readonly LayerViewHotkeyBindingInput[] = [
  { action: "layer:0", shortcut: "Num1" },
  { action: "layer:1", shortcut: "Num2" },
  { action: "layer:2", shortcut: "Num3" },
  { action: "layer:3", shortcut: "Num4" },
  { action: "layer:4", shortcut: "Num5" },
  { action: "layer:5", shortcut: "Num6" },
  { action: "layer:6", shortcut: "Num7" },
  { action: "layer:7", shortcut: "Num8" },
  { action: "layer:8", shortcut: "Num9" },
  { action: "layer:bot", shortcut: "Num0" },
  { action: "step:prev", shortcut: "Num-" },
  { action: "step:next", shortcut: "Num+" },
  { action: "preset:swap", shortcut: "Alt+Q" },
  { action: "history:undo", shortcut: "Alt+Z" },
  { action: "preset:all_etch", shortcut: "Num*" },
  { action: "preset:global_on", shortcut: "Alt+A" },
  { action: "overlay:silk", shortcut: "Alt+S" },
  { action: "film:prev", shortcut: "Alt+[" },
  { action: "film:next", shortcut: "Alt+]" }
];

export const LAYER_HOTKEY_PRESETS: Record<
  LayerHotkeyPresetId,
  readonly LayerViewHotkeyBindingInput[]
> = {
  smart: DEFAULT_LAYER_HOTKEY_BINDINGS,
  alt_safe: ALT_SAFE_LAYER_HOTKEY_BINDINGS,
  numpad_only: NUMPAD_ONLY_LAYER_HOTKEY_BINDINGS
};

const PRESET_CHECK_ORDER: readonly LayerHotkeyPresetId[] = ["smart", "alt_safe", "numpad_only"];

export function detectLayerHotkeyPreset(
  bindings: readonly LayerViewHotkeyBindingInput[]
): LayerHotkeyPresetSelection {
  const byAction = new Map<string, string>();
  for (const item of bindings) {
    byAction.set(item.action, item.shortcut.trim().toLowerCase());
  }
  for (const presetId of PRESET_CHECK_ORDER) {
    const preset = LAYER_HOTKEY_PRESETS[presetId];
    const matches = preset.every(
      (item) => (byAction.get(item.action) ?? "") === item.shortcut.trim().toLowerCase()
    );
    if (matches) return presetId;
  }
  return "custom";
}

function clonePresetBindings(presetId: LayerHotkeyPresetId): LayerViewHotkeyBindingInput[] {
  return LAYER_HOTKEY_PRESETS[presetId].map((item) => ({ ...item }));
}

const LEGACY_NUMPAD_DEFAULTS: Record<string, string> = {
  "layer:0": "Num1",
  "layer:1": "Num2",
  "layer:2": "Num3",
  "layer:3": "Num4",
  "layer:4": "Num5",
  "layer:5": "Num6",
  "layer:6": "Num7",
  "layer:7": "Num8",
  "layer:8": "Num9",
  "layer:bot": "Num0",
  "step:prev": "Num-",
  "step:next": "Num+"
};

function cloneDefaultBindings(): LayerViewHotkeyBindingInput[] {
  return clonePresetBindings("smart");
}

function loadPrefs(): LayerViewPrefs {
  const defaults: LayerViewPrefs = {
    hotkeyEnabled: false,
    hotkeyScope: "global",
    hotkeyPreset: "smart",
    includeRefPlane: false,
    syncActiveLayer: false,
    signalOnly: false,
    numpadPlusTen: true,
    respectAllegroEnv: true,
    bindings: cloneDefaultBindings(),
    snapshots: []
  };
  if (typeof window === "undefined") return defaults;
  try {
    const raw = window.localStorage.getItem(STORAGE_KEY);
    if (!raw) {
      try {
        window.localStorage.setItem(HOTKEY_DEFAULT_OFF_MIGRATION_KEY, "1");
      } catch {
        // Ignore storage quota errors
      }
      return defaults;
    }
    const parsed = JSON.parse(raw) as Partial<LayerViewPrefs>;
    const savedByAction = new Map<string, string>();
    if (Array.isArray(parsed.bindings)) {
      for (const b of parsed.bindings) {
        if (b && typeof b.action === "string" && typeof b.shortcut === "string") {
          savedByAction.set(b.action, b.shortcut);
        }
      }
    }
    // Only auto-migrate pre-preset legacy Numpad defaults (when hotkeyPreset was never persisted).
    // Explicitly selecting `numpad_only` saves `hotkeyPreset: "numpad_only"` and is preserved intact.
    const isLegacyNumpadDefaults =
      parsed.hotkeyPreset === undefined &&
      Object.entries(LEGACY_NUMPAD_DEFAULTS).every(([act, sc]) => savedByAction.get(act) === sc);
    const isLegacyAllEtchAltA =
      savedByAction.get("preset:all_etch") === "Alt+A" && !savedByAction.has("preset:global_on");
    const mergedBindings = DEFAULT_LAYER_HOTKEY_BINDINGS.map((def) => {
      if (isLegacyNumpadDefaults && def.action in LEGACY_NUMPAD_DEFAULTS) {
        return { action: def.action, shortcut: def.shortcut };
      }
      if (isLegacyAllEtchAltA && (def.action === "preset:all_etch" || def.action === "preset:global_on")) {
        return { action: def.action, shortcut: def.shortcut };
      }
      return {
        action: def.action,
        shortcut: savedByAction.has(def.action) ? (savedByAction.get(def.action) ?? "") : def.shortcut
      };
    });
    const snapshots: SavedLayerSnapshot[] = Array.isArray(parsed.snapshots)
      ? parsed.snapshots
          .filter(
            (s): s is SavedLayerSnapshot =>
              Boolean(s) &&
              typeof s.id === "string" &&
              typeof s.name === "string" &&
              Array.isArray(s.layerIndices) &&
              Array.isArray(s.extraLayers)
          )
          .slice(0, 16)
      : [];

    const hotkeyScope: LayerHotkeyScope =
      parsed.hotkeyScope === "tool_only" ? "tool_only" : "global";
    const hotkeyPreset = detectLayerHotkeyPreset(mergedBindings);
    const signalOnly = Boolean(parsed.signalOnly);
    const numpadPlusTen =
      typeof parsed.numpadPlusTen === "boolean" ? parsed.numpadPlusTen : true;
    const respectAllegroEnv =
      typeof parsed.respectAllegroEnv === "boolean" ? parsed.respectAllegroEnv : true;
    let hotkeyEnabled =
      typeof parsed.hotkeyEnabled === "boolean" ? parsed.hotkeyEnabled : false;
    let migrated = false;

    if (window.localStorage.getItem(HOTKEY_DEFAULT_OFF_MIGRATION_KEY) !== "1") {
      try {
        window.localStorage.setItem(HOTKEY_DEFAULT_OFF_MIGRATION_KEY, "1");
      } catch {
        // Ignore storage quota errors
      }
      // Preserve existing users who actively customized hotkey settings; otherwise migrate
      // inherited old default-on prefs to the new default-off state once.
      const hasCustomizedHotkeySettings =
        hotkeyPreset !== "smart" ||
        hotkeyScope !== "global" ||
        signalOnly ||
        !numpadPlusTen ||
        !respectAllegroEnv;
      if (hotkeyEnabled && !hasCustomizedHotkeySettings) {
        hotkeyEnabled = false;
        migrated = true;
      }
    }

    const loaded: LayerViewPrefs = {
      hotkeyEnabled,
      hotkeyScope,
      hotkeyPreset,
      includeRefPlane: Boolean(parsed.includeRefPlane),
      syncActiveLayer: Boolean(parsed.syncActiveLayer),
      signalOnly,
      numpadPlusTen,
      respectAllegroEnv,
      bindings: mergedBindings,
      snapshots
    };

    if (migrated) {
      persistPrefs(loaded);
    }

    return loaded;
  } catch {
    return defaults;
  }
}

function persistPrefs(prefs: LayerViewPrefs): void {
  if (typeof window === "undefined") return;
  try {
    window.localStorage.setItem(STORAGE_KEY, JSON.stringify(prefs));
  } catch {
    // Ignore storage quota errors
  }
}

interface LayerViewStoreState {
  prefs: LayerViewPrefs;
  context: LayerViewContext | null;
  hotkeyStatus: LayerViewHotkeyStatus | null;
  recordingAction: string | null;
  updatePrefs: (patch: Partial<LayerViewPrefs>) => void;
  applyHotkeyPreset: (presetId: LayerHotkeyPresetId) => void;
  setBindingShortcut: (action: string, shortcut: string) => void;
  resetDefaultBindings: () => void;
  addSnapshot: (snapshot: SavedLayerSnapshot) => void;
  removeSnapshot: (id: string) => void;
  setContext: (context: LayerViewContext | null) => void;
  setHotkeyStatus: (status: LayerViewHotkeyStatus | null) => void;
  setRecordingAction: (action: string | null) => void;
}

export const useLayerViewStore = create<LayerViewStoreState>((set) => ({
  prefs: loadPrefs(),
  context: null,
  hotkeyStatus: null,
  recordingAction: null,

  updatePrefs: (patch) =>
    set((state) => {
      const next: LayerViewPrefs = { ...state.prefs, ...patch };
      persistPrefs(next);
      return { prefs: next };
    }),

  applyHotkeyPreset: (presetId) =>
    set((state) => {
      const nextBindings = clonePresetBindings(presetId);
      const next: LayerViewPrefs = {
        ...state.prefs,
        hotkeyPreset: presetId,
        bindings: nextBindings
      };
      persistPrefs(next);
      return { prefs: next };
    }),

  setBindingShortcut: (action, shortcut) =>
    set((state) => {
      const normalized = shortcut.trim();
      const nextBindings = state.prefs.bindings.map((item) => {
        if (item.action === action) {
          return { ...item, shortcut: normalized };
        }
        // Auto-clear conflicting duplicate shortcut on another action
        if (normalized && item.shortcut.toLowerCase() === normalized.toLowerCase()) {
          return { ...item, shortcut: "" };
        }
        return item;
      });
      const next: LayerViewPrefs = {
        ...state.prefs,
        hotkeyPreset: detectLayerHotkeyPreset(nextBindings),
        bindings: nextBindings
      };
      persistPrefs(next);
      return { prefs: next };
    }),

  resetDefaultBindings: () =>
    set((state) => {
      const next: LayerViewPrefs = {
        ...state.prefs,
        hotkeyPreset: "smart",
        bindings: cloneDefaultBindings()
      };
      persistPrefs(next);
      return { prefs: next };
    }),

  addSnapshot: (snapshot) =>
    set((state) => {
      const next: LayerViewPrefs = {
        ...state.prefs,
        snapshots: [snapshot, ...state.prefs.snapshots].slice(0, 16)
      };
      persistPrefs(next);
      return { prefs: next };
    }),

  removeSnapshot: (id) =>
    set((state) => {
      const next: LayerViewPrefs = {
        ...state.prefs,
        snapshots: state.prefs.snapshots.filter((s) => s.id !== id)
      };
      persistPrefs(next);
      return { prefs: next };
    }),

  setContext: (context) => set({ context }),
  setHotkeyStatus: (hotkeyStatus) => set({ hotkeyStatus }),
  setRecordingAction: (recordingAction) => set({ recordingAction })
}));
