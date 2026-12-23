import type {
  QuickExportAssemblySource,
  QuickExportContext,
  QuickExportCopperLayer,
  QuickExportDxfOptions,
  QuickExportFabDrawingOptions,
  QuickExportFabPreset,
  QuickExportFilmLayerOverride,
  QuickExportFilmMode,
  QuickExportGerberFormat,
  QuickExportGerberFormatOptions,
  QuickExportNamingOptions,
  QuickExportOutlineClass,
  QuickExportPdfMode,
  QuickExportPdfOptions,
  QuickExportPdfSheet,
  QuickExportRunPayload,
  QuickExportSmtFormat,
  QuickExportSmtUnit,
  QuickExportSteps
} from "@/features/boomflow/types";

export type QuickExportScenePresetId =
  | "allegro_native"
  | "jlcpcb_pcb"
  | "jlcpcb_smt"
  | "hqpcb"
  | "protel_std";

export interface QuickExportUiConfig {
  activePreset: QuickExportScenePresetId | "custom";
  activeCustomProfileId: string | null;
  outlineClass: QuickExportOutlineClass;
  outlineTouchedByUser: boolean;
  lineWidth: string;
  steps: QuickExportSteps;
  includeIbom: boolean;
  outputDir: string;
  revision: string;
  useTimestampFolder: boolean;
  backupBeforeExport: boolean;
  updateShapesBeforeExport: boolean;
  runDbDoctor: boolean;
  filmMode: QuickExportFilmMode;
  gerberFormat: QuickExportGerberFormat;
  gerberFormatOptions: QuickExportGerberFormatOptions;
  includeRefDesInSilk: boolean;
  includeViaSoldermask: boolean;
  assemblySource: QuickExportAssemblySource;
  includeOutlineInAllFilms: boolean;
  includeBoardPaste: boolean;
  vectorBasedPad: boolean;
  separatePthNpth: boolean;
  disabledFilms: string[];
  filmLayerOverrides: QuickExportFilmLayerOverride[];
  pdfMode: QuickExportPdfMode;
  pdfOptions: QuickExportPdfOptions;
  dxfIncludeCutout: boolean;
  dxfIncludePlaceBound: boolean;
  dxfOptions: QuickExportDxfOptions;
  smtFormat: QuickExportSmtFormat;
  smtExcludeDnp: boolean;
  smtUnit: QuickExportSmtUnit;
  fabPreset: QuickExportFabPreset;
  namingOptions: QuickExportNamingOptions;
  keepRawArtFiles: boolean;
  createGerberZip: boolean;
  createFullArchiveZip: boolean;
  generateReadme: boolean;
  fabDrawing: QuickExportFabDrawingOptions;
}

export type QuickExportProfileSnapshot = Omit<
  QuickExportUiConfig,
  "activePreset" | "activeCustomProfileId" | "outlineTouchedByUser"
>;

export interface QuickExportCustomProfile {
  id: string;
  name: string;
  description?: string;
  updatedAt: string;
  config: QuickExportProfileSnapshot;
}

export interface PlannedFilmItem {
  name: string;
  mappedName: string;
  mappedExt: string;
  isNegative: boolean;
  isHelper: boolean;
  isOverridden: boolean;
  layers: string[];
  defaultLayers: string[];
}

const STORAGE_KEY = "boomflow.quick-export.config.v2";
const PROFILES_STORAGE_KEY = "boomflow.quick-export.profiles.v1";
const PROFILE_BUNDLE_SCHEMA = "boomflow.quick-export.profile.v1";

export const DEFAULT_FAB_DRAWING_OPTIONS: QuickExportFabDrawingOptions = {
  enabled: false,
  includeCrossSectionChart: true,
  includeStackupTable: true,
  arrangeHdiDrillLegends: true,
  includeFabNotes: true,
  includeDimensions: true,
  includeTitleBlock: true,
  includeSheetFrame: true,
  includeFilmBlock: true,
  includeToolingCorners: true,
  ipcClass: "class2",
  surfaceFinish: "enig",
  soldermaskColor: "green",
  silkscreenColor: "white",
  copperFillMicrovias: true,
  keepNonFunctionalPads: true
};

export const DEFAULT_GERBER_FORMAT_OPTIONS: QuickExportGerberFormatOptions = {
  customUnits: "MILLIMETERS",
  customIntPlaces: 4,
  customDecPlaces: 4,
  zeroSuppression: "leading",
  suppressEqual: true,
  drillFollowGerberFormat: true,
  drillUnits: "MILLIMETERS",
  drillIntPlaces: 4,
  drillDecPlaces: 4,
  drillZeroSuppression: "none"
};

export const DEFAULT_NAMING_OPTIONS: QuickExportNamingOptions = {
  boardPrefixOverride: "",
  appendRevisionToFiles: false,
  gerberZipTemplate: "",
  topCopper: "{board}.GTL",
  innerSignal: "{board}.G{index}L",
  innerPlane: "{board}.G{index}L",
  bottomCopper: "{board}.GBL",
  outline: "{board}.GKO",
  drillDrawing: "{board}.GDD",
  silkTop: "{board}.GTO",
  silkBottom: "{board}.GBO",
  soldermaskTop: "{board}.GTS",
  soldermaskBottom: "{board}.GBS",
  pastemaskTop: "{board}.GTP",
  pastemaskBottom: "{board}.GBP",
  ncDrill: "{drill}.DRL",
  ncRoute: "{drill}.ROU",
  otherFilm: "{orig}"
};

export const ALLEGRO_NUMBERED_ART_TEMPLATES: QuickExportNamingOptions = {
  ...DEFAULT_NAMING_OPTIONS,
  topCopper: "{seq}_{layer}.art",
  innerSignal: "{seq}_{layer}.art",
  innerPlane: "{seq}_{layer}.art",
  bottomCopper: "{seq}_{layer}.art",
  outline: "{seq}_OUTLINE.art",
  drillDrawing: "{seq}_DRILL.art",
  silkTop: "{seq}_SILK_TOP.art",
  silkBottom: "{seq}_SILK_BOTTOM.art",
  soldermaskTop: "{seq}_SOLD_TOP.art",
  soldermaskBottom: "{seq}_SOLD_BOTTOM.art",
  pastemaskTop: "{seq}_PAST_TOP.art",
  pastemaskBottom: "{seq}_PAST_BOTTOM.art",
  ncDrill: "{drill}.drl",
  ncRoute: "{drill}.rou",
  otherFilm: "{orig}"
};

