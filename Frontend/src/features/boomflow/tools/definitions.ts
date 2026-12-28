import { defineTool, type ToolDescriptor } from "@/features/boomflow/tools/types";

export const TOOL_DEFINITIONS: readonly ToolDescriptor[] = [
  // 1. Library & Footprints (建库与封装)
  defineTool({
    id: "library-creator",
    title: "1-Click Library (LCSC)",
    titleKey: "constants:tools.libraryCreator.title",
    keyword: ".olb · Footprints · 3D",
    keywordKey: "constants:tools.libraryCreator.keyword",
    description: "Search LCSC parts to generate .olb, Allegro footprints & 3D STEP.",
    descriptionKey: "constants:tools.libraryCreator.description",
    tags: ["management", "schematic", "import"],
    category: "allegro",
    categories: ["capture", "allegro"],
    workflowGroup: "lib",
    searchAliases: "lcsc jlc jk 建库 立创 封装 3d step olb",
    icon: { lucide: "CircuitBoard", hugeicons: "ChipIcon", remixicon: "RiCpuLine" },
    isHero: true,
    requiresBridge: "both",
    layout: { dockedFooter: true },
    loader: () =>
      import("@/features/boomflow/views/library-creator/library-creator-view").then((m) => ({
        default: m.LibraryCreatorView
      }))
  }),
  defineTool({
    id: "footprint-hub",
    title: "Footprint Workbench",
    titleKey: "constants:tools.footprintHub.title",
    keyword: "Browse · Diff · Audit",
    keywordKey: "constants:tools.footprintHub.keyword",
    description:
      "Browse local .dra/.psm thumbnails by pin count & pitch, overlay datasheet screenshots, visual diff two footprints, audit health issues, batch normalize, and light-edit .dra files.",
    descriptionKey: "constants:tools.footprintHub.description",
    tags: ["management", "graphics", "automation"],
    category: "allegro",
    workflowGroup: "lib",
    searchAliases: "footprint hub fz dra psm pad 封装 缩略图 体检",
    icon: { lucide: "LayoutGrid", hugeicons: "GridViewIcon", remixicon: "RiLayoutGridLine" },
    requiresBridge: "allegro",
    layout: { flexFill: true, fullWidth: true },
    loader: () =>
      import("@/features/boomflow/views/footprint-hub/footprint-hub-view").then((m) => ({
        default: m.FootprintHubView
      }))
  }),

  // 2. Board Setup & Environment (建板与环境)
  defineTool({
    id: "stackup-manager",
    title: "Stackup & Impedance",
    titleKey: "constants:tools.stackupManager.title",
    keyword: "Stackup · Impedance · CM Rules",
    keywordKey: "constants:tools.stackupManager.keyword",
    description:
      "One-click import stackups (Fab presets, Excel/CSV, Allegro TCF/XML, or live board), auto-apply Allegro Cross-Section, 2D EM solve per-layer SE/Diff impedances, and populate Constraint Manager.",
    descriptionKey: "constants:tools.stackupManager.description",
    tags: ["management", "automation", "import"],
    category: "allegro",
    workflowGroup: "setup",
    searchAliases: "stackup impedance cset cm xsection cd zk gz jlc hq 叠层 层叠 阻抗 单端 差分 规则管理器 嘉立创 华秋",
    icon: { lucide: "Layers", hugeicons: "Layers01Icon", remixicon: "RiStackLine" },
    requiresBridge: "none",
    layout: { flexFill: true, fullWidth: true },
    loader: () =>
      import("@/features/boomflow/views/stackup-manager/stackup-manager-view").then((m) => ({
        default: m.StackupManagerView
      }))
  }),
  defineTool({
    id: "quick-xnet",
    title: "Quick XNet",
    titleKey: "constants:tools.quickXnet.title",
    keyword: "Click · Box · Auto Pair",
    keywordKey: "constants:tools.quickXnet.keyword",
    description:
      "Click or box-select series passive components (R/C/L/Resistor Packs/CMCs) to automatically bridge the nets on both sides into Allegro XNets.",
    descriptionKey: "constants:tools.quickXnet.description",
    tags: ["automation", "management"],
    category: "allegro",
    workflowGroup: "setup",
    searchAliases: "xnet quick xnet espice dml signal model chuanzu 串联 电阻 电容 排阻 共模 等长 扩展网络 快速设置",
    icon: { lucide: "Link2", hugeicons: "Link01Icon", remixicon: "RiLinkM" },
    requiresBridge: "allegro",
    layout: { dockedFooter: true },
    loader: () =>
      import("@/features/boomflow/views/quick-xnet-view").then((m) => ({
        default: m.QuickXnetView
      }))
  }),
  defineTool({
    id: "lib-path",
    title: "Library Paths",
    titleKey: "constants:tools.libPath.title",
    keyword: "psm · pad · step",
    keywordKey: "constants:tools.libPath.keyword",
    description:
      "Manage Allegro psmpath, padpath, steppath & devpath with priority ordering, missing-dir detection, and session/env modes.",
    descriptionKey: "constants:tools.libPath.description",
    tags: ["management"],
    category: "allegro",
    workflowGroup: "env",
    searchAliases: "lib path lj psmpath padpath steppath 路径 封装库",
    icon: { lucide: "FolderCog", hugeicons: "FolderManagementIcon", remixicon: "RiFolderSettingsLine" },
    requiresBridge: "allegro",
    layout: { flexFill: true },
    loader: () =>
      import("@/features/boomflow/views/lib-path-view").then((m) => ({
        default: m.LibPathView
      }))
  }),
  defineTool({
    id: "color-preset",
    title: "PCB Color Tool",
    titleKey: "constants:tools.colorPreset.title",
    keyword: "AD · PADS · KiCad",
    keywordKey: "constants:tools.colorPreset.keyword",
    description:
      "One-click KiCad / AD / PADS / custom 192-color PCB themes with GND highlighting, transparency, board capture and rollback.",
    descriptionKey: "constants:tools.colorPreset.description",
    tags: ["graphics", "utility"],
    category: "allegro",
    workflowGroup: "setup",
    searchAliases: "color preset ps ys kicad ad pads 配色 颜色 主题",
    icon: { lucide: "Palette", hugeicons: "PaintBoardIcon", remixicon: "RiPaletteLine" },
    requiresBridge: "allegro",
    layout: { dockedFooter: true },
    loader: () =>
      import("@/features/boomflow/views/color-preset-view").then((m) => ({
        default: m.ColorPresetView
      }))
  }),
  defineTool({
    id: "quick-grids",
    title: "Quick Grids",
    titleKey: "constants:tools.quickGrids.title",
    keyword: "mil / mm Presets",
    keywordKey: "constants:tools.quickGrids.keyword",
    description: "Quickly switch the working grid.",
    descriptionKey: "constants:tools.quickGrids.description",
    tags: ["utility"],
    category: "allegro",
    workflowGroup: "setup",
    searchAliases: "grid gd 格点 网格 mil mm",
    icon: { lucide: "Grid3x3", hugeicons: "GridIcon", remixicon: "RiGridLine" },
    requiresBridge: "allegro",
    loader: () =>
      import("@/features/boomflow/views/quick-grids-view").then((m) => ({
        default: m.QuickGridsView
      }))
  }),
  defineTool({
    id: "env-shortcut",
    title: "ENV Shortcuts",
    titleKey: "constants:tools.envShortcut.title",
    keyword: "funckey · alias · env",
    keywordKey: "constants:tools.envShortcut.keyword",
    description:
      "Read your active Allegro pcbenv/env shortcuts (funckey & alias), record keys, detect conflicts, and apply changes live without restarting Allegro.",
    descriptionKey: "constants:tools.envShortcut.description",
    tags: ["management", "utility"],
    category: "allegro",
    workflowGroup: "env",
    searchAliases: "env shortcut kj kjj funckey alias pcbenv 快捷键 热键",
    icon: { lucide: "Keyboard", hugeicons: "KeyboardIcon", remixicon: "RiKeyboardBoxLine" },
    requiresBridge: "allegro",
    layout: { flexFill: true },
    loader: () =>
      import("@/features/boomflow/views/env-shortcut-view").then((m) => ({
        default: m.EnvShortcutView
      }))
  }),
  defineTool({
    id: "calculator",
    title: "Calculator",
    titleKey: "constants:tools.calculator.title",
    keyword: "Trace · Via Math",
    keywordKey: "constants:tools.calculator.keyword",
    description: "Quick PCB-related calculations.",
    descriptionKey: "constants:tools.calculator.description",
    tags: ["utility"],
    category: "allegro",
    workflowGroup: "setup",
    searchAliases: "calc jsq 计算器 换算 线宽 过孔",
    icon: { lucide: "Calculator", hugeicons: "Calculator01Icon", remixicon: "RiCalculatorLine" },
    requiresBridge: "none",
    loader: () =>
      import("@/features/boomflow/views/calculator-view").then((m) => ({
        default: m.CalculatorView
      }))
  }),

  // 3. Routing & Silkscreen (布线与丝印)
  defineTool({
    id: "layer-view",
    title: "Quick Layer View",
    titleKey: "constants:tools.layerView.title",
    keyword: "Stackup · Films · Hotkeys",
    keywordKey: "constants:tools.layerView.keyword",
    description:
      "Flexible Allegro Visibility replacement with live RGB stackup matrix, persistent Numpad/custom hotkeys, artwork film preview, one-click color & artwork setup, and 25-step undo.",
    descriptionKey: "constants:tools.layerView.description",
    tags: ["graphics", "utility", "automation"],
    category: "allegro",
    workflowGroup: "route",
    searchAliases: "layer view visibility hc qc huanceng qieceng cengdie guanghui film solo 换层 切层 层叠 光绘 视图 快捷键",
    icon: { lucide: "Eye", hugeicons: "ViewIcon", remixicon: "RiEyeLine" },
    requiresBridge: "allegro",
    layout: { flexFill: true, fullWidth: true },
    loader: () =>
      import("@/features/boomflow/views/layer-view/layer-view").then((m) => ({
        default: m.LayerView
      }))
  }),
  defineTool({
    id: "route-copy",
    title: "Cross-Board Route Copy",
    titleKey: "constants:tools.routeCopy.title",
    keyword: "DDR · Stackup · Dual PCB",
    keywordKey: "constants:tools.routeCopy.keyword",
    description:
      "Live dual-Allegro route transfer for DDR & high-speed buses: 2D overlay drag alignment, heterogeneous stackup & impedance width remapping, 5-level net inference, and 1-click Undo.",
    descriptionKey: "constants:tools.routeCopy.description",
    tags: ["automation", "graphics", "management"],
    category: "allegro",
    workflowGroup: "route",
    searchAliases: "route copy cross board ddr fz zx 跨板 复制走线 复用 高速 差分 叠层",
    icon: {
      lucide: "ArrowLeftRight",
      hugeicons: "ArrowLeftRightIcon",
      remixicon: "RiArrowLeftRightLine"
    },
    requiresBridge: "allegro",
    layout: { flexFill: true, fullWidth: true },
    loader: () =>
      import("@/features/boomflow/views/route-copy/route-copy-view").then((m) => ({
        default: m.RouteCopyView
      }))
  }),
  defineTool({
    id: "diff-via-keepout",
    title: "Diff Via Keepout",
    titleKey: "constants:tools.diffViaKeepout.title",
    keyword: "Anti-Pad · Batch",
    keywordKey: "constants:tools.diffViaKeepout.keyword",
    description:
      "Create rounded anti-pad route keepouts for differential vias (click or board-wide batch).",
    descriptionKey: "constants:tools.diffViaKeepout.description",
    tags: ["automation"],
    category: "allegro",
    workflowGroup: "route",
    searchAliases: "diff via keepout cf wk antipad 差分 过孔 挖空 反焊盘",
    icon: { lucide: "Layers", hugeicons: "Layers01Icon", remixicon: "RiStackLine" },
    requiresBridge: "allegro",
    layout: { dockedFooter: true },
    loader: () =>
      import("@/features/boomflow/views/diff-via-keepout-view").then((m) => ({
        default: m.DiffViaKeepoutView
      }))
  }),
  defineTool({
    id: "pad-corner-void",
    title: "Pad Corner Void",
    titleKey: "constants:tools.padCornerVoid.title",
    keyword: "Corner Cutout · Pick",
    keywordKey: "constants:tools.padCornerVoid.keyword",
    description:
      "Cut rounded rectangular voids or keepouts at the 4 corners of clicked or box-selected component pads (default 10×10 mil, R2.5 mil).",
    descriptionKey: "constants:tools.padCornerVoid.description",
    tags: ["automation"],
    category: "allegro",
    workflowGroup: "route",
    searchAliases: "pad corner void sj wk 焊盘 四角 挖空 避铜",
    icon: { lucide: "Crop", hugeicons: "CropIcon", remixicon: "RiCropLine" },
    requiresBridge: "allegro",
    layout: { dockedFooter: true },
    loader: () =>
      import("@/features/boomflow/views/pad-corner-void-view").then((m) => ({
        default: m.PadCornerVoidView
      }))
  }),
  defineTool({
    id: "auto-refdes",
    title: "Auto RefDes Placement",
    titleKey: "constants:tools.autoRefdes.title",
    keyword: "RefDes · Avoid · Preview",
    keywordKey: "constants:tools.autoRefdes.keyword",
    description:
      "Fast Rust spatial-hash auto silkscreen RefDes placement avoiding pads, untented vias, bodies & crossings with interactive preview and 1-click Undo.",
    descriptionKey: "constants:tools.autoRefdes.description",
    tags: ["automation", "graphics", "manufacturing"],
    category: "allegro",
    workflowGroup: "route",
    searchAliases: "auto refdes silk wh sy zdbf 位号 丝印 自动摆放 避让 旋转 居中",
    icon: { lucide: "Sparkles", hugeicons: "SparklesIcon", remixicon: "RiSparklingLine" },
    requiresBridge: "allegro",
    layout: { flexFill: true, fullWidth: true },
    loader: () =>
      import("@/features/boomflow/views/auto-refdes/auto-refdes-view").then((m) => ({
        default: m.AutoRefDesView
      }))
  }),
  defineTool({
    id: "silk",
    title: "Silk Import Tool",
    titleKey: "constants:tools.silk.title",
    keyword: "Text · SVG · Marks",
    keywordKey: "constants:tools.silk.keyword",
    description: "Text to BMP or direct BMP import.",
    descriptionKey: "constants:tools.silk.description",
    tags: ["import", "graphics"],
    category: "allegro",
    workflowGroup: "route",
    searchAliases: "silk sy bmp svg logo 丝印 文字 导入",
    icon: { lucide: "Stamp", hugeicons: "StampIcon", remixicon: "RiInkBottleLine" },
    requiresBridge: "allegro",
    layout: { dockedFooter: true },
    loader: () =>
      import("@/features/boomflow/views/silk-tool-view").then((m) => ({
        default: m.SilkToolView
      }))
  }),

  // 4. QA Verification & Manufacturing Output (检查与发板交付)
  defineTool({
    id: "dc-ir",
    title: "DC IR Drop & Via Sim",
    titleKey: "constants:tools.dcIr.title",
    keyword: "2.5D FVM · 3D Thermal · Via Load",
    keywordKey: "constants:tools.dcIr.keyword",
    description:
      "Pure-Rust 2.5D FVM DC IR drop, current density & electro-thermal simulation with Ansys-style 3D exploded layer heatmaps, 3D via current columns, animated flow lines, runtime KCL/convergence verification & Allegro spotlight focus.",
    descriptionKey: "constants:tools.dcIr.description",
    tags: ["automation", "graphics", "management"],
    category: "allegro",
    workflowGroup: "qa_output",
    searchAliases:
      "dc ir drop pi power ansys siwave fvm thermal via current 3d 仿真 压降 电流 过孔 载流 热力图 电源完整性",
    icon: { lucide: "Zap", hugeicons: "FlashIcon", remixicon: "RiFlashlightLine" },
    requiresBridge: "none",
    layout: { flexFill: true, fullWidth: true },
    loader: () =>
      import("@/features/boomflow/views/dc-ir/dc-ir-view").then((m) => ({
        default: m.DcIrView
      }))
  }),
  defineTool({
    id: "design-qa",
    title: "PCB Design QA",
    titleKey: "constants:tools.designQa.title",
    keyword: "General · Package · Design · Elec · Process · SI · DFA",
    keywordKey: "constants:tools.designQa.keyword",
    description:
      "Full 40-rule PCB QA engine (General, Package, Design, Electrical, Process, Signal Integrity, Assembly DFA) with process profiles, exact layer focus, RefDes misplacement links, Undo-safe dangling cleanup, and HTML/MD reports.",
    descriptionKey: "constants:tools.designQa.description",
    tags: ["manufacturing", "automation", "management"],
    category: "allegro",
    workflowGroup: "qa_output",
    searchAliases: "qa dfm dfa si drc check 体检 规则 跨分割 孔环 检查",
    icon: { lucide: "FileSearch", hugeicons: "FileSearchIcon", remixicon: "RiFileSearchLine" },
    requiresBridge: "allegro",
    layout: { flexFill: true, fullWidth: true },
    loader: () =>
      import("@/features/boomflow/views/design-qa/design-qa-view").then((m) => ({
        default: m.DesignQaView
      }))
  }),
  defineTool({
    id: "pcb-diff",
    title: "PCB Diff Tool",
    titleKey: "constants:tools.pcbDiff.title",
    keyword: "All Layers · XOR · Report",
    keywordKey: "constants:tools.pcbDiff.keyword",
    description:
      "Compare two Allegro PCB designs across all outer & inner copper layers, silkscreen, soldermask, components, and nets with pixel-exact XOR overlay, swipe curtain, blink, side-by-side sync, and offline HTML report export.",
    descriptionKey: "constants:tools.pcbDiff.description",
    tags: ["management", "graphics", "manufacturing"],
    category: "allegro",
    workflowGroup: "qa_output",
    searchAliases: "pcb diff db xor 对比 改版 差异",
    icon: { lucide: "GitCompareArrows", hugeicons: "GitCompareIcon", remixicon: "RiGitBranchLine" },
    requiresBridge: "allegro",
    layout: { flexFill: true, fullWidth: true },
    loader: () =>
      import("@/features/boomflow/views/pcb-diff/pcb-diff-view").then((m) => ({
        default: m.PcbDiffView
      }))
  }),
  defineTool({
    id: "quick-export",
    title: "1-Click Gerber Export",
    titleKey: "constants:tools.quickExport.title",
    keyword: "Gerber · Drill · SMT · ZIP",
    keywordKey: "constants:tools.quickExport.keyword",
    description:
      "Pre-flight DFM check, smart Gerber/NC drill/dual-side PDF/DXF/IPC/SMT/iBOM batch export, JLCPCB/HQPCB/Protel auto-renaming & ZIP packaging, with live pipeline progress and verification.",
    descriptionKey: "constants:tools.quickExport.description",
    tags: ["export", "manufacturing"],
    category: "allegro",
    workflowGroup: "qa_output",
    searchAliases: "gerber cam gh drl drill smt zip 光绘 钻孔 出图 发板 工艺图",
    icon: { lucide: "FileDown", hugeicons: "FileExportIcon", remixicon: "RiFileDownloadLine" },
    requiresBridge: "allegro",
    layout: { flexFill: true, fullWidth: true },
    loader: () =>
      import("@/features/boomflow/views/quick-export-view").then((m) => ({
        default: m.QuickExportView
      }))
  }),
  defineTool({
    id: "ibom",
    title: "Interactive BOM (iBOM)",
    titleKey: "constants:tools.ibom.title",
    keyword: "PCB · BOM · HTML",
    keywordKey: "constants:tools.ibom.keyword",
    description:
      "Export and render Interactive HTML BOM directly from the bridged Allegro board or local .brd directories, with front/back views, net highlighting, assembly checklist, and standalone HTML export.",
    descriptionKey: "constants:tools.ibom.description",
    tags: ["export", "manufacturing", "graphics"],
    category: "allegro",
    workflowGroup: "qa_output",
    searchAliases: "ibom wh bom html 位号图 焊接 交互",
    icon: { lucide: "Map", hugeicons: "MapsIcon", remixicon: "RiMap2Line" },
    requiresBridge: "allegro",
    layout: { flexFill: true, fullWidth: true },
    loader: () =>
      import("@/features/boomflow/views/ibom/ibom-view").then((m) => ({
        default: m.IbomView
      }))
  }),

  // 6. Low-Frequency, Maintenance & Extension
  defineTool({
    id: "auto-via",
    title: "Auto Via",
    titleKey: "constants:tools.autoVia.title",
    keyword: "Net Via Matrix",
    keywordKey: "constants:tools.autoVia.keyword",
    description: "Automatically place vias on nets.",
    descriptionKey: "constants:tools.autoVia.description",
    tags: ["automation"],
    category: "allegro",
    workflowGroup: "route",
    searchAliases: "auto via zddk 自动 过孔 阵列",
    icon: { lucide: "Route", hugeicons: "Route02Icon", remixicon: "RiRouteLine" },
    badge: "maintenance",
    requiresBridge: "allegro",
    layout: { dockedFooter: true },
    loader: () =>
      import("@/features/boomflow/views/auto-via-view").then((m) => ({
        default: m.AutoViaView
      }))
  }),
  defineTool({
    id: "export-symbol",
    title: "Export Symbol",
    titleKey: "constants:tools.exportSymbol.title",
    keyword: "Symbols & Pads",
    keywordKey: "constants:tools.exportSymbol.keyword",
    description: "Export symbols from Allegro.",
    descriptionKey: "constants:tools.exportSymbol.description",
    tags: ["import", "management"],
    category: "allegro",
    workflowGroup: "lib",
    searchAliases: "export symbol dc dra pad 导出 封装 提取",
    icon: { lucide: "FileOutput", hugeicons: "FileUploadIcon", remixicon: "RiFileTransferLine" },
    badge: "maintenance",
    requiresBridge: "allegro",
    layout: { flexFill: true },
    loader: () =>
      import("@/features/boomflow/views/export-symbol-view").then((m) => ({
        default: m.ExportSymbolView
      }))
  }),
  defineTool({
    id: "add-dyn-shape",
    title: "Add Dynamic Shape",
    titleKey: "constants:tools.addDynShape.title",
    keyword: "Dynamic Copper",
    keywordKey: "constants:tools.addDynShape.keyword",
    description: "Add dynamic copper shapes.",
    descriptionKey: "constants:tools.addDynShape.description",
    tags: ["automation", "graphics"],
    category: "allegro",
    workflowGroup: "route",
    searchAliases: "dyn shape copper 铜皮 铺铜 动态",
    icon: { lucide: "Shapes", hugeicons: "ShapesIcon", remixicon: "RiShapesLine" },
    badge: "maintenance",
    requiresBridge: "allegro",
    layout: { dockedFooter: true },
    loader: () =>
      import("@/features/boomflow/views/add-dyn-shape-view").then((m) => ({
        default: m.AddDynShapeView
      }))
  }),
  defineTool({
    id: "custom-skill",
    title: "Custom SKILL Host",
    titleKey: "constants:tools.customSkill.title",
    keyword: ".il UI Host",
    keywordKey: "constants:tools.customSkill.keyword",
    description:
      "Upload personal .il scripts to render axlForm UI in BoomFlow and execute live in Allegro.",
    descriptionKey: "constants:tools.customSkill.description",
    tags: ["automation", "management", "import"],
    category: "allegro",
    workflowGroup: "ext",
    searchAliases: "custom skill il cxt ile 脚本 自定义 托管",
    icon: { lucide: "Terminal", hugeicons: "ComputerTerminal01Icon", remixicon: "RiTerminalBoxLine" },
    badge: "beta",
    requiresBridge: "allegro",
    layout: { popoutable: true },
    loader: () =>
      import("@/features/boomflow/views/custom-skill-view").then((m) => ({
        default: m.CustomSkillView
      }))
  }),

  // 7. OrCAD Capture Tools (ordered by schematic workflow: Draw → Annotate → BOM → Diff)
  defineTool({
    id: "capture-offpage",
    title: "Off-Page",
    titleKey: "constants:tools.captureOffpage.title",
    keyword: "Off-Page · Labels",
    keywordKey: "constants:tools.captureOffpage.keyword",
    description: "Add Off-Page connectors or wire + net labels for selected nets.",
    descriptionKey: "constants:tools.captureOffpage.description",
    tags: ["schematic", "automation"],
    category: "capture",
    searchAliases: "offpage ky 跨页 连接 标签",
    icon: { lucide: "Workflow", hugeicons: "WorkflowCircle01Icon", remixicon: "RiNodeTree" },
    requiresBridge: "capture",
    loader: () =>
      import("@/features/boomflow/views/capture-offpage-view").then((m) => ({
        default: m.CaptureOffpageView
      }))
  }),
  defineTool({
    id: "capture-hover-tooltip",
    title: "Hover Property Tooltip",
    titleKey: "constants:tools.captureHoverTooltip.title",
    keyword: "Native Tooltip · Props",
    keywordKey: "constants:tools.captureHoverTooltip.keyword",
    description:
      "Show PCB Footprint, Value, Description, and custom properties directly on OrCAD Capture hover.",
    descriptionKey: "constants:tools.captureHoverTooltip.description",
    tags: ["schematic", "utility"],
    category: "capture",
    searchAliases: "hover tooltip tip xf xuanfu shuxing 悬浮 提示 属性 气泡 鼠标",
    icon: { lucide: "MessageSquareText", hugeicons: "Comment01Icon", remixicon: "RiChatQuoteLine" },
    requiresBridge: "capture",
    loader: () =>
      import("@/features/boomflow/views/capture-hover-tooltip-view").then((m) => ({
        default: m.CaptureHoverTooltipView
      }))
  }),
  defineTool({
    id: "capture-part-annotation",
    title: "NC Marker",
    titleKey: "constants:tools.capturePartAnnotation.title",
    keyword: "NC/*** Prefix",
    keywordKey: "constants:tools.capturePartAnnotation.keyword",
    description: "Batch mark or clear NC/*** Value prefixes on selected parts.",
    descriptionKey: "constants:tools.capturePartAnnotation.description",
    tags: ["schematic", "automation"],
    category: "capture",
    searchAliases: "nc dnp kt 空贴 标记 快捷键",
    icon: { lucide: "BadgeMinus", hugeicons: "UnavailableIcon", remixicon: "RiProhibitedLine" },
    requiresBridge: "capture",
    loader: () =>
      import("@/features/boomflow/views/capture-part-annotation-view").then((m) => ({
        default: m.CapturePartAnnotationView
      }))
  }),
  defineTool({
    id: "capture-reannotate",
    title: "RefDes Reannotate",
    titleKey: "constants:tools.captureReannotate.title",
    keyword: "By Schematic Page",
    keywordKey: "constants:tools.captureReannotate.keyword",
    description: "Re-annotate reference designators by schematic page.",
    descriptionKey: "constants:tools.captureReannotate.description",
    tags: ["schematic", "automation"],
    category: "capture",
    searchAliases: "reannotate wh 位号 重标 编号 原理图",
    icon: { lucide: "SquarePen", hugeicons: "Edit02Icon", remixicon: "RiEditBoxLine" },
    requiresBridge: "capture",
    layout: { dockedFooter: true },
    loader: () =>
      import("@/features/boomflow/views/capture-reannotate-view").then((m) => ({
        default: m.CaptureReannotateView
      }))
  }),
  defineTool({
    id: "capture-property-manager",
    title: "Property Manager & BOM",
    titleKey: "constants:tools.capturePropertyManager.title",
    keyword: "Edit · Locate · BOM",
    keywordKey: "constants:tools.capturePropertyManager.keyword",
    description:
      "Batch edit Capture part properties in an Excel-like table, click to locate, and export grouped BOM.",
    descriptionKey: "constants:tools.capturePropertyManager.description",
    tags: ["schematic", "management", "export"],
    category: "capture",
    searchAliases: "bom prop sx excel xlsx 属性 物料表 定位",
    icon: { lucide: "TableProperties", hugeicons: "Table01Icon", remixicon: "RiTableView" },
    requiresBridge: "capture",
    layout: { flexFill: true, fullWidth: true },
    loader: () =>
      import("@/features/boomflow/views/capture-property-manager-view").then((m) => ({
        default: m.CapturePropertyManagerView
      }))
  }),
  defineTool({
    id: "sch-diff",
    title: "Schematic Diff",
    titleKey: "constants:tools.schDiff.title",
    keyword: ".DSN · XOR · Netlist",
    keywordKey: "constants:tools.schDiff.keyword",
    description:
      "Offline native OrCAD .DSN schematic diff combining visual page comparison (XOR, swipe, blink, side-by-side), electrical BOM & netlist rename/N-drift detection, CIS variants, Capture live locate, and standalone HTML reports.",
    descriptionKey: "constants:tools.schDiff.description",
    tags: ["schematic", "management", "graphics"],
    category: "capture",
    searchAliases: "sch diff schematic dsn db xor netlist 原理图 对比 差异 改版 网表 变体",
    icon: { lucide: "GitCompareArrows", hugeicons: "GitCompareIcon", remixicon: "RiGitBranchLine" },
    requiresBridge: "none",
    layout: { flexFill: true, fullWidth: true },
    loader: () =>
      import("@/features/boomflow/views/sch-diff/sch-diff-view").then((m) => ({
        default: m.SchDiffView
      }))
  })
];
