import type {
  QuickExportAssemblySource,
  QuickExportContext,
  QuickExportFabDrawingOptions,
  QuickExportFabPreset,
  QuickExportFilmMode,
  QuickExportGerberFormat,
  QuickExportOutlineClass,
  QuickExportPdfMode,
  QuickExportRunPayload,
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
  includeRefDesInSilk: boolean;
  includeViaSoldermask: boolean;
  assemblySource: QuickExportAssemblySource;
  includeOutlineInAllFilms: boolean;
  includeBoardPaste: boolean;
  vectorBasedPad: boolean;
  separatePthNpth: boolean;
  disabledFilms: string[];
  pdfMode: QuickExportPdfMode;
  dxfIncludeCutout: boolean;
  dxfIncludePlaceBound: boolean;
  smtExcludeDnp: boolean;
  smtUnit: QuickExportSmtUnit;
  fabPreset: QuickExportFabPreset;
  keepRawArtFiles: boolean;
  createGerberZip: boolean;
  createFullArchiveZip: boolean;
  generateReadme: boolean;
  fabDrawing: QuickExportFabDrawingOptions;
}

export interface PlannedFilmItem {
  name: string;
  mappedExt: string;
  isNegative: boolean;
  isHelper: boolean;
  layers: string[];
}

const STORAGE_KEY = "boomflow.quick-export.config.v2";

export const DEFAULT_FAB_DRAWING_OPTIONS: QuickExportFabDrawingOptions = {
  enabled: false,
  includeCrossSectionChart: true,
  includeStackupTable: true,
  arrangeHdiDrillLegends: true,
  includeFabNotes: true,
  includeDimensions: true,
  includeTitleBlock: true,
  includeSheetFrame: true,
  includeFilmBlock: false,
  includeToolingCorners: false,
  ipcClass: "class2",
  surfaceFinish: "enig",
  soldermaskColor: "green",
  silkscreenColor: "white",
  copperFillMicrovias: true,
  keepNonFunctionalPads: true
};

export const DEFAULT_QUICK_EXPORT_CONFIG: QuickExportUiConfig = {
  activePreset: "jlcpcb_smt",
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
  includeRefDesInSilk: true,
  includeViaSoldermask: true,
  assemblySource: "assembly",
  includeOutlineInAllFilms: true,
  includeBoardPaste: true,
  vectorBasedPad: false,
  separatePthNpth: false,
  disabledFilms: [],
  pdfMode: "both",
  dxfIncludeCutout: true,
  dxfIncludePlaceBound: false,
  smtExcludeDnp: true,
  smtUnit: "mm",
  fabPreset: "jlcpcb",
  keepRawArtFiles: false,
  createGerberZip: true,
  createFullArchiveZip: false,
  generateReadme: true,
  fabDrawing: { ...DEFAULT_FAB_DRAWING_OPTIONS }
};

export interface ScenePresetDefinition {
  id: QuickExportScenePresetId;
  badge: string;
  patch: Partial<QuickExportUiConfig>;
}

export const SCENE_PRESETS: ScenePresetDefinition[] = [
  {
    id: "allegro_native",
    badge: "ART",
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
      includeIbom: false,
      fabPreset: "allegro_raw",
      gerberFormat: "legacy_5_5",
      includeRefDesInSilk: true,
      includeViaSoldermask: true,
      pdfMode: "both",
      dxfIncludeCutout: true,
      dxfIncludePlaceBound: false,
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
    badge: "2:5",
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
      gerberFormat: "inch_2_5",
      includeRefDesInSilk: true,
      includeViaSoldermask: true,
      createGerberZip: true,
      createFullArchiveZip: false,
      generateReadme: true,
      keepRawArtFiles: false
    }
  }
];

