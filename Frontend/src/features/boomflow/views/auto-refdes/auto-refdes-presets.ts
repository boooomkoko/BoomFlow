import type { AutoRefDesOptions } from "@/features/boomflow/generated";

export type AutoRefDesPresetId = "smart_silk" | "dense_som" | "assy_center" | "angle_fix";
export type FontDisplayUnit = "mil" | "mm";

export const MIL_PER_MM = 39.37007874;

export function milToUnit(mil: number, unit: FontDisplayUnit): number {
  if (unit === "mm") {
    return Math.round((mil / MIL_PER_MM) * 1000) / 1000;
  }
  return Math.round(mil * 100) / 100;
}

export function unitToMil(val: number, unit: FontDisplayUnit): number {
  if (unit === "mm") {
    return Math.round(val * MIL_PER_MM * 100) / 100;
  }
  return Math.round(val * 100) / 100;
}

export const DEFAULT_AUTO_REFDES_OPTIONS: AutoRefDesOptions = {
  targetLayer: "silk_top",
  scopeMode: "all",
  selectedRefdes: [],
  fontMode: "auto",
  autoFontMinTier: "micro",
  autoFontMaxTier: "xl",
  textBlockId: null,
  textBlockPreset: null,
  customWidthMil: 15.0,
  customHeightMil: 22.0,
  customPhotoWidthMil: 4.0,
  customCharSpaceMil: 4.0,
  customLineSpaceMil: 28.0,
  modifySelectedBlock: false,
  preferredPosition: "auto",
  minClearanceMil: 5.0,
  textToTextClearanceMil: 5.0,
  maxSearchDistMil: 55.0,
  allowTextOnTentedVia: true,
  allowTextOnAllVias: false,
  avoidComponentBody: true,
  allowInsideLargeBody: false,
  avoidPackageSilk: true,
  rotateByAspect: true,
  bottomVerticalAngle: 270,
  angleOnlyMode: false,
  fallbackToCenter: false,
  omitUnplacedSilk: false,
  skipFixed: true,
  restoreMissing: false,
  preventCrossing: true,
  enforceNearestParent: true,
  alignNeighborRows: true,
  assyFitInsideBody: true,
  ignoreRefdesPattern: ""
};

export function buildPresetOptions(
  presetId: AutoRefDesPresetId,
  current: AutoRefDesOptions
): AutoRefDesOptions {
  const base = {
    ...current,
    scopeMode: current.scopeMode,
    selectedRefdes: current.selectedRefdes,
    ignoreRefdesPattern: current.ignoreRefdesPattern
  };
  switch (presetId) {
    case "smart_silk":
      return {
        ...base,
        targetLayer: current.targetLayer.startsWith("silk_") ? current.targetLayer : "silk_both",
        fontMode: "auto",
        autoFontMinTier: "micro",
        autoFontMaxTier: "xl",
        preferredPosition: "auto",
        minClearanceMil: 5.0,
        textToTextClearanceMil: 5.0,
        maxSearchDistMil: 55.0,
        allowTextOnTentedVia: true,
        allowTextOnAllVias: false,
        avoidComponentBody: true,
        allowInsideLargeBody: false,
        avoidPackageSilk: true,
        rotateByAspect: true,
        angleOnlyMode: false,
        fallbackToCenter: false,
        omitUnplacedSilk: false,
        preventCrossing: true,
        enforceNearestParent: true,
        alignNeighborRows: true
      };
    case "dense_som":
      return {
        ...base,
        targetLayer: current.targetLayer.startsWith("silk_") ? current.targetLayer : "silk_both",
        fontMode: "auto",
        autoFontMinTier: "ultra",
        autoFontMaxTier: "normal",
        preferredPosition: "auto",
        minClearanceMil: 3.5,
        textToTextClearanceMil: 3.5,
        maxSearchDistMil: 40.0,
        allowTextOnTentedVia: true,
        allowTextOnAllVias: false,
        avoidComponentBody: true,
        allowInsideLargeBody: false,
        avoidPackageSilk: true,
        rotateByAspect: true,
        angleOnlyMode: false,
        fallbackToCenter: false,
        omitUnplacedSilk: true,
        preventCrossing: true,
        enforceNearestParent: true,
        alignNeighborRows: true
      };
    case "assy_center":
      return {
        ...base,
        targetLayer: current.targetLayer.startsWith("assy_") ? current.targetLayer : "assy_both",
        fontMode: "auto",
        autoFontMinTier: "assy_nano",
        autoFontMaxTier: "assy_4xl",
        preferredPosition: "center",
        allowInsideLargeBody: true,
        rotateByAspect: true,
        angleOnlyMode: false,
        fallbackToCenter: true,
        omitUnplacedSilk: false,
        restoreMissing: true,
        assyFitInsideBody: true
      };
    case "angle_fix":
      return {
        ...base,
        angleOnlyMode: true,
        rotateByAspect: false,
        fallbackToCenter: false,
        omitUnplacedSilk: false
      };
  }
}