export const NAMING_PRESET_TEMPLATES: Record<QuickExportFabPreset, QuickExportNamingOptions> = {
  allegro_raw: {
    ...DEFAULT_NAMING_OPTIONS,
    topCopper: "{orig}",
    innerSignal: "{orig}",
    innerPlane: "{orig}",
    bottomCopper: "{orig}",
    outline: "{orig}",
    drillDrawing: "{orig}",
    silkTop: "{orig}",
    silkBottom: "{orig}",
    soldermaskTop: "{orig}",
    soldermaskBottom: "{orig}",
    pastemaskTop: "{orig}",
    pastemaskBottom: "{orig}",
    ncDrill: "{orig}",
    ncRoute: "{orig}",
    otherFilm: "{orig}"
  },
  allegro_clean: {
    ...DEFAULT_NAMING_OPTIONS,
    topCopper: "{layer}.art",
    innerSignal: "{layer}.art",
    innerPlane: "{layer}.art",
    bottomCopper: "{layer}.art",
    outline: "OUTLINE.art",
    drillDrawing: "DRILL.art",
    silkTop: "SILK_TOP.art",
    silkBottom: "SILK_BOTTOM.art",
    soldermaskTop: "SOLD_TOP.art",
    soldermaskBottom: "SOLD_BOTTOM.art",
    pastemaskTop: "PAST_TOP.art",
    pastemaskBottom: "PAST_BOTTOM.art",
    ncDrill: "{drill}.drl",
    ncRoute: "{drill}.rou",
    otherFilm: "{layer}.art"
  },
  allegro_short: {
    ...DEFAULT_NAMING_OPTIONS,
    topCopper: "{layer}.art",
    innerSignal: "{layer}.art",
    innerPlane: "{layer}.art",
    bottomCopper: "{layer}.art",
    outline: "OUTLINE.art",
    drillDrawing: "DRILL.art",
    silkTop: "SST.art",
    silkBottom: "SSB.art",
    soldermaskTop: "SMT.art",
    soldermaskBottom: "SMB.art",
    pastemaskTop: "PMT.art",
    pastemaskBottom: "PMB.art",
    ncDrill: "{drill}.drl",
    ncRoute: "{drill}.rou",
    otherFilm: "{layer}.art"
  },
  jlcpcb: { ...DEFAULT_NAMING_OPTIONS },
  hqpcb: { ...DEFAULT_NAMING_OPTIONS },
  protel: { ...DEFAULT_NAMING_OPTIONS },
  custom: { ...ALLEGRO_NUMBERED_ART_TEMPLATES }
};

export function resolveNamingOptionsForPresetSwitch(
  currentPreset: QuickExportFabPreset,
  targetPreset: QuickExportFabPreset,
  currentOptions: QuickExportNamingOptions
): QuickExportNamingOptions {
  const globalOverrides = {
    boardPrefixOverride: currentOptions.boardPrefixOverride,
    appendRevisionToFiles: currentOptions.appendRevisionToFiles,
    gerberZipTemplate: currentOptions.gerberZipTemplate
  };
  if (targetPreset === "custom") {
    if (currentPreset === "custom") {
      return currentOptions;
    }
    if (currentPreset === "allegro_raw") {
      return {
        ...ALLEGRO_NUMBERED_ART_TEMPLATES,
        ...globalOverrides
      };
    }
    return getEffectiveNamingOptions(currentPreset, currentOptions);
  }
  const tpl = NAMING_PRESET_TEMPLATES[targetPreset] ?? DEFAULT_NAMING_OPTIONS;
  return {
    ...tpl,
    ...globalOverrides
  };
}

export const DEFAULT_PDF_SHEETS: QuickExportPdfSheet[] = [
  {
    id: "asm-top",
    name: "ASM_TOP",
    enabled: true,
    mirror: false,
    source: "layers",
    filmName: "",
    layers: [
      "BOARD GEOMETRY/{OUTLINE}",
      "BOARD GEOMETRY/CUTOUT",
      "PIN/TOP",
      "PACKAGE GEOMETRY/ASSEMBLY_TOP",
      "PACKAGE GEOMETRY/SILKSCREEN_TOP",
      "REF DES/ASSEMBLY_TOP",
      "BOARD GEOMETRY/ASSEMBLY_TOP"
    ]
  },
  {
    id: "asm-bottom",
    name: "ASM_BOTTOM",
    enabled: true,
    mirror: true,
    source: "layers",
    filmName: "",
    layers: [
      "BOARD GEOMETRY/{OUTLINE}",
      "BOARD GEOMETRY/CUTOUT",
      "PIN/BOTTOM",
      "PACKAGE GEOMETRY/ASSEMBLY_BOTTOM",
      "PACKAGE GEOMETRY/SILKSCREEN_BOTTOM",
      "REF DES/ASSEMBLY_BOTTOM",
      "BOARD GEOMETRY/ASSEMBLY_BOTTOM"
    ]
  }
];

export const PDF_SHEET_PRESET_TEMPLATES: Array<{
  key: string;
  sheet: Omit<QuickExportPdfSheet, "id">;
}> = [
  {
    key: "asmTop",
    sheet: {
      name: "ASM_TOP",
      enabled: true,
      mirror: false,
      source: "layers",
      filmName: "",
      layers: [
        "BOARD GEOMETRY/{OUTLINE}",
        "BOARD GEOMETRY/CUTOUT",
        "PIN/TOP",
        "PACKAGE GEOMETRY/ASSEMBLY_TOP",
        "PACKAGE GEOMETRY/SILKSCREEN_TOP",
        "REF DES/ASSEMBLY_TOP",
        "BOARD GEOMETRY/ASSEMBLY_TOP"
      ]
    }
  },
  {
    key: "asmBottomMirror",
    sheet: {
      name: "ASM_BOTTOM",
      enabled: true,
      mirror: true,
      source: "layers",
      filmName: "",
      layers: [
        "BOARD GEOMETRY/{OUTLINE}",
        "BOARD GEOMETRY/CUTOUT",
        "PIN/BOTTOM",
        "PACKAGE GEOMETRY/ASSEMBLY_BOTTOM",
        "PACKAGE GEOMETRY/SILKSCREEN_BOTTOM",
        "REF DES/ASSEMBLY_BOTTOM",
        "BOARD GEOMETRY/ASSEMBLY_BOTTOM"
      ]
    }
  },
  {
    key: "silkTop",
    sheet: {
      name: "SILK_TOP",
      enabled: true,
      mirror: false,
      source: "layers",
      filmName: "",
      layers: [
        "BOARD GEOMETRY/{OUTLINE}",
        "BOARD GEOMETRY/CUTOUT",
        "PIN/TOP",
        "PACKAGE GEOMETRY/SILKSCREEN_TOP",
        "BOARD GEOMETRY/SILKSCREEN_TOP",
        "REF DES/SILKSCREEN_TOP"
      ]
    }
  },
  {
    key: "silkBottomMirror",
    sheet: {
      name: "SILK_BOTTOM",
      enabled: true,
      mirror: true,
      source: "layers",
      filmName: "",
      layers: [
        "BOARD GEOMETRY/{OUTLINE}",
        "BOARD GEOMETRY/CUTOUT",
        "PIN/BOTTOM",
        "PACKAGE GEOMETRY/SILKSCREEN_BOTTOM",
        "BOARD GEOMETRY/SILKSCREEN_BOTTOM",
        "REF DES/SILKSCREEN_BOTTOM"
      ]
    }
  },
  {
    key: "topCopper",
    sheet: {
      name: "TOP_ETCH",
      enabled: true,
      mirror: false,
      source: "layers",
      filmName: "",
      layers: [
        "BOARD GEOMETRY/{OUTLINE}",
        "ETCH/TOP",
        "PIN/TOP",
        "VIA CLASS/TOP",
        "REF DES/SILKSCREEN_TOP"
      ]
    }
  },
  {
    key: "bottomCopperMirror",
    sheet: {
      name: "BOTTOM_ETCH",
      enabled: true,
      mirror: true,
      source: "layers",
      filmName: "",
      layers: [
        "BOARD GEOMETRY/{OUTLINE}",
        "ETCH/BOTTOM",
        "PIN/BOTTOM",
        "VIA CLASS/BOTTOM",
        "REF DES/SILKSCREEN_BOTTOM"
      ]
    }
  },
  {
    key: "drillDrawing",
    sheet: {
      name: "DRILL",
      enabled: true,
      mirror: false,
      source: "layers",
      filmName: "",
      layers: [
        "BOARD GEOMETRY/{OUTLINE}",
        "BOARD GEOMETRY/CUTOUT",
        "BOARD GEOMETRY/DIMENSION",
        "MANUFACTURING/NCDRILL_LEGEND",
        "MANUFACTURING/NCDRILL_FIGURE"
      ]
    }
  }
];

