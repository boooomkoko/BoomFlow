import type { DesignQaThresholds } from "@/features/boomflow/generated";

export type QaCategoryId =
  | "general"
  | "package"
  | "design"
  | "electrical"
  | "process"
  | "si"
  | "dfa";

export interface QaRuleCatalogItem {
  id: string;
  fpFuncName: string;
  category: QaCategoryId;
  defaultSeverity: "fail" | "warn" | "info";
  supportsFix?: boolean;
}

export const QA_CATEGORIES: readonly QaCategoryId[] = [
  "general",
  "package",
  "design",
  "electrical",
  "process",
  "si",
  "dfa"
];

/**
 * 40-rule PCB Design QA catalog (28 FP_QA + 2 Fab Capability + 10 Phase 2 SI/DFM/DFA rules).
 */
export const FP_QA_RULES: readonly QaRuleCatalogItem[] = [
  // 1. 常规 / General (2)
  {
    id: "general_design_unit",
    fpFuncName: "FP_QA_FUNC_DesignUnit",
    category: "general",
    defaultSeverity: "fail"
  },
  {
    id: "general_check_drc",
    fpFuncName: "FP_QA_FUNC_CheckDRC",
    category: "general",
    defaultSeverity: "fail"
  },
  // 2. 封装 / Package (6)
  {
    id: "package_no_refdes",
    fpFuncName: "FP_QA_FUNC_NoRefdes",
    category: "package",
    defaultSeverity: "fail"
  },
  {
    id: "package_symbol_orient",
    fpFuncName: "FP_QA_FUNC_SymbolOrient",
    category: "package",
    defaultSeverity: "fail"
  },
  {
    id: "package_comp_origin",
    fpFuncName: "FP_QA_FUNC_CompOrigin",
    category: "package",
    defaultSeverity: "fail"
  },
  {
    id: "package_no_place_bound",
    fpFuncName: "FP_QA_FUNC_NoPlaceBound",
    category: "package",
    defaultSeverity: "fail"
  },
  {
    id: "package_pad_no_solder",
    fpFuncName: "FP_QA_FUNC_PadNoSolder",
    category: "package",
    defaultSeverity: "fail"
  },
  {
    id: "package_pad_no_paste",
    fpFuncName: "FP_QA_FUNC_PadNoPaste",
    category: "package",
    defaultSeverity: "fail"
  },
  // 3. 设计 / Design (8)
  {
    id: "design_cline_acute",
    fpFuncName: "FP_QA_FUNC_ClineAcute",
    category: "design",
    defaultSeverity: "fail"
  },
  {
    id: "design_dangling_cline",
    fpFuncName: "FP_QA_FUNC_DanglingCline",
    category: "design",
    defaultSeverity: "fail",
    supportsFix: true
  },
  {
    id: "design_dangling_via",
    fpFuncName: "FP_QA_FUNC_DanglingVia",
    category: "design",
    defaultSeverity: "fail",
    supportsFix: true
  },
  {
    id: "design_dup_shape",
    fpFuncName: "FP_QA_FUNC_DupShape",
    category: "design",
    defaultSeverity: "fail"
  },
  {
    id: "design_via_overlap",
    fpFuncName: "FP_QA_FUNC_ViaOverlap",
    category: "design",
    defaultSeverity: "fail"
  },
  {
    id: "design_short_cline",
    fpFuncName: "FP_QA_FUNC_ShortCline",
    category: "design",
    defaultSeverity: "fail"
  },
  {
    id: "design_anti_etch_via",
    fpFuncName: "FP_QA_FUNC_AntiEtch_Via",
    category: "design",
    defaultSeverity: "fail"
  },
  {
    id: "design_invalid_symbol",
    fpFuncName: "FP_QA_FUNC_InvalidSymbol",
    category: "design",
    defaultSeverity: "fail"
  },
  {
    id: "design_antipad_clearance",
    fpFuncName: "BF_QA_AntipadClearance",
    category: "design",
    defaultSeverity: "fail"
  },
  // 4. 电气 / Electrical (4)
  {
    id: "electrical_single_net",
    fpFuncName: "FP_QA_FUNC_SingleNet",
    category: "electrical",
    defaultSeverity: "fail"
  },
  {
    id: "electrical_single_pin_comp",
    fpFuncName: "FP_QA_FUNC_SinglePinComp",
    category: "electrical",
    defaultSeverity: "fail"
  },
  {
    id: "electrical_two_pin_same_net",
    fpFuncName: "BF_QA_TwoPinSameNet",
    category: "electrical",
    defaultSeverity: "fail"
  },
  {
    id: "electrical_same_val_diff_pkg",
    fpFuncName: "BF_QA_SameValDiffPkg",
    category: "electrical",
    defaultSeverity: "warn"
  },
  // 5. 工艺 / Process (13)
  {
    id: "process_via_kind",
    fpFuncName: "FP_QA_FUNC_ViaKind",
    category: "process",
    defaultSeverity: "fail"
  },
  {
    id: "process_etch_on_solder",
    fpFuncName: "FP_QA_FUNC_EtchOnSolder",
    category: "process",
    defaultSeverity: "fail"
  },
  {
    id: "process_check_silk_width",
    fpFuncName: "FP_QA_FUNC_CheckSilkWidth",
    category: "process",
    defaultSeverity: "fail"
  },
  {
    id: "process_text_direction",
    fpFuncName: "FP_QA_FUNC_TextDirection",
    category: "process",
    defaultSeverity: "fail"
  },
  {
    id: "process_refdes_no_same_layer",
    fpFuncName: "FP_QA_FUNC_RefdesNoSameLayer",
    category: "process",
    defaultSeverity: "fail"
  },
  {
    id: "process_line_to_pin_acute",
    fpFuncName: "FP_QA_FUNC_LineToPinAcute",
    category: "process",
    defaultSeverity: "fail"
  },
  {
    id: "process_text_to_solder_mask",
    fpFuncName: "FP_QA_FUNC_TextToSolderMask",
    category: "process",
    defaultSeverity: "fail"
  },
  {
    id: "process_text_mirror",
    fpFuncName: "FP_QA_FUNC_TextMirror",
    category: "process",
    defaultSeverity: "fail"
  },
  {
    id: "process_copper_rate",
    fpFuncName: "FP_QA_FUNC_CopperRate",
    category: "process",
    defaultSeverity: "fail"
  },
  {
    id: "process_nc_route_path_check",
    fpFuncName: "FP_QA_FUNC_NcRoutePathCheck",
    category: "process",
    defaultSeverity: "warn"
  },
  {
    id: "process_aspect_ratio",
    fpFuncName: "BF_QA_AspectRatio",
    category: "process",
    defaultSeverity: "fail"
  },
  {
    id: "process_copper_trace_cap",
    fpFuncName: "BF_QA_CopperTraceCap",
    category: "process",
    defaultSeverity: "fail"
  },
  {
    id: "process_annular_ring",
    fpFuncName: "BF_QA_AnnularRing",
    category: "process",
    defaultSeverity: "fail"
  },
  // 6. 高速信号 / Signal Integrity (2)
  {
    id: "si_cross_plane",
    fpFuncName: "BF_QA_CrossPlane",
    category: "si",
    defaultSeverity: "fail"
  },
  {
    id: "si_testpoint_stub",
    fpFuncName: "BF_QA_TestpointStub",
    category: "si",
    defaultSeverity: "fail"
  },
  // 7. 装配 / Assembly DFA (4)
  {
    id: "dfa_refdes_proximity",
    fpFuncName: "BF_QA_RefdesProximity",
    category: "dfa",
    defaultSeverity: "warn"
  },
  {
    id: "dfa_board_edge_clear",
    fpFuncName: "BF_QA_BoardEdgeClear",
    category: "dfa",
    defaultSeverity: "warn"
  },
  {
    id: "dfa_bga_rework_clear",
    fpFuncName: "BF_QA_BgaReworkClear",
    category: "dfa",
    defaultSeverity: "warn"
  },
  {
    id: "dfa_wave_solder_clear",
    fpFuncName: "BF_QA_WaveSolderClear",
    category: "dfa",
    defaultSeverity: "warn"
  }
];

