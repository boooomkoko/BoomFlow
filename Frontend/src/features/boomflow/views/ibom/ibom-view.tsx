import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { toast } from "sonner";

import { useTheme } from "@/components/theme-provider";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger
} from "@/components/ui/dropdown-menu";
import { IconPlaceholder } from "@/components/ui/icons/icon-placeholder";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { Progress } from "@/components/ui/progress";
import { ScrollArea } from "@/components/ui/scroll-area";
import { SearchCombobox, type SearchComboboxOption } from "@/components/ui/search-combobox";
import { Separator } from "@/components/ui/separator";
import { Switch } from "@/components/ui/switch";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { ToggleGroup, ToggleGroupItem } from "@/components/ui/toggle-group";
import { boomflowApi, isNativeBridgeAvailable } from "@/features/boomflow/api/boomflow-api";
import {
  COMPACT_WINDOW_WIDTH,
  SHADCN_CONTROL_RADIUS,
  SHADCN_ITEM_RADIUS,
  SHADCN_PANEL_RADIUS
} from "@/features/boomflow/constants";
import { useAppStore } from "@/features/boomflow/store";
import type {
  IbomConfig,
  IbomContextResult,
  IbomExportResult,
  IbomPcbFileItem
} from "@/features/boomflow/types";
import {
  formatMiddleEllipsisPath,
  getLogicalWindowWidth,
  loadWideModePref,
  saveWideModePref,
  setWindowExpandedByTool
} from "@/features/boomflow/utils";
import { cn } from "@/lib/utils";

import { IbomCanvas, type IbomCanvasHandle } from "./ibom-canvas";
import { IbomConfigDialog } from "./ibom-config-dialog";
import { buildStandaloneIbomHtml } from "./ibom-html-exporter";
import {
  compareRefdes,
  compileIbomDocument,
  defaultIbomLayerVisibility,
  fmtIbomDim,
  resolveIbomPalette,
  type CompiledIbomBoard,
  type IbomBoardTheme,
  type IbomLayerVisibility,
  type IbomViewSide
} from "./ibom-model";

const STORAGE_KEY_CONFIG = "boomflow.ibom.config.v1";
const WIDE_WINDOW_WIDTH = 1240;
const WIDE_BREAKPOINT_PX = 860;
const WIDE_PREF_TOOL_ID = "ibom";

type MainTab = "interactive" | "bom";
type LeftTab = "bom" | "files";
type RightTab = "layers" | "inspect";
type NarrowPane = "list" | "canvas" | "inspector";
type BomSortKey = "ref" | "qty" | "val" | "footprint";

interface DisplayBomRow {
  key: string;
  refs: string[];
  val: string;
  footprint: string;
  layerLabel: "F" | "B" | "F+B";
  isDnp: boolean;
  extraSample: Record<string, string>;
}

const DEFAULT_CONFIG: IbomConfig = {
  pcbDirs: [],
  includeSubdirs: true,
  exportOptions: {
    includeCopper: true,
    textsAsSvgPaths: true,
    excludeDnp: false,
    revision: "",
    company: "",
    encryptedEnvMode: false
  }
};

function loadStoredConfig(): IbomConfig {
  try {
    const raw = localStorage.getItem(STORAGE_KEY_CONFIG);
    if (!raw) return DEFAULT_CONFIG;
    const parsed = JSON.parse(raw) as Partial<IbomConfig>;
    const opts = parsed.exportOptions ?? DEFAULT_CONFIG.exportOptions;
    return {
      pcbDirs: Array.isArray(parsed.pcbDirs) ? parsed.pcbDirs : [],
      includeSubdirs: parsed.includeSubdirs !== false,
      exportOptions: {
        includeCopper: opts.includeCopper !== false,
        textsAsSvgPaths: opts.textsAsSvgPaths !== false,
        excludeDnp: opts.excludeDnp === true,
        revision: typeof opts.revision === "string" ? opts.revision : "",
        company: typeof opts.company === "string" ? opts.company : "",
        encryptedEnvMode: opts.encryptedEnvMode === true
      }
    };
  } catch {
    return DEFAULT_CONFIG;
  }
}

function saveStoredConfig(cfg: IbomConfig): void {
  try {
    localStorage.setItem(STORAGE_KEY_CONFIG, JSON.stringify(cfg));
  } catch {
    // ignore storage errors
  }
}

function loadBoardChecklist(key: string): { placed: Set<string>; sourced: Set<string> } {
  try {
    const raw = localStorage.getItem(key);
    if (!raw) return { placed: new Set(), sourced: new Set() };
    const parsed = JSON.parse(raw) as { placed?: string[]; sourced?: string[] };
    return {
      placed: new Set(Array.isArray(parsed.placed) ? parsed.placed : []),
      sourced: new Set(Array.isArray(parsed.sourced) ? parsed.sourced : [])
    };
  } catch {
    return { placed: new Set(), sourced: new Set() };
  }
}

function saveBoardChecklist(key: string, placed: Set<string>, sourced: Set<string>): void {
  try {
    localStorage.setItem(
      key,
      JSON.stringify({ placed: Array.from(placed), sourced: Array.from(sourced) })
    );
  } catch {
    // ignore
  }
}

function formatFileSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(0)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