export const DEFAULT_PDF_OPTIONS: QuickExportPdfOptions = {
  mirrorBottom: true,
  includePackageSilkscreen: true,
  blackAndWhite: false,
  filledPads: true,
  filledShapes: true,
  includeOutlines: true,
  hideHeaderFooter: false,
  mergeIntoSinglePdf: true,
  orientation: "auto",
  useCustomSheets: false,
  sheets: DEFAULT_PDF_SHEETS.map((s) => ({ ...s, layers: [...s.layers] }))
};

export const DEFAULT_DXF_COMMON_LAYERS: string[] = [
  "BOARD GEOMETRY/{OUTLINE}",
  "BOARD GEOMETRY/CUTOUT"
];

export const DEFAULT_DXF_TOP_LAYERS: string[] = [
  "BOARD GEOMETRY/SILKSCREEN_TOP",
  "PACKAGE GEOMETRY/SILKSCREEN_TOP",
  "REF DES/SILKSCREEN_TOP",
  "PIN/TOP"
];

export const DEFAULT_DXF_BOTTOM_LAYERS: string[] = [
  "BOARD GEOMETRY/SILKSCREEN_BOTTOM",
  "PACKAGE GEOMETRY/SILKSCREEN_BOTTOM",
  "REF DES/SILKSCREEN_BOTTOM",
  "PIN/BOTTOM"
];

export const DXF_LAYER_PRESETS: Record<
  "standard" | "mechanical" | "assembly" | "copper",
  { common: string[]; top: string[]; bottom: string[]; includeDrillHoles: boolean }
> = {
  standard: {
    common: ["BOARD GEOMETRY/{OUTLINE}", "BOARD GEOMETRY/CUTOUT"],
    top: [
      "BOARD GEOMETRY/SILKSCREEN_TOP",
      "PACKAGE GEOMETRY/SILKSCREEN_TOP",
      "REF DES/SILKSCREEN_TOP",
      "PIN/TOP"
    ],
    bottom: [
      "BOARD GEOMETRY/SILKSCREEN_BOTTOM",
      "PACKAGE GEOMETRY/SILKSCREEN_BOTTOM",
      "REF DES/SILKSCREEN_BOTTOM",
      "PIN/BOTTOM"
    ],
    includeDrillHoles: true
  },
  mechanical: {
    common: [
      "BOARD GEOMETRY/{OUTLINE}",
      "BOARD GEOMETRY/CUTOUT",
      "BOARD GEOMETRY/DIMENSION",
      "BOARD GEOMETRY/NCROUTE_PATH"
    ],
    top: ["PACKAGE GEOMETRY/PLACE_BOUND_TOP", "PACKAGE GEOMETRY/ASSEMBLY_TOP"],
    bottom: ["PACKAGE GEOMETRY/PLACE_BOUND_BOTTOM", "PACKAGE GEOMETRY/ASSEMBLY_BOTTOM"],
    includeDrillHoles: true
  },
  assembly: {
    common: ["BOARD GEOMETRY/{OUTLINE}", "BOARD GEOMETRY/CUTOUT"],
    top: [
      "PACKAGE GEOMETRY/ASSEMBLY_TOP",
      "REF DES/ASSEMBLY_TOP",
      "BOARD GEOMETRY/ASSEMBLY_TOP",
      "PIN/TOP"
    ],
    bottom: [
      "PACKAGE GEOMETRY/ASSEMBLY_BOTTOM",
      "REF DES/ASSEMBLY_BOTTOM",
      "BOARD GEOMETRY/ASSEMBLY_BOTTOM",
      "PIN/BOTTOM"
    ],
    includeDrillHoles: true
  },
  copper: {
    common: ["BOARD GEOMETRY/{OUTLINE}", "BOARD GEOMETRY/CUTOUT"],
    top: ["ETCH/TOP", "PIN/TOP", "VIA CLASS/TOP", "PACKAGE GEOMETRY/SILKSCREEN_TOP"],
    bottom: ["ETCH/BOTTOM", "PIN/BOTTOM", "VIA CLASS/BOTTOM", "PACKAGE GEOMETRY/SILKSCREEN_BOTTOM"],
    includeDrillHoles: true
  }
};

export const DEFAULT_DXF_OPTIONS: QuickExportDxfOptions = {
  mode: "both",
  units: "MM",
  revision: "14",
  includeDrillHoles: true,
  fillShapes: true,
  fillPads: true,
  useCustomLayers: false,
  commonLayers: [...DEFAULT_DXF_COMMON_LAYERS],
  topLayers: [...DEFAULT_DXF_TOP_LAYERS],
  bottomLayers: [...DEFAULT_DXF_BOTTOM_LAYERS]
};

export const DEFAULT_ALLEGRO_LAYERS: string[] = [
  "BOARD GEOMETRY/{OUTLINE}",
  "BOARD GEOMETRY/DESIGN_OUTLINE",
  "BOARD GEOMETRY/OUTLINE",
  "BOARD GEOMETRY/CUTOUT",
  "BOARD GEOMETRY/DIMENSION",
  "BOARD GEOMETRY/SILKSCREEN_TOP",
  "BOARD GEOMETRY/SILKSCREEN_BOTTOM",
  "BOARD GEOMETRY/ASSEMBLY_TOP",
  "BOARD GEOMETRY/ASSEMBLY_BOTTOM",
  "BOARD GEOMETRY/SOLDERMASK_TOP",
  "BOARD GEOMETRY/SOLDERMASK_BOTTOM",
  "BOARD GEOMETRY/PASTEMASK_TOP",
  "BOARD GEOMETRY/PASTEMASK_BOTTOM",
  "BOARD GEOMETRY/NCROUTE_PATH",
  "BOARD GEOMETRY/NCROUTE_PLATED",
  "PACKAGE GEOMETRY/SILKSCREEN_TOP",
  "PACKAGE GEOMETRY/SILKSCREEN_BOTTOM",
  "PACKAGE GEOMETRY/ASSEMBLY_TOP",
  "PACKAGE GEOMETRY/ASSEMBLY_BOTTOM",
  "PACKAGE GEOMETRY/PLACE_BOUND_TOP",
  "PACKAGE GEOMETRY/PLACE_BOUND_BOTTOM",
  "PACKAGE GEOMETRY/DFA_BOUND_TOP",
  "PACKAGE GEOMETRY/DFA_BOUND_BOTTOM",
  "PACKAGE GEOMETRY/SOLDERMASK_TOP",
  "PACKAGE GEOMETRY/SOLDERMASK_BOTTOM",
  "PACKAGE GEOMETRY/PASTEMASK_TOP",
  "PACKAGE GEOMETRY/PASTEMASK_BOTTOM",
  "PACKAGE GEOMETRY/BODY_CENTER",
  "REF DES/SILKSCREEN_TOP",
  "REF DES/SILKSCREEN_BOTTOM",
  "REF DES/ASSEMBLY_TOP",
  "REF DES/ASSEMBLY_BOTTOM",
  "REF DES/DISPLAY_TOP",
  "REF DES/DISPLAY_BOTTOM",
  "COMPONENT VALUE/SILKSCREEN_TOP",
  "COMPONENT VALUE/SILKSCREEN_BOTTOM",
  "COMPONENT VALUE/ASSEMBLY_TOP",
  "COMPONENT VALUE/ASSEMBLY_BOTTOM",
  "ETCH/TOP",
  "ETCH/BOTTOM",
  "PIN/TOP",
  "PIN/BOTTOM",
  "PIN/SOLDERMASK_TOP",
  "PIN/SOLDERMASK_BOTTOM",
  "PIN/PASTEMASK_TOP",
  "PIN/PASTEMASK_BOTTOM",
  "VIA CLASS/TOP",
  "VIA CLASS/BOTTOM",
  "VIA CLASS/SOLDERMASK_TOP",
  "VIA CLASS/SOLDERMASK_BOTTOM",
  "MANUFACTURING/NCDRILL_LEGEND",
  "MANUFACTURING/NCDRILL_FIGURE",
  "MANUFACTURING/XSECTION_CHART",
  "ROUTE KEEPIN/ALL",
  "PACKAGE KEEPIN/ALL",
  "ROUTE KEEPOUT/ALL",
  "ROUTE KEEPOUT/TOP",
  "ROUTE KEEPOUT/BOTTOM",
  "PACKAGE KEEPOUT/ALL",
  "PACKAGE KEEPOUT/TOP",
  "PACKAGE KEEPOUT/BOTTOM",
  "VIA KEEPOUT/ALL",
  "DRAWING FORMAT/OUTLINE"
];

