import type {
  LayerViewConductiveLayer,
  LayerViewProcessMatrix
} from "@/features/boomflow/generated";
import type { LayerViewPrefs } from "@/features/boomflow/stores/layer-view-store";
import type { BuiltinColorPresetId } from "@/features/boomflow/types";

export interface QuickColorPresetItem {
  id: BuiltinColorPresetId;
  nameKey: string;
  swatches: [string, string, string, string, string, string];
  defaultGndIndex: number;
}

export const QUICK_COLOR_PRESETS: readonly QuickColorPresetItem[] = [
  {
    id: "ad",
    nameKey: "colorPopover.presets.ad",
    swatches: ["#D80515", "#0070DF", "#E28012", "#00A200", "#FFFF00", "#FF00FF"],
    defaultGndIndex: 34
  },
  {
    id: "kicad",
    nameKey: "colorPopover.presets.kicad",
    swatches: ["#FC4E5A", "#3398FF", "#00A200", "#EF9B3F", "#FFFF8C", "#F0F000"],
    defaultGndIndex: 34
  },
  {
    id: "lceda",
    nameKey: "colorPopover.presets.lceda",
    swatches: ["#FF0000", "#3398FF", "#00D79B", "#EF9B3F", "#F0F000", "#F200F2"],
    defaultGndIndex: 34
  },
  {
    id: "pads-green",
    nameKey: "colorPopover.presets.padsGreen",
    swatches: ["#00DD00", "#D80515", "#01C0E9", "#EF9B3F", "#FFFFFF", "#D9D9D9"],
    defaultGndIndex: 34
  },
  {
    id: "pads-red",
    nameKey: "colorPopover.presets.padsRed",
    swatches: ["#D80515", "#00DD00", "#01C0E9", "#CA856A", "#FFFFFF", "#D7D700"],
    defaultGndIndex: 34
  },
  {
    id: "allegro-soft",
    nameKey: "colorPopover.presets.allegroSoft",
    swatches: ["#00F4B1", "#62B0FE", "#FC7A84", "#F2B068", "#FFFFFF", "#FFFF8C"],
    defaultGndIndex: 34
  }
];

export type ProcessRowKind = keyof LayerViewProcessMatrix;

export const PROCESS_MATRIX_KINDS: readonly ProcessRowKind[] = [
  "silk",
  "soldermask",
  "pastemask",
  "assembly",
  "placeBound"
];

export function getProcessLayerPaths(kind: ProcessRowKind, side: "TOP" | "BOTTOM"): string[] {
  switch (kind) {
    case "silk":
      return [
        `PACKAGE GEOMETRY/SILKSCREEN_${side}`,
        `BOARD GEOMETRY/SILKSCREEN_${side}`,
        `REF DES/SILKSCREEN_${side}`
      ];
    case "soldermask":
      return [
        `PIN/SOLDERMASK_${side}`,
        `PACKAGE GEOMETRY/SOLDERMASK_${side}`,
        `BOARD GEOMETRY/SOLDERMASK_${side}`,
        `VIA CLASS/SOLDERMASK_${side}`
      ];
    case "pastemask":
      return [
        `PIN/PASTEMASK_${side}`,
        `PACKAGE GEOMETRY/PASTEMASK_${side}`,
        `BOARD GEOMETRY/PASTEMASK_${side}`
      ];
    case "assembly":
      return [
        `PACKAGE GEOMETRY/ASSEMBLY_${side}`,
        `REF DES/ASSEMBLY_${side}`,
        `BOARD GEOMETRY/ASSEMBLY_${side}`
      ];
    case "placeBound":
      return [`PACKAGE GEOMETRY/PLACE_BOUND_${side}`];
  }
}

export interface HotkeyGroupSpec {
  id: "layers" | "actions" | "overlays";
  titleKey: string;
  actions: readonly string[];
}

export const LAYER_HOTKEY_GROUPS: readonly HotkeyGroupSpec[] = [
  {
    id: "layers",
    titleKey: "hotkeys.groups.layers",
    actions: [
      "layer:0",
      "layer:1",
      "layer:2",
      "layer:3",
      "layer:4",
      "layer:5",
      "layer:6",
      "layer:7",
      "layer:8",
      "layer:bot"
    ]
  },
  {
    id: "actions",
    titleKey: "hotkeys.groups.actions",
    actions: [
      "step:prev",
      "step:next",
      "preset:swap",
      "history:undo",
      "preset:all_etch",
      "preset:global_on"
    ]
  },
  {
    id: "overlays",
    titleKey: "hotkeys.groups.overlays",
    actions: ["overlay:silk", "film:prev", "film:next"]
  }
];

function formatExpandedPlusTenBadge(base: string, plusTenMod: "Alt" | "Ctrl"): string {
  const trimmed = base.trim();
  if (/^(?:Num)?[1-9]$/i.test(trimmed)) {
    return `${plusTenMod}+${trimmed}`;
  }
  const altMatch = /^Alt\+((?:Num)?[1-9])$/i.exec(trimmed);
  if (altMatch) {
    return `Alt+Shift+${altMatch[1]}`;
  }
  return "";
}