export function loadQuickExportConfig(): QuickExportUiConfig {
  if (typeof window === "undefined") return DEFAULT_QUICK_EXPORT_CONFIG;
  try {
    const raw = window.localStorage.getItem(STORAGE_KEY);
    if (!raw) return DEFAULT_QUICK_EXPORT_CONFIG;
    const parsed = JSON.parse(raw) as Partial<QuickExportUiConfig>;
    const validPresetIds = new Set<string>(SCENE_PRESETS.map((p) => p.id));
    const normalizedPreset: QuickExportUiConfig["activePreset"] =
      parsed.activePreset && validPresetIds.has(parsed.activePreset)
        ? parsed.activePreset
        : parsed.activePreset === "custom"
          ? "custom"
          : parsed.activePreset
            ? "custom"
            : DEFAULT_QUICK_EXPORT_CONFIG.activePreset;
    return {
      ...DEFAULT_QUICK_EXPORT_CONFIG,
      ...parsed,
      activePreset: normalizedPreset,
      outlineTouchedByUser: false,
      disabledFilms: Array.isArray(parsed.disabledFilms) ? parsed.disabledFilms : [],
      steps: {
        ...DEFAULT_QUICK_EXPORT_CONFIG.steps,
        ...(parsed.steps ?? {})
      },
      fabDrawing: {
        ...DEFAULT_FAB_DRAWING_OPTIONS,
        ...(parsed.fabDrawing ?? {})
      }
    };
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
    includeRefDesInSilk: config.includeRefDesInSilk,
    includeViaSoldermask: config.includeViaSoldermask,
    assemblySource: config.assemblySource,
    includeOutlineInAllFilms: config.includeOutlineInAllFilms,
    includeBoardPaste: config.includeBoardPaste,
    vectorBasedPad: config.vectorBasedPad,
    separatePthNpth: config.separatePthNpth,
    disabledFilms: config.disabledFilms,
    pdfMode: config.pdfMode,
    dxfIncludeCutout: config.dxfIncludeCutout,
    dxfIncludePlaceBound: config.dxfIncludePlaceBound,
    smtExcludeDnp: config.smtExcludeDnp,
    smtUnit: config.smtUnit,
    fabPreset: config.fabPreset,
    keepRawArtFiles: config.keepRawArtFiles,
    createGerberZip: config.createGerberZip,
    createFullArchiveZip: config.createFullArchiveZip,
    generateReadme: config.generateReadme,
    fabDrawing: { ...config.fabDrawing }
  };
}

function mapCopperExt(index: number, total: number, preset: QuickExportFabPreset): string {
  if (preset === "allegro_raw") return ".art";
  if (index === 1) return ".GTL";
  if (index === total && total >= 2) return ".GBL";
  return `.G${index}L`;
}

export function isLegacyAllegro16(version?: string): boolean {
  const parsed = Number.parseFloat((version ?? "").trim());
  return Number.isFinite(parsed) && parsed > 0 && parsed < 17.2;
}