export const PCB_THICKNESS_OPTIONS: readonly string[] = [
  "AUTO",
  "0.2MM",
  "0.4MM",
  "0.6MM",
  "0.8MM",
  "1.0MM",
  "1.2MM",
  "1.4MM",
  "1.6MM",
  "1.8MM",
  "2.0MM",
  "2.2MM",
  "2.4MM",
  "2.6MM",
  "2.8MM",
  "3.0MM"
];

export const OUTER_THICKNESS_OPTIONS: readonly string[] = [
  "0.33OZ",
  "0.5OZ",
  "1OZ",
  "2OZ",
  "3OZ",
  "4OZ"
];

export type QaPresetProfileId = "prototype" | "production" | "hdi";
export type QaProfileId = QaPresetProfileId | "custom";

export const QA_PRESET_PROFILE_IDS: readonly QaPresetProfileId[] = [
  "prototype",
  "production",
  "hdi"
];

export const DEFAULT_POWER_NET_PATTERN =
  "GND|VCC|VDD|VSS|VEE|PWR|POWER|VBUS|VBAT|VTT|VREF|VIN|VOUT|3V3|5V|12V|24V|1V8|1V2|2V5|3P3|5P0|1P8|1P5|1P2|1P0|2P5|AGND|PGND|DGND|AVDD|DVDD|PVDD|SW|BST|PH";

