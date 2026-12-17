import type { DesignQaThresholds } from "@/features/boomflow/generated";

export type QaCategoryId = "general" | "package" | "design" | "electrical" | "process";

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
  "process"
];

/**
 * 1:1 rule catalog matching FP_QA.cxt + QA_Config.ini (5 categories, 28 rules).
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
  // 4. 电气 / Electrical (2)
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
  // 5. 工艺 / Process (10)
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
  }
];

export const PCB_THICKNESS_OPTIONS: readonly string[] = [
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

/** Exact defaults from FP_QA_GetConfigList + Default.dfx */
export const DEFAULT_FP_QA_THRESHOLDS: DesignQaThresholds = {
  solderTopArtwork: "",
  solderBotArtwork: "",
  silkTopArtwork: "",
  silkBotArtwork: "",
  pcbThickness: "1.6MM",
  outerThickness: "1OZ",
  silkMinWidthMil: 4.0,
  originOffsetMil: 5.0,
  maxItems: 500
};

export interface DesignQaUiPrefs {
  thresholds: DesignQaThresholds;
  enabledRuleIds: string[];
  autoSwitchLayer: boolean;
}

const STORAGE_KEY = "boomflow-design-qa-prefs-fp-v1";

export function defaultDesignQaPrefs(): DesignQaUiPrefs {
  return {
    thresholds: { ...DEFAULT_FP_QA_THRESHOLDS },
    enabledRuleIds: FP_QA_RULES.map((r) => r.id),
    autoSwitchLayer: true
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
    const enabled = Array.isArray(parsed.enabledRuleIds)
      ? parsed.enabledRuleIds.filter((id) => validIds.has(id))
      : fallback.enabledRuleIds;
    return {
      thresholds: {
        ...DEFAULT_FP_QA_THRESHOLDS,
        ...(parsed.thresholds ?? {})
      },
      enabledRuleIds: enabled.length > 0 ? enabled : fallback.enabledRuleIds,
      autoSwitchLayer:
        typeof parsed.autoSwitchLayer === "boolean" ? parsed.autoSwitchLayer : true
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