export function getLayerHotkeyBadge(
  layer: LayerViewConductiveLayer,
  layers: readonly LayerViewConductiveLayer[],
  prefs: LayerViewPrefs
): string {
  if (!prefs.hotkeyEnabled) return "";
  const map = new Map<string, string>();
  for (const b of prefs.bindings) {
    if (b.shortcut) map.set(b.action, b.shortcut);
  }
  const total = layers.length;
  const isBottom = total > 0 && layer.index === total - 1;
  const botShortcut = map.get("layer:bot") ?? "";

  const plusTenMod = prefs.respectAllegroEnv ? "Alt" : "Ctrl";

  if (prefs.signalOnly) {
    if (layer.isPlane) {
      return isBottom ? botShortcut : "";
    }
    let signalRank = 0;
    for (const item of layers) {
      if (item.index === layer.index) break;
      if (!item.isPlane) signalRank += 1;
    }
    if (signalRank < 9) {
      const direct = map.get(`layer:${signalRank}`) ?? "";
      if (direct) return direct;
    } else if (signalRank < 18 && prefs.numpadPlusTen) {
      const expanded = formatExpandedPlusTenBadge(map.get(`layer:${signalRank - 9}`) ?? "", plusTenMod);
      if (expanded) return expanded;
    }
    return isBottom ? botShortcut : "";
  }

  if (layer.index < 9) {
    const direct = map.get(`layer:${layer.index}`) ?? "";
    if (direct) return direct;
  } else if (layer.index < 18 && prefs.numpadPlusTen) {
    if (isBottom && botShortcut) return botShortcut;
    const expanded = formatExpandedPlusTenBadge(map.get(`layer:${layer.index - 9}`) ?? "", plusTenMod);
    if (expanded) return expanded;
  }
  return isBottom ? botShortcut : "";
}

export function resolveHotkeyLayerName(
  action: string,
  layers: readonly LayerViewConductiveLayer[],
  signalOnly: boolean
): string {
  if (layers.length === 0) return "";
  if (action === "layer:bot") {
    return layers[layers.length - 1]?.name ?? "";
  }
  if (action.startsWith("layer:")) {
    const idx = Number.parseInt(action.slice(6), 10);
    if (!Number.isFinite(idx) || idx < 0) return "";
    if (signalOnly) {
      const signals = layers.filter((l) => !l.isPlane);
      return signals[idx]?.name ?? "";
    }
    return layers[idx]?.name ?? "";
  }
  return "";
}

export type LayerShortcutCaptureResult =
  | { kind: "ignore" }
  | { kind: "cancel" }
  | { kind: "clear" }
  | { kind: "error"; reason: "need_modifier" | "reserved" | "unsupported" }
  | { kind: "ok"; shortcut: string };

const CODE_TO_TOKEN: Record<string, { label: string; allowUnmodified?: boolean }> = {
  NumpadAdd: { label: "Num+", allowUnmodified: true },
  NumpadSubtract: { label: "Num-", allowUnmodified: true },
  NumpadMultiply: { label: "Num*", allowUnmodified: true },
  NumpadDivide: { label: "Num/", allowUnmodified: true },
  NumpadDecimal: { label: "Num.", allowUnmodified: true },
  PageUp: { label: "PageUp" },
  PageDown: { label: "PageDown" },
  Minus: { label: "-", allowUnmodified: true },
  Equal: { label: "=", allowUnmodified: true },
  BracketLeft: { label: "[" },
  BracketRight: { label: "]" },
  Semicolon: { label: ";" },
  Quote: { label: "'" },
  Comma: { label: "," },
  Period: { label: "." },
  Slash: { label: "/" },
  Backquote: { label: "~", allowUnmodified: true },
  Backslash: { label: "\\" }
};

export function keyboardEventToLayerShortcut(event: KeyboardEvent): LayerShortcutCaptureResult {
  const code = event.code || "";
  if (code === "Escape") {
    return { kind: "cancel" };
  }
  if (code === "Backspace" && !event.ctrlKey && !event.altKey && !event.shiftKey && !event.metaKey) {
    return { kind: "clear" };
  }
  if (
    code === "ControlLeft" ||
    code === "ControlRight" ||
    code === "AltLeft" ||
    code === "AltRight" ||
    code === "ShiftLeft" ||
    code === "ShiftRight" ||
    code === "MetaLeft" ||
    code === "MetaRight"
  ) {
    return { kind: "ignore" };
  }
  if (event.metaKey) {
    return { kind: "error", reason: "reserved" };
  }

  let keyLabel: string | null = null;
  let allowUnmodified = false;

  if (/^Key[A-Z]$/.test(code)) {
    keyLabel = code.slice(3);
  } else if (/^Digit[0-9]$/.test(code)) {
    keyLabel = code.slice(5);
    allowUnmodified = true;
  } else if (/^F([1-9]|1[0-2])$/.test(code)) {
    keyLabel = code;
    allowUnmodified = true;
  } else if (/^Numpad[0-9]$/.test(code)) {
    keyLabel = `Num${code.slice(6)}`;
    allowUnmodified = true;
  } else if (CODE_TO_TOKEN[code]) {
    keyLabel = CODE_TO_TOKEN[code].label;
    allowUnmodified = Boolean(CODE_TO_TOKEN[code].allowUnmodified);
  }

  if (!keyLabel) {
    return { kind: "error", reason: "unsupported" };
  }

  if (!allowUnmodified && !event.ctrlKey && !event.altKey) {
    return { kind: "error", reason: "need_modifier" };
  }

  if (event.altKey && !event.ctrlKey && !event.shiftKey && keyLabel === "F4") {
    return { kind: "error", reason: "reserved" };
  }

  const parts: string[] = [];
  if (event.ctrlKey) parts.push("Ctrl");
  if (event.altKey) parts.push("Alt");
  if (event.shiftKey) parts.push("Shift");
  parts.push(keyLabel);

  return { kind: "ok", shortcut: parts.join("+") };
}
