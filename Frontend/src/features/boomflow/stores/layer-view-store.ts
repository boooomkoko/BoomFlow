import { create } from "zustand";

import type {
  LayerViewContext,
  LayerViewHotkeyBindingInput,
  LayerViewHotkeyStatus
} from "@/features/boomflow/generated";

export type LayerHotkeyScope = "global" | "tool_only";

export interface SavedLayerSnapshot {
  id: string;
  name: string;
  layerIndices: number[];
  extraLayers: string[];
}

export interface LayerViewPrefs {
  hotkeyEnabled: boolean;
  hotkeyScope: LayerHotkeyScope;
  includeRefPlane: boolean;
  syncActiveLayer: boolean;
  signalOnly: boolean;
  numpadPlusTen: boolean;
  bindings: LayerViewHotkeyBindingInput[];
  snapshots: SavedLayerSnapshot[];
}

const STORAGE_KEY = "boomflow-layer-view-prefs-v1";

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
  return DEFAULT_LAYER_HOTKEY_BINDINGS.map((item) => ({ ...item }));
}

function loadPrefs(): LayerViewPrefs {
  const defaults: LayerViewPrefs = {
    hotkeyEnabled: true,
    hotkeyScope: "global",
    includeRefPlane: false,
    syncActiveLayer: false,
    signalOnly: false,
    numpadPlusTen: true,
    bindings: cloneDefaultBindings(),
    snapshots: []
  };
  if (typeof window === "undefined") return defaults;
  try {
    const raw = window.localStorage.getItem(STORAGE_KEY);
    if (!raw) return defaults;
    const parsed = JSON.parse(raw) as Partial<LayerViewPrefs>;
    const savedByAction = new Map<string, string>();
    if (Array.isArray(parsed.bindings)) {
      for (const b of parsed.bindings) {
        if (b && typeof b.action === "string" && typeof b.shortcut === "string") {
          savedByAction.set(b.action, b.shortcut);
        }
      }
    }
    const isLegacyNumpadDefaults = Object.entries(LEGACY_NUMPAD_DEFAULTS).every(
      ([act, sc]) => savedByAction.get(act) === sc
    );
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

    return {
      hotkeyEnabled: typeof parsed.hotkeyEnabled === "boolean" ? parsed.hotkeyEnabled : true,
      hotkeyScope: parsed.hotkeyScope === "tool_only" ? "tool_only" : "global",
      includeRefPlane: Boolean(parsed.includeRefPlane),
      syncActiveLayer: Boolean(parsed.syncActiveLayer),
      signalOnly: Boolean(parsed.signalOnly),
      numpadPlusTen: typeof parsed.numpadPlusTen === "boolean" ? parsed.numpadPlusTen : true,
      bindings: mergedBindings,
      snapshots
    };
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
      const next: LayerViewPrefs = { ...state.prefs, bindings: nextBindings };
      persistPrefs(next);
      return { prefs: next };
    }),

  resetDefaultBindings: () =>
    set((state) => {
      const next: LayerViewPrefs = { ...state.prefs, bindings: cloneDefaultBindings() };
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