export const DEFAULT_IGNORE_COMP_PATTERN =
  "MARK|FID|FIDUCIAL|MH|HOLE|MTG|TP|TEST|SHIELD|ID|REF|LOGO|MECH";

export const DEFAULT_IGNORE_SINGLE_NET_PATTERN = "NC|TP|TEST|UNUSED|DUMMY|RSV|RSVD";

type ProfileThresholdKeys =
  | "silkMinWidthMil"
  | "originOffsetMil"
  | "allowMetricUnits"
  | "maxViaTypes"
  | "viaOverlapMil"
  | "flagRightAngle"
  | "lineToPinAcuteDeg"
  | "outerCopperDiffPct"
  | "innerCopperDiffPct"
  | "antiEtchMarginMil"
  | "maxAspectRatio"
  | "ncRouteMinWidthMm"
  | "ncRouteCopperClearMil"
  | "minAnnularRingMil"
  | "minAntipadClearMil"
  | "crossPlaneMinMil"
  | "testpointStubMaxMil"
  | "silkSolderClearMil"
  | "silkSolderedPadsOnly"
  | "dfaEdgeClearMm"
  | "dfaBgaClearMm"
  | "dfaWaveClearMm";

export const QA_PROFILE_PRESETS: Record<
  QaPresetProfileId,
  Pick<DesignQaThresholds, ProfileThresholdKeys>
> = {
  prototype: {
    silkMinWidthMil: 4.0,
    originOffsetMil: 10.0,
    allowMetricUnits: true,
    maxViaTypes: 4,
    viaOverlapMil: 3.0,
    flagRightAngle: false,
    lineToPinAcuteDeg: 50.0,
    outerCopperDiffPct: 0.25,
    innerCopperDiffPct: 0.45,
    antiEtchMarginMil: 6.0,
    maxAspectRatio: 10.0,
    ncRouteMinWidthMm: 0.8,
    ncRouteCopperClearMil: 10.0,
    minAnnularRingMil: 3.0,
    minAntipadClearMil: 10.0,
    crossPlaneMinMil: 20.0,
    testpointStubMaxMil: 500.0,
    silkSolderClearMil: 0.0,
    silkSolderedPadsOnly: true,
    dfaEdgeClearMm: 2.0,
    dfaBgaClearMm: 2.0,
    dfaWaveClearMm: 2.5
  },
  production: {
    silkMinWidthMil: 4.0,
    originOffsetMil: 5.0,
    allowMetricUnits: true,
    maxViaTypes: 3,
    viaOverlapMil: 3.0,
    flagRightAngle: false,
    lineToPinAcuteDeg: 50.0,
    outerCopperDiffPct: 0.2,
    innerCopperDiffPct: 0.4,
    antiEtchMarginMil: 6.0,
    maxAspectRatio: 10.0,
    ncRouteMinWidthMm: 0.8,
    ncRouteCopperClearMil: 10.0,
    minAnnularRingMil: 3.0,
    minAntipadClearMil: 10.0,
    crossPlaneMinMil: 15.0,
    testpointStubMaxMil: 300.0,
    silkSolderClearMil: 0.0,
    silkSolderedPadsOnly: true,
    dfaEdgeClearMm: 2.5,
    dfaBgaClearMm: 2.5,
    dfaWaveClearMm: 3.0
  },
  hdi: {
    silkMinWidthMil: 3.5,
    originOffsetMil: 3.0,
    allowMetricUnits: true,
    maxViaTypes: 4,
    viaOverlapMil: 2.0,
    flagRightAngle: true,
    lineToPinAcuteDeg: 50.0,
    outerCopperDiffPct: 0.15,
    innerCopperDiffPct: 0.3,
    antiEtchMarginMil: 5.0,
    maxAspectRatio: 12.0,
    ncRouteMinWidthMm: 0.8,
    ncRouteCopperClearMil: 8.0,
    minAnnularRingMil: 2.5,
    minAntipadClearMil: 8.0,
    crossPlaneMinMil: 10.0,
    testpointStubMaxMil: 100.0,
    silkSolderClearMil: 0.0,
    silkSolderedPadsOnly: true,
    dfaEdgeClearMm: 1.5,
    dfaBgaClearMm: 1.5,
    dfaWaveClearMm: 2.0
  }
};