function formatMtime(ms: number): string {
  if (!ms) return "-";
  const d = new Date(ms);
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

function buildDefaultExportPath(sourcePath: string, designName: string, suffix: string): string {
  const safeName = (designName || "board")
    .replace(/\.(brd|mcm|sip|json)$/i, "")
    .replace(/[\\/:*?"<>|]+/g, "_")
    .trim() || "board";
  const fileName = `${safeName}${suffix}`;
  const trimmed = (sourcePath || "").trim();
  if (!trimmed) return fileName;
  const idx = Math.max(trimmed.lastIndexOf("\\"), trimmed.lastIndexOf("/"));
  if (idx <= 0) return fileName;
  return `${trimmed.slice(0, idx)}\\${fileName}`;
}

export function IbomView() {
  const { resolvedTheme } = useTheme();
  const isDark = resolvedTheme
    ? resolvedTheme === "dark"
    : typeof document !== "undefined" && document.documentElement.classList.contains("dark");

  const globalBridgeStatus = useAppStore((s) => s.bridgeStatus);

  const canvasRef = useRef<IbomCanvasHandle | null>(null);
  const resizingWindowRef = useRef(false);
  const windowTransitionSeqRef = useRef(0);
  const revealTimerRef = useRef<number | null>(null);
  const isWideRef = useRef(false);

  const [isWide, setIsWide] = useState(() =>
    typeof window !== "undefined" ? getLogicalWindowWidth() >= WIDE_BREAKPOINT_PX : false
  );
  const [windowTransition, setWindowTransition] = useState<"expanding" | "collapsing" | null>(null);
  const [justRevealed, setJustRevealed] = useState(false);

  const [mainTab, setMainTab] = useState<MainTab>("interactive");
  const [leftTab, setLeftTab] = useState<LeftTab>("bom");
  const [rightTab, setRightTab] = useState<RightTab>("layers");
  const [narrowPane, setNarrowPane] = useState<NarrowPane>("list");

  const [config, setConfig] = useState<IbomConfig>(() => loadStoredConfig());
  const [configOpen, setConfigOpen] = useState(false);
  const [pickerPopoverOpen, setPickerPopoverOpen] = useState(false);
  const [pickerSearch, setPickerSearch] = useState("");

  const [context, setContext] = useState<IbomContextResult | null>(null);
  const [pcbFiles, setPcbFiles] = useState<IbomPcbFileItem[]>([]);
  const [fileQuery, setFileQuery] = useState("");
  const [scanning, setScanning] = useState(false);

  // Active loaded board
  const [exportMeta, setExportMeta] = useState<Omit<IbomExportResult, "data"> | null>(null);
  const [board, setBoard] = useState<CompiledIbomBoard | null>(null);
  const [exporting, setExporting] = useState(false);
  const [exportLabel, setExportLabel] = useState("");
  const [errorText, setErrorText] = useState<string | null>(null);

  // BOM filters & checklist
  const [bomQuery, setBomQuery] = useState("");
  const [sideFilter, setSideFilter] = useState<"ALL" | "F" | "B">("ALL");
  const [groupedMode, setGroupedMode] = useState(true);
  const [hidePlaced, setHidePlaced] = useState(false);
  const [hideDnp, setHideDnp] = useState(false);
  const [sortKey, setSortKey] = useState<BomSortKey>("ref");
  const [placedRefs, setPlacedRefs] = useState<Set<string>>(() => new Set());
  const [sourcedRefs, setSourcedRefs] = useState<Set<string>>(() => new Set());

  // Selection & highlight state
  const [activeRowKey, setActiveRowKey] = useState<string | null>(null);
  const [highlightedRefs, setHighlightedRefs] = useState<Set<string>>(() => new Set());
  const [hoveredRefs, setHoveredRefs] = useState<Set<string>>(() => new Set());
  const [selectedRef, setSelectedRef] = useState<string | null>(null);
  const [activeNet, setActiveNet] = useState<string | null>(null);

  // Canvas view settings
  const [viewSide, setViewSide] = useState<IbomViewSide>("FB");
  const [mirrorBack, setMirrorBack] = useState(true);
  const [rotationDeg, setRotationDeg] = useState(0);
  const [unit, setUnit] = useState<"mm" | "mil">("mm");
  const [boardTheme, setBoardTheme] = useState<IbomBoardTheme>("auto");
  const [layerVis, setLayerVis] = useState<IbomLayerVisibility>(() => defaultIbomLayerVisibility());

  const pal = useMemo(() => resolveIbomPalette(boardTheme, isDark), [boardTheme, isDark]);

  // Synchronize wide ref & resize listener (exact FootprintHubView pattern)
  useEffect(() => {
    isWideRef.current = isWide;
  }, [isWide]);

  useEffect(() => {
    const onResize = () => {
      if (resizingWindowRef.current) return;
      setIsWide(getLogicalWindowWidth() >= WIDE_BREAKPOINT_PX);
    };
    window.addEventListener("resize", onResize);
    return () => window.removeEventListener("resize", onResize);
  }, []);

  const runWindowWidthTransition = useCallback(async (nextWide: boolean, persistPref: boolean) => {
    const seq = ++windowTransitionSeqRef.current;
    const backgroundHex = document.documentElement.classList.contains("dark") ? "#0a0a0a" : "#ffffff";

    if (revealTimerRef.current !== null) {
      window.clearTimeout(revealTimerRef.current);
      revealTimerRef.current = null;
    }
    setJustRevealed(false);

    if (persistPref) {
      saveWideModePref(WIDE_PREF_TOOL_ID, nextWide);
    }
    setWindowExpandedByTool(nextWide);
    resizingWindowRef.current = true;
    setWindowTransition(nextWide ? "expanding" : "collapsing");

    await new Promise<void>((resolve) =>
      window.requestAnimationFrame(() => window.requestAnimationFrame(() => resolve()))
    );
    if (windowTransitionSeqRef.current !== seq) return;

    try {
      await boomflowApi.setWindowSize({
        width: nextWide ? WIDE_WINDOW_WIDTH : COMPACT_WINDOW_WIDTH,
        animate: true,
        durationMs: nextWide ? 185 : 165,
        backgroundHex
      });
    } catch {
      // Ignore in web preview
    }
    if (windowTransitionSeqRef.current !== seq) return;

    resizingWindowRef.current = false;
    setIsWide(
      nextWide ? isNativeBridgeAvailable() || getLogicalWindowWidth() >= WIDE_BREAKPOINT_PX : false
    );
    setWindowTransition(null);
    setJustRevealed(true);
    revealTimerRef.current = window.setTimeout(() => {
      revealTimerRef.current = null;
      setJustRevealed(false);
    }, 180);
  }, []);

  useEffect(() => {
    if (loadWideModePref(WIDE_PREF_TOOL_ID) && getLogicalWindowWidth() < WIDE_BREAKPOINT_PX) {
      void runWindowWidthTransition(true, false);
    } else if (getLogicalWindowWidth() >= WIDE_BREAKPOINT_PX) {
      setWindowExpandedByTool(true);
      setIsWide(true);
    }
    return () => {
      windowTransitionSeqRef.current += 1;
      if (revealTimerRef.current !== null) {
        window.clearTimeout(revealTimerRef.current);
        revealTimerRef.current = null;
      }
    };
  }, [runWindowWidthTransition]);

  const handleToggleWide = useCallback(async () => {
    const effectiveWide =
      windowTransition === "expanding"
        ? true
        : windowTransition === "collapsing"
          ? false
          : isWide;
    await runWindowWidthTransition(!effectiveWide, true);
  }, [isWide, windowTransition, runWindowWidthTransition]);

  const refreshContext = useCallback(async () => {
    try {
      const ctx = await boomflowApi.ibomGetContext();
      setContext(ctx);
    } catch {
      // ignore in web preview
    }
  }, []);

  const runScanDirs = useCallback(async (cfg: IbomConfig) => {
    if (cfg.pcbDirs.length === 0) {
      setPcbFiles([]);
      return;
    }
    setScanning(true);
    try {
      const res = await boomflowApi.ibomScanDirs({
        dirs: cfg.pcbDirs,
        includeSubdirs: cfg.includeSubdirs,
        options: cfg.exportOptions
      });
      setPcbFiles(res.items);
    } catch (err) {
      toast.error(err instanceof Error ? err.message : String(err));
    } finally {
      setScanning(false);
    }
  }, []);

  useEffect(() => {
    void refreshContext();
    void runScanDirs(config);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // Keep bridge session list fresh when global footer bridge status updates
  useEffect(() => {
    if (!globalBridgeStatus) return;
    setContext((prev) =>
      prev
        ? {
            ...prev,
            bridgeReady: Boolean(globalBridgeStatus.bridgeReady),
            allegroRunning: Boolean(globalBridgeStatus.allegroRunning),
            selectedPort: globalBridgeStatus.selectedPort ?? null,
            sessions: globalBridgeStatus.sessions ?? []
          }
        : prev
    );
  }, [globalBridgeStatus]);

  const applyExportResult = useCallback((res: IbomExportResult) => {
    const compiled = compileIbomDocument(res.data, res.designName);
    const checklist = loadBoardChecklist(compiled.storageKey);
    setBoard(compiled);
    setExportMeta({
      sourceKind: res.sourceKind,
      sourcePath: res.sourcePath,
      designName: res.designName,
      fromCache: res.fromCache,
      elapsedMs: res.elapsedMs,
      bridgePort: res.bridgePort
    });
    setPlacedRefs(checklist.placed);
    setSourcedRefs(checklist.sourced);
    setActiveRowKey(null);
    setHighlightedRefs(new Set());
    setHoveredRefs(new Set());
    setSelectedRef(null);
    setActiveNet(null);
    setErrorText(null);
    setLeftTab("bom");
    if (!isWideRef.current) {
      setNarrowPane("canvas");
    }
    // Auto-select F if board has no bottom components, else FB in wide mode or F in narrow mode
    if (compiled.stats.bottomComponents === 0) {
      setViewSide("F");
    } else if (isWideRef.current) {
      setViewSide("FB");
    } else {
      setViewSide("F");
    }
    toast.success(
      `${compiled.metadata.title} 已加载（${compiled.stats.totalComponents} 器件，${res.fromCache ? "缓存命中" : `${(res.elapsedMs / 1000).toFixed(2)}s`}）`
    );
  }, []);

  const handleExportBridged = useCallback(
    async (explicitPort?: number | null) => {
      setExporting(true);
      setErrorText(null);
      setExportLabel("正在从当前桥接 Allegro 工程导出位号图...");
      setPickerPopoverOpen(false);
      try {
        const res = await boomflowApi.ibomExportBridged({
          port: explicitPort ?? null,
          options: config.exportOptions
        });
        applyExportResult(res);
        void refreshContext();
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        setErrorText(msg);
        toast.error(msg);
      } finally {
        setExporting(false);
      }
    },
    [config.exportOptions, applyExportResult, refreshContext]
  );

  const handleExportFile = useCallback(
    async (filePath: string, force = false) => {
      const trimmed = filePath.trim();
      if (!trimmed) return;
      setExporting(true);
      setErrorText(null);
      const isJson = trimmed.toLowerCase().endsWith(".json");
      setExportLabel(
        isJson
          ? "正在读取 iBOM JSON 文件..."
          : force
            ? "正在强制通过 Allegro 重新解析 .brd..."
            : "正在解析本地 PCB 文件（已缓存文件将瞬开）..."
      );
      setPickerPopoverOpen(false);
      try {
        const res = await boomflowApi.ibomExportFile({
          path: trimmed,
          force,
          options: config.exportOptions
        });
        applyExportResult(res);
        void refreshContext();
        if (config.pcbDirs.length > 0 && !res.fromCache) {
          void runScanDirs(config);
        }
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        setErrorText(msg);
        toast.error(msg);
      } finally {
        setExporting(false);
      }
    },
    [config, applyExportResult, refreshContext, runScanDirs]
  );

  const handlePickSingleFile = useCallback(async () => {
    setPickerPopoverOpen(false);
    const picked = await boomflowApi.pickPcbFile();
    if (!picked) return;
    await handleExportFile(picked, false);
  }, [handleExportFile]);

  const handleForceReexport = useCallback(() => {
    if (!exportMeta) return;
    if (exportMeta.sourceKind === "bridged") {
      void handleExportBridged(exportMeta.bridgePort ?? null);
    } else if (exportMeta.sourcePath) {
      void handleExportFile(exportMeta.sourcePath, true);
    }
  }, [exportMeta, handleExportBridged, handleExportFile]);

  const handleExportHtml = useCallback(async () => {
    if (!board) {
      toast.info("请先导出或载入一个 PCB 工程");
      return;
    }
    try {
      const html = buildStandaloneIbomHtml(board.raw, {
        initialTheme: boardTheme,
        isDark,
        includeInitialPlaced: Array.from(placedRefs),
        includeInitialSourced: Array.from(sourcedRefs)
      });
      const defaultPath = buildDefaultExportPath(
        exportMeta?.sourcePath || "",
        board.metadata.title,
        "_ibom.html"
      );
      const savePath = await boomflowApi.pickSaveHtmlPath(defaultPath);
      if (!savePath) return;
      await boomflowApi.writeTextFile({ path: savePath, content: html });
      toast.success("独立交互式 HTML 已导出", {
        description: formatMiddleEllipsisPath(savePath, 52),
        action: {
          label: "打开 HTML",
          onClick: () => {
            void boomflowApi.openLocalPath({ path: savePath });
          }
        }
      });
    } catch (err) {
      toast.error(err instanceof Error ? err.message : String(err));
    }
  }, [board, boardTheme, isDark, placedRefs, sourcedRefs, exportMeta]);

  const handleExportJson = useCallback(async () => {
    if (!board) return;
    try {
      const defaultPath = buildDefaultExportPath(
        exportMeta?.sourcePath || "",
        board.metadata.title,
        "_ibom.json"
      );
      const savePath = await boomflowApi.pickSaveJsonPath(defaultPath);
      if (!savePath) return;
      await boomflowApi.writeTextFile({
        path: savePath,
        content: JSON.stringify(board.raw, null, 2)
      });
      toast.success("iBOM Spec v1 JSON 已导出", {
        description: formatMiddleEllipsisPath(savePath, 52)
      });
    } catch (err) {
      toast.error(err instanceof Error ? err.message : String(err));
    }
  }, [board, exportMeta]);

  const handleLocateInAllegro = useCallback(
    async (opts: { refdes?: string[]; netName?: string | null }) => {
      try {
        const res = await boomflowApi.ibomLocateInAllegro({
          refdes: opts.refdes,
          netName: opts.netName ?? null,
          port: exportMeta?.bridgePort ?? context?.selectedPort ?? null
        });
        if (res.ok) {
          toast.success(
            opts.netName
              ? `已在 Allegro 中高亮网络 ${opts.netName}`
              : `已在 Allegro 中定位 ${(opts.refdes || []).slice(0, 5).join(", ")}`
          );
        } else {
          toast.warning(res.message);
        }
      } catch (err) {
        toast.error(err instanceof Error ? err.message : String(err));
      }
    },
    [exportMeta?.bridgePort, context?.selectedPort]
  );

  // Filtered BOM rows
  const bomRows = useMemo<DisplayBomRow[]>(() => {
    if (!board) return [];
    const q = bomQuery.trim().toLowerCase();
    const matchedComps = board.components.filter((c) => {
      if (hideDnp && c.isDnp) return false;
      if (sideFilter !== "ALL" && c.layer !== sideFilter) return false;
      if (q) {
        const hitRef = c.ref.toLowerCase().includes(q);
        const hitVal = c.val.toLowerCase().includes(q);
        const hitFp = c.footprint.toLowerCase().includes(q);
        const hitNet = c.nets.some((n) => n.toLowerCase().includes(q));
        const hitExtra = Object.values(c.extra_fields).some((v) => v.toLowerCase().includes(q));
        if (!hitRef && !hitVal && !hitFp && !hitNet && !hitExtra) return false;
      }
      return true;
    });

    let rows: DisplayBomRow[];
    if (groupedMode) {
      const map = new Map<
        string,
        {
          val: string;
          footprint: string;
          refs: string[];
          layers: Set<"F" | "B">;
          isDnp: boolean;
          extraSample: Record<string, string>;
        }
      >();
      for (const c of matchedComps) {
        const k = `${c.val.trim().toLowerCase()}||${c.footprint.trim().toLowerCase()}||${c.isDnp ? 1 : 0}`;
        let g = map.get(k);
        if (!g) {
          g = {
            val: c.val,
            footprint: c.footprint,
            refs: [],
            layers: new Set(),
            isDnp: c.isDnp,
            extraSample: c.extra_fields
          };
          map.set(k, g);
        }
        g.refs.push(c.ref);
        g.layers.add(c.layer);
      }
      rows = Array.from(map.entries()).map(([key, g]) => {
        g.refs.sort(compareRefdes);
        const layerLabel: "F" | "B" | "F+B" =
          g.layers.size > 1 ? "F+B" : g.layers.has("B") ? "B" : "F";
        return {
          key,
          refs: g.refs,
          val: g.val,
          footprint: g.footprint,
          layerLabel,
          isDnp: g.isDnp,
          extraSample: g.extraSample
        };
      });
    } else {
      rows = matchedComps.map((c) => ({
        key: c.ref,
        refs: [c.ref],
        val: c.val,
        footprint: c.footprint,
        layerLabel: c.layer,
        isDnp: c.isDnp,
        extraSample: c.extra_fields
      }));
    }

    if (hidePlaced) {
      rows = rows.filter((r) => !r.refs.every((rf) => placedRefs.has(rf)));
    }

    rows.sort((a, b) => {
      if (sortKey === "qty") return b.refs.length - a.refs.length || compareRefdes(a.refs[0] || "", b.refs[0] || "");
      if (sortKey === "val") return compareRefdes(a.val, b.val) || compareRefdes(a.refs[0] || "", b.refs[0] || "");
      if (sortKey === "footprint") return compareRefdes(a.footprint, b.footprint) || compareRefdes(a.refs[0] || "", b.refs[0] || "");
      return compareRefdes(a.refs[0] || "", b.refs[0] || "");
    });
    return rows;
  }, [board, bomQuery, sideFilter, groupedMode, hidePlaced, hideDnp, sortKey, placedRefs]);

  const toggleRefsPlaced = useCallback(
    (refs: string[], nextState?: boolean) => {
      if (!board) return;
      setPlacedRefs((prev) => {
        const next = new Set(prev);
        const allDone = refs.every((r) => next.has(r));
        const target = nextState !== undefined ? nextState : !allDone;
        for (const r of refs) {
          if (target) next.add(r);
          else next.delete(r);
        }
        saveBoardChecklist(board.storageKey, next, sourcedRefs);
        return next;
      });
    },
    [board, sourcedRefs]
  );

  const toggleRefsSourced = useCallback(
    (refs: string[], nextState?: boolean) => {
      if (!board) return;
      setSourcedRefs((prev) => {
        const next = new Set(prev);
        const allDone = refs.every((r) => next.has(r));
        const target = nextState !== undefined ? nextState : !allDone;
        for (const r of refs) {
          if (target) next.add(r);
          else next.delete(r);
        }
        saveBoardChecklist(board.storageKey, placedRefs, next);
        return next;
      });
    },
    [board, placedRefs]
  );

  const selectBomRow = useCallback(
    (row: DisplayBomRow, singleRef?: string) => {
      const targetRefs = singleRef ? [singleRef] : row.refs;
      setActiveRowKey(row.key);
      setHighlightedRefs(new Set(targetRefs));
      setSelectedRef(singleRef || row.refs[0] || null);
      setActiveNet(null);
      if (mainTab === "bom") {
        setMainTab("interactive");
      }
      if (!isWideRef.current) {
        setNarrowPane("canvas");
      }
      // Switch side automatically if all target components are on the opposite hidden side
      if (board && viewSide !== "FB") {
        const layers = new Set(
          targetRefs.map((r) => board.compByRef.get(r)?.layer).filter(Boolean)
        );
        if (layers.size === 1) {
          const onlySide = Array.from(layers)[0] as "F" | "B";
          if (onlySide !== viewSide) setViewSide(onlySide);
        }
      }
      window.requestAnimationFrame(() => canvasRef.current?.focusRefdes(targetRefs));
    },
    [board, mainTab, viewSide]
  );

  const handleCanvasSelectRefdes = useCallback(
    (ref: string | null, opts?: { net?: string | null; doubleClick?: boolean }) => {
      if (!ref) {
        setHighlightedRefs(new Set());
        setSelectedRef(null);
        setActiveRowKey(null);
        setActiveNet(null);
        return;
      }
      setHighlightedRefs(new Set([ref]));
      setSelectedRef(ref);
      setActiveNet(opts?.net || null);
      setRightTab("inspect");
      const matchedRow = bomRows.find((r) => r.refs.includes(ref));
      setActiveRowKey(matchedRow?.key ?? null);
      if (opts?.doubleClick && context?.bridgeReady) {
        void handleLocateInAllegro({ refdes: [ref] });
      }
    },
    [bomRows, context?.bridgeReady, handleLocateInAllegro]
  );

  const handleCanvasSelectNet = useCallback((net: string | null) => {
    setActiveNet(net);
    if (net) {
      setRightTab("inspect");
    }
  }, []);

  const handleCanvasHoverRef = useCallback((ref: string | null) => {
    setHoveredRefs((prev) => {
      if (!ref) return prev.size === 0 ? prev : new Set();
      if (prev.size === 1 && prev.has(ref)) return prev;
      return new Set([ref]);
    });
  }, []);

  // Keyboard shortcuts (F fit, R rotate, V side toggle, U unit, ↑/↓ step BOM, Space toggle placed, Esc clear)
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const tag = (e.target as HTMLElement | null)?.tagName;
      if (tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT") return;
      const k = e.key.toLowerCase();
      if (k === "f") {
        canvasRef.current?.fitView();
      } else if (k === "r") {
        setRotationDeg((deg) => (deg + 90) % 360);
      } else if (k === "v") {
        setViewSide((s) => (s === "F" ? "B" : s === "B" ? "FB" : "F"));
      } else if (k === "u") {
        setUnit((u) => (u === "mm" ? "mil" : "mm"));
      } else if (k === "escape") {
        setHighlightedRefs(new Set());
        setSelectedRef(null);
        setActiveNet(null);
        setActiveRowKey(null);
      } else if (e.key === "ArrowDown" || e.key === "ArrowUp") {
        if (bomRows.length === 0) return;
        e.preventDefault();
        const idx = bomRows.findIndex((r) => r.key === activeRowKey);
        const nextIdx =
          e.key === "ArrowDown"
            ? (idx + 1) % bomRows.length
            : idx <= 0
              ? bomRows.length - 1
              : idx - 1;
        selectBomRow(bomRows[nextIdx]);
      } else if (e.key === " " && activeRowKey) {
        const row = bomRows.find((r) => r.key === activeRowKey);
        if (row) {
          e.preventDefault();
          toggleRefsPlaced(row.refs);
        }
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [bomRows, activeRowKey, selectBomRow, toggleRefsPlaced]);

  // Derived stats & memoized options
  const assemblyProgress = useMemo(() => {
    if (!board) return { done: 0, sourced: 0, total: 0, pct: 0 };
    const pool = board.components.filter((c) => !c.isDnp);
    const active = pool.length > 0 ? pool : board.components;
    let done = 0;
    let sourced = 0;
    for (const c of active) {
      if (placedRefs.has(c.ref)) done++;
      if (sourcedRefs.has(c.ref)) sourced++;
    }
    const total = active.length;
    return {
      done,
      sourced,
      total,
      pct: total > 0 ? Math.round((done / total) * 100) : 0
    };
  }, [board, placedRefs, sourcedRefs]);

  const filteredPcbFiles = useMemo(() => {
    const q = fileQuery.trim().toLowerCase();
    if (!q) return pcbFiles;
    return pcbFiles.filter(
      (f) => f.name.toLowerCase().includes(q) || f.dir.toLowerCase().includes(q)
    );
  }, [pcbFiles, fileQuery]);

  const popoverPcbFiles = useMemo(() => {
    const q = pickerSearch.trim().toLowerCase();
    if (!q) return pcbFiles;
    return pcbFiles.filter(
      (f) => f.name.toLowerCase().includes(q) || f.dir.toLowerCase().includes(q)
    );
  }, [pcbFiles, pickerSearch]);

  const netOptions = useMemo<SearchComboboxOption[]>(() => {
    if (!board) return [];
    return board.netNames.map((name) => {
      const info = board.netMap.get(name);
      return {
        value: name,
        label: name,
        searchKey: name.toLowerCase(),
        meta: info ? `${info.pins.length}P` : undefined
      };
    });
  }, [board]);

  const selectedComp = useMemo(
    () => (board && selectedRef ? board.compByRef.get(selectedRef) || null : null),
    [board, selectedRef]
  );

  const activeNetInfo = useMemo(
    () => (board && activeNet ? board.netMap.get(activeNet) || null : null),
    [board, activeNet]
  );

  const activeBridgeSessions = context?.sessions ?? [];
  const primarySession =
    activeBridgeSessions.find((s) => s.port === context?.selectedPort) ??
    activeBridgeSessions[0] ??
    null;

  const cadenceLabel = useMemo(() => {
    if (!context) return "";
    if (!context.allegroDetected) return "未检测 Allegro";
    const ver = (context.cadenceVersion || "").trim();
    if (!ver) return "Allegro";
    return /^spb/i.test(ver) ? ver.replace(/^spb[_\s-]*/i, "SPB ") : `SPB ${ver}`;
  }, [context]);

  const hasBomFilter = sideFilter !== "ALL" || hidePlaced || hideDnp || !groupedMode;

  const layerItems: Array<{
    key: keyof IbomLayerVisibility;
    label: string;
    swatch: string;
    count?: number;
  }> = [
    { key: "edges", label: "板框与挖槽 (Edges)", swatch: pal.edge, count: board?.counts.edges },
    {
      key: "pads",
      label: "元器件焊盘 (Pads)",
      swatch: pal.padSmd,
      count: board ? board.counts.padsF + board.counts.padsB : undefined
    },
    {
      key: "tracks",
      label: "表层走线与过孔 (Tracks)",
      swatch: pal.netHighlight,
      count: board ? board.counts.tracksF + board.counts.tracksB : undefined
    },
    {
      key: "zones",
      label: "表层铺铜区域 (Zones)",
      swatch: pal.placedTint,
      count: board ? board.counts.zonesF + board.counts.zonesB : undefined
    },
    {
      key: "soldermask",
      label: "阻焊开窗露铜 (Solder Mask)",
      swatch: pal.exposedCopper,
      count: board ? board.counts.smF + board.counts.smB : undefined
    },
    {
      key: "silkscreen",
      label: "丝印层 (Silkscreen)",
      swatch: pal.silk,
      count: board ? board.counts.silkF + board.counts.silkB : undefined
    },
    {
      key: "fabrication",
      label: "装配层 (Fabrication)",
      swatch: pal.fab,
      count: board ? board.counts.fabF + board.counts.fabB : undefined
    },
    {
      key: "refDes",
      label: "位号文字 (RefDes)",
      swatch: pal.silk,
      count: board?.counts.refTexts
    },
    {
      key: "values",
      label: "数值文字 (Value)",
      swatch: pal.fab,
      count: board?.counts.valTexts
    }
  ];

  // ===========================================================================
  // Left Sidebar Section (BOM List + PCB Directory Browser)
  // ===========================================================================

  const leftSection = (
    <div className="flex min-h-0 flex-1 flex-col bg-card">
      <div className="border-b border-border p-2 pb-1.5">
        <Tabs value={leftTab} onValueChange={(v) => setLeftTab(v as LeftTab)}>
          <TabsList className="grid w-full grid-cols-2">
            <TabsTrigger value="bom" className="text-xs">
              BOM 清单
              {board && (
                <Badge variant="secondary" className="ml-1 h-4 px-1 font-mono text-[10px]">
                  {bomRows.length}
                </Badge>
              )}
            </TabsTrigger>
            <TabsTrigger value="files" className="text-xs">
              PCB 目录
              {pcbFiles.length > 0 && (
                <Badge variant="secondary" className="ml-1 h-4 px-1 font-mono text-[10px]">
                  {pcbFiles.length}
                </Badge>
              )}
            </TabsTrigger>
          </TabsList>
        </Tabs>
      </div>

      {leftTab === "bom" ? (
        <>
          {/* BOM Search & Progress */}
          <div className="space-y-1.5 border-b border-border p-2">
            <div className="flex items-center gap-1">
              <div className="relative min-w-0 flex-1">
                <Input
                  value={bomQuery}
                  onChange={(e) => setBomQuery(e.target.value)}
                  placeholder="搜位号 / 数值 / 封装 / 网络..."
                  className="pr-6 text-xs"
                />
                {bomQuery && (
                  <button
                    type="button"
                    onClick={() => setBomQuery("")}
                    className="absolute top-1/2 right-1.5 -translate-y-1/2 text-muted-foreground hover:text-foreground"
                  >
                    <IconPlaceholder
                      lucide="X"
                      hugeicons="Cancel01Icon"
                      remixicon="RiCloseLine"
                      className="size-3"
                    />
                  </button>
                )}
              </div>

              <Popover>
                <PopoverTrigger asChild>
                  <Button
                    type="button"
                    size="icon"
                    variant={hasBomFilter ? "secondary" : "outline"}
                    className="shrink-0"
                    title="BOM 筛选与分组选项"
                  >
                    <IconPlaceholder
                      lucide="SlidersHorizontal"
                      hugeicons="FilterHorizontalIcon"
                      remixicon="RiEqualizerLine"
                      className="size-3.5"
                    />
                  </Button>
                </PopoverTrigger>
                <PopoverContent align="end" className="w-60 space-y-2.5 p-3 text-xs">
                  <div className="flex items-center justify-between">
                    <span className="font-medium">BOM 筛选与分组</span>
                    <button
                      type="button"
                      className="text-[11px] text-primary hover:underline"
                      onClick={() => {
                        setSideFilter("ALL");
                        setGroupedMode(true);
                        setHidePlaced(false);
                        setHideDnp(false);
                        setSortKey("ref");
                      }}
                    >
                      重置
                    </button>
                  </div>
                  <div className="space-y-2">
                    <div className="space-y-1">
                      <Label className="text-[11px] text-muted-foreground">贴装面</Label>
                      <div className="grid grid-cols-3 gap-1">
                        {([
                          ["ALL", "全部"],
                          ["F", "顶层 F"],
                          ["B", "底层 B"]
                        ] as const).map(([val, label]) => (
                          <Button
                            key={val}
                            type="button"
                            size="xs"
                            variant={sideFilter === val ? "secondary" : "outline"}
                            className="px-1 text-[11px]"
                            onClick={() => setSideFilter(val)}
                          >
                            {label}
                          </Button>
                        ))}
                      </div>
                    </div>
                    <div className="space-y-1">
                      <Label className="text-[11px] text-muted-foreground">排序</Label>
                      <div className="grid grid-cols-4 gap-1">
                        {([
                          ["ref", "位号"],
                          ["qty", "数量"],
                          ["val", "数值"],
                          ["footprint", "封装"]
                        ] as const).map(([val, label]) => (
                          <Button
                            key={val}
                            type="button"
                            size="xs"
                            variant={sortKey === val ? "secondary" : "outline"}
                            className="px-1 text-[11px]"
                            onClick={() => setSortKey(val)}
                          >
                            {label}
                          </Button>
                        ))}
                      </div>
                    </div>
                  </div>
                  <label className="flex cursor-pointer items-center justify-between">
                    <span>按数值 + 封装合并同类</span>
                    <Switch checked={groupedMode} onCheckedChange={setGroupedMode} />
                  </label>
                  <label className="flex cursor-pointer items-center justify-between">
                    <span>隐藏已贴片完成项</span>
                    <Switch checked={hidePlaced} onCheckedChange={setHidePlaced} />
                  </label>
                  <label className="flex cursor-pointer items-center justify-between">
                    <span>隐藏 DNP / NC 器件</span>
                    <Switch checked={hideDnp} onCheckedChange={setHideDnp} />
                  </label>
                  {board && (placedRefs.size > 0 || sourcedRefs.size > 0) && (
                    <>
                      <Separator />
                      <Button
                        type="button"
                        size="sm"
                        variant="outline"
                        className="w-full text-xs"
                        onClick={() => {
                          setPlacedRefs(new Set());
                          setSourcedRefs(new Set());
                          saveBoardChecklist(board.storageKey, new Set(), new Set());
                          toast.info("已重置当前单板的备料/贴片进度");
                        }}
                      >
                        清空当前单板勾选进度
                      </Button>
                    </>
                  )}
                </PopoverContent>
              </Popover>
            </div>

            {board && (
              <div className="space-y-1">
                <div className="flex items-center justify-between font-mono text-[10px] text-muted-foreground tabular-nums">
                  <span>
                    已贴 {assemblyProgress.done}/{assemblyProgress.total} ({assemblyProgress.pct}%)
                  </span>
                  <span>备料 {assemblyProgress.sourced}/{assemblyProgress.total}</span>
                </div>
                <Progress value={assemblyProgress.pct} className="h-1.5" />
              </div>
            )}
          </div>

          {/* BOM Rows */}
          <ScrollArea className="min-h-0 flex-1 [&_[data-slot=scroll-area-viewport]>div]:!block [&_[data-slot=scroll-area-viewport]>div]:!w-full [&_[data-slot=scroll-area-viewport]>div]:!min-w-0">
            {!board ? (
              <div className="flex flex-col items-center justify-center gap-2.5 px-4 py-10 text-center text-xs text-muted-foreground">
                <span>尚未导出 PCB 数据</span>
                <div className="flex flex-wrap justify-center gap-1.5">
                  <Button
                    type="button"
                    size="sm"
                    variant="secondary"
                    className="text-xs"
                    disabled={exporting || !context?.bridgeReady}
                    onClick={() => void handleExportBridged()}
                  >
                    从当前桥接导出
                  </Button>
                  <Button
                    type="button"
                    size="sm"
                    variant="outline"
                    className="text-xs"
                    disabled={exporting}
                    onClick={() => void handlePickSingleFile()}
                  >
                    打开 .brd / .json
                  </Button>
                </div>
              </div>
            ) : bomRows.length === 0 ? (
              <div className="px-4 py-10 text-center text-xs text-muted-foreground">
                无匹配当前筛选条件的元器件
              </div>
            ) : (
              <div className="divide-y divide-border/70">
                {bomRows.map((row) => {
                  const allPlaced = row.refs.every((r) => placedRefs.has(r));
                  const allSourced = row.refs.every((r) => sourcedRefs.has(r));
                  const isActive =
                    activeRowKey === row.key || row.refs.some((r) => highlightedRefs.has(r));

                  return (
                    <div
                      key={row.key}
                      onClick={() => selectBomRow(row)}
                      onMouseEnter={() => setHoveredRefs(new Set(row.refs))}
                      onMouseLeave={() => setHoveredRefs(new Set())}
                      className={cn(
                        "cursor-pointer px-2 py-1.5 text-xs transition-colors",
                        isActive
                          ? "bg-primary/12"
                          : allPlaced
                            ? "bg-emerald-500/8 hover:bg-emerald-500/12"
                            : "hover:bg-muted/50"
                      )}
                    >
                      <div className="flex items-start gap-1.5">
                        <div
                          className="flex shrink-0 items-center gap-1 pt-0.5"
                          onClick={(e) => e.stopPropagation()}
                        >
                          <Checkbox
                            checked={allSourced}
                            title="标记已备料 (Sourced)"
                            onCheckedChange={(v) => toggleRefsSourced(row.refs, v === true)}
                          />
                          <Checkbox
                            checked={allPlaced}
                            title="标记已贴片 (Placed)"
                            onCheckedChange={(v) => toggleRefsPlaced(row.refs, v === true)}
                          />
                        </div>

                        <div className="min-w-0 flex-1 space-y-0.5">
                          <div className="flex items-center justify-between gap-1.5">
                            <span
                              className={cn(
                                "truncate font-mono text-[11px] font-semibold",
                                allPlaced && "line-through opacity-70"
                              )}
                              title={row.val || "-"}
                            >
                              {row.val || "-"}
                            </span>
                            <div className="flex shrink-0 items-center gap-1">
                              {row.isDnp && (
                                <Badge
                                  variant="outline"
                                  className="h-4 border-amber-500/50 px-1 font-mono text-[9px] text-amber-600 dark:text-amber-400"
                                >
                                  DNP
                                </Badge>
                              )}
                              <Badge variant="outline" className="h-4 px-1 font-mono text-[9px]">
                                {row.layerLabel}
                              </Badge>
                              <Badge variant="secondary" className="h-4 px-1 font-mono text-[10px]">
                                ×{row.refs.length}
                              </Badge>
                            </div>
                          </div>

                          <div
                            className="truncate font-mono text-[10px] text-muted-foreground"
                            title={row.footprint || "-"}
                          >
                            {row.footprint || "未定义封装"}
                          </div>

                          <div className="flex flex-wrap gap-1 pt-0.5">
                            {row.refs.slice(0, 14).map((rf) => {
                              const chipActive = highlightedRefs.has(rf);
                              const chipDone = placedRefs.has(rf);
                              return (
                                <button
                                  key={rf}
                                  type="button"
                                  onClick={(e) => {
                                    e.stopPropagation();
                                    selectBomRow(row, rf);
                                  }}
                                  className={cn(
                                    "cursor-pointer border px-1 py-0 font-mono text-[10px] leading-4 transition-colors",
                                    SHADCN_CONTROL_RADIUS,
                                    chipActive
                                      ? "border-primary bg-primary text-primary-foreground"
                                      : chipDone
                                        ? "border-emerald-500/40 bg-emerald-500/10 text-emerald-600 line-through dark:text-emerald-400"
                                        : "border-border/80 bg-muted/40 text-foreground hover:border-primary/50"
                                  )}
                                >
                                  {rf}
                                </button>
                              );
                            })}
                            {row.refs.length > 14 && (
                              <span className="font-mono text-[10px] text-muted-foreground">
                                +{row.refs.length - 14}
                              </span>
                            )}
                          </div>
                        </div>
                      </div>
                    </div>
                  );
                })}
              </div>
            )}
          </ScrollArea>
        </>
      ) : (
        /* PCB Directory & Live Bridge Catalog Tab */
        <>
          <div className="space-y-2 border-b border-border p-2">
            {/* Live Bridged Project Card */}
            <div
              className={cn(
                "space-y-1.5 border p-2 text-xs",
                SHADCN_ITEM_RADIUS,
                context?.bridgeReady
                  ? "border-emerald-500/40 bg-emerald-500/6"
                  : "border-border bg-muted/30"
              )}
            >
              <div className="flex items-center justify-between gap-1.5">
                <span className="inline-flex items-center gap-1.5 font-medium">
                  <span
                    className={cn(
                      "h-2 w-2 rounded-full",
                      context?.bridgeReady
                        ? "bg-emerald-500"
                        : context?.allegroRunning
                          ? "bg-amber-500"
                          : "bg-muted-foreground/40"
                    )}
                  />
                  当前桥接工程
                </span>
                <button
                  type="button"
                  onClick={() => void refreshContext()}
                  className="text-[10px] text-muted-foreground hover:text-foreground"
                  title="刷新桥接状态"
                >
                  刷新
                </button>
              </div>
              {activeBridgeSessions.length > 0 ? (
                <div className="space-y-1">
                  {activeBridgeSessions.map((sess) => (
                    <div
                      key={sess.port}
                      className="flex items-center justify-between gap-1.5 rounded bg-background/70 px-1.5 py-1"
                    >
                      <div className="min-w-0 flex-1">
                        <div className="truncate font-mono text-[11px] font-medium" title={sess.designName || `Port ${sess.port}`}>
                          {sess.designName || `Allegro :${sess.port}`}
                        </div>
                        <div className="font-mono text-[10px] text-muted-foreground">
                          127.0.0.1:{sess.port}
                        </div>
                      </div>
                      <Button
                        type="button"
                        size="xs"
                        variant="secondary"
                        className="shrink-0 px-2 text-[11px]"
                        disabled={exporting}
                        onClick={() => void handleExportBridged(sess.port)}
                      >
                        导出
                      </Button>
                    </div>
                  ))}
                </div>
              ) : (
                <div className="text-[11px] text-muted-foreground">
                  未检测到在线 Allegro 桥接；打开 .brd 后可直连导出，或在下方选择本地 .brd 文件。
                </div>
              )}
            </div>

            {/* File search & quick actions */}
            <div className="flex items-center gap-1">
              <Input
                value={fileQuery}
                onChange={(e) => setFileQuery(e.target.value)}
                placeholder="搜目录中的 .brd / .json..."
                className="min-w-0 flex-1 text-xs"
              />
              <Button
                type="button"
                size="icon"
                variant="outline"
                className="shrink-0"
                disabled={scanning}
                onClick={() => void runScanDirs(config)}
                title="重新扫描 PCB 目录"
              >
                <IconPlaceholder
                  lucide="RefreshCw"
                  hugeicons="RefreshIcon"
                  remixicon="RiRefreshLine"
                  className={cn("size-3.5", scanning && "animate-spin")}
                />
              </Button>
              <Button
                type="button"
                size="icon"
                variant="outline"
                className="shrink-0"
                onClick={() => void handlePickSingleFile()}
                title="直接打开单个 .brd / .json 文件"
              >
                <IconPlaceholder
                  lucide="FolderOpen"
                  hugeicons="FolderOpenIcon"
                  remixicon="RiFolderOpenLine"
                  className="size-3.5"
                />
              </Button>
            </div>
          </div>

          <ScrollArea className="min-h-0 flex-1 [&_[data-slot=scroll-area-viewport]>div]:!block [&_[data-slot=scroll-area-viewport]>div]:!w-full [&_[data-slot=scroll-area-viewport]>div]:!min-w-0">
            {filteredPcbFiles.length === 0 ? (
              <div className="flex flex-col items-center justify-center gap-2 px-4 py-8 text-center text-xs text-muted-foreground">
                <span>
                  {scanning
                    ? "正在扫描目录..."
                    : config.pcbDirs.length === 0
                      ? "尚未配置 PCB 工程目录"
                      : "目录中未找到 .brd / iBOM .json 文件"}
                </span>
                <div className="flex flex-wrap justify-center gap-1.5">
                  <Button
                    type="button"
                    size="sm"
                    variant="outline"
                    className="text-xs"
                    onClick={() => setConfigOpen(true)}
                  >
                    配置 PCB 目录
                  </Button>
                  <Button
                    type="button"
                    size="sm"
                    variant="secondary"
                    className="text-xs"
                    onClick={() => void handlePickSingleFile()}
                  >
                    选单个文件
                  </Button>
                </div>
              </div>
            ) : (
              <div className="space-y-1 p-2">
                {filteredPcbFiles.map((item) => {
                  const isCurrent =
                    exportMeta?.sourcePath &&
                    exportMeta.sourcePath.toLowerCase() === item.path.toLowerCase();
                  return (
                    <button
                      key={item.id}
                      type="button"
                      disabled={exporting}
                      onClick={() => void handleExportFile(item.path, false)}
                      className={cn(
                        "flex w-full cursor-pointer flex-col gap-0.5 border px-2 py-1.5 text-left transition-colors",
                        SHADCN_ITEM_RADIUS,
                        isCurrent
                          ? "border-primary bg-primary/10"
                          : "border-border/70 bg-background/50 hover:border-primary/40 hover:bg-muted/50"
                      )}
                    >
                      <div className="flex items-center justify-between gap-1.5">
                        <span className="min-w-0 flex-1 truncate font-mono text-[11px] font-medium" title={item.path}>
                          {item.name}
                        </span>
                        <div className="flex shrink-0 items-center gap-1">
                          {item.cached && (
                            <Badge
                              variant="outline"
                              className="h-4 border-emerald-500/40 px-1 text-[9px] text-emerald-600 dark:text-emerald-400"
                            >
                              缓存
                            </Badge>
                          )}
                          <Badge variant="secondary" className="h-4 px-1 font-mono text-[9px] uppercase">
                            {item.ext}
                          </Badge>
                        </div>
                      </div>
                      <div className="truncate font-mono text-[10px] text-muted-foreground" title={item.dir}>
                        {formatMiddleEllipsisPath(item.dir, 34)}
                      </div>
                      <div className="flex items-center justify-between font-mono text-[10px] text-muted-foreground/80">
                        <span>{formatFileSize(item.size)}</span>
                        <span>{formatMtime(item.mtimeMs)}</span>
                      </div>
                    </button>
                  );
                })}
              </div>
            )}
          </ScrollArea>
        </>
      )}

      {/* Left Footer Status Strip (matching FootprintHubView) */}
      <div className="flex items-center justify-between gap-1 border-t border-border px-2 py-1.5 text-[11px]">
        <span
          className="inline-flex min-w-0 items-center gap-1 truncate text-[10px] text-muted-foreground"
          title={primarySession?.designName || undefined}
        >
          <span
            className={cn(
              "h-1.5 w-1.5 shrink-0 rounded-full",
              context?.bridgeReady
                ? "bg-emerald-500"
                : context?.allegroRunning
                  ? "bg-amber-500"
                  : "bg-muted-foreground/50"
            )}
          />
          <span className="truncate">
            {primarySession
              ? `桥接 · ${primarySession.designName || `:${primarySession.port}`}`
              : context?.allegroRunning
                ? "Allegro 未桥接"
                : "离线批处理模式"}
          </span>
        </span>
        <span className="shrink-0 font-mono text-[10px] text-muted-foreground">{cadenceLabel}</span>
      </div>
    </div>
  );

  // ===========================================================================
  // Right Inspector Sidebar (Layers & Display + Component / Net Details)
  // ===========================================================================

  const inspectorSection = (
    <ScrollArea className="min-h-0 flex-1 bg-card [&_[data-slot=scroll-area-viewport]>div]:!block [&_[data-slot=scroll-area-viewport]>div]:!w-full [&_[data-slot=scroll-area-viewport]>div]:!min-w-0">
      <div className="space-y-3 p-3 text-xs">
        <Tabs value={rightTab} onValueChange={(v) => setRightTab(v as RightTab)}>
          <TabsList className="grid w-full grid-cols-2">
            <TabsTrigger value="layers" className="text-xs">图层 / 显示</TabsTrigger>
            <TabsTrigger value="inspect" className="text-xs">
              器件 / 网络
            </TabsTrigger>
          </TabsList>

          <TabsContent value="layers" className="mt-3 space-y-3">
            {/* Layer Toggles */}
            <div className="space-y-1.5">
              <div className="flex items-center justify-between">
                <span className="font-medium">显示图层</span>
                <div className="flex gap-2 text-[11px]">
                  <button
                    type="button"
                    className="text-primary hover:underline"
                    onClick={() =>
                      setLayerVis({
                        edges: true,
                        pads: true,
                        tracks: true,
                        zones: true,
                        soldermask: true,
                        silkscreen: true,
                        fabrication: true,
                        refDes: true,
                        values: true,
                        highlightPin1: true,
                        showBbox: true,
                        dimOthers: layerVis.dimOthers
                      })
                    }
                  >
                    全选
                  </button>
                  <button
                    type="button"
                    className="text-muted-foreground hover:text-foreground"
                    onClick={() => setLayerVis(defaultIbomLayerVisibility())}
                  >
                    默认
                  </button>
                </div>
              </div>
              {layerItems.map((it) => {
                const cnt = it.count ?? 0;
                return (
                  <label
                    key={it.key}
                    className={cn(
                      "flex cursor-pointer items-center justify-between gap-2 py-0.5",
                      board && cnt === 0 && "opacity-45"
                    )}
                  >
                    <span className="flex min-w-0 items-center gap-1.5">
                      <Checkbox
                        checked={layerVis[it.key]}
                        onCheckedChange={(v) =>
                          setLayerVis((prev) => ({ ...prev, [it.key]: v === true }))
                        }
                      />
                      <span
                        className="size-2.5 shrink-0 rounded-[2px] border border-border/50"
                        style={{ background: it.swatch }}
                      />
                      <span className="truncate text-[11px]">{it.label}</span>
                    </span>
                    {it.count !== undefined && (
                      <span className="shrink-0 font-mono text-[11px] tabular-nums text-muted-foreground">
                        {cnt}
                      </span>
                    )}
                  </label>
                );
              })}
            </div>

            <Separator />

            {/* Visual preferences */}
            <div className="space-y-1.5 text-[11px]">
              <label className="flex cursor-pointer items-center gap-2">
                <Checkbox
                  checked={layerVis.highlightPin1}
                  onCheckedChange={(v) =>
                    setLayerVis((p) => ({ ...p, highlightPin1: v === true }))
                  }
                />
                <span>高亮 Pin 1 标记</span>
              </label>
              <label className="flex cursor-pointer items-center gap-2">
                <Checkbox
                  checked={layerVis.showBbox}
                  onCheckedChange={(v) => setLayerVis((p) => ({ ...p, showBbox: v === true }))}
                />
                <span>显示器件外框与已贴标记</span>
              </label>
              <label className="flex cursor-pointer items-center gap-2">
                <Checkbox
                  checked={layerVis.dimOthers}
                  onCheckedChange={(v) => setLayerVis((p) => ({ ...p, dimOthers: v === true }))}
                />
                <span>高亮时淡化背景元素</span>
              </label>
              <label className="flex cursor-pointer items-center gap-2">
                <Checkbox
                  checked={mirrorBack}
                  onCheckedChange={(v) => setMirrorBack(v === true)}
                />
                <span>背面 (B) 水平镜像视角</span>
              </label>
            </div>

            <Separator />

            {/* PCB Color Theme & Rotation */}
            <div className="space-y-2">
              <div className="space-y-1">
                <Label className="text-[11px] text-muted-foreground">画布配色方案</Label>
                <div className="grid grid-cols-3 gap-1">
                  {([
                    {
                      value: "auto" as const,
                      label: "跟随主题",
                      bg: isDark ? "#111827" : "#ffffff",
                      accent: isDark ? "#38bdf8" : "#0284c7"
                    },
                    {
                      value: "classic-dark" as const,
                      label: "经典深色",
                      bg: "#252c30",
                      accent: "#d4b24c"
                    },
                    {
                      value: "green-pcb" as const,
                      label: "绿油沉金",
                      bg: "#0b331d",
                      accent: "#d4a63e"
                    }
                  ]).map((opt) => (
                    <Button
                      key={opt.value}
                      type="button"
                      size="sm"
                      variant={boardTheme === opt.value ? "secondary" : "outline"}
                      className="justify-center gap-1 px-1.5 text-[11px]"
                      onClick={() => setBoardTheme(opt.value)}
                    >
                      <span
                        className="inline-flex size-2.5 shrink-0 items-center justify-center rounded-[2px] border border-border/60"
                        style={{ background: opt.bg }}
                      >
                        <span
                          className="size-1 rounded-full"
                          style={{ background: opt.accent }}
                        />
                      </span>
                      <span className="truncate">{opt.label}</span>
                    </Button>
                  ))}
                </div>
              </div>
              <div className="space-y-1">
                <div className="flex items-center justify-between text-[11px]">
                  <span className="text-muted-foreground">旋转方向</span>
                  <span className="font-mono">{rotationDeg}°</span>
                </div>
                <div className="grid grid-cols-4 gap-1">
                  {[0, 90, 180, 270].map((deg) => (
                    <Button
                      key={deg}
                      type="button"
                      size="xs"
                      variant={rotationDeg === deg ? "secondary" : "outline"}
                      className="px-1 font-mono text-[11px]"
                      onClick={() => setRotationDeg(deg)}
                    >
                      {deg}°
                    </Button>
                  ))}
                </div>
              </div>
            </div>

            {/* Board Metadata Summary */}
            {board && (
              <>
                <Separator />
                <div className="space-y-1 font-mono text-[11px] tabular-nums">
                  <div className="font-sans text-xs font-medium text-foreground">单板概览</div>
                  <div className="flex justify-between gap-2">
                    <span className="text-muted-foreground">外形尺寸</span>
                    <span>
                      {fmtIbomDim(board.boardWidthMm, unit, 1)}×{fmtIbomDim(board.boardHeightMm, unit, 1)} {unit}
                    </span>
                  </div>
                  <div className="flex justify-between">
                    <span className="text-muted-foreground">总器件</span>
                    <span>
                      {board.stats.totalComponents} (F:{board.stats.topComponents} / B:{board.stats.bottomComponents})
                    </span>
                  </div>
                  <div className="flex justify-between">
                    <span className="text-muted-foreground">BOM 种数</span>
                    <span>{board.stats.uniqueBomRows}</span>
                  </div>
                  <div className="flex justify-between">
                    <span className="text-muted-foreground">网络总数</span>
                    <span>{board.stats.netCount}</span>
                  </div>
                  {board.stats.dnpComponents > 0 && (
                    <div className="flex justify-between">
                      <span className="text-muted-foreground">DNP / NC</span>
                      <span className="text-amber-500">{board.stats.dnpComponents}</span>
                    </div>
                  )}
                  <div className="flex justify-between">
                    <span className="text-muted-foreground">原生单位</span>
                    <span>{board.metadata.units || "mm"}</span>
                  </div>
                  {board.metadata.revision && (
                    <div className="flex justify-between">
                      <span className="text-muted-foreground">版本</span>
                      <span>{board.metadata.revision}</span>
                    </div>
                  )}
                  {board.metadata.date && (
                    <div className="flex justify-between">
                      <span className="text-muted-foreground">导出日期</span>
                      <span>{board.metadata.date}</span>
                    </div>
                  )}
                </div>
              </>
            )}
          </TabsContent>

          <TabsContent value="inspect" className="mt-3 space-y-3">
            {/* Net Selector & Highlight Inspector */}
            <div className="space-y-1.5">
              <div className="flex items-center justify-between">
                <span className="font-medium">网络高亮追踪</span>
                {activeNet && (
                  <button
                    type="button"
                    className="text-[11px] text-muted-foreground hover:text-foreground"
                    onClick={() => setActiveNet(null)}
                  >
                    清除
                  </button>
                )}
              </div>
              <SearchCombobox
                mode="select"
                value={activeNet || ""}
                onChange={(val) => setActiveNet(val || null)}
                options={netOptions}
                placeholder={board ? "搜索或选择网络名..." : "请先加载 PCB"}
                emptyText="未找到匹配的网络"
                chevronTitle="展开网络列表"
                clearTitle="清除网络高亮"
                inputClassName="font-mono text-xs"
              />
              {activeNetInfo && (
                <div className={cn("space-y-1.5 border border-sky-500/40 bg-sky-500/6 p-2", SHADCN_ITEM_RADIUS)}>
                  <div className="flex items-center justify-between gap-1.5">
                    <span className="truncate font-mono text-[11px] font-semibold text-sky-600 dark:text-sky-400">
                      {activeNetInfo.name}
                    </span>
                    <span className="shrink-0 font-mono text-[10px] text-muted-foreground">
                      {activeNetInfo.pins.length} 引脚 · {activeNetInfo.trackCount} 线
                    </span>
                  </div>
                  {context?.bridgeReady && (
                    <Button
                      type="button"
                      size="xs"
                      variant="outline"
                      className="w-full text-[11px]"
                      onClick={() => void handleLocateInAllegro({ netName: activeNetInfo.name })}
                    >
                      <IconPlaceholder
                        lucide="Crosshair"
                        hugeicons="Target01Icon"
                        remixicon="RiCrosshair2Line"
                        className="mr-1 size-3"
                      />
                      在 Allegro 中高亮此网络
                    </Button>
                  )}
                  {activeNetInfo.pins.length > 0 && (
                    <div className="flex max-h-28 flex-wrap gap-1 overflow-y-auto pt-0.5">
                      {activeNetInfo.pins.slice(0, 60).map((p, idx) => (
                        <button
                          key={`${p.ref}-${p.pin}-${idx}`}
                          type="button"
                          onClick={() => {
                            setHighlightedRefs(new Set([p.ref]));
                            setSelectedRef(p.ref);
                            canvasRef.current?.focusRefdes([p.ref]);
                          }}
                          className={cn(
                            "cursor-pointer border border-border bg-background/80 px-1.5 py-0.5 font-mono text-[10px] hover:border-primary",
                            SHADCN_CONTROL_RADIUS
                          )}
                        >
                          {p.ref}
                          {p.pin ? `.${p.pin}` : ""}
                        </button>
                      ))}
                      {activeNetInfo.pins.length > 60 && (
                        <span className="font-mono text-[10px] text-muted-foreground">
                          +{activeNetInfo.pins.length - 60}
                        </span>
                      )}
                    </div>
                  )}
                </div>
              )}
            </div>

            <Separator />

            {/* Selected Component Inspector */}
            <div className="space-y-2">
              <div className="flex items-center justify-between">
                <span className="font-medium">选中器件详情</span>
                {selectedComp && (
                  <Badge variant="outline" className="h-4 px-1 font-mono text-[10px]">
                    {selectedComp.layer === "F" ? "TOP (F)" : "BOT (B)"}
                  </Badge>
                )}
              </div>

              {!selectedComp ? (
                <div className="text-[11px] text-muted-foreground">
                  点击左侧 BOM 行或画布上的元器件查看详细参数与网络连接
                </div>
              ) : (
                <div className="space-y-2">
                  <div className="space-y-0.5 font-mono text-[11px] tabular-nums">
                    <div className="flex justify-between gap-2">
                      <span className="text-muted-foreground">位号</span>
                      <span className="font-semibold">{selectedComp.ref}</span>
                    </div>
                    <div className="flex justify-between gap-2">
                      <span className="shrink-0 text-muted-foreground">数值</span>
                      <span className="break-all text-right">{selectedComp.val || "-"}</span>
                    </div>
                    <div className="flex justify-between gap-2">
                      <span className="shrink-0 text-muted-foreground">封装</span>
                      <span className="break-all text-right">{selectedComp.footprint || "-"}</span>
                    </div>
                    <div className="flex justify-between">
                      <span className="text-muted-foreground">引脚数</span>
                      <span>{selectedComp.pinCount}</span>
                    </div>
                    {selectedComp.footprintObj && (
                      <>
                        <div className="flex justify-between">
                          <span className="text-muted-foreground">原点</span>
                          <span>
                            {fmtIbomDim(selectedComp.footprintObj.center[0], unit)},{" "}
                            {fmtIbomDim(-selectedComp.footprintObj.center[1], unit)} {unit}
                          </span>
                        </div>
                        <div className="flex justify-between">
                          <span className="text-muted-foreground">角度</span>
                          <span>{selectedComp.footprintObj.bbox.angle.toFixed(1)}°</span>
                        </div>
                      </>
                    )}
                  </div>

                  {/* Quick Checklist + Allegro Locate */}
                  <div className="flex items-center gap-1.5">
                    <Button
                      type="button"
                      size="sm"
                      variant={placedRefs.has(selectedComp.ref) ? "secondary" : "outline"}
                      className="flex-1 text-[11px]"
                      onClick={() => toggleRefsPlaced([selectedComp.ref])}
                    >
                      {placedRefs.has(selectedComp.ref) ? "已贴片 ✓" : "标记已贴片"}
                    </Button>
                    {context?.bridgeReady && (
                      <Button
                        type="button"
                        size="sm"
                        variant="outline"
                        className="flex-1 text-[11px]"
                        onClick={() => void handleLocateInAllegro({ refdes: [selectedComp.ref] })}
                      >
                        <IconPlaceholder
                          lucide="Crosshair"
                          hugeicons="Target01Icon"
                          remixicon="RiCrosshair2Line"
                          className="mr-1 size-3"
                        />
                        Allegro 定位
                      </Button>
                    )}
                  </div>

                  {/* Connected Nets */}
                  {selectedComp.nets.length > 0 && (
                    <div className="space-y-1 pt-0.5">
                      <div className="text-[11px] text-muted-foreground">
                        连接网络（点击高亮）
                      </div>
                      <div className="flex flex-wrap gap-1">
                        {selectedComp.nets.map((n) => (
                          <button
                            key={n}
                            type="button"
                            onClick={() => setActiveNet((prev) => (prev === n ? null : n))}
                            className={cn(
                              "max-w-full cursor-pointer truncate border px-1.5 py-0.5 font-mono text-[10px] transition-colors",
                              SHADCN_CONTROL_RADIUS,
                              activeNet === n
                                ? "border-sky-500 bg-sky-500 text-white"
                                : "border-border bg-muted/40 text-foreground hover:border-sky-500/60"
                            )}
                          >
                            {n}
                          </button>
                        ))}
                      </div>
                    </div>
                  )}

                  {/* Extra Properties */}
                  {Object.keys(selectedComp.extra_fields).length > 0 && (
                    <div className="space-y-1 border-t border-border pt-2">
                      <div className="text-[11px] font-medium text-foreground">Allegro 属性字段</div>
                      <div className="space-y-0.5 font-mono text-[10px]">
                        {Object.entries(selectedComp.extra_fields).map(([k, v]) => (
                          <div key={k} className="flex justify-between gap-2">
                            <span className="shrink-0 text-muted-foreground">{k}</span>
                            <span className="break-all text-right">{v || "-"}</span>
                          </div>
                        ))}
                      </div>
                    </div>
                  )}
                </div>
              )}
            </div>
          </TabsContent>
        </Tabs>
      </div>
    </ScrollArea>
  );

  // ===========================================================================
  // Full-Width BOM Table Mode
  // ===========================================================================

  const fullBomTableSection = (
    <div
      className={cn(
        "flex min-h-0 flex-1 flex-col overflow-hidden border border-border bg-card",
        SHADCN_PANEL_RADIUS
      )}
    >
      <div className="flex flex-wrap items-center justify-between gap-2 border-b border-border px-2.5 py-2">
        <div className="flex min-w-0 flex-1 flex-wrap items-center gap-1.5">
          <Input
            value={bomQuery}
            onChange={(e) => setBomQuery(e.target.value)}
            placeholder="搜位号 / 数值 / 封装 / 属性 / 网络..."
            className="min-w-[160px] flex-1 text-xs sm:max-w-xs"
          />
          <div className="flex shrink-0 items-center gap-1">
            {([
              ["ALL", "全部面"],
              ["F", "顶层 F"],
              ["B", "底层 B"]
            ] as const).map(([val, label]) => (
              <Button
                key={val}
                type="button"
                variant={sideFilter === val ? "secondary" : "outline"}
                className="shrink-0 px-2.5 text-xs"
                onClick={() => setSideFilter(val)}
              >
                {label}
              </Button>
            ))}
          </div>
          <label className="flex shrink-0 cursor-pointer items-center gap-1.5 whitespace-nowrap text-xs">
            <Checkbox checked={groupedMode} onCheckedChange={(v) => setGroupedMode(v === true)} />
            <span>合并同类</span>
          </label>
          <label className="flex shrink-0 cursor-pointer items-center gap-1.5 whitespace-nowrap text-xs">
            <Checkbox checked={hidePlaced} onCheckedChange={(v) => setHidePlaced(v === true)} />
            <span>隐藏已贴</span>
          </label>
        </div>
        <div className="flex shrink-0 items-center gap-2 whitespace-nowrap font-mono text-xs text-muted-foreground">
          <span>
            {bomRows.length} 行 · 已贴 {assemblyProgress.done}/{assemblyProgress.total} ({assemblyProgress.pct}%)
          </span>
        </div>
      </div>

      <ScrollArea className="min-h-0 flex-1 [&_[data-slot=scroll-area-viewport]>div]:!block [&_[data-slot=scroll-area-viewport]>div]:!w-full">
        {!board ? (
          <div className="py-16 text-center text-xs text-muted-foreground">
            请先从当前桥接工程或本地目录加载 PCB
          </div>
        ) : (
          <table className="w-full border-collapse text-xs">
            <thead className="sticky top-0 z-10 border-b border-border bg-muted/70 text-[11px] text-muted-foreground backdrop-blur-xs">
              <tr>
                <th className="w-10 px-2 py-1.5 text-center">备料</th>
                <th className="w-10 px-2 py-1.5 text-center">贴片</th>
                <th className="w-12 px-2 py-1.5 text-center">数量</th>
                <th className="px-2 py-1.5 text-left">位号 (点击定位画布)</th>
                <th className="w-40 px-2 py-1.5 text-left">数值 (Value)</th>
                <th className="w-44 px-2 py-1.5 text-left">封装 (Footprint)</th>
                <th className="w-14 px-2 py-1.5 text-center">面</th>
                <th className="w-36 px-2 py-1.5 text-left">器件类型 / 料号</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-border/70">
              {bomRows.map((row) => {
                const allPlaced = row.refs.every((r) => placedRefs.has(r));
                const allSourced = row.refs.every((r) => sourcedRefs.has(r));
                const extraInfo =
                  row.extraSample.PART_NUMBER ||
                  row.extraSample.MPN ||
                  row.extraSample.DEVICE ||
                  "";
                return (
                  <tr
                    key={row.key}
                    onClick={() => selectBomRow(row)}
                    className={cn(
                      "cursor-pointer transition-colors",
                      allPlaced ? "bg-emerald-500/8 hover:bg-emerald-500/12" : "hover:bg-muted/40"
                    )}
                  >
                    <td className="px-2 py-1.5 text-center" onClick={(e) => e.stopPropagation()}>
                      <Checkbox
                        checked={allSourced}
                        onCheckedChange={(v) => toggleRefsSourced(row.refs, v === true)}
                      />
                    </td>
                    <td className="px-2 py-1.5 text-center" onClick={(e) => e.stopPropagation()}>
                      <Checkbox
                        checked={allPlaced}
                        onCheckedChange={(v) => toggleRefsPlaced(row.refs, v === true)}
                      />
                    </td>
                    <td className="px-2 py-1.5 text-center font-mono">{row.refs.length}</td>
                    <td className="px-2 py-1.5">
                      <div className="flex flex-wrap gap-1">
                        {row.refs.map((rf) => (
                          <button
                            key={rf}
                            type="button"
                            onClick={(e) => {
                              e.stopPropagation();
                              selectBomRow(row, rf);
                            }}
                            className={cn(
                              "cursor-pointer border border-border bg-muted/40 px-1.5 py-0.5 font-mono text-[10px] hover:border-primary",
                              SHADCN_CONTROL_RADIUS,
                              placedRefs.has(rf) && "border-emerald-500/40 bg-emerald-500/10 line-through"
                            )}
                          >
                            {rf}
                          </button>
                        ))}
                      </div>
                    </td>
                    <td className="px-2 py-1.5 font-mono">
                      {row.val || "-"}
                      {row.isDnp && (
                        <Badge variant="outline" className="ml-1.5 h-4 px-1 text-[9px] text-amber-500">
                          DNP
                        </Badge>
                      )}
                    </td>
                    <td className="px-2 py-1.5 font-mono text-muted-foreground">{row.footprint || "-"}</td>
                    <td className="px-2 py-1.5 text-center font-mono">{row.layerLabel}</td>
                    <td className="px-2 py-1.5 font-mono text-[11px] text-muted-foreground">
                      {extraInfo || "-"}
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        )}
      </ScrollArea>
    </div>
  );

  // ===========================================================================
  // Render Root (FootprintHubView Workbench Pattern)
  // ===========================================================================

  const isWindowResizing = windowTransition !== null;
  const showCollapseLabel =
    windowTransition === "expanding" || (windowTransition === null && isWide);

  return (
    <div className="flex min-h-0 flex-1 flex-col gap-2">
      {/* Top Workbench Header */}
      <div
        className={cn(
          "flex shrink-0 items-center justify-between gap-2 border border-border bg-card px-2.5 py-2",
          isWindowResizing ? "h-[46px] flex-nowrap overflow-hidden" : "flex-wrap",
          SHADCN_PANEL_RADIUS
        )}
      >
        {isWindowResizing ? (
          <div className="flex min-w-0 flex-1 items-center gap-2">
            <div className="h-6 w-24 shrink-0 rounded bg-muted/70" />
            <span className="truncate text-xs text-muted-foreground">
              {windowTransition === "expanding" ? "正在展开宽屏位号图工作台..." : "正在收起为侧栏视图..."}
            </span>
          </div>
        ) : (
          <div className="flex flex-wrap items-center gap-1.5">
            <ToggleGroup
              type="single"
              variant="outline"
              size="sm"
              value={mainTab}
              onValueChange={(v) => {
                if (v) setMainTab(v as MainTab);
              }}
            >
              <ToggleGroupItem value="interactive" className="text-xs">
                交互位号图
              </ToggleGroupItem>
              <ToggleGroupItem value="bom" className="text-xs">
                完整 BOM
                {board && (
                  <Badge variant="secondary" className="ml-1 h-4 px-1 font-mono text-[10px]">
                    {board.stats.totalComponents}
                  </Badge>
                )}
              </ToggleGroupItem>
            </ToggleGroup>
          </div>
        )}

        <div className={cn("flex min-w-0 max-w-full items-center gap-1", !isWindowResizing && "flex-wrap")}>
          {!isWindowResizing && (
            <>
              {/* 1-Click Export from Current Bridged Allegro Project */}
              <Button
                type="button"
                size="sm"
                variant={context?.bridgeReady ? "default" : "outline"}
                className={cn("text-xs", isWide ? "px-2" : "px-1.5 text-[11px]")}
                disabled={exporting}
                onClick={() => void handleExportBridged()}
                title={
                  primarySession
                    ? `直接从当前桥接的 Allegro (${primarySession.designName || `:${primarySession.port}`}) 导出并渲染`
                    : "从当前桥接的 Allegro 工程导出（请先打开 .brd 并保持桥接在线）"
                }
              >
                <span
                  className={cn(
                    "mr-1 h-1.5 w-1.5 shrink-0 rounded-full",
                    context?.bridgeReady
                      ? "bg-emerald-300"
                      : context?.allegroRunning
                        ? "bg-amber-500"
                        : "bg-muted-foreground/50"
                  )}
                />
                {isWide ? "桥接导出" : "桥接"}
              </Button>

              {/* Quick PCB File / Directory Picker Popover (matching FootprintHub '焊盘' popover!) */}
              <Popover
                open={pickerPopoverOpen}
                onOpenChange={(next) => {
                  setPickerPopoverOpen(next);
                  if (!next) setPickerSearch("");
                }}
              >
                <PopoverTrigger asChild>
                  <Button
                    type="button"
                    size="sm"
                    variant="outline"
                    className={cn("text-xs", isWide ? "px-2" : "px-1.5 text-[11px]")}
                    title="选择桥接工程、本地目录 .brd 或单个 PCB/JSON 文件"
                  >
                    <IconPlaceholder
                      lucide="FolderOpen"
                      hugeicons="FolderOpenIcon"
                      remixicon="RiFolderOpenLine"
                      className="mr-1 size-3.5 shrink-0"
                    />
                    {isWide ? "选 PCB" : "PCB"}
                  </Button>
                </PopoverTrigger>
                <PopoverContent align="end" className="w-76 space-y-2.5 p-2.5 text-xs">
                  <div className="space-y-1.5">
                    <div className="flex items-center justify-between gap-2">
                      <span className="font-medium">快速载入来源</span>
                      <span className="text-[10px] text-muted-foreground">.brd / .json</span>
                    </div>
                    <div className="grid grid-cols-2 gap-1.5">
                      <Button
                        type="button"
                        size="sm"
                        variant="outline"
                        disabled={exporting}
                        className="border-primary/35 bg-primary/6 px-2 text-[11px] font-medium text-primary hover:bg-primary/14"
                        onClick={() => void handleExportBridged()}
                      >
                        当前桥接工程
                      </Button>
                      <Button
                        type="button"
                        size="sm"
                        variant="outline"
                        disabled={exporting}
                        className="px-2 text-[11px]"
                        onClick={() => void handlePickSingleFile()}
                      >
                        浏览单个文件...
                      </Button>
                    </div>
                  </div>

                  <Separator />

                  <div className="space-y-1.5">
                    <div className="flex items-center justify-between gap-2">
                      <span className="font-medium">已配置目录中的 PCB</span>
                      <span className="font-mono text-[10px] text-muted-foreground">
                        {popoverPcbFiles.length}
                      </span>
                    </div>
                    {pcbFiles.length === 0 ? (
                      <div
                        className={cn(
                          "space-y-1.5 border border-dashed border-border p-2.5 text-center text-[11px] text-muted-foreground",
                          SHADCN_ITEM_RADIUS
                        )}
                      >
                        <div>暂未扫描到目录中的 .brd / .json</div>
                        <Button
                          type="button"
                          size="xs"
                          variant="outline"
                          className="px-2 text-[11px]"
                          onClick={() => {
                            setPickerPopoverOpen(false);
                            setConfigOpen(true);
                          }}
                        >
                          配置 PCB 目录
                        </Button>
                      </div>
                    ) : (
                      <>
                        <Input
                          value={pickerSearch}
                          onChange={(e) => setPickerSearch(e.target.value)}
                          placeholder="搜索文件名或目录..."
                          className="font-mono text-xs"
                        />
                        <ScrollArea viewportClassName="max-h-52 [&>div]:!block [&>div]:!w-full">
                          <div className="space-y-0.5 pr-1">
                            {popoverPcbFiles.slice(0, 80).map((f) => (
                              <button
                                key={f.id}
                                type="button"
                                disabled={exporting}
                                onClick={() => void handleExportFile(f.path, false)}
                                className={cn(
                                  "flex w-full cursor-pointer items-center justify-between gap-2 px-2 py-1 text-left font-mono text-[11px] transition-colors hover:bg-muted/70",
                                  SHADCN_CONTROL_RADIUS
                                )}
                                title={f.path}
                              >
                                <span className="min-w-0 flex-1 truncate">{f.name}</span>
                                <span className="shrink-0 text-[10px] text-muted-foreground">
                                  {f.cached ? "已缓存" : f.ext.toUpperCase()}
                                </span>
                              </button>
                            ))}
                          </div>
                        </ScrollArea>
                      </>
                    )}
                  </div>
                </PopoverContent>
              </Popover>

              {/* Unified Export Menu (HTML + Spec v1 JSON, reachable from both Interactive & Full BOM tabs) */}
              <DropdownMenu>
                <DropdownMenuTrigger asChild>
                  <Button
                    type="button"
                    size="sm"
                    variant="outline"
                    className={cn(
                      "border-primary/40 bg-primary/8 text-primary hover:bg-primary/15 hover:text-primary",
                      isWide ? "px-2 text-xs" : "px-1.5 text-[11px]"
                    )}
                    disabled={!board || exporting}
                    title="导出离线交互位号图 (.html) 或 iBOM Spec v1 (.json)"
                  >
                    <IconPlaceholder
                      lucide="Download"
                      hugeicons="Download01Icon"
                      remixicon="RiDownload2Line"
                      className="mr-1 size-3.5 shrink-0"
                    />
                    导出
                  </Button>
                </DropdownMenuTrigger>
                <DropdownMenuContent align="end" className="w-56">
                  <DropdownMenuItem onClick={() => void handleExportHtml()}>
                    <IconPlaceholder
                      lucide="Download"
                      hugeicons="Download01Icon"
                      remixicon="RiDownload2Line"
                      className="size-3.5"
                    />
                    <span>离线交互位号图 (.html)</span>
                  </DropdownMenuItem>
                  <DropdownMenuItem onClick={() => void handleExportJson()}>
                    <IconPlaceholder
                      lucide="FileDown"
                      hugeicons="FileExportIcon"
                      remixicon="RiFileDownloadLine"
                      className="size-3.5"
                    />
                    <span>iBOM Spec v1 数据 (.json)</span>
                  </DropdownMenuItem>
                </DropdownMenuContent>
              </DropdownMenu>

              {/* Config Dialog */}
              <Button
                type="button"
                size="icon-sm"
                variant="outline"
                className="shrink-0"
                onClick={() => setConfigOpen(true)}
                title="配置 PCB 扫描目录、导出参数与缓存"
              >
                <IconPlaceholder
                  lucide="FolderCog"
                  hugeicons="FolderManagementIcon"
                  remixicon="RiFolderSettingsLine"
                  className="size-3.5"
                />
              </Button>
            </>
          )}

          {/* Wide / Compact Toggle (identical to FootprintHubView) */}
          <Button
            type="button"
            size="sm"
            variant="outline"
            className={cn("shrink-0", isWide ? "px-2 text-xs" : "px-1.5 text-[11px]")}
            onClick={() => void handleToggleWide()}
            title={showCollapseLabel ? "恢复 400px 侧栏宽度" : "展开至 1240px 宽屏工作台"}
          >
            <IconPlaceholder
              lucide={showCollapseLabel ? "Minimize2" : "Maximize2"}
              hugeicons={showCollapseLabel ? "ArrowShrink02Icon" : "ArrowExpand02Icon"}
              remixicon={showCollapseLabel ? "RiContractLeftRightLine" : "RiExpandLeftRightLine"}
              className="mr-1 size-3.5 shrink-0"
            />
            {showCollapseLabel ? "收起" : "宽屏"}
          </Button>
        </div>
      </div>

      {/* Main Content Area + Ultra-lightweight Transition Skeleton */}
      <div className="relative flex min-h-0 flex-1 flex-col">
        {isWindowResizing && (
          <div
            aria-hidden="true"
            style={{ contain: "strict" }}
            className={cn(
              "absolute inset-0 z-20 flex overflow-hidden border border-border bg-card",
              SHADCN_PANEL_RADIUS
            )}
          >
            {windowTransition === "expanding" ? (
              <>
                <div className="flex w-[26%] max-w-76 min-w-28 shrink-0 flex-col gap-2 border-r border-border/80 bg-background/60 p-2.5">
                  <div className="h-7 w-full rounded bg-muted/70" />
                  <div className="h-7 w-full rounded bg-muted/55" />
                  <div className="space-y-1.5 pt-1">
                    <div className="h-12 rounded bg-muted/45" />
                    <div className="h-12 rounded bg-muted/40" />
                    <div className="h-12 rounded bg-muted/35" />
                    <div className="h-12 rounded bg-muted/30" />
                  </div>
                </div>
                <div className="flex min-w-0 flex-1 flex-col bg-background">
                  <div className="flex h-8 shrink-0 items-center justify-between border-b border-border/80 bg-card/70 px-3">
                    <div className="h-3.5 w-32 rounded bg-muted/70" />
                    <div className="flex gap-1.5">
                      <div className="h-4 w-12 rounded bg-muted/55" />
                      <div className="h-4 w-10 rounded bg-muted/55" />
                    </div>
                  </div>
                  <div className="flex flex-1 items-center justify-center p-6">
                    <div className="flex flex-col items-center gap-3">
                      <div className="h-28 w-44 rounded-md border border-dashed border-border bg-muted/30" />
                      <div className="rounded-full border border-border/80 bg-card px-3 py-1 text-[11px] text-muted-foreground">
                        交互式位号图工作台
                      </div>
                    </div>
                  </div>
                </div>
                <div className="flex w-[24%] max-w-68 min-w-28 shrink-0 flex-col gap-2.5 border-l border-border/80 bg-card p-3">
                  <div className="h-7 w-full rounded bg-muted/65" />
                  <div className="space-y-2 pt-1">
                    <div className="h-3.5 w-3/4 rounded bg-muted/55" />
                    <div className="h-3.5 w-full rounded bg-muted/45" />
                    <div className="h-3.5 w-5/6 rounded bg-muted/45" />
                    <div className="h-20 w-full rounded bg-muted/35" />
                  </div>
                </div>
              </>
            ) : (
              <div className="flex h-full w-full flex-col gap-2.5 bg-background p-3">
                <div className="grid shrink-0 grid-cols-3 gap-1.5">
                  <div className="h-7 rounded bg-muted/70" />
                  <div className="h-7 rounded bg-muted/45" />
                  <div className="h-7 rounded bg-muted/45" />
                </div>
                <div className="flex flex-1 flex-col gap-2 overflow-hidden pt-1">
                  <div className="h-7 w-full rounded bg-muted/60" />
                  <div className="h-14 w-full rounded bg-muted/45" />
                  <div className="h-14 w-full rounded bg-muted/35" />
                  <div className="h-14 w-full rounded bg-muted/25" />
                </div>
              </div>
            )}
          </div>
        )}

        <div
          style={isWindowResizing ? { contentVisibility: "hidden", contain: "strict" } : undefined}
          className={cn(
            "flex min-h-0 flex-1 flex-col gap-2",
            isWindowResizing && "pointer-events-none select-none",
            justRevealed && "animate-in fade-in duration-150"
          )}
        >
          {mainTab === "bom" ? (
            fullBomTableSection
          ) : (
            <>
              {/* Narrow 400px pane switcher (official shadcn Tabs) */}
              {!isWide && (
                <Tabs
                  value={narrowPane}
                  onValueChange={(v) => setNarrowPane(v as NarrowPane)}
                  className="shrink-0"
                >
                  <TabsList className="grid w-full grid-cols-3">
                    <TabsTrigger value="list" className="min-w-0 truncate text-xs">
                      {leftTab === "bom" ? `BOM (${bomRows.length})` : `目录 (${pcbFiles.length})`}
                    </TabsTrigger>
                    <TabsTrigger value="canvas" className="min-w-0 truncate text-xs">
                      PCB 画布
                    </TabsTrigger>
                    <TabsTrigger value="inspector" className="min-w-0 truncate text-xs">
                      图层 / 属性
                    </TabsTrigger>
                  </TabsList>
                </Tabs>
              )}

              <div
                className={cn(
                  "flex min-h-0 flex-1 overflow-hidden border border-border bg-background",
                  SHADCN_PANEL_RADIUS
                )}
              >
                {(isWide || narrowPane === "list") && (
                  <div
                    className={cn(
                      "flex min-h-0 flex-col",
                      isWide ? "w-76 shrink-0 border-r border-border" : "w-full"
                    )}
                  >
                    {leftSection}
                  </div>
                )}

                {(isWide || narrowPane === "canvas") && (
                  <div className="flex min-h-0 min-w-0 flex-1 flex-col">
                    {/* Canvas Sub-Toolbar (matching FootprintHubView) */}
                    <div className="flex shrink-0 flex-nowrap items-center justify-between gap-2 border-b border-border bg-card/80 px-2.5 py-1">
                      <div className="flex min-w-0 flex-1 items-center gap-1.5 text-xs">
                        <span
                          className="min-w-0 truncate font-mono font-medium"
                          title={exportMeta?.sourcePath || board?.metadata.title || undefined}
                        >
                          {board?.metadata.title || "未载入 PCB"}
                        </span>
                        {exportMeta && (
                          <Badge
                            variant="outline"
                            className="hidden h-4 shrink-0 px-1 font-mono text-[10px] sm:inline-flex"
                          >
                            {exportMeta.sourceKind === "bridged"
                              ? "桥接"
                              : exportMeta.sourceKind === "json"
                                ? "JSON"
                                : exportMeta.fromCache
                                  ? "BRD·缓存"
                                  : "BRD"}
                          </Badge>
                        )}
                      </div>

                      <div className="flex shrink-0 items-center gap-1">
                        {/* Segmented View Controls */}
                        <div
                          className={cn(
                            "inline-flex items-center gap-0.5 border border-border/80 bg-muted/40 p-0.5",
                            SHADCN_CONTROL_RADIUS
                          )}
                        >
                          <button
                            type="button"
                            onClick={() => canvasRef.current?.fitView()}
                            title="自适应居中 (F)"
                            className={cn(
                              "inline-flex h-5.5 cursor-pointer items-center justify-center px-1.5 font-mono text-[11px] font-medium text-muted-foreground transition-colors hover:bg-background/80 hover:text-foreground",
                              SHADCN_CONTROL_RADIUS
                            )}
                          >
                            适配
                          </button>
                          {(["F", "FB", "B"] as IbomViewSide[]).map((s) => (
                            <button
                              key={s}
                              type="button"
                              onClick={() => setViewSide(s)}
                              title={
                                s === "F" ? "仅顶层正面" : s === "FB" ? "正反面并排对比" : "仅底层背面"
                              }
                              className={cn(
                                "inline-flex h-5.5 cursor-pointer items-center justify-center px-1.5 font-mono text-[11px] font-medium transition-colors",
                                SHADCN_CONTROL_RADIUS,
                                viewSide === s
                                  ? "bg-background text-foreground shadow-2xs"
                                  : "text-muted-foreground hover:bg-background/80 hover:text-foreground"
                              )}
                            >
                              {s}
                            </button>
                          ))}
                          <button
                            type="button"
                            onClick={() => setRotationDeg((d) => (d + 90) % 360)}
                            title="顺时针旋转 90° (R)"
                            className={cn(
                              "inline-flex h-5.5 cursor-pointer items-center justify-center px-1.5 font-mono text-[11px] font-medium text-muted-foreground transition-colors hover:bg-background/80 hover:text-foreground",
                              SHADCN_CONTROL_RADIUS
                            )}
                          >
                            {rotationDeg}°
                          </button>
                          <button
                            type="button"
                            onClick={() => setUnit((u) => (u === "mm" ? "mil" : "mm"))}
                            title="切换坐标单位 (U)"
                            className={cn(
                              "inline-flex h-5.5 cursor-pointer items-center justify-center px-1.5 font-mono text-[11px] font-medium text-muted-foreground transition-colors hover:bg-background/80 hover:text-foreground",
                              SHADCN_CONTROL_RADIUS
                            )}
                          >
                            {unit}
                          </button>
                        </div>

                        {/* Segmented Action Icons */}
                        {board && (
                          <div
                            className={cn(
                              "inline-flex items-center gap-0.5 border border-border/80 bg-muted/40 p-0.5",
                              SHADCN_CONTROL_RADIUS
                            )}
                          >
                            <button
                              type="button"
                              disabled={exporting}
                              onClick={handleForceReexport}
                              title="强制重新导出最新 PCB 数据"
                              className={cn(
                                "inline-flex h-5.5 w-6 cursor-pointer items-center justify-center text-muted-foreground transition-colors hover:bg-background/80 hover:text-foreground disabled:pointer-events-none disabled:opacity-45",
                                SHADCN_CONTROL_RADIUS
                              )}
                            >
                              <IconPlaceholder
                                lucide="RotateCw"
                                hugeicons="RefreshIcon"
                                remixicon="RiRestartLine"
                                className={cn("size-3.5", exporting && "animate-spin")}
                              />
                            </button>
                            {context?.bridgeReady && (highlightedRefs.size > 0 || activeNet) && (
                              <button
                                type="button"
                                onClick={() =>
                                  void handleLocateInAllegro(
                                    activeNet
                                      ? { netName: activeNet }
                                      : { refdes: Array.from(highlightedRefs) }
                                  )
                                }
                                title="在 Allegro PCB Editor 中高亮并缩放定位当前选中项"
                                className={cn(
                                  "inline-flex h-5.5 w-6 cursor-pointer items-center justify-center text-primary transition-colors hover:bg-background/80",
                                  SHADCN_CONTROL_RADIUS
                                )}
                              >
                                <IconPlaceholder
                                  lucide="Crosshair"
                                  hugeicons="Target01Icon"
                                  remixicon="RiCrosshair2Line"
                                  className="size-3.5"
                                />
                              </button>
                            )}
                            {exportMeta?.sourcePath && (
                              <button
                                type="button"
                                onClick={() =>
                                  void boomflowApi
                                    .ibomRevealInExplorer({ path: exportMeta.sourcePath })
                                    .catch((e) =>
                                      toast.error(e instanceof Error ? e.message : String(e))
                                    )
                                }
                                title="在资源管理器中定位源 PCB 文件"
                                className={cn(
                                  "inline-flex h-5.5 w-6 cursor-pointer items-center justify-center text-muted-foreground transition-colors hover:bg-background/80 hover:text-foreground",
                                  SHADCN_CONTROL_RADIUS
                                )}
                              >
                                <IconPlaceholder
                                  lucide="FolderOpen"
                                  hugeicons="Folder02Icon"
                                  remixicon="RiFolderOpenLine"
                                  className="size-3.5"
                                />
                              </button>
                            )}
                          </div>
                        )}
                      </div>
                    </div>

                    <IbomCanvas
                      ref={canvasRef}
                      board={board}
                      loading={exporting}
                      loadingLabel={exportLabel}
                      errorText={errorText}
                      viewSide={viewSide}
                      mirrorBack={mirrorBack}
                      rotationDeg={rotationDeg}
                      unit={unit}
                      isDark={isDark}
                      boardTheme={boardTheme}
                      layerVis={layerVis}
                      highlightedRefs={highlightedRefs}
                      hoveredRefs={hoveredRefs}
                      placedRefs={placedRefs}
                      activeNet={activeNet}
                      onSelectRefdes={handleCanvasSelectRefdes}
                      onSelectNet={handleCanvasSelectNet}
                      onHoverRefdes={handleCanvasHoverRef}
                    />
                  </div>
                )}

                {(isWide || narrowPane === "inspector") && (
                  <div
                    className={cn(
                      "flex min-h-0 flex-col",
                      isWide ? "w-68 shrink-0 border-l border-border" : "w-full"
                    )}
                  >
                    {inspectorSection}
                  </div>
                )}
              </div>
            </>
          )}
        </div>
      </div>

      <IbomConfigDialog
        open={configOpen}
        config={config}
        cacheDir={context?.cacheDir || ""}
        cachedCount={context?.cachedCount || 0}
        onOpenChange={setConfigOpen}
        onSave={(next) => {
          setConfig(next);
          saveStoredConfig(next);
          void runScanDirs(next);
        }}
        onClearCache={async () => {
          await boomflowApi.ibomClearCache();
          await refreshContext();
          await runScanDirs(config);
        }}
      />
    </div>
  );
}
