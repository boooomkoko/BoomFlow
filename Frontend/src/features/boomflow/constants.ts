
import { TOOL_REGISTRY } from "@/features/boomflow/tools/registry";
import type {
  FontStyleToggle,
  HomeToolFilterItem,
  SkillToolItem
} from "@/features/boomflow/types";

export const FONT_STYLE_TOGGLE_ORDER: FontStyleToggle[] = [
  "bold",
  "italic",
  "underline"
];

export const DEFAULT_FONT_FAMILY_OPTIONS: string[] = [
  "Arial",
  "Calibri",
  "Cambria",
  "Candara",
  "Consolas",
  "Courier New",
  "Segoe UI",
  "Tahoma",
  "Times New Roman",
  "Trebuchet MS",
  "Verdana",
  "Microsoft YaHei",
  "SimSun",
  "SimHei",
  "KaiTi",
  "FangSong"
];

export const LAYER_CLASS_OPTIONS: string[] = [
  "BOARD GEOMETRY",
  "PACKAGE GEOMETRY",
  "SILKSCREEN"
];

export const LAYER_SUBCLASS_OPTIONS: string[] = [
  "DIMENSION",
  "TOP",
  "BOTTOM",
  "SOLDERMASK_TOP",
  "SOLDERMASK_BOTTOM",
  "SILKSCREEN_TOP",
  "SILKSCREEN_BOTTOM"
];

export const COMPACT_WINDOW_WIDTH = 400;

export const BRIDGE_STATUS_REFRESH_MS = 30_000;
export const BRIDGE_STATUS_REFRESH_FAST_MS = 3_000;
export const BRIDGE_STATUS_REFRESH_IDLE_MS = 15_000;

/**
 * Official 6-style shadcn radius tokens matching Frontend/src/styles/style-*.css
 * (vega / nova / lyra / maia / mira / luma) for bordered sub-panels, items & controls.
 */
export const SHADCN_PANEL_RADIUS =
  "rounded-lg style-vega:rounded-lg style-nova:rounded-lg style-lyra:rounded-none style-maia:rounded-2xl style-mira:rounded-lg style-luma:rounded-2xl style-rhea:rounded-2xl";
export const SHADCN_ITEM_RADIUS =
  "rounded-md style-vega:rounded-md style-nova:rounded-lg style-lyra:rounded-none style-maia:rounded-2xl style-mira:rounded-md style-luma:rounded-2xl style-rhea:rounded-2xl";
export const SHADCN_CONTROL_RADIUS =
  "rounded-md style-vega:rounded-md style-nova:rounded-lg style-lyra:rounded-none style-maia:rounded-xl style-mira:rounded-md style-luma:rounded-xl style-rhea:rounded-xl";
export const SHADCN_BUTTON_TRAY_RADIUS =
  "rounded-md style-vega:rounded-md style-nova:rounded-lg style-lyra:rounded-none style-maia:rounded-4xl style-mira:rounded-md style-luma:rounded-4xl style-rhea:rounded-2xl";
export const SHADCN_SWATCH_RADIUS =
  "rounded-[4px] style-vega:rounded-[4px] style-nova:rounded-[4px] style-lyra:rounded-none style-maia:rounded-[6px] style-mira:rounded-[4px] style-luma:rounded-[5px] style-rhea:rounded-[5px]";

/**
 * Read-only compatibility projection backed by `TOOL_REGISTRY`.
 * Add/edit tool definitions in `features/boomflow/tools/definitions.ts`.
 */
export const SKILL_TOOL_ITEMS: readonly SkillToolItem[] = TOOL_REGISTRY;

export const HOME_TOOL_FILTER_ITEMS: HomeToolFilterItem[] = [
  {
    id: "import",
    label: "Import",
    labelKey: "constants:filters.import",
    icon: { lucide: "FolderOpen", hugeicons: "FolderOpenIcon", remixicon: "RiFolderOpenLine" }
  },
  {
    id: "graphics",
    label: "Graphics",
    labelKey: "constants:filters.graphics",
    icon: { lucide: "ImageIcon", hugeicons: "Image01Icon", remixicon: "RiImageLine" }
  },
  {
    id: "automation",
    label: "Automation",
    labelKey: "constants:filters.automation",
    icon: { lucide: "Terminal", hugeicons: "ComputerTerminal01Icon", remixicon: "RiTerminalBoxLine" }
  },
  {
    id: "management",
    label: "Management",
    labelKey: "constants:filters.management",
    icon: { lucide: "BookmarkIcon", hugeicons: "Bookmark01Icon", remixicon: "RiBookmarkLine" }
  },
  {
    id: "export",
    label: "Export",
    labelKey: "constants:filters.export",
    icon: { lucide: "FileDown", hugeicons: "FileExportIcon", remixicon: "RiFileDownloadLine" }
  },
  {
    id: "manufacturing",
    label: "Manufacturing",
    labelKey: "constants:filters.manufacturing",
    icon: { lucide: "Factory", hugeicons: "Factory01Icon", remixicon: "RiFactoryLine" }
  },
  {
    id: "schematic",
    label: "Schematic",
    labelKey: "constants:filters.schematic",
    icon: { lucide: "FileText", hugeicons: "File01Icon", remixicon: "RiFileTextLine" }
  }
];