/** Outer copper weight (OZ) x process profile -> empirical min outer trace width (mils)
 *  Calibrated for modern Tier-1 / JLCPCB mass-production capability (3.5-4 mil @ 1OZ).
 */
export function getOuterCopperMinWidthMil(
  outerThickness: string,
  profileId: QaProfileId
): number {
  const m = (outerThickness || "1OZ").match(/[0-9]+(?:\.[0-9]+)?/);
  const oz = m ? Number.parseFloat(m[0]) : 1.0;
  const prof: QaPresetProfileId =
    profileId === "prototype" || profileId === "hdi" ? profileId : "production";

  if (oz <= 0.55) {
    return prof === "hdi" ? 3.0 : 3.5;
  }
  if (oz <= 1.15) {
    return prof === "hdi" ? 3.0 : 3.5;
  }
  if (oz <= 2.15) {
    return prof === "production" ? 6.0 : 5.0;
  }
  if (oz <= 3.15) {
    return prof === "production" ? 10.0 : 8.0;
  }
  return prof === "production" ? 12.0 : 10.0;
}

export function parseThicknessMm(pcbThickness: string): number | null {
  const raw = (pcbThickness || "").trim().toUpperCase();
  if (!raw || raw === "AUTO") return null;
  const m = raw.match(/[0-9]+(?:\.[0-9]+)?/);
  if (!m) return 1.6;
  const val = Number.parseFloat(m[0]);
  return Number.isFinite(val) && val > 0 ? val : 1.6;
}

/** Default thresholds aligned with Production profile */
export const DEFAULT_FP_QA_THRESHOLDS: DesignQaThresholds = {
  solderTopArtwork: "",
  solderBotArtwork: "",
  silkTopArtwork: "",
  silkBotArtwork: "",
  pcbThickness: "1.6MM",
  outerThickness: "1OZ",
  maxItems: 500,
  ...QA_PROFILE_PRESETS.production,
  powerNetPattern: DEFAULT_POWER_NET_PATTERN,
  ignoreCompPattern: DEFAULT_IGNORE_COMP_PATTERN,
  ignoreSingleNetPattern: DEFAULT_IGNORE_SINGLE_NET_PATTERN
};

export function applyProfileToThresholds(
  current: DesignQaThresholds,
  profileId: QaPresetProfileId
): DesignQaThresholds {
  return {
    ...current,
    ...QA_PROFILE_PRESETS[profileId]
  };
}

export function detectProfileId(thresholds: DesignQaThresholds): QaProfileId {
  const keys = Object.keys(QA_PROFILE_PRESETS.production) as ProfileThresholdKeys[];
  for (const id of QA_PRESET_PROFILE_IDS) {
    const preset = QA_PROFILE_PRESETS[id];
    const matches = keys.every((k) => {
      const a = thresholds[k];
      const b = preset[k];
      if (typeof a === "number" && typeof b === "number") {
        return Math.abs(a - b) < 1e-4;
      }
      return a === b;
    });
    if (matches) return id;
  }
  return "custom";
}