export function collectSelectableAllegroLayers(context: QuickExportContext | null): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  const push = (layer: string) => {
    const trimmed = layer.trim();
    if (!trimmed) return;
    const key = trimmed.toUpperCase();
    if (!seen.has(key)) {
      seen.add(key);
      out.push(trimmed);
    }
  };
  push("BOARD GEOMETRY/{OUTLINE}");
  if (context?.availableLayers?.length) {
    for (const l of context.availableLayers) push(l);
  }
  if (context?.copperLayers?.length) {
    for (const cu of context.copperLayers) {
      push(`ETCH/${cu.name}`);
      push(`PIN/${cu.name}`);
      push(`VIA CLASS/${cu.name}`);
    }
  }
  for (const fallback of DEFAULT_ALLEGRO_LAYERS) push(fallback);
  return out;
}

export const DEFAULT_QUICK_EXPORT_CONFIG: QuickExportUiConfig = {
  activePreset: "jlcpcb_smt",
  activeCustomProfileId: null,
  outlineClass: "OUTLINE",
  outlineTouchedByUser: false,
  lineWidth: "6",
  steps: {
    drill: true,
    setGerber: true,
    gerber: true,
    asm: true,
    smt: true,
    pdf: true,
    dxf: false,
    ipc: false
  },
  includeIbom: false,
  outputDir: "",
  revision: "",
  useTimestampFolder: false,
  backupBeforeExport: true,
  updateShapesBeforeExport: true,
  runDbDoctor: false,
  filmMode: "rebuild",
  gerberFormat: "auto",
  gerberFormatOptions: { ...DEFAULT_GERBER_FORMAT_OPTIONS },
  includeRefDesInSilk: true,
  includeViaSoldermask: true,
  assemblySource: "assembly",
  includeOutlineInAllFilms: true,
  includeBoardPaste: true,
  vectorBasedPad: false,
  separatePthNpth: false,
  disabledFilms: [],
  filmLayerOverrides: [],
  pdfMode: "both",
  pdfOptions: {
    ...DEFAULT_PDF_OPTIONS,
    sheets: DEFAULT_PDF_SHEETS.map((s) => ({ ...s, layers: [...s.layers] }))
  },
  dxfIncludeCutout: true,
  dxfIncludePlaceBound: false,
  dxfOptions: {
    ...DEFAULT_DXF_OPTIONS,
    commonLayers: [...DEFAULT_DXF_COMMON_LAYERS],
    topLayers: [...DEFAULT_DXF_TOP_LAYERS],
    bottomLayers: [...DEFAULT_DXF_BOTTOM_LAYERS]
  },
  smtFormat: "jlcpcb",
  smtExcludeDnp: true,
  smtUnit: "mm",
  fabPreset: "jlcpcb",
  namingOptions: { ...DEFAULT_NAMING_OPTIONS },
  keepRawArtFiles: false,
  createGerberZip: true,
  createFullArchiveZip: false,
  generateReadme: true,
  fabDrawing: { ...DEFAULT_FAB_DRAWING_OPTIONS }
};

export interface ScenePresetDefinition {
  id: QuickExportScenePresetId;
  badge: string;
  fabDrawingEnabled?: boolean;
  patch: Partial<QuickExportUiConfig>;
}

export const SCENE_PRESETS: ScenePresetDefinition[] = [
  {
    id: "allegro_native",
    badge: "ART",
    fabDrawingEnabled: true,
    patch: {
      steps: {
        drill: true,
        setGerber: true,
        gerber: true,
        asm: true,
        smt: true,
        pdf: true,
        dxf: true,
        ipc: true
      },
      includeIbom: true,
      fabPreset: "allegro_raw",
      gerberFormat: "auto",
      includeRefDesInSilk: true,
      includeViaSoldermask: true,
      pdfMode: "both",
      dxfIncludeCutout: true,
      dxfIncludePlaceBound: false,
      smtFormat: "native",
      smtExcludeDnp: true,
      smtUnit: "mm",
      createGerberZip: false,
      createFullArchiveZip: false,
      generateReadme: true,
      keepRawArtFiles: false
    }
  },
  {
    id: "jlcpcb_pcb",
    badge: "JLC",
    fabDrawingEnabled: false,
    patch: {
      steps: {
        drill: true,
        setGerber: true,
        gerber: true,
        asm: false,
        smt: false,
        pdf: false,
        dxf: false,
        ipc: false
      },
      includeIbom: false,
      fabPreset: "jlcpcb",
      gerberFormat: "auto",
      smtFormat: "jlcpcb",
      includeRefDesInSilk: true,
      includeViaSoldermask: true,
      createGerberZip: true,
      createFullArchiveZip: false,
      generateReadme: true,
      keepRawArtFiles: false
    }
  },
  {
    id: "jlcpcb_smt",
    badge: "JLC+SMT",
    fabDrawingEnabled: false,
    patch: {
      steps: {
        drill: true,
        setGerber: true,
        gerber: true,
        asm: true,
        smt: true,
        pdf: true,
        dxf: false,
        ipc: false
      },
      includeIbom: false,
      fabPreset: "jlcpcb",
      gerberFormat: "auto",
      includeRefDesInSilk: true,
      includeViaSoldermask: true,
      pdfMode: "both",
      smtFormat: "jlcpcb",
      smtExcludeDnp: true,
      smtUnit: "mm",
      createGerberZip: true,
      createFullArchiveZip: false,
      generateReadme: true,
      keepRawArtFiles: false
    }
  },
  {
    id: "hqpcb",
    badge: "HQ",
    fabDrawingEnabled: false,
    patch: {
      steps: {
        drill: true,
        setGerber: true,
        gerber: true,
        asm: false,
        smt: false,
        pdf: false,
        dxf: false,
        ipc: false
      },
      includeIbom: false,
      fabPreset: "hqpcb",
      gerberFormat: "auto",
      smtFormat: "jlcpcb",
      includeRefDesInSilk: true,
      includeViaSoldermask: true,
      createGerberZip: true,
      createFullArchiveZip: false,
      generateReadme: true,
      keepRawArtFiles: false
    }
  },
  {
    id: "protel_std",
    badge: "STD",
    fabDrawingEnabled: false,
    patch: {
      steps: {
        drill: true,
        setGerber: true,
        gerber: true,
        asm: false,
        smt: false,
        pdf: false,
        dxf: false,
        ipc: false
      },
      includeIbom: false,
      fabPreset: "protel",
      gerberFormat: "auto",
      smtFormat: "native",
      includeRefDesInSilk: true,
      includeViaSoldermask: true,
      createGerberZip: true,
      createFullArchiveZip: false,
      generateReadme: true,
      keepRawArtFiles: false
    }
  }
];