export function buildPlannedFilms(
  context: QuickExportContext | null,
  config: QuickExportUiConfig
): PlannedFilmItem[] {
  const isRaw = config.fabPreset === "allegro_raw";
  if (config.filmMode === "keep_existing" && context) {
    return context.existingFilms.map((film) => {
      const upper = film.name.toUpperCase();
      const isHelper = upper === "ALL" || upper === "ADT" || upper === "ADB";
      return {
        name: film.name,
        mappedExt: isRaw ? ".art" : ".art",
        isNegative: film.isNegative,
        isHelper,
        layers: film.layers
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

  const copperLayers =
    context && context.copperLayers.length > 0
      ? context.copperLayers
      : [
          { index: 1, name: "TOP", isNegative: false, subclassType: "CONDUCTOR" },
          { index: 2, name: "BOTTOM", isNegative: false, subclassType: "CONDUCTOR" }
        ];

  const items: PlannedFilmItem[] = [];
  let seq = 1;
  const pad2 = (n: number) => String(n).padStart(2, "0");

  for (let i = 0; i < copperLayers.length; i++) {
    const ly = copperLayers[i];
    items.push({
      name: `${pad2(seq++)}_${ly.name}`,
      mappedExt: mapCopperExt(i + 1, copperLayers.length, config.fabPreset),
      isNegative: ly.isNegative,
      isHelper: false,
      layers: [...filmOutline, `ETCH/${ly.name}`, `PIN/${ly.name}`, `VIA CLASS/${ly.name}`]
    });
  }

  items.push({
    name: `${pad2(seq++)}_OUTLINE`,
    mappedExt: isRaw ? ".art" : ".GKO",
    isNegative: false,
    isHelper: false,
    layers: [...optOutline]
  });

  const fabActive = config.fabDrawing.enabled || Boolean(context?.subclasses.hasFabDrawing);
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

  items.push({
    name: `${pad2(seq++)}_DRILL`,
    mappedExt: isRaw ? ".art" : ".GDD",
    isNegative: false,
    isHelper: false,
    layers: [
      ...optOutline,
      "BOARD GEOMETRY/DIMENSION",
      "MANUFACTURING/NCDRILL_LEGEND",
      "MANUFACTURING/NCDRILL_FIGURE",
      ...fabDrillLayers
    ]
  });

  items.push({
    name: `${pad2(seq++)}_SILK_TOP`,
    mappedExt: isRaw ? ".art" : ".GTO",
    isNegative: false,
    isHelper: false,
    layers: [
      ...optOutline,
      "PACKAGE GEOMETRY/SILKSCREEN_TOP",
      "BOARD GEOMETRY/SILKSCREEN_TOP",
      ...(config.includeRefDesInSilk ? ["REF DES/SILKSCREEN_TOP"] : [])
    ]
  });

  items.push({
    name: `${pad2(seq++)}_SILK_BOTTOM`,
    mappedExt: isRaw ? ".art" : ".GBO",
    isNegative: false,
    isHelper: false,
    layers: [
      ...optOutline,
      "PACKAGE GEOMETRY/SILKSCREEN_BOTTOM",
      "BOARD GEOMETRY/SILKSCREEN_BOTTOM",
      ...(config.includeRefDesInSilk ? ["REF DES/SILKSCREEN_BOTTOM"] : [])
    ]
  });

  items.push({
    name: `${pad2(seq++)}_SOLD_TOP`,
    mappedExt: isRaw ? ".art" : ".GTS",
    isNegative: false,
    isHelper: false,
    layers: [
      ...filmOutline,
      "PIN/SOLDERMASK_TOP",
      "PACKAGE GEOMETRY/SOLDERMASK_TOP",
      "BOARD GEOMETRY/SOLDERMASK_TOP",
      ...(config.includeViaSoldermask ? ["VIA CLASS/SOLDERMASK_TOP"] : [])
    ]
  });

  items.push({
    name: `${pad2(seq++)}_SOLD_BOTTOM`,
    mappedExt: isRaw ? ".art" : ".GBS",
    isNegative: false,
    isHelper: false,
    layers: [
      ...filmOutline,
      "PIN/SOLDERMASK_BOTTOM",
      "PACKAGE GEOMETRY/SOLDERMASK_BOTTOM",
      "BOARD GEOMETRY/SOLDERMASK_BOTTOM",
      ...(config.includeViaSoldermask ? ["VIA CLASS/SOLDERMASK_BOTTOM"] : [])
    ]
  });

  items.push({
    name: `${pad2(seq++)}_PAST_TOP`,
    mappedExt: isRaw ? ".art" : ".GTP",
    isNegative: false,
    isHelper: false,
    layers: [
      ...filmOutline,
      "PIN/PASTEMASK_TOP",
      "PACKAGE GEOMETRY/PASTEMASK_TOP",
      ...(config.includeBoardPaste ? ["BOARD GEOMETRY/PASTEMASK_TOP"] : [])
    ]
  });

  items.push({
    name: `${pad2(seq++)}_PAST_BOTTOM`,
    mappedExt: isRaw ? ".art" : ".GBP",
    isNegative: false,
    isHelper: false,
    layers: [
      ...filmOutline,
      "PIN/PASTEMASK_BOTTOM",
      "PACKAGE GEOMETRY/PASTEMASK_BOTTOM",
      ...(config.includeBoardPaste ? ["BOARD GEOMETRY/PASTEMASK_BOTTOM"] : [])
    ]
  });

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

    items.push({
      name: "ADT",
      mappedExt: ".art / .pdf",
      isNegative: false,
      isHelper: true,
      layers: [...optOutline, "PIN/TOP", ...topAsmLayers]
    });
    items.push({
      name: "ADB",
      mappedExt: ".art / .pdf",
      isNegative: false,
      isHelper: true,
      layers: [...optOutline, "PIN/BOTTOM", ...botAsmLayers]
    });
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
