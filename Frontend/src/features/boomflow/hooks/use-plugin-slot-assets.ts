import { useEffect, useMemo, useState } from "react";

import {
  boomflowApi,
  type RegisteredAssetDto
} from "@/features/boomflow/api/boomflow-api";
import type { AllegroShortcutTemplatePack } from "@/features/boomflow/data/allegro-shortcut-presets";
import type {
  DesignQaThresholds,
  QuickExportFabDrawingOptions
} from "@/features/boomflow/generated";
import type { BomExportFormat, BomExportMode, BomNcMode } from "@/features/boomflow/lib/bom-export";
import { useAppStore } from "@/features/boomflow/store";
import { useInstalledPluginsStore } from "@/features/boomflow/stores/installed-plugins-store";
import type {
  QuickExportFabPreset,
  QuickExportGerberFormat,
  QuickExportNamingOptions
} from "@/features/boomflow/types";
import type { QuickExportUiConfig } from "@/features/boomflow/views/quick-export/quick-export-presets";

export type PluginAssetSlot =
  | "colorTheme"
  | "envShortcuts"
  | "fabPreset"
  | "qaProfile"
  | "bomTemplate";

export function usePluginSlotAssets(slot: PluginAssetSlot): {
  assets: RegisteredAssetDto[];
  loading: boolean;
} {
  const pluginMarketplaceEnabled = useAppStore((s) => s.form.pluginMarketplaceEnabled);
  const plugins = useInstalledPluginsStore((s) => s.plugins);
  const safeMode = useInstalledPluginsStore((s) => s.safeMode);
  const [assets, setAssets] = useState<RegisteredAssetDto[]>([]);
  const [loading, setLoading] = useState(false);

  const pluginSignature = useMemo(
    () => plugins.map((p) => `${p.pluginId}:${p.version}:${p.status}`).join("|"),
    [plugins]
  );

  useEffect(() => {
    if (!pluginMarketplaceEnabled) {
      setAssets([]);
      setLoading(false);
      return;
    }
    let active = true;
    setLoading(true);
    boomflowApi
      .pluginAssetsList({ slot })
      .then((list) => {
        if (!active) return;
        setAssets(Array.isArray(list) ? list.filter((a) => a.valid) : []);
      })
      .catch(() => {
        if (!active) return;
        setAssets([]);
      })
      .finally(() => {
        if (active) setLoading(false);
      });
    return () => {
      active = false;
    };
  }, [slot, pluginSignature, safeMode, pluginMarketplaceEnabled]);

  return { assets, loading };
}

// ============================================================================
// 1. colorTheme Adapter -> Allegro 192-palette entries & swatches
// ============================================================================

const ALLEGRO_PALETTE_ANCHORS: ReadonlyArray<{ idx: number; rgb: [number, number, number] }> = [
  { idx: 1, rgb: [255, 0, 0] },
  { idx: 6, rgb: [0, 255, 255] },
  { idx: 10, rgb: [0, 128, 128] },
  { idx: 15, rgb: [128, 128, 128] },
  { idx: 17, rgb: [255, 255, 0] },
  { idx: 21, rgb: [216, 5, 21] },
  { idx: 22, rgb: [226, 128, 18] },
  { idx: 23, rgb: [141, 110, 99] },
  { idx: 25, rgb: [0, 162, 0] },
  { idx: 26, rgb: [188, 170, 164] },
  { idx: 27, rgb: [123, 31, 162] },
  { idx: 28, rgb: [0, 112, 223] },
  { idx: 31, rgb: [84, 110, 122] },
  { idx: 33, rgb: [0, 200, 83] },
  { idx: 34, rgb: [96, 125, 139] },
  { idx: 37, rgb: [252, 78, 90] },
  { idx: 38, rgb: [239, 155, 63] },
  { idx: 39, rgb: [215, 215, 0] },
  { idx: 41, rgb: [0, 221, 0] },
  { idx: 42, rgb: [0, 215, 155] },
  { idx: 43, rgb: [1, 192, 233] },
  { idx: 44, rgb: [51, 152, 255] },
  { idx: 46, rgb: [171, 71, 188] },
  { idx: 47, rgb: [242, 0, 242] },
  { idx: 48, rgb: [179, 136, 255] },
  { idx: 50, rgb: [144, 164, 174] },
  { idx: 53, rgb: [252, 122, 132] },
  { idx: 54, rgb: [242, 176, 104] },
  { idx: 55, rgb: [240, 240, 0] },
  { idx: 58, rgb: [0, 244, 177] },
  { idx: 60, rgb: [98, 176, 254] },
  { idx: 64, rgb: [255, 64, 129] },
  { idx: 65, rgb: [255, 0, 255] },
  { idx: 66, rgb: [207, 216, 220] },
  { idx: 71, rgb: [255, 255, 140] },
  { idx: 75, rgb: [176, 190, 197] },
  { idx: 82, rgb: [255, 255, 255] }
];