export const ASSY_ONLY_SMALL_TIER_OPTIONS = [
  { id: "assy_nano", labelKey: "font.tiers.assy_nano", dims: "1.8×2.8 / 0.4 mil" },
  { id: "assy_01005", labelKey: "font.tiers.assy_01005", dims: "2.4×3.8 / 0.5 mil" },
  { id: "assy_0201", labelKey: "font.tiers.assy_0201", dims: "3.2×5.0 / 0.7 mil" },
  { id: "assy_0402", labelKey: "font.tiers.assy_0402", dims: "4.5×7.0 / 1.0 mil" },
  { id: "assy_0603", labelKey: "font.tiers.assy_0603", dims: "6.2×9.5 / 1.5 mil" }
] as const;

export const AUTO_FONT_TIER_OPTIONS = [
  { id: "ultra", labelKey: "font.tiers.ultra", dims: "8×12 / 3.0 mil" },
  { id: "micro", labelKey: "font.tiers.micro", dims: "10×15 / 3.5 mil" },
  { id: "compact", labelKey: "font.tiers.compact", dims: "12×18 / 3.5 mil" },
  { id: "small", labelKey: "font.tiers.small", dims: "15×22 / 4.0 mil" },
  { id: "normal", labelKey: "font.tiers.normal", dims: "18×26 / 4.5 mil" },
  { id: "large", labelKey: "font.tiers.large", dims: "22×32 / 5.0 mil" },
  { id: "xl", labelKey: "font.tiers.xl", dims: "32×46 / 6.0 mil" }
] as const;

export const ASSY_ONLY_LARGE_TIER_OPTIONS = [
  { id: "assy_2xl", labelKey: "font.tiers.assy_2xl", dims: "46×66 / 8.0 mil" },
  { id: "assy_3xl", labelKey: "font.tiers.assy_3xl", dims: "68×96 / 10 mil" },
  { id: "assy_4xl", labelKey: "font.tiers.assy_4xl", dims: "100×140 / 14 mil" }
] as const;

export const ASSY_FONT_TIER_OPTIONS = [
  ...ASSY_ONLY_SMALL_TIER_OPTIONS,
  ...AUTO_FONT_TIER_OPTIONS,
  ...ASSY_ONLY_LARGE_TIER_OPTIONS
] as const;

const ASSY_ONLY_TIER_SET = new Set<string>([
  ...ASSY_ONLY_SMALL_TIER_OPTIONS.map((t) => t.id),
  ...ASSY_ONLY_LARGE_TIER_OPTIONS.map((t) => t.id)
]);

export function isAssyOnlyFontTier(id: string): boolean {
  return ASSY_ONLY_TIER_SET.has(id);
}

export const CLEARANCE_MIL_PRESETS = [3.5, 5, 6, 8];
export const SEARCH_DIST_MIL_PRESETS = [25, 35, 45, 65];

export interface FontSizePreset {
  id: "micro" | "small" | "normal" | "large";
  labelKey: string;
  shortDims: string;
  widthMil: number;
  heightMil: number;
  photoWidthMil: number;
  charSpaceMil: number;
  lineSpaceMil: number;
}

export const FONT_SIZE_PRESETS: readonly FontSizePreset[] = [
  {
    id: "micro",
    labelKey: "presets.tbMicro",
    shortDims: "10×15",
    widthMil: 10,
    heightMil: 15,
    photoWidthMil: 3.5,
    charSpaceMil: 3,
    lineSpaceMil: 19
  },
  {
    id: "small",
    labelKey: "presets.tbSmall",
    shortDims: "16×25",
    widthMil: 16,
    heightMil: 25,
    photoWidthMil: 4.5,
    charSpaceMil: 4,
    lineSpaceMil: 31
  },
  {
    id: "normal",
    labelKey: "presets.tbNormal",
    shortDims: "20×30",
    widthMil: 20,
    heightMil: 30,
    photoWidthMil: 5,
    charSpaceMil: 5,
    lineSpaceMil: 36
  },
  {
    id: "large",
    labelKey: "presets.tbLarge",
    shortDims: "30×35",
    widthMil: 30,
    heightMil: 35,
    photoWidthMil: 6,
    charSpaceMil: 6,
    lineSpaceMil: 42
  }
];
