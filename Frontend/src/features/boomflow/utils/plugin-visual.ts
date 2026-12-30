import type {
  PluginRiskLevel,
  PluginTrustTier,
} from "@/features/boomflow/api/boomflow-api";
import type { SkillToolItem } from "@/features/boomflow/types";

const REPO_HOST_OWNER_RE =
  /^https?:\/\/(?:www\.)?(?:github\.com|gitee\.com|gitlab\.com|codeberg\.org|bitbucket\.org)\/([^/?#]+)(?:\/|$)/i;

export interface PluginDeveloperInput {
  publisher?: string | null;
  publisherId?: string | null;
  repository?: string | null;
  trustTier?: PluginTrustTier | string | null;
}

/**
 * Resolves a human-readable developer name for plugin marketplace cards & dialogs.
 * Official plugins show "BoomFlow"; community/third-party plugins hosted on
 * GitHub/Gitee/GitLab/Codeberg/Bitbucket prefer the repository owner so
 * namespace prefixes like `eda` or `boomflow` don't obscure the actual author.
 */
export function resolvePluginDeveloperName(input: PluginDeveloperInput): string {
  const pub = (input.publisher ?? "").trim();
  const pubId = (input.publisherId ?? "").trim().toLowerCase();
  if (input.trustTier === "official" || pubId === "official:boomflow") {
    return pub.toLowerCase() === "boomflow" || !pub ? "BoomFlow" : pub;
  }

  const repo = (input.repository ?? "").trim();
  if (repo) {
    const match = repo.match(REPO_HOST_OWNER_RE);
    const owner = match?.[1]?.trim();
    if (owner) {
      return owner;
    }
  }

  return pub || "Unknown";
}

export interface PluginVisualIdentity {
  icon: SkillToolItem["icon"];
}

export interface PluginVisualInput {
  id: string;
  category?: string | null;
  slot?: string | null;
  tags?: string[];
  runtimes?: string[];
}

/**
 * Pure official shadcn/ui icon tile surface following the active theme tokens.
 */
export const PLUGIN_ICON_TILE_CLASS =
  "bg-muted/70 text-foreground/80 ring-1 ring-inset ring-border/70 transition-colors group-hover/card:bg-accent group-hover/card:text-foreground";

export function resolvePluginVisual(input: PluginVisualInput): PluginVisualIdentity {
  const slot = (input.slot ?? "").trim();
  const idLower = input.id.toLowerCase();
  const tagSet = new Set((input.tags ?? []).map((t) => t.toLowerCase()));
  const hasHint = (...keywords: string[]) =>
    keywords.some((kw) => idLower.includes(kw) || tagSet.has(kw));

  // 1. Preset asset slots
  if (slot === "colorTheme") {
    return {
      icon: { lucide: "Palette", hugeicons: "PaintBoardIcon", remixicon: "RiPaletteLine" },
    };
  }
  if (slot === "envShortcuts") {
    return {
      icon: { lucide: "Keyboard", hugeicons: "KeyboardIcon", remixicon: "RiKeyboardBoxLine" },
    };
  }
  if (slot === "fabPreset") {
    return {
      icon: { lucide: "Factory", hugeicons: "Factory01Icon", remixicon: "RiFactoryLine" },
    };
  }
  if (slot === "qaProfile") {
    return {
      icon: {
        lucide: "CheckCircle2",
        hugeicons: "CheckmarkCircle02Icon",
        remixicon: "RiCheckboxCircleLine",
      },
    };
  }
  if (slot === "bomTemplate") {
    return {
      icon: {
        lucide: "FileSpreadsheet",
        hugeicons: "Table01Icon",
        remixicon: "RiFileExcel2Line",
      },
    };
  }

  // 2. Domain-specific tool plugins
  if (hasHint("diff", "netlist")) {
    return {
      icon: {
        lucide: "GitCompareArrows",
        hugeicons: "GitCompareIcon",
        remixicon: "RiGitBranchLine",
      },
    };
  }
  if (hasHint("pdf", "export")) {
    return {
      icon: {
        lucide: "FileOutput",
        hugeicons: "FileExportIcon",
        remixicon: "RiFileDownloadLine",
      },
    };
  }
  if (hasHint("teardrop", "fillet")) {
    return {
      icon: { lucide: "Sparkles", hugeicons: "SparklesIcon", remixicon: "RiSparkling2Line" },
    };
  }
  if (hasHint("diffpair", "routing")) {
    return {
      icon: { lucide: "Route", hugeicons: "Route02Icon", remixicon: "RiRouteLine" },
    };
  }
  if (hasHint("trace", "length", "ruler")) {
    return {
      icon: { lucide: "Ruler", hugeicons: "RulerIcon", remixicon: "RiRulerLine" },
    };
  }
  if (hasHint("refdes", "align", "silkscreen")) {
    return {
      icon: {
        lucide: "AlignCenter",
        hugeicons: "TextAlignCenterIcon",
        remixicon: "RiAlignCenter",
      },
    };
  }
  if (hasHint("net", "inspector")) {
    return {
      icon: { lucide: "Workflow", hugeicons: "FlowSquareIcon", remixicon: "RiFlowChart" },
    };
  }
  if (hasHint("erp", "mpn", "avl", "database")) {
    return {
      icon: { lucide: "Database", hugeicons: "DatabaseIcon", remixicon: "RiDatabase2Line" },
    };
  }

  // 3. Category / runtime fallbacks
  const runtimes = (input.runtimes ?? []).map((r) => r.toLowerCase());
  if (input.category === "webui") {
    return {
      icon: {
        lucide: "AppWindowIcon",
        hugeicons: "CursorInWindowIcon",
        remixicon: "RiLayoutGridLine",
      },
    };
  }
  if (
    input.category === "script" ||
    runtimes.includes("skill") ||
    runtimes.includes("tcl")
  ) {
    return {
      icon: {
        lucide: "Terminal",
        hugeicons: "ComputerTerminal01Icon",
        remixicon: "RiTerminalBoxLine",
      },
    };
  }
  if (input.category === "managed" || runtimes.includes("quickjs")) {
    return {
      icon: { lucide: "CircuitBoard", hugeicons: "ChipIcon", remixicon: "RiCpuLine" },
    };
  }

  return {
    icon: { lucide: "Package", hugeicons: "PackageIcon", remixicon: "RiArchiveLine" },
  };
}

export function riskDotClass(risk: PluginRiskLevel, isOpaque: boolean): string {
  if (isOpaque || risk === "critical_opaque" || risk === "high") {
    return "bg-destructive";
  }
  if (risk === "medium") {
    return "bg-primary";
  }
  return "bg-muted-foreground/45";
}

export interface PresetSlotTarget {
  toolId: string;
  toolTitleKey: string;
}

export function resolvePresetSlotTarget(
  slot: string | null | undefined
): PresetSlotTarget | null {
  switch ((slot ?? "").trim()) {
    case "colorTheme":
      return { toolId: "color-preset", toolTitleKey: "constants:tools.colorPreset.title" };
    case "envShortcuts":
      return { toolId: "env-shortcut", toolTitleKey: "constants:tools.envShortcut.title" };
    case "fabPreset":
      return { toolId: "quick-export", toolTitleKey: "constants:tools.quickExport.title" };
    case "qaProfile":
      return { toolId: "design-qa", toolTitleKey: "constants:tools.designQa.title" };
    case "bomTemplate":
      return {
        toolId: "capture-property-manager",
        toolTitleKey: "constants:tools.capturePropertyManager.title",
      };
    default:
      return null;
  }
}