function normalizeUiConfig(parsed: Partial<QuickExportUiConfig>): QuickExportUiConfig {
  const validPresetIds = new Set<string>(SCENE_PRESETS.map((p) => p.id));
  const normalizedPreset: QuickExportUiConfig["activePreset"] =
    parsed.activePreset && validPresetIds.has(parsed.activePreset)
      ? parsed.activePreset
      : parsed.activePreset === "custom"
        ? "custom"
        : parsed.activePreset
          ? "custom"
          : DEFAULT_QUICK_EXPORT_CONFIG.activePreset;

  const pdfOpts = parsed.pdfOptions
    ? {
        ...DEFAULT_PDF_OPTIONS,
        ...parsed.pdfOptions,
        sheets:
          Array.isArray(parsed.pdfOptions.sheets) && parsed.pdfOptions.sheets.length > 0
            ? parsed.pdfOptions.sheets.map((s, idx) => ({
                id: s.id || `sheet-${idx + 1}`,
                name: s.name || `SHEET_${idx + 1}`,
                enabled: s.enabled !== false,
                mirror: Boolean(s.mirror),
                source: s.source === "film" ? ("film" as const) : ("layers" as const),
                filmName: s.filmName || "",
                layers: Array.isArray(s.layers) ? s.layers.filter((x) => typeof x === "string") : []
              }))
            : DEFAULT_PDF_SHEETS.map((s) => ({ ...s, layers: [...s.layers] }))
      }
    : {
        ...DEFAULT_PDF_OPTIONS,
        sheets: DEFAULT_PDF_SHEETS.map((s) => ({ ...s, layers: [...s.layers] }))
      };

  const dxfOpts = parsed.dxfOptions
    ? {
        ...DEFAULT_DXF_OPTIONS,
        ...parsed.dxfOptions,
        commonLayers: Array.isArray(parsed.dxfOptions.commonLayers)
          ? parsed.dxfOptions.commonLayers
          : [...DEFAULT_DXF_COMMON_LAYERS],
        topLayers: Array.isArray(parsed.dxfOptions.topLayers)
          ? parsed.dxfOptions.topLayers
          : [...DEFAULT_DXF_TOP_LAYERS],
        bottomLayers: Array.isArray(parsed.dxfOptions.bottomLayers)
          ? parsed.dxfOptions.bottomLayers
          : [...DEFAULT_DXF_BOTTOM_LAYERS]
      }
    : {
        ...DEFAULT_DXF_OPTIONS,
        commonLayers: [...DEFAULT_DXF_COMMON_LAYERS],
        topLayers: [...DEFAULT_DXF_TOP_LAYERS],
        bottomLayers: [...DEFAULT_DXF_BOTTOM_LAYERS]
      };

  const validFabPresets = new Set<string>(Object.keys(NAMING_PRESET_TEMPLATES));
  const normalizedFabPreset: QuickExportFabPreset =
    parsed.fabPreset && validFabPresets.has(parsed.fabPreset)
      ? parsed.fabPreset
      : parsed.fabPreset
        ? parsed.namingOptions
          ? "custom"
          : "allegro_raw"
        : DEFAULT_QUICK_EXPORT_CONFIG.fabPreset;

  const normalizedSmtFormat: QuickExportSmtFormat =
    parsed.smtFormat === "native" || parsed.smtFormat === "jlcpcb" || parsed.smtFormat === "both"
      ? parsed.smtFormat
      : normalizedPreset === "allegro_native" ||
          normalizedPreset === "protel_std" ||
          normalizedFabPreset.startsWith("allegro_")
        ? "native"
        : "jlcpcb";

  return {
    ...DEFAULT_QUICK_EXPORT_CONFIG,
    ...parsed,
    activePreset: normalizedPreset,
    fabPreset: normalizedFabPreset,
    smtFormat: normalizedSmtFormat,
    activeCustomProfileId:
      typeof parsed.activeCustomProfileId === "string" ? parsed.activeCustomProfileId : null,
    outlineTouchedByUser: false,
    disabledFilms: Array.isArray(parsed.disabledFilms) ? parsed.disabledFilms : [],
    filmLayerOverrides: Array.isArray(parsed.filmLayerOverrides)
      ? parsed.filmLayerOverrides.filter(
          (o): o is QuickExportFilmLayerOverride =>
            Boolean(o) && typeof o.filmName === "string" && Array.isArray(o.layers)
        )
      : [],
    steps: {
      ...DEFAULT_QUICK_EXPORT_CONFIG.steps,
      ...(parsed.steps ?? {})
    },
    gerberFormatOptions: {
      ...DEFAULT_GERBER_FORMAT_OPTIONS,
      ...(parsed.gerberFormatOptions ?? {})
    },
    namingOptions: {
      ...DEFAULT_NAMING_OPTIONS,
      ...(parsed.namingOptions ?? {})
    },
    pdfOptions: pdfOpts,
    dxfOptions: dxfOpts,
    fabDrawing: {
      ...DEFAULT_FAB_DRAWING_OPTIONS,
      ...(parsed.fabDrawing ?? {})
    }
  };
}

const PDF_MIRROR_DEFAULT_MIGRATION_KEY = "boomflow.quick-export.migrated.pdfMirrorDefault.v1";
const PDF_MERGE_DEFAULT_MIGRATION_KEY = "boomflow.quick-export.migrated.pdfMergeDefault.v1";
const DXF_FILL_PADS_DEFAULT_MIGRATION_KEY = "boomflow.quick-export.migrated.dxfFillPadsDefault.v1";
const FAB_CAM_MARKS_DEFAULT_MIGRATION_KEY = "boomflow.quick-export.migrated.fabCamMarksDefault.v1";
const PRESET_AUTO_FORMAT_MIGRATION_KEY = "boomflow.quick-export.migrated.presetAutoFormat.v1";

export function loadQuickExportConfig(): QuickExportUiConfig {
  if (typeof window === "undefined") return DEFAULT_QUICK_EXPORT_CONFIG;
  try {
    const raw = window.localStorage.getItem(STORAGE_KEY);
    if (!raw) {
      window.localStorage.setItem(PDF_MIRROR_DEFAULT_MIGRATION_KEY, "1");
      window.localStorage.setItem(PDF_MERGE_DEFAULT_MIGRATION_KEY, "1");
      window.localStorage.setItem(DXF_FILL_PADS_DEFAULT_MIGRATION_KEY, "1");
      window.localStorage.setItem(FAB_CAM_MARKS_DEFAULT_MIGRATION_KEY, "1");
      window.localStorage.setItem(PRESET_AUTO_FORMAT_MIGRATION_KEY, "1");
      return DEFAULT_QUICK_EXPORT_CONFIG;
    }
    const config = normalizeUiConfig(JSON.parse(raw) as Partial<QuickExportUiConfig>);
    if (window.localStorage.getItem(PDF_MIRROR_DEFAULT_MIGRATION_KEY) !== "1") {
      window.localStorage.setItem(PDF_MIRROR_DEFAULT_MIGRATION_KEY, "1");
      if (!config.pdfOptions.mirrorBottom) {
        config.pdfOptions = {
          ...config.pdfOptions,
          mirrorBottom: true
        };
      }
    }
    if (window.localStorage.getItem(PDF_MERGE_DEFAULT_MIGRATION_KEY) !== "1") {
      window.localStorage.setItem(PDF_MERGE_DEFAULT_MIGRATION_KEY, "1");
      if (!config.pdfOptions.mergeIntoSinglePdf) {
        config.pdfOptions = {
          ...config.pdfOptions,
          mergeIntoSinglePdf: true
        };
      }
    }
    if (window.localStorage.getItem(DXF_FILL_PADS_DEFAULT_MIGRATION_KEY) !== "1") {
      window.localStorage.setItem(DXF_FILL_PADS_DEFAULT_MIGRATION_KEY, "1");
      if (!config.dxfOptions.fillPads) {
        config.dxfOptions = {
          ...config.dxfOptions,
          fillPads: true
        };
      }
    }
    if (window.localStorage.getItem(FAB_CAM_MARKS_DEFAULT_MIGRATION_KEY) !== "1") {
      window.localStorage.setItem(FAB_CAM_MARKS_DEFAULT_MIGRATION_KEY, "1");
      if (!config.fabDrawing.includeFilmBlock || !config.fabDrawing.includeToolingCorners) {
        config.fabDrawing = {
          ...config.fabDrawing,
          includeFilmBlock: true,
          includeToolingCorners: true
        };
      }
    }
    if (window.localStorage.getItem(PRESET_AUTO_FORMAT_MIGRATION_KEY) !== "1") {
      window.localStorage.setItem(PRESET_AUTO_FORMAT_MIGRATION_KEY, "1");
      if (
        (config.activePreset === "allegro_native" && config.gerberFormat === "legacy_5_5") ||
        (config.activePreset === "protel_std" && config.gerberFormat === "inch_2_5")
      ) {
        config.gerberFormat = "auto";
      }
    }
    return config;
  } catch {
    return DEFAULT_QUICK_EXPORT_CONFIG;
  }
}