export interface DesignQaUiPrefs {
  schemaVersion: number;
  profileId: QaProfileId;
  thresholds: DesignQaThresholds;
  enabledRuleIds: string[];
  autoSwitchLayer: boolean;
  spotlightDim: boolean;
  ruleSummaryCollapsed: boolean;
}

const STORAGE_KEY = "boomflow-design-qa-prefs-fp-v1";
const CURRENT_SCHEMA_VERSION = 3;
const PHASE1_NEW_RULE_IDS = ["process_aspect_ratio", "process_copper_trace_cap"] as const;
const PHASE2_NEW_RULE_IDS = [
  "design_antipad_clearance",
  "electrical_two_pin_same_net",
  "electrical_same_val_diff_pkg",
  "process_annular_ring",
  "si_cross_plane",
  "si_testpoint_stub",
  "dfa_refdes_proximity",
  "dfa_board_edge_clear",
  "dfa_bga_rework_clear",
  "dfa_wave_solder_clear"
] as const;

export function defaultDesignQaPrefs(): DesignQaUiPrefs {
  return {
    schemaVersion: CURRENT_SCHEMA_VERSION,
    profileId: "production",
    thresholds: { ...DEFAULT_FP_QA_THRESHOLDS },
    enabledRuleIds: FP_QA_RULES.map((r) => r.id),
    autoSwitchLayer: true,
    spotlightDim: true,
    ruleSummaryCollapsed: false
  };
}

export function loadDesignQaPrefs(): DesignQaUiPrefs {
  const fallback = defaultDesignQaPrefs();
  if (typeof window === "undefined") return fallback;
  try {
    const raw = window.localStorage.getItem(STORAGE_KEY);
    if (!raw) return fallback;
    const parsed = JSON.parse(raw) as Partial<DesignQaUiPrefs>;
    const validIds = new Set(FP_QA_RULES.map((r) => r.id));
    let enabled = Array.isArray(parsed.enabledRuleIds)
      ? parsed.enabledRuleIds.filter((id) => validIds.has(id))
      : fallback.enabledRuleIds;
    const savedVersion = parsed.schemaVersion ?? 1;
    if (enabled.length === 0) {
      enabled = fallback.enabledRuleIds;
    } else if (savedVersion < CURRENT_SCHEMA_VERSION) {
      const set = new Set(enabled);
      if (savedVersion < 2) {
        for (const id of PHASE1_NEW_RULE_IDS) set.add(id);
      }
      if (savedVersion < 3) {
        for (const id of PHASE2_NEW_RULE_IDS) set.add(id);
      }
      enabled = Array.from(set);
    }
    let mergedThresholds: DesignQaThresholds = {
      ...DEFAULT_FP_QA_THRESHOLDS,
      ...(parsed.thresholds ?? {})
    };
    const savedProfile: QaProfileId | null =
      parsed.profileId &&
      (["prototype", "production", "hdi", "custom"] as const).includes(parsed.profileId)
        ? parsed.profileId
        : null;
    // Migrate v1/v2 preset profiles onto the updated Phase 2 calibrated thresholds & expanded power net tokens
    if (savedVersion < 3 && savedProfile && savedProfile !== "custom") {
      mergedThresholds = {
        ...applyProfileToThresholds(mergedThresholds, savedProfile),
        powerNetPattern: DEFAULT_POWER_NET_PATTERN
      };
    }
    const profileId: QaProfileId = savedProfile ?? detectProfileId(mergedThresholds);
    return {
      schemaVersion: CURRENT_SCHEMA_VERSION,
      profileId,
      thresholds: mergedThresholds,
      enabledRuleIds: enabled,
      autoSwitchLayer:
        typeof parsed.autoSwitchLayer === "boolean" ? parsed.autoSwitchLayer : true,
      spotlightDim: typeof parsed.spotlightDim === "boolean" ? parsed.spotlightDim : true,
      ruleSummaryCollapsed:
        typeof parsed.ruleSummaryCollapsed === "boolean" ? parsed.ruleSummaryCollapsed : false
    };
  } catch {
    return fallback;
  }
}

export function saveDesignQaPrefs(prefs: DesignQaUiPrefs): void {
  if (typeof window === "undefined") return;
  try {
    window.localStorage.setItem(STORAGE_KEY, JSON.stringify(prefs));
  } catch {
    // Ignore storage quota errors
  }
}
