import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { toast } from "sonner";

import { useTheme } from "@/components/theme-provider";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger
} from "@/components/ui/dropdown-menu";
import { IconPlaceholder } from "@/components/ui/icons/icon-placeholder";
import { Tabs, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { ToggleGroup, ToggleGroupItem } from "@/components/ui/toggle-group";
import { boomflowApi, isNativeBridgeAvailable } from "@/features/boomflow/api/boomflow-api";
import { COMPACT_WINDOW_WIDTH, SHADCN_PANEL_RADIUS } from "@/features/boomflow/constants";
import { useAppStore } from "@/features/boomflow/store";
import { useIbomStore } from "@/features/boomflow/stores/ibom-store";
import type { IbomConfig, IbomContextResult, IbomExportResult } from "@/features/boomflow/types";
import {
  formatMiddleEllipsisPath,
  getLogicalWindowWidth,
  loadWideModePref,
  saveWideModePref,
  setWindowExpandedByTool
} from "@/features/boomflow/utils";
import { cn } from "@/lib/utils";

import { IbomBomPanel } from "./ibom-bom-panel";
import { IbomCanvas, type IbomCanvasHandle } from "./ibom-canvas";
import { IbomConfigDialog } from "./ibom-config-dialog";
import { IbomFullTable } from "./ibom-full-table";
import { buildStandaloneIbomHtml } from "./ibom-html-exporter";
import { IbomInspectorPanel } from "./ibom-inspector-panel";
import {
  compareRefdes,
  compileIbomDocument,
  resolveIbomPalette,
  type IbomViewSide
} from "./ibom-model";
import { IbomLaunchpad, IbomSourcePopover } from "./ibom-source-panel";
import {
  buildBomTsv,
  buildDefaultExportPath,
  loadBoardChecklist,
  saveBoardChecklist,
  type DisplayBomRow,
  type IbomBomSortKey,
  type IbomMainTab,
  type IbomNarrowPane,
  type IbomRightTab,
  type IbomSideFilter
} from "./ibom-types";

const WIDE_WINDOW_WIDTH = 1240;
const WIDE_BREAKPOINT_PX = 860;
const WIDE_PREF_TOOL_ID = "ibom";

export function IbomView() {
  const { resolvedTheme } = useTheme();
  const isDark = resolvedTheme
    ? resolvedTheme === "dark"
    : typeof document !== "undefined" && document.documentElement.classList.contains("dark");

  const globalBridgeStatus = useAppStore((s) => s.bridgeStatus);

  // Persistent + session-cached store state (survives tool switching without re-exporting)
  const config = useIbomStore((s) => s.config);
  const boardTheme = useIbomStore((s) => s.boardTheme);
  const unit = useIbomStore((s) => s.unit);
  const mirrorBack = useIbomStore((s) => s.mirrorBack);
  const groupedMode = useIbomStore((s) => s.groupedMode);
  const board = useIbomStore((s) => s.board);
  const exportMeta = useIbomStore((s) => s.exportMeta);
  const pcbFiles = useIbomStore((s) => s.pcbFiles);
  const mainTab = useIbomStore((s) => s.mainTab);
  const viewSide = useIbomStore((s) => s.viewSide);
  const rotationDeg = useIbomStore((s) => s.rotationDeg);
  const layerVis = useIbomStore((s) => s.layerVis);

  const setConfig = useIbomStore((s) => s.setConfig);
  const setBoardTheme = useIbomStore((s) => s.setBoardTheme);
  const setUnit = useIbomStore((s) => s.setUnit);
  const setMirrorBack = useIbomStore((s) => s.setMirrorBack);
  const setGroupedMode = useIbomStore((s) => s.setGroupedMode);
  const setLoadedBoard = useIbomStore((s) => s.setLoadedBoard);
  const setPcbFiles = useIbomStore((s) => s.setPcbFiles);
  const setMainTab = useIbomStore((s) => s.setMainTab);
  const setViewSide = useIbomStore((s) => s.setViewSide);
  const setRotationDeg = useIbomStore((s) => s.setRotationDeg);
  const setLayerVis = useIbomStore((s) => s.setLayerVis);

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

  const [rightTab, setRightTab] = useState<IbomRightTab>("layers");
  const [narrowPane, setNarrowPane] = useState<IbomNarrowPane>("canvas");

  const [configOpen, setConfigOpen] = useState(false);
  const [sourcePopoverOpen, setSourcePopoverOpen] = useState(false);

  const [context, setContext] = useState<IbomContextResult | null>(null);
  const [scanning, setScanning] = useState(false);

  const [exporting, setExporting] = useState(false);
  const [exportLabel, setExportLabel] = useState("");
  const [errorText, setErrorText] = useState<string | null>(null);

  // BOM filters & checklist
  const [bomQuery, setBomQuery] = useState("");
  const [sideFilter, setSideFilter] = useState<IbomSideFilter>("ALL");
  const [hidePlaced, setHidePlaced] = useState(false);
  const [hideDnp, setHideDnp] = useState(false);
  const [sortKey, setSortKey] = useState<IbomBomSortKey>("ref");
  const [placedRefs, setPlacedRefs] = useState<Set<string>>(() =>
    board ? loadBoardChecklist(board.storageKey).placed : new Set()
  );
  const [sourcedRefs, setSourcedRefs] = useState<Set<string>>(() =>
    board ? loadBoardChecklist(board.storageKey).sourced : new Set()
  );

  // Selection & highlight state
  const [activeRowKey, setActiveRowKey] = useState<string | null>(null);
  const [highlightedRefs, setHighlightedRefs] = useState<Set<string>>(() => new Set());
  const [hoveredRefs, setHoveredRefs] = useState<Set<string>>(() => new Set());
  const [selectedRef, setSelectedRef] = useState<string | null>(null);
  const [activeNet, setActiveNet] = useState<string | null>(null);

  const pal = useMemo(() => resolveIbomPalette(boardTheme, isDark), [boardTheme, isDark]);

  // Synchronize wide ref & resize listener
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
    const backgroundHex = document.documentElement.classList.contains("dark")
      ? "#0a0a0a"
      : "#ffffff";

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
    const nextWide = !effectiveWide;
    // When collapsing from wide Full BOM table to 400px sidebar, switch gracefully to BOM tab
    if (!nextWide && mainTab === "bom") {
      setMainTab("interactive");
      setNarrowPane("list");
    }
    await runWindowWidthTransition(nextWide, true);
  }, [isWide, windowTransition, mainTab, setMainTab, runWindowWidthTransition]);

  const handleOpenFullTableFromNarrow = useCallback(() => {
    setMainTab("bom");
    void runWindowWidthTransition(true, true);
  }, [setMainTab, runWindowWidthTransition]);

  const refreshContext = useCallback(async () => {
    try {
      const ctx = await boomflowApi.ibomGetContext();
      setContext(ctx);
    } catch {
      // ignore in web preview
    }
  }, []);

  const runScanDirs = useCallback(
    async (cfg: IbomConfig) => {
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
    },
    [setPcbFiles]
  );

  useEffect(() => {
    void refreshContext();
    if (config.pcbDirs.length > 0 && pcbFiles.length === 0) {
      void runScanDirs(config);
    }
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

  const applyExportResult = useCallback(
    (res: IbomExportResult) => {
      const compiled = compileIbomDocument(res.data, res.designName);
      const checklist = loadBoardChecklist(compiled.storageKey);
      setLoadedBoard(compiled, {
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
      if (!isWideRef.current) {
        setNarrowPane("canvas");
      }
      if (compiled.stats.bottomComponents === 0) {
        setViewSide("F");
      } else if (isWideRef.current) {
        setViewSide("FB");
      } else {
        setViewSide("F");
      }
      toast.success(
        `${compiled.metadata.title} 已载入（${compiled.stats.totalComponents} 器件，${res.fromCache ? "缓存命中" : `${(res.elapsedMs / 1000).toFixed(2)}s`}）`
      );
    },
    [setLoadedBoard, setViewSide]
  );

  const handleLoadBridged = useCallback(
    async (explicitPort?: number | null) => {
      setExporting(true);
      setErrorText(null);
      setExportLabel("正在从当前 Allegro 工程读取几何与 BOM...");
      setSourcePopoverOpen(false);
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

  const handleLoadFile = useCallback(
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
            : "正在载入本地 PCB 文件（已缓存文件将瞬开）..."
      );
      setSourcePopoverOpen(false);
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
    setSourcePopoverOpen(false);
    const picked = await boomflowApi.pickPcbFile();
    if (!picked) return;
    await handleLoadFile(picked, false);
  }, [handleLoadFile]);

  const handleForceResync = useCallback(() => {
    if (!exportMeta) return;
    if (exportMeta.sourceKind === "bridged") {
      void handleLoadBridged(exportMeta.bridgePort ?? null);
    } else if (exportMeta.sourcePath) {
      void handleLoadFile(exportMeta.sourcePath, true);
    }
  }, [exportMeta, handleLoadBridged, handleLoadFile]);

  const handleExportHtml = useCallback(async () => {
    if (!board) return;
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
      toast.success("离线交互式 HTML 已导出", {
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
              : `已在 Allegro 中定位 ${(opts.refdes || []).slice(0, 5).join(", ")}${
                  (opts.refdes?.length ?? 0) > 5 ? ` 等 ${opts.refdes?.length} 颗` : ""
                }`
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
      if (sortKey === "qty")
        return b.refs.length - a.refs.length || compareRefdes(a.refs[0] || "", b.refs[0] || "");
      if (sortKey === "val")
        return compareRefdes(a.val, b.val) || compareRefdes(a.refs[0] || "", b.refs[0] || "");
      if (sortKey === "footprint")
        return (
          compareRefdes(a.footprint, b.footprint) ||
          compareRefdes(a.refs[0] || "", b.refs[0] || "")
        );
      return compareRefdes(a.refs[0] || "", b.refs[0] || "");
    });
    return rows;
  }, [board, bomQuery, sideFilter, groupedMode, hidePlaced, hideDnp, sortKey, placedRefs]);

  const handleCopyBomTsv = useCallback(async () => {
    if (!board) return;
    try {
      const tsv = buildBomTsv(bomRows, placedRefs, sourcedRefs);
      await navigator.clipboard.writeText(tsv);
      toast.success(`已复制 ${bomRows.length} 行 BOM（可直接粘贴至 Excel）`);
    } catch (err) {
      toast.error(err instanceof Error ? err.message : String(err));
    }
  }, [board, bomRows, placedRefs, sourcedRefs]);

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

  const handleResetChecklist = useCallback(() => {
    if (!board) return;
    setPlacedRefs(new Set());
    setSourcedRefs(new Set());
    saveBoardChecklist(board.storageKey, new Set(), new Set());
    toast.info("已重置当前单板的备料/贴片进度");
  }, [board]);

  const clearSelection = useCallback(() => {
    setHighlightedRefs(new Set());
    setSelectedRef(null);
    setActiveRowKey(null);
    setActiveNet(null);
  }, []);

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
    [board, mainTab, setMainTab, viewSide, setViewSide]
  );

  const handleCanvasSelectRefdes = useCallback(
    (ref: string | null, opts?: { net?: string | null; doubleClick?: boolean }) => {
      if (!ref) {
        clearSelection();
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
    [bomRows, clearSelection, context?.bridgeReady, handleLocateInAllegro]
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

  const handleFocusSingleRef = useCallback(
    (ref: string) => {
      setHighlightedRefs(new Set([ref]));
      setSelectedRef(ref);
      const matchedRow = bomRows.find((r) => r.refs.includes(ref));
      setActiveRowKey(matchedRow?.key ?? null);
      if (!isWideRef.current) {
        setNarrowPane("canvas");
      }
      window.requestAnimationFrame(() => canvasRef.current?.focusRefdes([ref]));
    },
    [bomRows]
  );

  // Keyboard shortcuts (F fit, R rotate, V side toggle, U unit, ↑/↓ step BOM, Space toggle placed, Esc clear)
  useEffect(() => {
    if (!board) return;
    const onKey = (e: KeyboardEvent) => {
      const tag = (e.target as HTMLElement | null)?.tagName;
      if (tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT") return;
      const k = e.key.toLowerCase();
      if (k === "f") {
        canvasRef.current?.fitView();
      } else if (k === "r") {
        setRotationDeg((deg) => (deg + 90) % 360);
      } else if (k === "v") {
        setViewSide(viewSide === "F" ? "B" : viewSide === "B" ? "FB" : "F");
      } else if (k === "u") {
        setUnit(unit === "mm" ? "mil" : "mm");
      } else if (k === "escape") {
        clearSelection();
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
  }, [
    board,
    bomRows,
    activeRowKey,
    viewSide,
    unit,
    setRotationDeg,
    setViewSide,
    setUnit,
    clearSelection,
    selectBomRow,
    toggleRefsPlaced
  ]);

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

  const selectedComp = useMemo(
    () => (board && selectedRef ? board.compByRef.get(selectedRef) || null : null),
    [board, selectedRef]
  );

  const activeNetInfo = useMemo(
    () => (board && activeNet ? board.netMap.get(activeNet) || null : null),
    [board, activeNet]
  );

  const activeBridgeSessions = context?.sessions ?? [];
  const cadenceLabel = useMemo(() => {
    if (!context) return "";
    if (!context.allegroDetected) return "离线模式";
    const ver = (context.cadenceVersion || "").trim();
    if (!ver) return "Allegro";
    return /^spb/i.test(ver) ? ver.replace(/^spb[_\s-]*/i, "SPB ") : `SPB ${ver}`;
  }, [context]);

  const sourceKindLabel = useMemo(() => {
    if (!exportMeta) return "";
    if (exportMeta.sourceKind === "bridged") return "桥接";
    if (exportMeta.sourceKind === "json") return "JSON";
    return exportMeta.fromCache ? "BRD·缓存" : "BRD";
  }, [exportMeta]);

  const hasSelection = highlightedRefs.size > 0 || Boolean(activeNet);
  const isWindowResizing = windowTransition !== null;
  const showCollapseLabel =
    windowTransition === "expanding" || (windowTransition === null && isWide);

  const handleSaveConfig = useCallback(
    (next: IbomConfig) => {
      const dirsChanged =
        next.includeSubdirs !== config.includeSubdirs ||
        next.pcbDirs.length !== config.pcbDirs.length ||
        next.pcbDirs.some((d, i) => d !== config.pcbDirs[i]);
      const exportOptsChanged =
        next.exportOptions.includeCopper !== config.exportOptions.includeCopper ||
        next.exportOptions.textsAsSvgPaths !== config.exportOptions.textsAsSvgPaths ||
        next.exportOptions.revision !== config.exportOptions.revision ||
        next.exportOptions.company !== config.exportOptions.company;

      setConfig(next);
      if (dirsChanged) {
        void runScanDirs(next);
      }
      if (board && exportOptsChanged) {
        toast.info("导出选项已更新，点击顶部同步按钮可重新生成当前板图");
      } else {
        toast.success("设置已保存");
      }
    },
    [board, config, setConfig, runScanDirs]
  );

  return (
    <div className="flex min-h-0 flex-1 flex-col gap-2">
      {/* Unified Single-Row Top Header (Never wraps into cluttered 2 rows at 400px) */}
      <div
        className={cn(
          "flex shrink-0 flex-nowrap items-center justify-between gap-1.5 border border-border bg-card px-2.5 py-1.5",
          SHADCN_PANEL_RADIUS
        )}
      >
        {isWindowResizing ? (
          <div className="flex min-w-0 flex-1 items-center gap-2 py-0.5">
            <div className="h-5 w-24 shrink-0 rounded bg-muted/70" />
            <span className="truncate text-xs text-muted-foreground">
              {windowTransition === "expanding"
                ? "正在展开宽屏位号图工作台..."
                : "正在收起为侧栏视图..."}
            </span>
          </div>
        ) : !board ? (
          /* Minimal Header before any PCB is loaded */
          <div className="flex min-w-0 flex-1 items-center gap-2">
            <IconPlaceholder
              lucide="Map"
              hugeicons="MapsIcon"
              remixicon="RiMap2Line"
              className="size-4 shrink-0 text-primary"
            />
            <span className="truncate text-xs font-semibold">交互位号图</span>
            {cadenceLabel && (
              <Badge variant="outline" className="hidden shrink-0 font-mono text-[10px] sm:inline-flex">
                {cadenceLabel}
              </Badge>
            )}
          </div>
        ) : (
          /* Loaded State Left: Single Board Source Switcher + Quick Sync */
          <div className="flex min-w-0 flex-1 items-center gap-1">
            <IbomSourcePopover
              open={sourcePopoverOpen}
              onOpenChange={setSourcePopoverOpen}
              context={context}
              sessions={activeBridgeSessions}
              pcbFiles={pcbFiles}
              dirCount={config.pcbDirs.length}
              exportMeta={exportMeta}
              exporting={exporting}
              scanning={scanning}
              onLoadBridged={(port) => void handleLoadBridged(port)}
              onLoadFile={(path, force) => void handleLoadFile(path, force)}
              onPickSingleFile={() => void handlePickSingleFile()}
              onRefreshContext={() => void refreshContext()}
              onRescanDirs={() => void runScanDirs(config)}
              onOpenConfig={() => setConfigOpen(true)}
              trigger={
                <Button
                  type="button"
                  size="sm"
                  variant="outline"
                  className={cn(
                    "min-w-0 shrink justify-between gap-1.5 overflow-hidden px-2 text-xs",
                    isWide ? "max-w-72" : "flex-1"
                  )}
                  title={`当前工程：${exportMeta?.sourcePath || board.metadata.title}（点击切换其他 Allegro 工程或本地 PCB）`}
                >
                  <span className="flex min-w-0 flex-1 items-center gap-1.5">
                    <span
                      className={cn(
                        "size-2 shrink-0 rounded-full",
                        exportMeta?.sourceKind === "bridged"
                          ? context?.bridgeReady
                            ? "bg-emerald-500"
                            : "bg-amber-500"
                          : "bg-sky-500"
                      )}
                    />
                    <span className="min-w-0 truncate font-mono font-medium">
                      {board.metadata.title}
                    </span>
                    {isWide && sourceKindLabel && (
                      <Badge variant="secondary" className="shrink-0 px-1 font-mono text-[10px]">
                        {sourceKindLabel}
                      </Badge>
                    )}
                  </span>
                  <IconPlaceholder
                    lucide="ChevronDown"
                    hugeicons="ArrowDown01Icon"
                    remixicon="RiArrowDownSLine"
                    className="size-3.5 shrink-0 text-muted-foreground"
                  />
                </Button>
              }
            />

            <Button
              type="button"
              size="icon-sm"
              variant="outline"
              className="shrink-0"
              disabled={exporting}
              onClick={handleForceResync}
              title={
                exportMeta?.sourceKind === "bridged"
                  ? "从当前 Allegro 重新同步最新板图"
                  : "强制重新解析本地源 PCB 文件"
              }
            >
              <IconPlaceholder
                lucide="RefreshCw"
                hugeicons="RefreshIcon"
                remixicon="RiRefreshLine"
                className={cn("size-3.5", exporting && "animate-spin")}
              />
            </Button>
          </div>
        )}

        {/* Center View Switcher (Wide Mode Only when board is loaded) */}
        {!isWindowResizing && board && isWide && (
          <ToggleGroup
            type="single"
            variant="outline"
            size="sm"
            value={mainTab}
            onValueChange={(v) => {
              if (v) setMainTab(v as IbomMainTab);
            }}
            className="shrink-0"
          >
            <ToggleGroupItem value="interactive" className="text-xs">
              交互位号图
            </ToggleGroupItem>
            <ToggleGroupItem value="bom" className="gap-1.5 text-xs">
              <span>完整 BOM</span>
              <Badge variant="secondary" className="px-1 font-mono text-[10px]">
                {board.stats.totalComponents}
              </Badge>
            </ToggleGroupItem>
          </ToggleGroup>
        )}

        {/* Right Action Group: Primary Export + Settings + Wide Toggle */}
        <div className="flex shrink-0 items-center gap-1">
          {!isWindowResizing && board && (
            <DropdownMenu>
              <DropdownMenuTrigger asChild>
                <Button
                  type="button"
                  size="sm"
                  variant="default"
                  disabled={exporting}
                  className="gap-1 px-2 text-xs"
                  title="导出离线交互位号图 (.html)、Spec v1 (.json) 或复制 BOM 表格"
                >
                  <IconPlaceholder
                    lucide="Download"
                    hugeicons="Download01Icon"
                    remixicon="RiDownload2Line"
                    className="size-3.5 shrink-0"
                  />
                  <span>{isWide ? "导出位号图" : "导出"}</span>
                  <IconPlaceholder
                    lucide="ChevronDown"
                    hugeicons="ArrowDown01Icon"
                    remixicon="RiArrowDownSLine"
                    className="size-3 shrink-0 opacity-80"
                  />
                </Button>
              </DropdownMenuTrigger>
              <DropdownMenuContent align="end" className="w-60">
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
                <DropdownMenuItem onClick={() => void handleCopyBomTsv()}>
                  <IconPlaceholder
                    lucide="Copy"
                    hugeicons="Copy01Icon"
                    remixicon="RiFileCopyLine"
                    className="size-3.5"
                  />
                  <span>复制当前 BOM (Excel)</span>
                </DropdownMenuItem>
                {exportMeta?.sourcePath && (
                  <>
                    <DropdownMenuSeparator />
                    <DropdownMenuItem
                      onClick={() =>
                        void boomflowApi
                          .ibomRevealInExplorer({ path: exportMeta.sourcePath })
                          .catch((e) => toast.error(e instanceof Error ? e.message : String(e)))
                      }
                    >
                      <IconPlaceholder
                        lucide="FolderOpen"
                        hugeicons="FolderOpenIcon"
                        remixicon="RiFolderOpenLine"
                        className="size-3.5"
                      />
                      <span>在资源管理器打开源文件</span>
                    </DropdownMenuItem>
                  </>
                )}
              </DropdownMenuContent>
            </DropdownMenu>
          )}

          {!isWindowResizing && (
            <Button
              type="button"
              size="icon-sm"
              variant="outline"
              onClick={() => setConfigOpen(true)}
              title="目录、导出选项与缓存设置"
            >
              <IconPlaceholder
                lucide="SettingsIcon"
                hugeicons="SettingsIcon"
                remixicon="RiSettingsLine"
                className="size-3.5"
              />
            </Button>
          )}

          {isWide || showCollapseLabel ? (
            <Button
              type="button"
              size="sm"
              variant="outline"
              onClick={() => void handleToggleWide()}
              title="恢复 400px 侧栏宽度"
            >
              <IconPlaceholder
                lucide="Minimize2"
                hugeicons="ArrowShrink02Icon"
                remixicon="RiContractLeftRightLine"
                className="size-3.5 shrink-0"
              />
              <span>收起</span>
            </Button>
          ) : (
            <Button
              type="button"
              size="icon-sm"
              variant="outline"
              onClick={() => void handleToggleWide()}
              title="展开至 1240px 宽屏工作台"
            >
              <IconPlaceholder
                lucide="Maximize2"
                hugeicons="ArrowExpand02Icon"
                remixicon="RiExpandLeftRightLine"
                className="size-3.5"
              />
            </Button>
          )}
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
                  <div className="space-y-1.5 pt-1">
                    <div className="h-12 rounded bg-muted/45" />
                    <div className="h-12 rounded bg-muted/40" />
                    <div className="h-12 rounded bg-muted/35" />
                  </div>
                </div>
                <div className="flex min-w-0 flex-1 flex-col items-center justify-center bg-background p-6">
                  <div className="h-28 w-44 rounded-md border border-dashed border-border bg-muted/30" />
                </div>
                <div className="flex w-[24%] max-w-68 min-w-28 shrink-0 flex-col gap-2.5 border-l border-border/80 bg-card p-3">
                  <div className="h-7 w-full rounded bg-muted/65" />
                  <div className="h-20 w-full rounded bg-muted/35" />
                </div>
              </>
            ) : (
              <div className="flex h-full w-full flex-col gap-2.5 bg-background p-3">
                <div className="grid shrink-0 grid-cols-3 gap-1.5">
                  <div className="h-7 rounded bg-muted/70" />
                  <div className="h-7 rounded bg-muted/45" />
                  <div className="h-7 rounded bg-muted/45" />
                </div>
                <div className="h-14 w-full rounded bg-muted/45" />
                <div className="h-14 w-full rounded bg-muted/35" />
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
          {!board ? (
            /* State 1: Focused Launchpad when no PCB is loaded */
            <IbomLaunchpad
              context={context}
              sessions={activeBridgeSessions}
              pcbFiles={pcbFiles}
              dirCount={config.pcbDirs.length}
              exporting={exporting}
              exportLabel={exportLabel}
              scanning={scanning}
              errorText={errorText}
              onClearError={() => setErrorText(null)}
              onLoadBridged={(port) => void handleLoadBridged(port)}
              onLoadFile={(path, force) => void handleLoadFile(path, force)}
              onPickSingleFile={() => void handlePickSingleFile()}
              onRefreshContext={() => void refreshContext()}
              onRescanDirs={() => void runScanDirs(config)}
              onOpenConfig={() => setConfigOpen(true)}
            />
          ) : isWide && mainTab === "bom" ? (
            /* State 2B: Full-Width Sortable BOM Table (Wide Mode) */
            <IbomFullTable
              bomRows={bomRows}
              bomQuery={bomQuery}
              onBomQueryChange={setBomQuery}
              sideFilter={sideFilter}
              onSideFilterChange={setSideFilter}
              groupedMode={groupedMode}
              onGroupedModeChange={setGroupedMode}
              hidePlaced={hidePlaced}
              onHidePlacedChange={setHidePlaced}
              hideDnp={hideDnp}
              onHideDnpChange={setHideDnp}
              sortKey={sortKey}
              onSortKeyChange={setSortKey}
              placedRefs={placedRefs}
              sourcedRefs={sourcedRefs}
              assemblyProgress={assemblyProgress}
              onToggleRefsPlaced={toggleRefsPlaced}
              onToggleRefsSourced={toggleRefsSourced}
              onSelectRow={selectBomRow}
            />
          ) : (
            /* State 2A: Interactive Workbench (3-Pane Split Wide | Single Tab Bar Narrow) */
            <>
              {!isWide && (
                <Tabs
                  value={narrowPane}
                  onValueChange={(v) => setNarrowPane(v as IbomNarrowPane)}
                  className="shrink-0"
                >
                  <TabsList className="grid w-full grid-cols-3">
                    <TabsTrigger value="canvas" className="min-w-0 truncate text-xs">
                      位号画布
                    </TabsTrigger>
                    <TabsTrigger value="list" className="min-w-0 truncate text-xs">
                      BOM ({bomRows.length})
                    </TabsTrigger>
                    <TabsTrigger value="inspector" className="min-w-0 gap-1 truncate text-xs">
                      <span className="truncate">图层 / 属性</span>
                      {hasSelection && <span className="size-1.5 shrink-0 rounded-full bg-primary" />}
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
                    <IbomBomPanel
                      board={board}
                      bomRows={bomRows}
                      bomQuery={bomQuery}
                      onBomQueryChange={setBomQuery}
                      sideFilter={sideFilter}
                      onSideFilterChange={setSideFilter}
                      groupedMode={groupedMode}
                      onGroupedModeChange={setGroupedMode}
                      hidePlaced={hidePlaced}
                      onHidePlacedChange={setHidePlaced}
                      hideDnp={hideDnp}
                      onHideDnpChange={setHideDnp}
                      sortKey={sortKey}
                      onSortKeyChange={setSortKey}
                      placedRefs={placedRefs}
                      sourcedRefs={sourcedRefs}
                      assemblyProgress={assemblyProgress}
                      activeRowKey={activeRowKey}
                      highlightedRefs={highlightedRefs}
                      isWide={isWide}
                      onToggleRefsPlaced={toggleRefsPlaced}
                      onToggleRefsSourced={toggleRefsSourced}
                      onResetChecklist={handleResetChecklist}
                      onSelectRow={selectBomRow}
                      onHoverRefs={setHoveredRefs}
                      onOpenFullTable={handleOpenFullTableFromNarrow}
                    />
                  </div>
                )}

                {(isWide || narrowPane === "canvas") && (
                  <div className="flex min-h-0 min-w-0 flex-1 flex-col">
                    {/* Native shadcn sm-tier Canvas Sub-Toolbar */}
                    <div className="flex shrink-0 flex-wrap items-center justify-between gap-1.5 border-b border-border bg-card/85 px-2 py-1.5">
                      <ToggleGroup
                        type="single"
                        variant="outline"
                        size="sm"
                        value={viewSide}
                        onValueChange={(v) => {
                          if (v) setViewSide(v as IbomViewSide);
                        }}
                      >
                        <ToggleGroupItem
                          value="F"
                          className="font-mono text-xs"
                          title="仅顶层正面 (V 切换)"
                        >
                          F
                        </ToggleGroupItem>
                        <ToggleGroupItem
                          value="FB"
                          className="font-mono text-xs"
                          title="正反面并排对比 (V 切换)"
                        >
                          F/B
                        </ToggleGroupItem>
                        <ToggleGroupItem
                          value="B"
                          className="font-mono text-xs"
                          title="仅底层背面 (V 切换)"
                        >
                          B
                        </ToggleGroupItem>
                      </ToggleGroup>

                      <div className="flex flex-wrap items-center gap-1">
                        <Button
                          type="button"
                          size="sm"
                          variant="outline"
                          onClick={() => canvasRef.current?.fitView()}
                          title="自适应居中显示全板 (快捷键 F)"
                        >
                          适配
                        </Button>
                        <Button
                          type="button"
                          size="sm"
                          variant="outline"
                          className="font-mono"
                          onClick={() => setRotationDeg((d) => (d + 90) % 360)}
                          title="顺时针旋转 90° (快捷键 R)"
                        >
                          {rotationDeg}°
                        </Button>
                        <Button
                          type="button"
                          size="sm"
                          variant="outline"
                          className="font-mono"
                          onClick={() => setUnit(unit === "mm" ? "mil" : "mm")}
                          title="切换坐标单位 mm/mil (快捷键 U)"
                        >
                          {unit}
                        </Button>

                        {context?.bridgeReady && hasSelection && (
                          <Button
                            type="button"
                            size={isWide ? "sm" : "icon-sm"}
                            variant="secondary"
                            onClick={() =>
                              void handleLocateInAllegro(
                                activeNet
                                  ? { netName: activeNet }
                                  : { refdes: Array.from(highlightedRefs) }
                              )
                            }
                            title="在 Allegro PCB Editor 中高亮并缩放定位当前选中项"
                          >
                            <IconPlaceholder
                              lucide="Crosshair"
                              hugeicons="Target01Icon"
                              remixicon="RiCrosshair2Line"
                              className="size-3.5"
                            />
                            {isWide && <span>Allegro 定位</span>}
                          </Button>
                        )}

                        {hasSelection && (
                          <Button
                            type="button"
                            size="icon-sm"
                            variant="ghost"
                            onClick={clearSelection}
                            title="清除当前高亮选中 (快捷键 Esc)"
                          >
                            <IconPlaceholder
                              lucide="X"
                              hugeicons="Cancel01Icon"
                              remixicon="RiCloseLine"
                              className="size-3.5"
                            />
                          </Button>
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
                    <IbomInspectorPanel
                      board={board}
                      palette={pal}
                      isDark={isDark}
                      rightTab={rightTab}
                      onRightTabChange={setRightTab}
                      layerVis={layerVis}
                      onLayerVisChange={setLayerVis}
                      mirrorBack={mirrorBack}
                      onMirrorBackChange={setMirrorBack}
                      boardTheme={boardTheme}
                      onBoardThemeChange={setBoardTheme}
                      rotationDeg={rotationDeg}
                      onRotationDegChange={setRotationDeg}
                      unit={unit}
                      activeNet={activeNet}
                      activeNetInfo={activeNetInfo}
                      onActiveNetChange={setActiveNet}
                      selectedComp={selectedComp}
                      highlightedRefs={highlightedRefs}
                      placedRefs={placedRefs}
                      bridgeReady={Boolean(context?.bridgeReady)}
                      onFocusRef={handleFocusSingleRef}
                      onTogglePlaced={toggleRefsPlaced}
                      onLocateInAllegro={(opts) => void handleLocateInAllegro(opts)}
                    />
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
        onSave={handleSaveConfig}
        onClearCache={async () => {
          await boomflowApi.ibomClearCache();
          await refreshContext();
          if (config.pcbDirs.length > 0) {
            await runScanDirs(config);
          }
        }}
      />
    </div>
  );
}