export function persistQuickExportConfig(config: QuickExportUiConfig): void {
  if (typeof window === "undefined") return;
  try {
    window.localStorage.setItem(STORAGE_KEY, JSON.stringify(config));
  } catch {
    // ignore storage quota errors
  }
}

export function extractProfileSnapshot(config: QuickExportUiConfig): QuickExportProfileSnapshot {
  const {
    activePreset: _a,
    activeCustomProfileId: _b,
    outlineTouchedByUser: _c,
    ...rest
  } = config;
  return JSON.parse(JSON.stringify(rest)) as QuickExportProfileSnapshot;
}

export function loadCustomExportProfiles(): QuickExportCustomProfile[] {
  if (typeof window === "undefined") return [];
  try {
    const raw = window.localStorage.getItem(PROFILES_STORAGE_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed
      .filter(
        (item): item is QuickExportCustomProfile =>
          Boolean(item) &&
          typeof item.id === "string" &&
          typeof item.name === "string" &&
          Boolean(item.config) &&
          typeof item.config === "object"
      )
      .map((item) => ({
        id: item.id,
        name: item.name,
        description: typeof item.description === "string" ? item.description : undefined,
        updatedAt: typeof item.updatedAt === "string" ? item.updatedAt : new Date().toISOString(),
        config: extractProfileSnapshot(normalizeUiConfig(item.config))
      }));
  } catch {
    return [];
  }
}

export function persistCustomExportProfiles(list: QuickExportCustomProfile[]): void {
  if (typeof window === "undefined") return;
  try {
    window.localStorage.setItem(PROFILES_STORAGE_KEY, JSON.stringify(list));
  } catch {
    // ignore storage quota errors
  }
}

export function serializeCustomProfileJson(profile: QuickExportCustomProfile): string {
  return JSON.stringify(
    {
      schema: PROFILE_BUNDLE_SCHEMA,
      exportedAt: new Date().toISOString(),
      profile
    },
    null,
    2
  );
}

export function parseCustomProfileJson(rawJson: string): QuickExportCustomProfile | null {
  try {
    const parsed = JSON.parse(rawJson) as Record<string, unknown>;
    if (!parsed || typeof parsed !== "object") return null;
    const maybeProfile =
      parsed.profile && typeof parsed.profile === "object"
        ? (parsed.profile as Record<string, unknown>)
        : parsed;
    const rawConfig =
      maybeProfile.config && typeof maybeProfile.config === "object"
        ? (maybeProfile.config as Partial<QuickExportUiConfig>)
        : (maybeProfile as Partial<QuickExportUiConfig>);
    const name =
      typeof maybeProfile.name === "string" && maybeProfile.name.trim()
        ? maybeProfile.name.trim()
        : "Imported Profile";
    const description =
      typeof maybeProfile.description === "string" ? maybeProfile.description.trim() : undefined;
    return {
      id: `profile-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
      name,
      description,
      updatedAt: new Date().toISOString(),
      config: extractProfileSnapshot(normalizeUiConfig(rawConfig))
    };
  } catch {
    return null;
  }
}

export function buildRunPayload(
  config: QuickExportUiConfig,
  lineWidth: number,
  runId: string
): QuickExportRunPayload {
  return {
    runId,
    outlineClass: config.outlineClass,
    lineWidth,
    steps: { ...config.steps },
    outputDir: config.outputDir.trim() || undefined,
    revision: config.revision.trim() || undefined,
    useTimestampFolder: config.useTimestampFolder,
    backupBeforeExport: config.backupBeforeExport,
    updateShapesBeforeExport: config.updateShapesBeforeExport,
    runDbDoctor: config.runDbDoctor,
    filmMode: config.filmMode,
    gerberFormat: config.gerberFormat,
    gerberFormatOptions: { ...config.gerberFormatOptions },
    includeRefDesInSilk: config.includeRefDesInSilk,
    includeViaSoldermask: config.includeViaSoldermask,
    assemblySource: config.assemblySource,
    includeOutlineInAllFilms: config.includeOutlineInAllFilms,
    includeBoardPaste: config.includeBoardPaste,
    vectorBasedPad: config.vectorBasedPad,
    separatePthNpth: config.separatePthNpth,
    disabledFilms: config.disabledFilms,
    filmLayerOverrides: config.filmLayerOverrides.map((o) => ({
      filmName: o.filmName,
      layers: [...o.layers]
    })),
    pdfMode: config.pdfMode,
    pdfOptions: {
      ...config.pdfOptions,
      sheets: config.pdfOptions.sheets.map((s) => ({
        ...s,
        layers: [...s.layers]
      }))
    },
    dxfIncludeCutout: config.dxfIncludeCutout,
    dxfIncludePlaceBound: config.dxfIncludePlaceBound,
    dxfOptions: {
      ...config.dxfOptions,
      commonLayers: [...config.dxfOptions.commonLayers],
      topLayers: [...config.dxfOptions.topLayers],
      bottomLayers: [...config.dxfOptions.bottomLayers]
    },
    smtFormat: config.smtFormat,
    smtExcludeDnp: config.smtExcludeDnp,
    smtUnit: config.smtUnit,
    fabPreset: config.fabPreset,
    namingOptions: { ...config.namingOptions },
    keepRawArtFiles: config.keepRawArtFiles,
    createGerberZip: config.createGerberZip,
    createFullArchiveZip: config.createFullArchiveZip,
    generateReadme: config.generateReadme,
    fabDrawing: { ...config.fabDrawing }
  };
}

// =============================================================================
// 1:1 Client-Side Naming Engine Preview (Mirrors Rust quick_export.rs)
// =============================================================================

function sanitizeTagClient(raw: string): string {
  return raw
    .trim()
    .replace(/[^A-Za-z0-9._-]/g, "_")
    .replace(/^_+|_+$/g, "");
}

function cleanRenderedFilenameClient(raw: string, fallback: string): string {
  let s = raw.trim();
  while (s.includes("__")) s = s.replace(/__/g, "_");
  while (s.includes("--")) s = s.replace(/--/g, "-");
  s = s.replace(/_\./g, ".").replace(/-\./g, ".").replace(/^[_-]+/, "");
  s = s.replace(/[\\/:*?"<>|]/g, "");
  return s || fallback;
}

export function getEffectiveNamingOptions(
  fabPreset: QuickExportFabPreset,
  userOpts: QuickExportNamingOptions
): QuickExportNamingOptions {
  if (fabPreset === "custom") return userOpts;
  const preset = NAMING_PRESET_TEMPLATES[fabPreset] ?? DEFAULT_NAMING_OPTIONS;
  return {
    ...preset,
    boardPrefixOverride: userOpts.boardPrefixOverride,
    appendRevisionToFiles: userOpts.appendRevisionToFiles,
    gerberZipTemplate: userOpts.gerberZipTemplate
  };
}

function renderTemplateClient(
  template: string,
  tokens: {
    board: string;
    rev: string;
    layer: string;
    seq: string;
    index: number;
    inner: number;
    signal: number;
    plane: number;
    drill: string;
    orig: string;
  }
): string {
  const tpl = template.trim();
  if (!tpl) return tokens.orig;
  const rendered = tpl
    .replace(/\{board\}/g, tokens.board)
    .replace(/\{rev\}/g, tokens.rev)
    .replace(/\{layer\}/g, tokens.layer)
    .replace(/\{seq\}/g, tokens.seq)
    .replace(/\{index\}/g, String(tokens.index))
    .replace(/\{inner\}/g, String(tokens.inner))
    .replace(/\{signal\}/g, String(tokens.signal))
    .replace(/\{plane\}/g, String(tokens.plane))
    .replace(/\{drill\}/g, tokens.drill)
    .replace(/\{orig\}/g, tokens.orig);
  return cleanRenderedFilenameClient(rendered, tokens.orig);
}

export function previewGerberFilename(
  origFileName: string,
  pcbname: string,
  revision: string,
  fabPreset: QuickExportFabPreset,
  userNamingOpts: QuickExportNamingOptions,
  copperLayers: QuickExportCopperLayer[]
): string {
  const opts = getEffectiveNamingOptions(fabPreset, userNamingOpts);
  const revClean = sanitizeTagClient(revision);
  const baseBoard = opts.boardPrefixOverride.trim()
    ? sanitizeTagClient(opts.boardPrefixOverride)
    : pcbname || "Board";
  const effectiveBoard =
    opts.appendRevisionToFiles && revClean ? `${baseBoard}_${revClean}` : baseBoard;

  const dotIdx = origFileName.lastIndexOf(".");
  const stem = dotIdx > 0 ? origFileName.slice(0, dotIdx) : origFileName;
  const extLow = dotIdx > 0 ? origFileName.slice(dotIdx).toLowerCase() : "";
  const seqMatch = /^(\d{2})_(.+)$/.exec(stem);
  const seq = seqMatch ? seqMatch[1] : "";
  const rawLayer = seqMatch ? seqMatch[2] : stem;
  const stripped = rawLayer.toUpperCase();

  const drillStem =
    pcbname &&
    stem.toLowerCase().startsWith(pcbname.toLowerCase()) &&
    effectiveBoard !== pcbname
      ? `${effectiveBoard}${stem.slice(pcbname.length)}`
      : stem;

  const baseTokens = {
    board: effectiveBoard,
    rev: revClean,
    layer: rawLayer,
    seq,
    index: 0,
    inner: 0,
    signal: 0,
    plane: 0,
    drill: drillStem,
    orig: origFileName
  };

  if (extLow === ".drl") {
    return renderTemplateClient(opts.ncDrill, baseTokens);
  }
  if (extLow === ".rou") {
    return renderTemplateClient(opts.ncRoute, baseTokens);
  }

  const fixedMap: Record<string, string> = {
    OUTLINE: opts.outline,
    BOARD_OUTLINE: opts.outline,
    DESIGN_OUTLINE: opts.outline,
    DRILL: opts.drillDrawing,
    NC_DRILL: opts.drillDrawing,
    DRILL_DRAWING: opts.drillDrawing,
    FAB_DRAWING: opts.drillDrawing,
    SILK_TOP: opts.silkTop,
    SILKSCREEN_TOP: opts.silkTop,
    SILK_BOTTOM: opts.silkBottom,
    SILKSCREEN_BOTTOM: opts.silkBottom,
    SOLD_TOP: opts.soldermaskTop,
    SOLDERMASK_TOP: opts.soldermaskTop,
    SOLD_BOTTOM: opts.soldermaskBottom,
    SOLDERMASK_BOTTOM: opts.soldermaskBottom,
    PAST_TOP: opts.pastemaskTop,
    PASTEMASK_TOP: opts.pastemaskTop,
    PAST_BOTTOM: opts.pastemaskBottom,
    PASTEMASK_BOTTOM: opts.pastemaskBottom
  };
  if (fixedMap[stripped]) {
    return renderTemplateClient(fixedMap[stripped], baseTokens);
  }

  const totalCu = copperLayers.length;
  let sigIdx = 0;
  let plnIdx = 0;
  for (let i = 0; i < totalCu; i++) {
    const ly = copperLayers[i];
    const layerNum = i + 1;
    const isTop = layerNum === 1;
    const isBot = layerNum === totalCu && totalCu >= 2;
    const isPlane = ly.isNegative || ly.subclassType.toUpperCase() === "PLANE";
    if (!isTop && !isBot) {
      if (isPlane) plnIdx += 1;
      else sigIdx += 1;
    }
    if (ly.name.toUpperCase() === stripped) {
      const tpl = isTop
        ? opts.topCopper
        : isBot
          ? opts.bottomCopper
          : isPlane
            ? opts.innerPlane
            : opts.innerSignal;
      return renderTemplateClient(tpl, {
        ...baseTokens,
        layer: ly.name,
        index: layerNum,
        inner: isTop || isBot ? 0 : i,
        signal: sigIdx,
        plane: plnIdx
      });
    }
  }

  return renderTemplateClient(opts.otherFilm, baseTokens);
}

export function previewGerberZipName(
  pcbname: string,
  revision: string,
  fabPreset: QuickExportFabPreset,
  namingOpts: QuickExportNamingOptions
): string {
  const revClean = sanitizeTagClient(revision);
  const baseBoard = namingOpts.boardPrefixOverride.trim()
    ? sanitizeTagClient(namingOpts.boardPrefixOverride)
    : pcbname || "Board";
  const revPart = revClean ? `_${revClean}` : "";
  const fallback = `${baseBoard}${revPart}_Gerber_${fabPreset.toUpperCase()}.zip`;
  const tpl = namingOpts.gerberZipTemplate.trim();
  if (!tpl) return fallback;
  const rendered = tpl
    .replace(/\{board\}/g, baseBoard)
    .replace(/\{rev\}/g, revClean)
    .replace(/\{preset\}/g, fabPreset.toUpperCase());
  const cleaned = cleanRenderedFilenameClient(rendered, fallback);
  return cleaned.toLowerCase().endsWith(".zip") ? cleaned : `${cleaned}.zip`;
}

export function isLegacyAllegro16(version?: string): boolean {
  const parsed = Number.parseFloat((version ?? "").trim());
  return Number.isFinite(parsed) && parsed > 0 && parsed < 17.2;
}

function extBadgeFromFilename(fileName: string): string {
  const dot = fileName.lastIndexOf(".");
  return dot >= 0 ? fileName.slice(dot) : fileName;
}

export function buildPlannedFilms(
  context: QuickExportContext | null,
  config: QuickExportUiConfig
): PlannedFilmItem[] {
  const pcbname = context?.designName || "Board";
  const copperLayers =
    context && context.copperLayers.length > 0
      ? context.copperLayers
      : [
          { index: 1, name: "TOP", isNegative: false, subclassType: "CONDUCTOR" },
          { index: 2, name: "BOTTOM", isNegative: false, subclassType: "CONDUCTOR" }
        ];

  const overrideMap = new Map<string, string[]>();
  for (const ovr of config.filmLayerOverrides) {
    if (ovr.filmName && ovr.layers.length > 0) {
      overrideMap.set(ovr.filmName.toUpperCase(), ovr.layers);
    }
  }

  if (config.filmMode === "keep_existing" && context) {
    return context.existingFilms.map((film) => {
      const upper = film.name.toUpperCase();
      const isHelper = upper === "ALL" || upper === "ADT" || upper === "ADB";
      const mappedName = isHelper
        ? `${film.name}.art`
        : previewGerberFilename(
            `${film.name}.art`,
            pcbname,
            config.revision,
            config.fabPreset,
            config.namingOptions,
            copperLayers
          );
      return {
        name: film.name,
        mappedName,
        mappedExt: isHelper ? ".art / .pdf" : extBadgeFromFilename(mappedName),
        isNegative: film.isNegative,
        isHelper,
        isOverridden: false,
        layers: film.layers,
        defaultLayers: film.layers
      };
    });
  }

  const legacy16 = isLegacyAllegro16(context?.allegroVersion);
  const resolvedOutline =
    legacy16 &&
    config.outlineClass === "DESIGN_OUTLINE" &&
    !context?.outlineDetection.hasDesignOutline
      ? "OUTLINE"
      : config.outlineClass;
  const includeCutoutLayer = !legacy16 || Boolean(context?.outlineDetection.hasCutout);
  const bgOutline = `BOARD GEOMETRY/${resolvedOutline}`;
  const optOutline = includeCutoutLayer ? [bgOutline, "BOARD GEOMETRY/CUTOUT"] : [bgOutline];
  const filmOutline = config.includeOutlineInAllFilms ? optOutline : [];

  const items: PlannedFilmItem[] = [];
  let seq = 1;
  const pad2 = (n: number) => String(n).padStart(2, "0");

  const pushFilm = (name: string, isNegative: boolean, isHelper: boolean, defaultLayers: string[]) => {
    const ovr = overrideMap.get(name.toUpperCase());
    const layers = ovr ?? defaultLayers;
    const mappedName = isHelper
      ? `${name}.art`
      : previewGerberFilename(
          `${name}.art`,
          pcbname,
          config.revision,
          config.fabPreset,
          config.namingOptions,
          copperLayers
        );
    items.push({
      name,
      mappedName,
      mappedExt: isHelper ? ".art / .pdf" : extBadgeFromFilename(mappedName),
      isNegative,
      isHelper,
      isOverridden: Boolean(ovr),
      layers,
      defaultLayers
    });
  };

  for (let i = 0; i < copperLayers.length; i++) {
    const ly = copperLayers[i];
    pushFilm(`${pad2(seq++)}_${ly.name}`, ly.isNegative, false, [
      ...filmOutline,
      `ETCH/${ly.name}`,
      `PIN/${ly.name}`,
      `VIA CLASS/${ly.name}`
    ]);
  }

  pushFilm(`${pad2(seq++)}_OUTLINE`, false, false, [...optOutline]);

  const fabActive = config.fabDrawing.enabled;
  const fabDrillLayers: string[] = fabActive
    ? [
        ...(config.fabDrawing.includeCrossSectionChart
          ? [
              "MANUFACTURING/XSECTION_CHART",
              "MANUFACTURING/BF_XSEC_VIAS",
              "MANUFACTURING/BF_XSEC_TEXT"
            ]
          : []),
        ...(config.fabDrawing.includeStackupTable ? ["MANUFACTURING/BF_STACKUP_TABLE"] : []),
        ...(config.fabDrawing.includeFabNotes ? ["MANUFACTURING/BF_FAB_NOTES"] : []),
        ...(config.fabDrawing.includeDimensions ? ["MANUFACTURING/BF_FAB_DIMS"] : []),
        ...(config.fabDrawing.includeTitleBlock ? ["MANUFACTURING/BF_TITLE_BLOCK"] : []),
        ...(config.fabDrawing.includeSheetFrame ? ["DRAWING FORMAT/BF_SHEET_FRAME"] : [])
      ]
    : [];

  pushFilm(`${pad2(seq++)}_DRILL`, false, false, [
    ...optOutline,
    "BOARD GEOMETRY/DIMENSION",
    "MANUFACTURING/NCDRILL_LEGEND",
    "MANUFACTURING/NCDRILL_FIGURE",
    ...fabDrillLayers
  ]);

  pushFilm(`${pad2(seq++)}_SILK_TOP`, false, false, [
    ...optOutline,
    "PACKAGE GEOMETRY/SILKSCREEN_TOP",
    "BOARD GEOMETRY/SILKSCREEN_TOP",
    ...(config.includeRefDesInSilk ? ["REF DES/SILKSCREEN_TOP"] : [])
  ]);

  pushFilm(`${pad2(seq++)}_SILK_BOTTOM`, false, false, [
    ...optOutline,
    "PACKAGE GEOMETRY/SILKSCREEN_BOTTOM",
    "BOARD GEOMETRY/SILKSCREEN_BOTTOM",
    ...(config.includeRefDesInSilk ? ["REF DES/SILKSCREEN_BOTTOM"] : [])
  ]);

  pushFilm(`${pad2(seq++)}_SOLD_TOP`, false, false, [
    ...filmOutline,
    "PIN/SOLDERMASK_TOP",
    "PACKAGE GEOMETRY/SOLDERMASK_TOP",
    "BOARD GEOMETRY/SOLDERMASK_TOP",
    ...(config.includeViaSoldermask ? ["VIA CLASS/SOLDERMASK_TOP"] : [])
  ]);

  pushFilm(`${pad2(seq++)}_SOLD_BOTTOM`, false, false, [
    ...filmOutline,
    "PIN/SOLDERMASK_BOTTOM",
    "PACKAGE GEOMETRY/SOLDERMASK_BOTTOM",
    "BOARD GEOMETRY/SOLDERMASK_BOTTOM",
    ...(config.includeViaSoldermask ? ["VIA CLASS/SOLDERMASK_BOTTOM"] : [])
  ]);

  pushFilm(`${pad2(seq++)}_PAST_TOP`, false, false, [
    ...filmOutline,
    "PIN/PASTEMASK_TOP",
    "PACKAGE GEOMETRY/PASTEMASK_TOP",
    ...(config.includeBoardPaste ? ["BOARD GEOMETRY/PASTEMASK_TOP"] : [])
  ]);

  pushFilm(`${pad2(seq++)}_PAST_BOTTOM`, false, false, [
    ...filmOutline,
    "PIN/PASTEMASK_BOTTOM",
    "PACKAGE GEOMETRY/PASTEMASK_BOTTOM",
    ...(config.includeBoardPaste ? ["BOARD GEOMETRY/PASTEMASK_BOTTOM"] : [])
  ]);

  if (config.steps.asm || config.steps.pdf) {
    const topAsmLayers =
      config.assemblySource === "silkscreen"
        ? ["PACKAGE GEOMETRY/SILKSCREEN_TOP", "REF DES/SILKSCREEN_TOP"]
        : config.assemblySource === "both"
          ? [
              "PACKAGE GEOMETRY/ASSEMBLY_TOP",
              "REF DES/ASSEMBLY_TOP",
              "PACKAGE GEOMETRY/SILKSCREEN_TOP",
              "REF DES/SILKSCREEN_TOP"
            ]
          : ["PACKAGE GEOMETRY/ASSEMBLY_TOP", "REF DES/ASSEMBLY_TOP"];
    const botAsmLayers = topAsmLayers.map((l) => l.replace(/_TOP/g, "_BOTTOM"));

    pushFilm("ADT", false, true, [...optOutline, "PIN/TOP", ...topAsmLayers]);
    pushFilm("ADB", false, true, [...optOutline, "PIN/BOTTOM", ...botAsmLayers]);
  }

  return items;
}

export function formatFileSize(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes < 0) return "0 B";
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

export function formatElapsedSec(ms: number): string {
  if (!Number.isFinite(ms) || ms <= 0) return "0.0";
  return (ms / 1000).toFixed(ms < 10_000 ? 1 : 0);
}