function hexToRgb(hex: string): [number, number, number] | null {
  const cleaned = hex.trim().replace(/^#/, "");
  if (!/^[0-9a-fA-F]{6}$/.test(cleaned)) return null;
  return [
    parseInt(cleaned.slice(0, 2), 16),
    parseInt(cleaned.slice(2, 4), 16),
    parseInt(cleaned.slice(4, 6), 16)
  ];
}

function nearestAllegroColorIndex(hex: string): number {
  const rgb = hexToRgb(hex);
  if (!rgb) return 21;
  let bestIdx = 21;
  let bestDist = Number.POSITIVE_INFINITY;
  for (const anchor of ALLEGRO_PALETTE_ANCHORS) {
    const dr = rgb[0] - anchor.rgb[0];
    const dg = rgb[1] - anchor.rgb[1];
    const db = rgb[2] - anchor.rgb[2];
    const dist = dr * dr * 0.3 + dg * dg * 0.59 + db * db * 0.11;
    if (dist < bestDist) {
      bestDist = dist;
      bestIdx = anchor.idx;
    }
  }
  return bestIdx;
}

export interface PluginColorThemeModel {
  assetKey: string;
  pluginId: string;
  pluginVersion: string;
  name: string;
  layerCount: number;
  entries: string;
  swatches: string[];
}

export function adaptColorThemeAsset(asset: RegisteredAssetDto): PluginColorThemeModel | null {
  if (!asset.data || typeof asset.data !== "object") return null;
  const obj = asset.data as Record<string, unknown>;
  const rawLayers = obj.layers;
  if (!rawLayers || typeof rawLayers !== "object" || Array.isArray(rawLayers)) {
    return null;
  }
  const layerMap = rawLayers as Record<string, unknown>;
  const entryPairs: string[] = [];
  const hexByUpper: Record<string, string> = {};

  for (const [layerPath, rawVal] of Object.entries(layerMap)) {
    if (typeof rawVal === "string" && hexToRgb(rawVal)) {
      const idx = nearestAllegroColorIndex(rawVal);
      entryPairs.push(`${layerPath}=${idx}`);
      hexByUpper[layerPath.toUpperCase()] = rawVal;
    } else if (typeof rawVal === "number" && Number.isFinite(rawVal) && rawVal >= 1 && rawVal <= 192) {
      entryPairs.push(`${layerPath}=${Math.round(rawVal)}`);
    }
  }

  if (entryPairs.length === 0) return null;

  const pickHex = (keys: string[], fallback: string): string => {
    for (const k of keys) {
      if (hexByUpper[k]) return hexByUpper[k];
    }
    return fallback;
  };

  const swatches = [
    pickHex(["ETCH/TOP"], "#FF3B30"),
    pickHex(["ETCH/BOTTOM"], "#2D7FF9"),
    pickHex(["ETCH/INNER1", "ETCH/IN1"], "#D4A017"),
    pickHex(["ETCH/INNER2", "ETCH/IN2"], "#2ECC71"),
    pickHex(["PACKAGE GEOMETRY/SILKSCREEN_TOP", "REF DES/SILKSCREEN_TOP"], "#FFEB3B"),
    pickHex(["BOARD GEOMETRY/DESIGN_OUTLINE", "BOARD GEOMETRY/OUTLINE", "ETCH/GND"], "#E040FB")
  ];

  return {
    assetKey: `${asset.pluginId}:${asset.assetId}`,
    pluginId: asset.pluginId,
    pluginVersion: asset.pluginVersion,
    name: (typeof obj.name === "string" && obj.name.trim()) || asset.label || asset.assetId,
    layerCount: entryPairs.length,
    entries: entryPairs.join("|"),
    swatches
  };
}

// ============================================================================
// 2. envShortcuts Adapter -> AllegroShortcutTemplatePack
// ============================================================================

const CANONICAL_ALLEGRO_COMMANDS: Record<
  string,
  { command: string; descZh: string; descEn: string }
> = {
  "allegro.route.connect": { command: "add connect", descZh: "走线", descEn: "Add Connect" },
  "allegro.edit.move": { command: "move", descZh: "移动", descEn: "Move" },
  "allegro.edit.slide": { command: "slide", descZh: "推挤滑线", descEn: "Slide" },
  "allegro.edit.delete": { command: "delete", descZh: "删除", descEn: "Delete" },
  "allegro.edit.copy": { command: "copy", descZh: "复制", descEn: "Copy" },
  "allegro.edit.rotate90": { command: "iangle 90", descZh: "旋转 90°", descEn: "Rotate 90°" },
  "allegro.edit.mirror": { command: "mirror", descZh: "镜像换层", descEn: "Mirror" },
  "allegro.route.addVia": { command: "pop bbdrill", descZh: "打孔", descEn: "Add Via" },
  "allegro.view.toggleUnits": { command: "change", descZh: "单位/属性切换", descEn: "Toggle Units / Change" },
  "allegro.grid.cycle": { command: "grid toggle", descZh: "网格开关", descEn: "Toggle Grid" },
  "allegro.view.zoomFit": { command: "zoom fit", descZh: "全屏适配", descEn: "Zoom Fit" },
  "allegro.edit.measure": { command: "show measure", descZh: "测距", descEn: "Measure" },
  "allegro.layer.singleLayerToggle": { command: "color192", descZh: "层显控制", descEn: "Color / Layer View" },
  "allegro.view.clearFilter": { command: "done", descZh: "完成/清滤", descEn: "Done / Clear Filter" },
  "allegro.view.highlightNet": { command: "hilight", descZh: "高亮网络", descEn: "Highlight Net" },
  "allegro.view.dehighlightAll": { command: "dehilight all", descZh: "取消高亮", descEn: "Dehighlight All" },
  "allegro.view.toggleRatsnest": { command: "rats all", descZh: "飞线切换", descEn: "Toggle Ratsnest" }
};

function normalizeShortcutKeyToAllegro(rawKey: string): {
  key: string;
  kind: "funckey" | "alias";
} {
  const trimmed = rawKey.trim();
  const ctrlMatch = /^ctrl\+(.+)$/i.exec(trimmed);
  if (ctrlMatch) {
    return { key: `~${ctrlMatch[1].toUpperCase()}`, kind: "alias" };
  }
  const shiftMatch = /^shift\+([a-z])$/i.exec(trimmed);
  if (shiftMatch) {
    return { key: shiftMatch[1].toUpperCase(), kind: "funckey" };
  }
  const altMatch = /^alt\+(.+)$/i.exec(trimmed);
  if (altMatch) {
    return { key: `A${altMatch[1].toUpperCase()}`, kind: "alias" };
  }
  if (/^f\d+$/i.test(trimmed)) {
    return { key: trimmed.toUpperCase(), kind: "alias" };
  }
  return { key: trimmed, kind: "funckey" };
}

export interface PluginShortcutPackModel {
  assetKey: string;
  pluginId: string;
  pluginVersion: string;
  pack: AllegroShortcutTemplatePack;
}

export function adaptEnvShortcutsAsset(asset: RegisteredAssetDto): PluginShortcutPackModel | null {
  if (!asset.data || typeof asset.data !== "object") return null;
  const obj = asset.data as Record<string, unknown>;
  const rawBindings = obj.bindings;
  if (!Array.isArray(rawBindings) || rawBindings.length === 0) return null;

  const items: AllegroShortcutTemplatePack["items"] = [];
  for (const b of rawBindings) {
    if (!b || typeof b !== "object") continue;
    const rec = b as Record<string, unknown>;
    const rawKey = typeof rec.key === "string" ? rec.key.trim() : "";
    const commandId = typeof rec.commandId === "string" ? rec.commandId.trim() : "";
    const explicitCmd = typeof rec.command === "string" ? rec.command.trim() : "";
    if (!rawKey || (!commandId && !explicitCmd)) continue;

    const mapped = CANONICAL_ALLEGRO_COMMANDS[commandId];
    const resolvedCmd = explicitCmd || mapped?.command || commandId;
    const { key, kind } = normalizeShortcutKeyToAllegro(rawKey);
    items.push({
      kind: rec.kind === "alias" || rec.kind === "funckey" ? rec.kind : kind,
      key,
      command: resolvedCmd,
      comment: `${asset.pluginId}: ${commandId || resolvedCmd}`,
      descZh: mapped?.descZh ?? commandId,
      descEn: mapped?.descEn ?? commandId
    });
  }

  if (items.length === 0) return null;

  const packName = (typeof obj.name === "string" && obj.name.trim()) || asset.label || asset.assetId;
  return {
    assetKey: `${asset.pluginId}:${asset.assetId}`,
    pluginId: asset.pluginId,
    pluginVersion: asset.pluginVersion,
    pack: {
      id: `plugin:${asset.pluginId}:${asset.assetId}`,
      nameZh: packName,
      nameEn: packName,
      descZh: `来自插件 ${asset.pluginId} v${asset.pluginVersion}（${items.length} 条快捷键）`,
      descEn: `From plugin ${asset.pluginId} v${asset.pluginVersion} (${items.length} bindings)`,
      items
    }
  };
}

// ============================================================================
// 3. fabPreset Adapter -> QuickExportUiConfig patch
// ============================================================================

export interface PluginFabPresetModel {
  assetKey: string;
  pluginId: string;
  pluginVersion: string;
  name: string;
  vendor: string;
  badge: string;
  summary: string;
  buildPatch: (current: QuickExportUiConfig) => Partial<QuickExportUiConfig>;
}

export function adaptFabPresetAsset(asset: RegisteredAssetDto): PluginFabPresetModel | null {
  if (!asset.data || typeof asset.data !== "object") return null;
  const obj = asset.data as Record<string, unknown>;
  const name = (typeof obj.name === "string" && obj.name.trim()) || asset.label || asset.assetId;
  const vendor = typeof obj.vendor === "string" && obj.vendor.trim() ? obj.vendor.trim() : "Plugin";
  const ipcClassStr = typeof obj.ipcClass === "string" ? obj.ipcClass : "";
  const surfaceFinishStr = typeof obj.surfaceFinish === "string" ? obj.surfaceFinish.toLowerCase() : "";
  const gerber = (obj.gerber && typeof obj.gerber === "object"
    ? obj.gerber
    : {}) as Record<string, unknown>;
  const drill = (obj.drill && typeof obj.drill === "object"
    ? obj.drill
    : {}) as Record<string, unknown>;
  const caps = (obj.capabilities && typeof obj.capabilities === "object"
    ? obj.capabilities
    : {}) as Record<string, unknown>;

  const mapFabPreset = (raw?: unknown): QuickExportFabPreset => {
    const s = String(raw || "").toLowerCase();
    if (s.includes("jlc")) return "jlcpcb";
    if (s.includes("hq") || s.includes("huaqiu")) return "hqpcb";
    if (s.includes("protel")) return "protel";
    return "custom";
  };

  const mapGerberFormat = (): QuickExportGerberFormat => {
    const pm = String(gerber.precisionMode || "").toLowerCase();
    if (pm === "auto") return "auto";
    const mf = String(gerber.metricFormat || "");
    if (mf === "4:4") return "mm_4_4";
    if (mf === "3:5") return "mm_3_5";
    if (mf === "4:5") return "mm_4_5";
    const imf = String(gerber.imperialFormat || "");
    if (imf === "2:5") return "inch_2_5";
    if (imf === "2:4") return "inch_2_4";
    return "auto";
  };

  const mapSurfaceFinish = (): QuickExportFabDrawingOptions["surfaceFinish"] => {
    if (surfaceFinishStr.includes("hasl")) return "hasl_lf";
    if (surfaceFinishStr.includes("osp")) return "osp";
    if (surfaceFinishStr.includes("silver")) return "immersion_silver";
    if (surfaceFinishStr.includes("tin")) return "immersion_tin";
    return "enig";
  };

  const mapSolderMask = (): QuickExportFabDrawingOptions["soldermaskColor"] => {
    const c = String(caps.solderMaskColor || "").toLowerCase();
    if (c === "black" || c === "matte_black" || c === "blue" || c === "red" || c === "white" || c === "yellow") {
      return c;
    }
    return "green";
  };

  const templates = (gerber.layerFilenameTemplates &&
  typeof gerber.layerFilenameTemplates === "object"
    ? gerber.layerFilenameTemplates
    : {}) as Record<string, unknown>;

  const summaryParts: string[] = [];
  if (ipcClassStr) summaryParts.push(ipcClassStr);
  if (surfaceFinishStr) summaryParts.push(surfaceFinishStr.toUpperCase());
  if (typeof caps.minTraceWidthMm === "number") {
    summaryParts.push(`${caps.minTraceWidthMm}mm trace`);
  }
  if (typeof caps.minLaserMicroviaMm === "number") {
    summaryParts.push(`${caps.minLaserMicroviaMm}mm uVia`);
  }

  return {
    assetKey: `${asset.pluginId}:${asset.assetId}`,
    pluginId: asset.pluginId,
    pluginVersion: asset.pluginVersion,
    name,
    vendor,
    badge: vendor,
    summary: summaryParts.join(" · ") || `${asset.pluginId} v${asset.pluginVersion}`,
    buildPatch: (current: QuickExportUiConfig): Partial<QuickExportUiConfig> => {
      const nextNaming: QuickExportNamingOptions = {
        ...current.namingOptions,
        ...(typeof templates.topCopper === "string" ? { topCopper: templates.topCopper } : {}),
        ...(typeof templates.bottomCopper === "string" ? { bottomCopper: templates.bottomCopper } : {}),
        ...(typeof templates.innerCopper === "string"
          ? { innerSignal: templates.innerCopper, innerPlane: templates.innerCopper }
          : {}),
        ...(typeof templates.topSolderMask === "string" ? { soldermaskTop: templates.topSolderMask } : {}),
        ...(typeof templates.bottomSolderMask === "string" ? { soldermaskBottom: templates.bottomSolderMask } : {}),
        ...(typeof templates.topSilkscreen === "string" ? { silkTop: templates.topSilkscreen } : {}),
        ...(typeof templates.bottomSilkscreen === "string" ? { silkBottom: templates.bottomSilkscreen } : {}),
        ...(typeof templates.topPasteMask === "string" ? { pastemaskTop: templates.topPasteMask } : {}),
        ...(typeof templates.bottomPasteMask === "string" ? { pastemaskBottom: templates.bottomPasteMask } : {}),
        ...(typeof templates.boardOutline === "string" ? { outline: templates.boardOutline } : {})
      };

      const zSupp =
        gerber.zeroSuppression === "trailing" || gerber.zeroSuppression === "none"
          ? gerber.zeroSuppression
          : "leading";
      const drillZSupp =
        drill.zeroSuppression === "leading" || drill.zeroSuppression === "trailing"
          ? drill.zeroSuppression
          : "none";

      return {
        activePreset: "custom",
        activeCustomProfileId: null,
        fabPreset: mapFabPreset(gerber.namingConvention || vendor),
        gerberFormat: mapGerberFormat(),
        gerberFormatOptions: {
          ...current.gerberFormatOptions,
          zeroSuppression: zSupp,
          drillFollowGerberFormat: drill.followGerberFormat !== false,
          drillZeroSuppression: drillZSupp
        },
        vectorBasedPad: gerber.vectorBasedPadBehavior !== false,
        separatePthNpth: drill.separatePlatedNonPlated === true,
        lineWidth:
          typeof gerber.undefinedLineWidthMm === "number"
            ? String(gerber.undefinedLineWidthMm)
            : current.lineWidth,
        steps: {
          ...current.steps,
          drill: true,
          setGerber: true,
          gerber: true,
          ipc: drill.outputIpcD356Netlist === true ? true : current.steps.ipc
        },
        fabDrawing: {
          ...current.fabDrawing,
          ipcClass: ipcClassStr.includes("3") ? "class3" : "class2",
          surfaceFinish: mapSurfaceFinish(),
          soldermaskColor: mapSolderMask(),
          arrangeHdiDrillLegends:
            typeof drill.arrangeHdiDrillLegends === "boolean"
              ? drill.arrangeHdiDrillLegends
              : current.fabDrawing.arrangeHdiDrillLegends
        },
        namingOptions: nextNaming
      };
    }
  };
}

// ============================================================================
// 4. qaProfile Adapter -> DesignQaThresholds patch
// ============================================================================

function toMil(value: number, unit?: string): number {
  const u = (unit || "mil").trim().toLowerCase();
  if (u === "mm") return Number((value / 0.0254).toFixed(3));
  if (u === "um") return Number((value / 25.4).toFixed(3));
  if (u === "inch" || u === "in") return Number((value * 1000).toFixed(3));
  return value;
}

function toMm(value: number, unit?: string): number {
  const u = (unit || "mm").trim().toLowerCase();
  if (u === "mil" || u === "mils") return Number((value * 0.0254).toFixed(3));
  if (u === "um") return Number((value * 0.001).toFixed(3));
  if (u === "inch" || u === "in") return Number((value * 25.4).toFixed(3));
  return value;
}

export interface PluginQaProfileModel {
  assetKey: string;
  pluginId: string;
  pluginVersion: string;
  name: string;
  standard: string;
  ruleCount: number;
  applyToThresholds: (current: DesignQaThresholds) => {
    thresholds: DesignQaThresholds;
    updatedFields: number;
    referencedRuleIds: string[];
  };
}

export function adaptQaProfileAsset(asset: RegisteredAssetDto): PluginQaProfileModel | null {
  if (!asset.data || typeof asset.data !== "object") return null;
  const obj = asset.data as Record<string, unknown>;
  const rawRules = obj.rules;
  if (!rawRules || typeof rawRules !== "object" || Array.isArray(rawRules)) {
    return null;
  }
  const rulesMap = rawRules as Record<string, unknown>;
  const ruleEntries = Object.entries(rulesMap);
  if (ruleEntries.length === 0) return null;

  const name = (typeof obj.name === "string" && obj.name.trim()) || asset.label || asset.assetId;
  const standard =
    typeof obj.standard === "string" && obj.standard.trim() ? obj.standard.trim() : asset.pluginId;

  return {
    assetKey: `${asset.pluginId}:${asset.assetId}`,
    pluginId: asset.pluginId,
    pluginVersion: asset.pluginVersion,
    name,
    standard,
    ruleCount: ruleEntries.length,
    applyToThresholds: (current: DesignQaThresholds) => {
      const next: DesignQaThresholds = { ...current };
      let updatedFields = 0;
      const ruleIdSet = new Set<string>();

      for (const [key, rawRule] of ruleEntries) {
        if (!rawRule || typeof rawRule !== "object") continue;
        const r = rawRule as Record<string, unknown>;
        const val = typeof r.value === "number" && Number.isFinite(r.value) ? r.value : null;
        const unit = typeof r.unit === "string" ? r.unit : undefined;
        if (typeof r.ruleId === "string" && r.ruleId.trim()) {
          ruleIdSet.add(r.ruleId.trim());
        }
        if (val === null) continue;

        switch (key) {
          case "minAnnularRingVia":
          case "minAnnularRingPth": {
            const mil = toMil(val, unit);
            next.minAnnularRingMil = Math.max(next.minAnnularRingMil, mil);
            updatedFields += 1;
            break;
          }
          case "silkToPadClearance":
            next.silkSolderClearMil = toMil(val, unit);
            updatedFields += 1;
            break;
          case "silkMinLineWidth":
            next.silkMinWidthMil = toMil(val, unit);
            updatedFields += 1;
            break;
          case "maxDrillAspectRatio":
            next.maxAspectRatio = val;
            updatedFields += 1;
            break;
          case "minAntipadClearance":
            next.minAntipadClearMil = toMil(val, unit);
            updatedFields += 1;
            break;
          case "boardEdgeComponentClearance":
            next.dfaEdgeClearMm = toMm(val, unit);
            updatedFields += 1;
            break;
          case "maxTestpointStubLength":
            next.testpointStubMaxMil = toMil(val, unit);
            updatedFields += 1;
            break;
          default:
            break;
        }
      }

      return {
        thresholds: next,
        updatedFields,
        referencedRuleIds: Array.from(ruleIdSet)
      };
    }
  };
}

// ============================================================================
// 5. bomTemplate Adapter -> CaptureBomExportDialog state patch
// ============================================================================

export interface PluginBomTemplateApplyPatch {
  mode: BomExportMode;
  ncMode: BomNcMode;
  format: BomExportFormat;
  separator: string;
  includeIndex: boolean;
  includeQty: boolean;
  columns: string[];
  headerAliases: Record<string, string>;
}

export interface PluginBomTemplateModel {
  assetKey: string;
  pluginId: string;
  pluginVersion: string;
  name: string;
  vendor: string;
  columnCount: number;
  buildApplyPatch: (availableColumns: string[]) => PluginBomTemplateApplyPatch;
}

const FIXED_DESIGNATOR_KEYS = new Set(["designators", "designator", "refdes", "reference"]);
const FIXED_QTY_KEYS = new Set(["quantity", "qty", "count"]);
const FIXED_INDEX_KEYS = new Set(["index", "item", "no", "line"]);

export function adaptBomTemplateAsset(asset: RegisteredAssetDto): PluginBomTemplateModel | null {
  if (!asset.data || typeof asset.data !== "object") return null;
  const obj = asset.data as Record<string, unknown>;
  const rawCols = obj.columns;
  if (!Array.isArray(rawCols) || rawCols.length === 0) return null;

  const name = (typeof obj.name === "string" && obj.name.trim()) || asset.label || asset.assetId;
  const vendor = typeof obj.vendor === "string" && obj.vendor.trim() ? obj.vendor.trim() : asset.pluginId;

  return {
    assetKey: `${asset.pluginId}:${asset.assetId}`,
    pluginId: asset.pluginId,
    pluginVersion: asset.pluginVersion,
    name,
    vendor,
    columnCount: rawCols.length,
    buildApplyPatch: (availableColumns: string[]): PluginBomTemplateApplyPatch => {
      const lowerToActual = new Map<string, string>();
      for (const col of availableColumns) {
        lowerToActual.set(col.toLowerCase().replace(/[\s_-]+/g, ""), col);
        lowerToActual.set(col.toLowerCase(), col);
      }

      const resolveField = (candidates: string[]): string | null => {
        for (const cand of candidates) {
          const norm = cand.toLowerCase().replace(/[\s_-]+/g, "");
          const hit = lowerToActual.get(cand.toLowerCase()) ?? lowerToActual.get(norm);
          if (hit) return hit;
        }
        return null;
      };

      const selectedCols: string[] = [];
      const headerAliases: Record<string, string> = {};
      let includeIndex = false;
      let includeQty = false;
      let separator = ", ";

      for (const colRaw of rawCols) {
        if (!colRaw || typeof colRaw !== "object") continue;
        const c = colRaw as Record<string, unknown>;
        const header = typeof c.header === "string" ? c.header.trim() : "";
        const sourceField = typeof c.sourceField === "string" ? c.sourceField.trim() : "";
        const fallbacks = Array.isArray(c.fallbackFields)
          ? c.fallbackFields.filter((f): f is string => typeof f === "string")
          : [];
        const srcLower = sourceField.toLowerCase();

        if (FIXED_INDEX_KEYS.has(srcLower)) {
          includeIndex = true;
          if (header) headerAliases["__index__"] = header;
          continue;
        }
        if (FIXED_QTY_KEYS.has(srcLower)) {
          includeQty = true;
          if (header) headerAliases["__qty__"] = header;
          continue;
        }
        if (FIXED_DESIGNATOR_KEYS.has(srcLower)) {
          if (header) headerAliases["__refdes__"] = header;
          if (typeof c.joinDelimiter === "string" && c.joinDelimiter) {
            separator = c.joinDelimiter;
          }
          continue;
        }

        const matched = resolveField([sourceField, ...fallbacks]);
        if (matched && !selectedCols.includes(matched)) {
          selectedCols.push(matched);
          if (header && header !== matched) {
            headerAliases[matched] = header;
          }
        }
      }

      const rawFormat = typeof obj.format === "string" ? obj.format.toLowerCase() : "csv";
      const format: BomExportFormat =
        rawFormat === "xlsx" ? "xlsx" : rawFormat === "tsv" ? "tsv" : "csv";
      const mode: BomExportMode =
        Array.isArray(obj.groupBy) && obj.groupBy.length === 0 ? "flat" : "grouped";
      const ncMode: BomNcMode = obj.excludeDnp === true ? "exclude" : "keep";

      return {
        mode,
        ncMode,
        format,
        separator,
        includeIndex,
        includeQty,
        columns: selectedCols.length > 0 ? selectedCols : availableColumns.slice(0, 4),
        headerAliases
      };
    }
  };
}
