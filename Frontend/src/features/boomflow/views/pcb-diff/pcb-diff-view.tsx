import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { toast } from "sonner";

import { useTheme } from "@/components/theme-provider";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import { IconPlaceholder } from "@/components/ui/icons/icon-placeholder";
import { Input } from "@/components/ui/input";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { ScrollArea } from "@/components/ui/scroll-area";
import { Separator } from "@/components/ui/separator";
import { Tabs, TabsList, TabsTrigger } from "@/components/ui/tabs";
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
  IbomExportOptions,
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

import { IbomConfigDialog } from "../ibom/ibom-config-dialog";
import {
  compileIbomDocument,
  fmtIbomDim,
  type CompiledIbomBoard
} from "../ibom/ibom-model";
import { PcbDiffCanvas, type PcbDiffCanvasHandle } from "./pcb-diff-canvas";
import {
  computePcbDiff,
  type ComponentChangeKind,
  type DiffLayerId,
  type DiffStatus,
  type PcbDiffAlignMode,
  type PcbDiffViewMode
} from "./pcb-diff-engine";
import { buildStandalonePcbDiffHtml } from "./pcb-diff-html-exporter";

const SHARED_IBOM_CONFIG_KEY = "boomflow.ibom.config.v1";
const WIDE_WINDOW_WIDTH = 1280;
const WIDE_BREAKPOINT_PX = 860;
const WIDE_PREF_TOOL_ID = "pcb-diff";

type SlotId = "A" | "B";
type LeftTab = "comps" | "nets" | "layers";
type NarrowPane = "list" | "canvas" | "inspector";
type StatusFilter = "all" | "added" | "removed" | "modified";

interface LoadedBoardSlot {
  board: CompiledIbomBoard;
  meta: Omit<IbomExportResult, "data">;
}

function loadStoredConfig(): IbomConfig {
  const fallback: IbomConfig = {
    pcbDirs: [],
    includeSubdirs: true,
    exportOptions: {
      includeCopper: true,
      textsAsSvgPaths: true,
      excludeDnp: false,
      includeInnerLayers: true,
      revision: "",
      company: "",
      encryptedEnvMode: false
    }
  };
  if (typeof window === "undefined") return fallback;
  try {
    const raw = window.localStorage.getItem(SHARED_IBOM_CONFIG_KEY);
    if (!raw) return fallback;
    const parsed = JSON.parse(raw) as Partial<IbomConfig>;
    return {
      pcbDirs: Array.isArray(parsed.pcbDirs) ? parsed.pcbDirs : [],
      includeSubdirs: parsed.includeSubdirs ?? true,
      exportOptions: {
        ...fallback.exportOptions,
        ...(parsed.exportOptions || {}),
        includeInnerLayers: true
      }
    };
  } catch {
    return fallback;
  }
}

function saveStoredConfig(cfg: IbomConfig) {
  if (typeof window === "undefined") return;
  try {
    window.localStorage.setItem(SHARED_IBOM_CONFIG_KEY, JSON.stringify(cfg));
  } catch {
    // ignore storage errors
  }
}

function buildDefaultReportPath(slotA: LoadedBoardSlot | null, slotB: LoadedBoardSlot | null): string {
  const nameA = (slotA?.board.metadata.title || "A").replace(/[\\/:*?"<>|]+/g, "_");
  const nameB = (slotB?.board.metadata.title || "B").replace(/[\\/:*?"<>|]+/g, "_");
  const fileName = `${nameA}_vs_${nameB}_diff.html`;
  const src = (slotB?.meta.sourcePath || slotA?.meta.sourcePath || "").trim();
  if (!src) return fileName;
  const idx = Math.max(src.lastIndexOf("\\"), src.lastIndexOf("/"));
  if (idx <= 0) return fileName;
  return `${src.slice(0, idx)}\\${fileName}`;
}

const CHANGE_KIND_LABEL: Record<ComponentChangeKind, string> = {
  moved: "移位",
  rotated: "旋转",
  flipped: "翻面",
  value: "改值",
  footprint: "换封装",
  dnp: "DNP",
  pins: "引脚改网"
};

export function PcbDiffView() {
  const { resolvedTheme } = useTheme();
  const isDark = resolvedTheme
    ? resolvedTheme === "dark"
    : typeof document !== "undefined" && document.documentElement.classList.contains("dark");

  const globalBridgeStatus = useAppStore((s) => s.bridgeStatus);

  const canvasRef = useRef<PcbDiffCanvasHandle | null>(null);
  const resizingWindowRef = useRef(false);
  const windowTransitionSeqRef = useRef(0);
  const revealTimerRef = useRef<number | null>(null);

  const [isWide, setIsWide] = useState(() =>
    typeof window !== "undefined" ? getLogicalWindowWidth() >= WIDE_BREAKPOINT_PX : false
  );
  const [windowTransition, setWindowTransition] = useState<"expanding" | "collapsing" | null>(null);
  const [justRevealed, setJustRevealed] = useState(false);
  const [narrowPane, setNarrowPane] = useState<NarrowPane>("canvas");

  const [config, setConfig] = useState<IbomConfig>(() => loadStoredConfig());
  const [configOpen, setConfigOpen] = useState(false);
  const [context, setContext] = useState<IbomContextResult | null>(null);
  const [pcbFiles, setPcbFiles] = useState<IbomPcbFileItem[]>([]);

  const [pickerSlot, setPickerSlot] = useState<SlotId | null>(null);
  const [pickerSearch, setPickerSearch] = useState("");

  // Loaded A & B boards
  const [slotA, setSlotA] = useState<LoadedBoardSlot | null>(null);
  const [slotB, setSlotB] = useState<LoadedBoardSlot | null>(null);
  const [loadingLabel, setLoadingLabel] = useState<string | null>(null);

  // Diff display & alignment controls
  const [viewMode, setViewMode] = useState<PcbDiffViewMode>("overlay");
  const [activeLayer, setActiveLayer] = useState<DiffLayerId>("TOP_ALL");
  const [showUnchanged, setShowUnchanged] = useState(true);
  const [showMoveVectors, setShowMoveVectors] = useState(true);
  const [mirrorBack, setMirrorBack] = useState(true);
  const [rotationDeg, setRotationDeg] = useState(0);
  const [unit, setUnit] = useState<"mm" | "mil">("mm");
  const [alignMode, setAlignMode] = useState<PcbDiffAlignMode>("origin");
  const [manualOffset, setManualOffset] = useState<[number, number]>([0, 0]);
  const [nudgeStepMm, setNudgeStepMm] = useState<number>(0.1);

  // Blink controls
  const [blinkPlaying, setBlinkPlaying] = useState(true);
  const [blinkIntervalMs, setBlinkIntervalMs] = useState(500);
  const [blinkForceSide, setBlinkForceSide] = useState<"A" | "B" | null>(null);

  // Explorer sidebar state
  const [leftTab, setLeftTab] = useState<LeftTab>("comps");
  const [searchQuery, setSearchQuery] = useState("");
  const [statusFilter, setStatusFilter] = useState<StatusFilter>("all");
  const [includeUnchangedList, setIncludeUnchangedList] = useState(false);
  const [selectedRef, setSelectedRef] = useState<string | null>(null);
  const [selectedNet, setSelectedNet] = useState<string | null>(null);

  // Window width transition (exact FootprintHub / iBOM pattern)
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
    if (persistPref) saveWideModePref(WIDE_PREF_TOOL_ID, nextWide);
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
      // ignore in browser preview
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

  // Context & directory scanning
  const buildDiffExportOptions = useCallback(
    (cfg: IbomConfig): IbomExportOptions => ({
      ...cfg.exportOptions,
      includeCopper: true,
      includeInnerLayers: true
    }),
    []
  );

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
      try {
        const res = await boomflowApi.ibomScanDirs({
          dirs: cfg.pcbDirs,
          includeSubdirs: cfg.includeSubdirs,
          options: buildDiffExportOptions(cfg)
        });
        setPcbFiles(res.items);
      } catch (err) {
        toast.error(err instanceof Error ? err.message : String(err));
      }
    },
    [buildDiffExportOptions]
  );

  useEffect(() => {
    void refreshContext();
    void runScanDirs(config);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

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

  // Loaders for Slot A / B
  const applySlotResult = useCallback((slot: SlotId, res: IbomExportResult) => {
    const compiled = compileIbomDocument(res.data, res.designName);
    const loaded: LoadedBoardSlot = {
      board: compiled,
      meta: {
        sourceKind: res.sourceKind,
        sourcePath: res.sourcePath,
        designName: res.designName,
        fromCache: res.fromCache,
        elapsedMs: res.elapsedMs,
        bridgePort: res.bridgePort
      }
    };
    if (slot === "A") setSlotA(loaded);
    else setSlotB(loaded);
    setSelectedRef(null);
    setSelectedNet(null);
    const innerTag =
      compiled.innerLayers.length > 0 ? ` · 含 ${compiled.innerLayers.length} 内层` : "";
    toast.success(
      `${slot === "A" ? "基准板 A" : "新版 B"} 已载入：${compiled.metadata.title}`,
      {
        description: `${compiled.stats.totalComponents} 器件${innerTag}${
          res.fromCache ? " (命中缓存)" : ` (${(res.elapsedMs / 1000).toFixed(2)}s)`
        }`
      }
    );
  }, []);

  const handleLoadBridged = useCallback(
    async (slot: SlotId, port?: number | null) => {
      setPickerSlot(null);
      setLoadingLabel(`正在从桥接 Allegro 导出全层数据到 ${slot} 槽位...`);
      try {
        const res = await boomflowApi.ibomExportBridged({
          port: port ?? context?.selectedPort ?? null,
          options: buildDiffExportOptions(config)
        });
        applySlotResult(slot, res);
      } catch (err) {
        toast.error(err instanceof Error ? err.message : String(err));
      } finally {
        setLoadingLabel(null);
      }
    },
    [context, config, buildDiffExportOptions, applySlotResult]
  );

  const handleLoadFile = useCallback(
    async (slot: SlotId, filePath: string, force = false) => {
      setPickerSlot(null);
      const base = filePath.split(/[\\/]/).pop() || filePath;
      setLoadingLabel(
        force
          ? `正在强制重新导出 ${base} (全层)...`
          : `正在载入 ${base} 到 ${slot} 槽位...`
      );
      try {
        const res = await boomflowApi.ibomExportFile({
          path: filePath,
          force,
          options: buildDiffExportOptions(config)
        });
        applySlotResult(slot, res);
      } catch (err) {
        toast.error(err instanceof Error ? err.message : String(err));
      } finally {
        setLoadingLabel(null);
      }
    },
    [config, buildDiffExportOptions, applySlotResult]
  );

  const handlePickLocalFile = useCallback(
    async (slot: SlotId) => {
      setPickerSlot(null);
      const picked = await boomflowApi.pickPcbFile();
      if (!picked) return;
      await handleLoadFile(slot, picked, false);
    },
    [handleLoadFile]
  );

  const handleSwapSlots = useCallback(() => {
    setSlotA(slotB);
    setSlotB(slotA);
    setSelectedRef(null);
    setSelectedNet(null);
  }, [slotA, slotB]);

  // Compute PCB Diff whenever A, B, alignment, or fine offset changes
  const diff = useMemo(() => {
    if (!slotA || !slotB) return null;
    return computePcbDiff(slotA.board, slotB.board, alignMode, manualOffset);
  }, [slotA, slotB, alignMode, manualOffset]);

  // Reset activeLayer to TOP_ALL if selected inner layer no longer exists
  useEffect(() => {
    if (diff && !diff.layerMap.has(activeLayer)) {
      setActiveLayer("TOP_ALL");
    }
  }, [diff, activeLayer]);

  // Keyboard shortcuts
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      const tag = (e.target as HTMLElement | null)?.tagName;
      if (tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT") return;
      const k = e.key.toLowerCase();
      if (k === "f") {
        e.preventDefault();
        canvasRef.current?.fitView();
      } else if (k === "r") {
        e.preventDefault();
        setRotationDeg((prev) => (prev + 90) % 360);
      } else if (e.key === " " && viewMode === "blink") {
        e.preventDefault();
        setBlinkForceSide(null);
        setBlinkPlaying((p) => !p);
      } else if (k === "escape") {
        setSelectedRef(null);
        setSelectedNet(null);
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [viewMode]);

  // Filtered diff lists
  const filteredComponents = useMemo(() => {
    if (!diff) return [];
    const q = searchQuery.trim().toLowerCase();
    return diff.components.filter((c) => {
      if (!includeUnchangedList && c.status === "unchanged") return false;
      if (statusFilter !== "all" && c.status !== statusFilter) return false;
      if (q) {
        const hay = `${c.ref} ${c.compA?.val || ""} ${c.compB?.val || ""} ${c.compA?.footprint || ""} ${c.compB?.footprint || ""}`.toLowerCase();
        if (!hay.includes(q)) return false;
      }
      return true;
    });
  }, [diff, searchQuery, statusFilter, includeUnchangedList]);

  const filteredNets = useMemo(() => {
    if (!diff) return [];
    const q = searchQuery.trim().toLowerCase();
    return diff.nets.filter((n) => {
      if (!includeUnchangedList && n.status === "unchanged") return false;
      if (statusFilter !== "all" && n.status !== statusFilter) return false;
      if (q && !n.name.toLowerCase().includes(q)) return false;
      return true;
    });
  }, [diff, searchQuery, statusFilter, includeUnchangedList]);

  const selectedCompItem = useMemo(
    () => (diff && selectedRef ? diff.compMap.get(selectedRef) ?? null : null),
    [diff, selectedRef]
  );

  const selectedNetItem = useMemo(
    () => (diff && selectedNet ? diff.netMap.get(selectedNet) ?? null : null),
    [diff, selectedNet]
  );

  const popoverPcbFiles = useMemo(() => {
    const q = pickerSearch.trim().toLowerCase();
    if (!q) return pcbFiles;
    return pcbFiles.filter(
      (f) => f.name.toLowerCase().includes(q) || f.dir.toLowerCase().includes(q)
    );
  }, [pcbFiles, pickerSearch]);

  const handleExportHtmlReport = useCallback(async () => {
    if (!slotA || !slotB || !diff) {
      toast.info("请先载入 A、B 两份 PCB 后再导出对比报告");
      return;
    }
    try {
      const html = buildStandalonePcbDiffHtml(slotA.board, slotB.board, diff, {
        isDark,
        initialLayer: activeLayer
      });
      const defaultPath = buildDefaultReportPath(slotA, slotB);
      const savePath = await boomflowApi.pickSaveHtmlPath(defaultPath);
      if (!savePath) return;
      await boomflowApi.writeTextFile({ path: savePath, content: html });
      toast.success("独立离线 PCB 对比报告已导出", {
        description: formatMiddleEllipsisPath(savePath, 52),
        action: {
          label: "打开报告",
          onClick: () => {
            void boomflowApi.openLocalPath({ path: savePath });
          }
        }
      });
    } catch (err) {
      toast.error(err instanceof Error ? err.message : String(err));
    }
  }, [slotA, slotB, diff, isDark, activeLayer]);

  const handleLocateInAllegro = useCallback(
    async (opts: { refdes?: string[]; netName?: string | null }) => {
      try {
        const res = await boomflowApi.ibomLocateInAllegro({
          refdes: opts.refdes,
          netName: opts.netName ?? null,
          port: slotB?.meta.bridgePort ?? slotA?.meta.bridgePort ?? context?.selectedPort ?? null
        });
        if (res.ok) toast.success(res.message);
        else toast.warning(res.message);
      } catch (err) {
        toast.error(err instanceof Error ? err.message : String(err));
      }
    },
    [slotA, slotB, context]
  );

  const renderSlotPicker = (slot: SlotId, loaded: LoadedBoardSlot | null) => {
    const isA = slot === "A";
    const isOpen = pickerSlot === slot;
    return (
      <Popover
        open={isOpen}
        onOpenChange={(open) => {
          setPickerSlot(open ? slot : null);
          if (open) setPickerSearch("");
        }}
      >
        <PopoverTrigger asChild>
          <Button
            type="button"
            variant="outline"
            size="sm"
            disabled={Boolean(loadingLabel)}
            title={loaded ? loaded.board.metadata.title : isA ? "选择基准旧版 PCB" : "选择对比新版 PCB"}
            className={cn(
              "min-w-0 flex-1 justify-start gap-1 px-1.5 text-xs font-normal",
              isWide && "max-w-52",
              loaded
                ? isA
                  ? "border-rose-500/45 bg-rose-500/5"
                  : "border-emerald-500/45 bg-emerald-500/5"
                : ""
            )}
          >
            <span
              className={cn(
                "inline-flex size-4 shrink-0 items-center justify-center font-mono text-[10px] font-bold text-white",
                SHADCN_CONTROL_RADIUS,
                isA ? "bg-rose-500" : "bg-emerald-500"
              )}
            >
              {slot}
            </span>
            <span className="min-w-0 flex-1 truncate text-left font-mono text-[11px]">
              {loaded ? loaded.board.metadata.title : isA ? "基准 A..." : "新版 B..."}
            </span>
            <IconPlaceholder
              lucide="ChevronDown"
              hugeicons="ArrowDown01Icon"
              remixicon="RiArrowDownSLine"
              className="size-3 shrink-0 opacity-60"
            />
          </Button>
        </PopoverTrigger>
        <PopoverContent align="start" className="w-80 space-y-2 p-2.5 text-xs">
          <div className="flex items-center justify-between">
            <span className="font-medium">
              {isA ? "A 槽位 · 基准旧版 PCB" : "B 槽位 · 目标新版 PCB"}
            </span>
            {loaded && (
              <button
                type="button"
                className="text-[11px] text-muted-foreground hover:text-destructive"
                onClick={() => {
                  if (isA) setSlotA(null);
                  else setSlotB(null);
                  setPickerSlot(null);
                }}
              >
                清空
              </button>
            )}
          </div>

          <div className="grid grid-cols-2 gap-1.5">
            <Button
              type="button"
              size="sm"
              variant="outline"
              className="justify-start gap-1.5 text-[11px]"
              onClick={() => void handlePickLocalFile(slot)}
            >
              <IconPlaceholder
                lucide="FolderOpen"
                hugeicons="Folder01Icon"
                remixicon="RiFolderOpenLine"
                className="size-3.5"
              />
              选本地 .brd/JSON
            </Button>
            <Button
              type="button"
              size="sm"
              variant={context?.bridgeReady ? "default" : "outline"}
              disabled={!context?.bridgeReady}
              className="justify-start gap-1.5 text-[11px]"
              onClick={() => void handleLoadBridged(slot)}
            >
              <IconPlaceholder
                lucide="Link"
                hugeicons="Link01Icon"
                remixicon="RiLinkM"
                className="size-3.5"
              />
              桥接当前工程
            </Button>
          </div>

          {loaded && (
            <div
              className={cn(
                "flex items-center justify-between bg-muted/60 px-2 py-1 font-mono text-[10px] text-muted-foreground",
                SHADCN_CONTROL_RADIUS
              )}
            >
              <span className="truncate">{formatMiddleEllipsisPath(loaded.meta.sourcePath || loaded.meta.designName, 34)}</span>
              <button
                type="button"
                className="ml-2 shrink-0 text-primary hover:underline"
                onClick={() => {
                  if (loaded.meta.sourceKind === "bridged") {
                    void handleLoadBridged(slot, loaded.meta.bridgePort);
                  } else if (loaded.meta.sourcePath) {
                    void handleLoadFile(slot, loaded.meta.sourcePath, true);
                  }
                }}
              >
                重导
              </button>
            </div>
          )}

          {pcbFiles.length > 0 && (
            <>
              <Separator />
              <Input
                value={pickerSearch}
                onChange={(e) => setPickerSearch(e.target.value)}
                placeholder="筛选配置目录中的 PCB 文件..."
                className="text-xs"
              />
              <ScrollArea className="h-44">
                <div className="space-y-1 pr-1">
                  {popoverPcbFiles.slice(0, 60).map((item) => (
                    <button
                      key={item.id}
                      type="button"
                      onClick={() => void handleLoadFile(slot, item.path, false)}
                      className={cn(
                        "flex w-full cursor-pointer flex-col gap-0.5 border border-transparent px-2 py-1 text-left hover:border-border hover:bg-muted/60",
                        SHADCN_CONTROL_RADIUS
                      )}
                    >
                      <div className="flex items-center justify-between gap-1.5">
                        <span className="truncate font-mono text-[11px] font-medium">{item.name}</span>
                        <Badge variant="secondary" className="h-4 shrink-0 px-1 font-mono text-[9px] uppercase">
                          {item.ext}
                        </Badge>
                      </div>
                      <span className="truncate font-mono text-[10px] text-muted-foreground">
                        {formatMiddleEllipsisPath(item.dir, 38)}
                      </span>
                    </button>
                  ))}
                </div>
              </ScrollArea>
            </>
          )}
        </PopoverContent>
      </Popover>
    );
  };

  // Status badge helper
  const statusBadge = (st: DiffStatus) => {
    if (st === "added") {
      return (
        <Badge variant="outline" className="h-4 border-emerald-500/40 bg-emerald-500/10 px-1 text-[9.5px] text-emerald-600 dark:text-emerald-400">
          新增
        </Badge>
      );
    }
    if (st === "removed") {
      return (
        <Badge variant="outline" className="h-4 border-rose-500/40 bg-rose-500/10 px-1 text-[9.5px] text-rose-600 dark:text-rose-400">
          删除
        </Badge>
      );
    }
    if (st === "modified") {
      return (
        <Badge variant="outline" className="h-4 border-amber-500/40 bg-amber-500/10 px-1 text-[9.5px] text-amber-600 dark:text-amber-400">
          变更
        </Badge>
      );
    }
    return (
      <Badge variant="secondary" className="h-4 px-1 text-[9.5px]">
        一致
      </Badge>
    );
  };

  // ===========================================================================
  // Left Sidebar: Diff Explorer (Components / Nets / Layers)
  // ===========================================================================
  const leftSidebar = (
    <div className="flex min-h-0 flex-1 flex-col bg-card">
      {/* KPI Summary Strip */}
      <div className="grid grid-cols-4 gap-1 border-b border-border p-2 font-mono text-[10px] tabular-nums">
        <div className={cn("border border-emerald-500/30 bg-emerald-500/8 px-1.5 py-1 text-center", SHADCN_CONTROL_RADIUS)}>
          <div className="text-xs font-bold text-emerald-600 dark:text-emerald-400">
            +{diff?.counts.compAdded ?? 0}
          </div>
          <div className="text-[9.5px] text-muted-foreground">新增</div>
        </div>
        <div className={cn("border border-rose-500/30 bg-rose-500/8 px-1.5 py-1 text-center", SHADCN_CONTROL_RADIUS)}>
          <div className="text-xs font-bold text-rose-600 dark:text-rose-400">
            -{diff?.counts.compRemoved ?? 0}
          </div>
          <div className="text-[9.5px] text-muted-foreground">删除</div>
        </div>
        <div className={cn("border border-amber-500/30 bg-amber-500/8 px-1.5 py-1 text-center", SHADCN_CONTROL_RADIUS)}>
          <div className="text-xs font-bold text-amber-600 dark:text-amber-400">
            ~{diff?.counts.compModified ?? 0}
          </div>
          <div className="text-[9.5px] text-muted-foreground">变更</div>
        </div>
        <div className={cn("border border-border bg-muted/50 px-1.5 py-1 text-center", SHADCN_CONTROL_RADIUS)}>
          <div className="text-xs font-bold text-foreground">
            {diff ? `${diff.counts.layersChanged}/${diff.counts.layersTotal}` : "0/0"}
          </div>
          <div className="text-[9.5px] text-muted-foreground">变化层</div>
        </div>
      </div>

      {/* Tabs */}
      <div className="border-b border-border px-2 pt-2 pb-1.5">
        <Tabs value={leftTab} onValueChange={(v) => setLeftTab(v as LeftTab)}>
          <TabsList className="grid w-full grid-cols-3">
            <TabsTrigger value="comps" className="px-1 text-[11px]">
              器件 ({diff ? diff.counts.compAdded + diff.counts.compRemoved + diff.counts.compModified : 0})
            </TabsTrigger>
            <TabsTrigger value="nets" className="px-1 text-[11px]">
              网络 ({diff ? diff.counts.netAdded + diff.counts.netRemoved + diff.counts.netModified : 0})
            </TabsTrigger>
            <TabsTrigger value="layers" className="px-1 text-[11px]">
              图层 ({diff ? diff.layers.length : 0})
            </TabsTrigger>
          </TabsList>
        </Tabs>
      </div>

      {/* Search & Status Filter */}
      {leftTab !== "layers" && (
        <div className="space-y-1.5 border-b border-border p-2">
          <Input
            value={searchQuery}
            onChange={(e) => setSearchQuery(e.target.value)}
            placeholder={leftTab === "comps" ? "搜位号 / 数值 / 封装..." : "搜网络名..."}
            className="text-xs"
          />
          <div className="flex items-center justify-between gap-1">
            <div className="flex items-center gap-1">
              {(
                [
                  ["all", "全部"],
                  ["added", "新增"],
                  ["removed", "删除"],
                  ["modified", "变更"]
                ] as const
              ).map(([val, lbl]) => (
                <button
                  key={val}
                  type="button"
                  onClick={() => setStatusFilter(val)}
                  className={cn(
                    "h-5 cursor-pointer border px-1.5 text-[10px] font-medium transition-colors",
                    statusFilter === val
                      ? "border-primary bg-primary text-primary-foreground"
                      : "border-border bg-background text-muted-foreground hover:text-foreground",
                    SHADCN_CONTROL_RADIUS
                  )}
                >
                  {lbl}
                </button>
              ))}
            </div>
            <label className="flex cursor-pointer items-center gap-1 text-[10px] text-muted-foreground">
              <Checkbox
                checked={includeUnchangedList}
                onCheckedChange={(v) => setIncludeUnchangedList(v === true)}
              />
              <span>含一致</span>
            </label>
          </div>
        </div>
      )}

      {/* List Body */}
      <ScrollArea className="min-h-0 flex-1 [&_[data-slot=scroll-area-viewport]>div]:!block [&_[data-slot=scroll-area-viewport]>div]:!w-full [&_[data-slot=scroll-area-viewport]>div]:!min-w-0">
        {!diff ? (
          <div className="p-4 text-center text-xs text-muted-foreground">
            请分别载入 A 和 B 两份 PCB 以生成对比清单
          </div>
        ) : leftTab === "layers" ? (
          <div className="space-y-1 p-2">
            {diff.layers.map((ly) => {
              const isAct = activeLayer === ly.id;
              return (
                <button
                  key={ly.id}
                  type="button"
                  onClick={() => setActiveLayer(ly.id)}
                  className={cn(
                    "flex w-full cursor-pointer flex-col gap-0.5 border px-2 py-1.5 text-left transition-colors",
                    isAct
                      ? "border-primary bg-primary/10"
                      : "border-border/70 bg-background/50 hover:border-primary/40 hover:bg-muted/40",
                    SHADCN_ITEM_RADIUS
                  )}
                >
                  <div className="flex items-center justify-between gap-1.5">
                    <span className="truncate text-[11px] font-medium">{ly.label}</span>
                    {ly.onlyIn ? (
                      <Badge
                        variant="outline"
                        className={cn(
                          "h-4 px-1 text-[9.5px]",
                          ly.onlyIn === "B"
                            ? "border-emerald-500/40 text-emerald-500"
                            : "border-rose-500/40 text-rose-500"
                        )}
                      >
                        仅 {ly.onlyIn}
                      </Badge>
                    ) : ly.changed ? (
                      <Badge
                        variant="outline"
                        className="h-4 border-amber-500/40 bg-amber-500/10 px-1 text-[9.5px] text-amber-600 dark:text-amber-400"
                      >
                        有变化
                      </Badge>
                    ) : (
                      <Badge variant="secondary" className="h-4 px-1 text-[9.5px] text-emerald-600 dark:text-emerald-400">
                        一致
                      </Badge>
                    )}
                  </div>
                  <div className="flex items-center justify-between font-mono text-[10px] text-muted-foreground tabular-nums">
                    <span>
                      A:{ly.countA} / B:{ly.countB}
                    </span>
                    {ly.changed && (
                      <span>
                        <span className="text-emerald-500">+{ly.addedCount}</span>{" "}
                        <span className="text-rose-500">-{ly.removedCount}</span>
                      </span>
                    )}
                  </div>
                </button>
              );
            })}
          </div>
        ) : leftTab === "comps" ? (
          filteredComponents.length === 0 ? (
            <div className="p-4 text-center text-xs text-muted-foreground">
              {diff.counts.compAdded + diff.counts.compRemoved + diff.counts.compModified === 0
                ? "所有器件完全一致"
                : "无匹配的器件变更"}
            </div>
          ) : (
            <div className="space-y-1 p-2">
              {filteredComponents.map((c) => {
                const isSel = selectedRef === c.ref;
                return (
                  <button
                    key={c.ref}
                    type="button"
                    onClick={() => {
                      setSelectedRef(c.ref);
                      setSelectedNet(null);
                      const targetSide = c.layerB ?? c.layerA;
                      if (targetSide === "B" && activeLayer === "TOP_ALL") {
                        setActiveLayer("BOTTOM_ALL");
                      } else if (targetSide === "F" && activeLayer === "BOTTOM_ALL") {
                        setActiveLayer("TOP_ALL");
                      }
                      canvasRef.current?.focusBbox(c.focusBb);
                      if (!isWide) setNarrowPane("canvas");
                    }}
                    className={cn(
                      "flex w-full cursor-pointer flex-col gap-1 border px-2 py-1.5 text-left transition-colors",
                      isSel
                        ? "border-primary bg-primary/10"
                        : "border-border/70 bg-background/50 hover:border-primary/40 hover:bg-muted/40",
                      SHADCN_ITEM_RADIUS
                    )}
                  >
                    <div className="flex items-center justify-between gap-1.5">
                      <div className="flex min-w-0 items-center gap-1.5">
                        <span className="font-mono text-xs font-semibold">{c.ref}</span>
                        <span className="truncate font-mono text-[10px] text-muted-foreground">
                          {c.compB?.val || c.compA?.val || ""}
                        </span>
                      </div>
                      {statusBadge(c.status)}
                    </div>
                    {c.status === "modified" ? (
                      <div className="flex flex-wrap gap-1">
                        {c.changeKinds.map((ck) => (
                          <span
                            key={ck}
                            className="rounded-xs bg-amber-500/12 px-1 py-0.5 font-mono text-[9.5px] text-amber-600 style-lyra:rounded-none dark:text-amber-400"
                          >
                            {ck === "moved"
                              ? `移位 ${fmtIbomDim(c.distMm, unit)}${unit}`
                              : ck === "rotated"
                                ? `旋转 ${c.dAngle > 0 ? "+" : ""}${c.dAngle.toFixed(0)}°`
                                : ck === "flipped"
                                  ? `${c.layerA}→${c.layerB}`
                                  : CHANGE_KIND_LABEL[ck]}
                          </span>
                        ))}
                      </div>
                    ) : (
                      <div className="truncate font-mono text-[10px] text-muted-foreground">
                        {(c.compB || c.compA)?.footprint || "-"} · {(c.layerB || c.layerA) === "F" ? "顶层 F" : "底层 B"}
                      </div>
                    )}
                  </button>
                );
              })}
            </div>
          )
        ) : filteredNets.length === 0 ? (
          <div className="p-4 text-center text-xs text-muted-foreground">
            {diff.counts.netAdded + diff.counts.netRemoved + diff.counts.netModified === 0
              ? "所有网络连接完全一致"
              : "无匹配的网络变更"}
          </div>
        ) : (
          <div className="space-y-1 p-2">
            {filteredNets.map((n) => {
              const isSel = selectedNet === n.name;
              return (
                <button
                  key={n.name}
                  type="button"
                  onClick={() => {
                    setSelectedNet(n.name);
                    setSelectedRef(null);
                    if (n.focusBb) canvasRef.current?.focusBbox(n.focusBb);
                    if (!isWide) setNarrowPane("canvas");
                  }}
                  className={cn(
                    "flex w-full cursor-pointer flex-col gap-0.5 border px-2 py-1.5 text-left transition-colors",
                    isSel
                      ? "border-sky-500 bg-sky-500/10"
                      : "border-border/70 bg-background/50 hover:border-sky-500/40 hover:bg-muted/40",
                    SHADCN_ITEM_RADIUS
                  )}
                >
                  <div className="flex items-center justify-between gap-1.5">
                    <span className="truncate font-mono text-[11px] font-semibold">{n.name}</span>
                    {statusBadge(n.status)}
                  </div>
                  <div className="font-mono text-[10px] text-muted-foreground tabular-nums">
                    引脚 {n.pinCountA}→{n.pinCountB} · 走线 {n.trackCountA}→{n.trackCountB}
                  </div>
                  {(n.addedPins.length > 0 || n.removedPins.length > 0) && (
                    <div className="truncate font-mono text-[9.5px]">
                      {n.addedPins.length > 0 && (
                        <span className="mr-1.5 text-emerald-500">
                          +{n.addedPins.slice(0, 3).join(",")}
                          {n.addedPins.length > 3 ? ` +${n.addedPins.length - 3}` : ""}
                        </span>
                      )}
                      {n.removedPins.length > 0 && (
                        <span className="text-rose-500">
                          -{n.removedPins.slice(0, 3).join(",")}
                          {n.removedPins.length > 3 ? ` +${n.removedPins.length - 3}` : ""}
                        </span>
                      )}
                    </div>
                  )}
                </button>
              );
            })}
          </div>
        )}
      </ScrollArea>
    </div>
  );

  // ===========================================================================
  // Center Stage: Mode Toolbar + Layer Strip + Multi-Mode Canvas
  // ===========================================================================
  const centerStage = (
    <div className="flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden">
      {/* Canvas Mode & Tool Strip */}
      <div className="flex flex-wrap items-center justify-between gap-2 border-b border-border bg-card px-2.5 py-1.5">
        <div className="flex flex-wrap items-center gap-1.5">
          {/* 4 Visual Diff Modes (Official shadcn ToggleGroup matching Button size="sm" across all 6 themes) */}
          <ToggleGroup
            type="single"
            variant="outline"
            size="sm"
            value={viewMode}
            onValueChange={(v) => {
              if (v) setViewMode(v as PcbDiffViewMode);
            }}
          >
            <ToggleGroupItem value="overlay" className="text-[11px]">
              叠加差异
            </ToggleGroupItem>
            <ToggleGroupItem value="swipe" className="text-[11px]">
              卷帘滑块
            </ToggleGroupItem>
            <ToggleGroupItem value="blink" className="text-[11px]">
              闪烁对比
            </ToggleGroupItem>
            <ToggleGroupItem value="side-by-side" className="text-[11px]">
              并排同步
            </ToggleGroupItem>
          </ToggleGroup>

          {viewMode === "overlay" && (
            <Button
              type="button"
              size="sm"
              variant={!showUnchanged ? "secondary" : "outline"}
              className="px-2 text-[11px]"
              onClick={() => setShowUnchanged((p) => !p)}
            >
              {showUnchanged ? "只看差异" : "已仅看差异"}
            </Button>
          )}

          {viewMode === "blink" && (
            <div className="flex flex-wrap items-center gap-1">
              <Button
                type="button"
                size="sm"
                variant={blinkPlaying && !blinkForceSide ? "secondary" : "outline"}
                className="px-2 text-[11px]"
                onClick={() => {
                  setBlinkForceSide(null);
                  setBlinkPlaying((p) => !p);
                }}
              >
                {blinkPlaying && !blinkForceSide ? "暂停" : "播放"}
              </Button>
              {(
                [
                  [1000, "慢"],
                  [500, "中"],
                  [250, "快"]
                ] as const
              ).map(([ms, lbl]) => (
                <Button
                  key={ms}
                  type="button"
                  size="sm"
                  variant={blinkIntervalMs === ms ? "secondary" : "ghost"}
                  className="px-1.5 text-[10px]"
                  onClick={() => {
                    setBlinkForceSide(null);
                    setBlinkIntervalMs(ms);
                  }}
                >
                  {lbl}
                </Button>
              ))}
              <Button
                type="button"
                size="sm"
                variant={blinkForceSide === "A" ? "secondary" : "outline"}
                className="px-1.5 font-mono text-[10px]"
                onClick={() => setBlinkForceSide((p) => (p === "A" ? null : "A"))}
              >
                定格A
              </Button>
              <Button
                type="button"
                size="sm"
                variant={blinkForceSide === "B" ? "secondary" : "outline"}
                className="px-1.5 font-mono text-[10px]"
                onClick={() => setBlinkForceSide((p) => (p === "B" ? null : "B"))}
              >
                定格B
              </Button>
            </div>
          )}
        </div>

        <div className="flex items-center gap-1">
          <Button
            type="button"
            size="sm"
            variant="outline"
            className="px-2 font-mono text-[11px]"
            onClick={() => setUnit((u) => (u === "mm" ? "mil" : "mm"))}
          >
            {unit}
          </Button>
          <Button
            type="button"
            size="sm"
            variant="outline"
            className="px-2 font-mono text-[11px]"
            onClick={() => setRotationDeg((r) => (r + 90) % 360)}
          >
            {rotationDeg}°
          </Button>
          <Button
            type="button"
            size="sm"
            variant="outline"
            className="px-2 text-[11px]"
            onClick={() => canvasRef.current?.fitView()}
          >
            适配
          </Button>
        </div>
      </div>

      {/* Quick Stackup & Layer Strip */}
      {diff && (
        <ScrollArea
          orientation="horizontal"
          className="shrink-0 border-b border-border bg-muted/30"
          viewportClassName="[&>div]:!block"
        >
          <div className="flex w-max items-center gap-1 px-2.5 py-1.5">
            {diff.layers.map((ly) => {
              const isAct = activeLayer === ly.id;
              return (
                <button
                  key={ly.id}
                  type="button"
                  onClick={() => setActiveLayer(ly.id)}
                  className={cn(
                    "inline-flex h-6 shrink-0 cursor-pointer items-center gap-1.5 border px-2 text-[11px] font-medium transition-colors",
                    isAct
                      ? "border-primary bg-primary text-primary-foreground"
                      : "border-border bg-card text-muted-foreground hover:text-foreground",
                    SHADCN_CONTROL_RADIUS
                  )}
                  title={ly.label}
                >
                  <span
                    className={cn(
                      "size-1.5 rounded-full",
                      ly.changed ? "bg-amber-500" : "bg-emerald-500/50"
                    )}
                  />
                  <span>{ly.shortLabel}</span>
                </button>
              );
            })}
          </div>
        </ScrollArea>
      )}

      {/* Diff Canvas */}
      <PcbDiffCanvas
        ref={canvasRef}
        boardA={slotA?.board ?? null}
        boardB={slotB?.board ?? null}
        diff={diff}
        activeLayer={activeLayer}
        viewMode={viewMode}
        showUnchanged={showUnchanged}
        showMoveVectors={showMoveVectors}
        mirrorBack={mirrorBack}
        rotationDeg={rotationDeg}
        unit={unit}
        isDark={isDark}
        blinkPlaying={blinkPlaying}
        blinkIntervalMs={blinkIntervalMs}
        blinkForceSide={blinkForceSide}
        selectedRef={selectedRef}
        selectedNet={selectedNet}
        loadingLabel={loadingLabel}
        onSelectRef={(r) => {
          setSelectedRef(r);
          if (r) setSelectedNet(null);
        }}
      />
    </div>
  );

  // ===========================================================================
  // Right Inspector: Selected Delta Detail + Alignment + Board/Stackup Summary
  // ===========================================================================
  const rightInspector = (
    <ScrollArea className="min-h-0 flex-1 bg-card [&_[data-slot=scroll-area-viewport]>div]:!block [&_[data-slot=scroll-area-viewport]>div]:!w-full [&_[data-slot=scroll-area-viewport]>div]:!min-w-0">
      <div className="space-y-3 p-3 text-xs">
        {/* Selected Component Detail */}
        {selectedCompItem && (
          <>
            <div className="space-y-2">
              <div className="flex items-center justify-between gap-1.5">
                <div className="flex items-center gap-1.5">
                  <span className="font-mono text-sm font-bold">{selectedCompItem.ref}</span>
                  {statusBadge(selectedCompItem.status)}
                </div>
                <button
                  type="button"
                  className="text-[11px] text-muted-foreground hover:text-foreground"
                  onClick={() => setSelectedRef(null)}
                >
                  关闭
                </button>
              </div>

              <div className={cn("space-y-1 border border-border bg-muted/30 p-2 font-mono text-[11px]", SHADCN_ITEM_RADIUS)}>
                <div className="flex justify-between gap-2">
                  <span className="text-muted-foreground">贴装面</span>
                  <span>
                    {selectedCompItem.layerA || "-"} → {selectedCompItem.layerB || "-"}
                  </span>
                </div>
                <div className="flex justify-between gap-2">
                  <span className="text-muted-foreground">数值</span>
                  <span className="truncate text-right">
                    {selectedCompItem.compA?.val || "-"} → {selectedCompItem.compB?.val || "-"}
                  </span>
                </div>
                <div className="flex justify-between gap-2">
                  <span className="text-muted-foreground">封装</span>
                  <span className="truncate text-right">
                    {selectedCompItem.compA?.footprint || "-"} → {selectedCompItem.compB?.footprint || "-"}
                  </span>
                </div>
                {selectedCompItem.distMm > 0.025 && (
                  <div className="flex justify-between gap-2 text-amber-600 dark:text-amber-400">
                    <span>位移距离</span>
                    <span>
                      {fmtIbomDim(selectedCompItem.distMm, unit)} {unit} (ΔX{" "}
                      {fmtIbomDim(selectedCompItem.dx, unit)}, ΔY{" "}
                      {fmtIbomDim(-selectedCompItem.dy, unit)})
                    </span>
                  </div>
                )}
                {Math.abs(selectedCompItem.dAngle) > 0.5 && (
                  <div className="flex justify-between gap-2 text-amber-600 dark:text-amber-400">
                    <span>角度变化</span>
                    <span>
                      {selectedCompItem.angleA?.toFixed(1)}° → {selectedCompItem.angleB?.toFixed(1)}° (
                      {selectedCompItem.dAngle > 0 ? "+" : ""}
                      {selectedCompItem.dAngle.toFixed(1)}°)
                    </span>
                  </div>
                )}
              </div>

              {selectedCompItem.pinNetChanges.length > 0 && (
                <div className="space-y-1">
                  <div className="text-[11px] font-medium text-amber-600 dark:text-amber-400">
                    引脚网络变更 ({selectedCompItem.pinNetChanges.length})
                  </div>
                  <div className="max-h-32 space-y-1 overflow-y-auto font-mono text-[10px]">
                    {selectedCompItem.pinNetChanges.slice(0, 30).map((pc) => (
                      <div
                        key={pc.pin}
                        className={cn(
                          "flex items-center justify-between gap-1 border border-border/70 bg-background px-1.5 py-0.5",
                          SHADCN_CONTROL_RADIUS
                        )}
                      >
                        <span className="font-semibold">Pin {pc.pin}</span>
                        <span className="truncate text-muted-foreground">
                          <span className="text-rose-500">{pc.netA || "NC"}</span> →{" "}
                          <span className="text-emerald-500">{pc.netB || "NC"}</span>
                        </span>
                      </div>
                    ))}
                  </div>
                </div>
              )}

              {context?.bridgeReady && (
                <Button
                  type="button"
                  size="sm"
                  variant="outline"
                  className="w-full text-[11px]"
                  onClick={() => void handleLocateInAllegro({ refdes: [selectedCompItem.ref] })}
                >
                  <IconPlaceholder
                    lucide="Crosshair"
                    hugeicons="Target01Icon"
                    remixicon="RiCrosshair2Line"
                    className="mr-1 size-3"
                  />
                  在 Allegro 中定位 {selectedCompItem.ref}
                </Button>
              )}
            </div>
            <Separator />
          </>
        )}

        {/* Selected Net Detail */}
        {selectedNetItem && (
          <>
            <div className="space-y-2">
              <div className="flex items-center justify-between gap-1.5">
                <span className="truncate font-mono text-xs font-bold text-sky-600 dark:text-sky-400">
                  {selectedNetItem.name}
                </span>
                <button
                  type="button"
                  className="text-[11px] text-muted-foreground hover:text-foreground"
                  onClick={() => setSelectedNet(null)}
                >
                  关闭
                </button>
              </div>
              <div className={cn("space-y-1 border border-sky-500/35 bg-sky-500/6 p-2 font-mono text-[11px]", SHADCN_ITEM_RADIUS)}>
                <div className="flex justify-between">
                  <span className="text-muted-foreground">引脚数</span>
                  <span>
                    {selectedNetItem.pinCountA} → {selectedNetItem.pinCountB}
                  </span>
                </div>
                <div className="flex justify-between">
                  <span className="text-muted-foreground">走线数</span>
                  <span>
                    {selectedNetItem.trackCountA} → {selectedNetItem.trackCountB}
                  </span>
                </div>
                <div className="flex justify-between">
                  <span className="text-muted-foreground">铜皮数</span>
                  <span>
                    {selectedNetItem.zoneCountA} → {selectedNetItem.zoneCountB}
                  </span>
                </div>
              </div>
              {selectedNetItem.addedPins.length > 0 && (
                <div className="space-y-1">
                  <div className="text-[10.5px] font-medium text-emerald-600 dark:text-emerald-400">
                    新增连接引脚 ({selectedNetItem.addedPins.length})
                  </div>
                  <div className="flex flex-wrap gap-1 font-mono text-[10px]">
                    {selectedNetItem.addedPins.slice(0, 40).map((p) => (
                      <span key={p} className="rounded-xs bg-emerald-500/12 px-1 py-0.5 text-emerald-600 style-lyra:rounded-none dark:text-emerald-400">
                        +{p}
                      </span>
                    ))}
                  </div>
                </div>
              )}
              {selectedNetItem.removedPins.length > 0 && (
                <div className="space-y-1">
                  <div className="text-[10.5px] font-medium text-rose-600 dark:text-rose-400">
                    移除连接引脚 ({selectedNetItem.removedPins.length})
                  </div>
                  <div className="flex flex-wrap gap-1 font-mono text-[10px]">
                    {selectedNetItem.removedPins.slice(0, 40).map((p) => (
                      <span key={p} className="rounded-xs bg-rose-500/12 px-1 py-0.5 text-rose-600 style-lyra:rounded-none dark:text-rose-400">
                        -{p}
                      </span>
                    ))}
                  </div>
                </div>
              )}
              {context?.bridgeReady && (
                <Button
                  type="button"
                  size="sm"
                  variant="outline"
                  className="w-full text-[11px]"
                  onClick={() => void handleLocateInAllegro({ netName: selectedNetItem.name })}
                >
                  <IconPlaceholder
                    lucide="Crosshair"
                    hugeicons="Target01Icon"
                    remixicon="RiCrosshair2Line"
                    className="mr-1 size-3"
                  />
                  在 Allegro 中高亮网络
                </Button>
              )}
            </div>
            <Separator />
          </>
        )}

        {/* Display Options */}
        <div className="space-y-1.5 text-[11px]">
          <div className="text-xs font-medium text-foreground">显示选项</div>
          <label className="flex cursor-pointer items-center gap-2">
            <Checkbox checked={showUnchanged} onCheckedChange={(v) => setShowUnchanged(v === true)} />
            <span>叠加模式显示未变化区域 (灰)</span>
          </label>
          <label className="flex cursor-pointer items-center gap-2">
            <Checkbox checked={showMoveVectors} onCheckedChange={(v) => setShowMoveVectors(v === true)} />
            <span>显示移位器件方向箭头</span>
          </label>
          <label className="flex cursor-pointer items-center gap-2">
            <Checkbox checked={mirrorBack} onCheckedChange={(v) => setMirrorBack(v === true)} />
            <span>底层视角自动水平镜像</span>
          </label>
        </div>

        <Separator />

        {/* Alignment & Fine Offset Calibration */}
        <div className="space-y-2">
          <div className="flex items-center justify-between">
            <span className="font-medium">坐标对齐与微调</span>
            {(manualOffset[0] !== 0 || manualOffset[1] !== 0) && (
              <button
                type="button"
                className="text-[11px] text-primary hover:underline"
                onClick={() => setManualOffset([0, 0])}
              >
                归零
              </button>
            )}
          </div>
          <div className="grid grid-cols-3 gap-1">
            {(
              [
                ["origin", "原坐标"],
                ["bbox-center", "中心对齐"],
                ["bbox-tl", "左上角"]
              ] as const
            ).map(([m, lbl]) => (
              <Button
                key={m}
                type="button"
                size="xs"
                variant={alignMode === m ? "secondary" : "outline"}
                className="px-1 text-[10.5px]"
                onClick={() => setAlignMode(m)}
              >
                {lbl}
              </Button>
            ))}
          </div>

          <div className="space-y-1">
            <div className="flex items-center justify-between text-[10.5px] text-muted-foreground">
              <span>手动微调步长</span>
              <div className="flex gap-1">
                {[0.05, 0.1, 0.5, 1.0].map((st) => (
                  <button
                    key={st}
                    type="button"
                    onClick={() => setNudgeStepMm(st)}
                    className={cn(
                      "cursor-pointer rounded-xs px-1 font-mono text-[10px] style-lyra:rounded-none",
                      nudgeStepMm === st
                        ? "border border-primary/50 bg-primary/12 text-primary font-semibold"
                        : "bg-muted text-muted-foreground"
                    )}
                  >
                    {st}
                  </button>
                ))}
              </div>
            </div>
            <div className="grid grid-cols-2 gap-1.5 font-mono text-[10.5px]">
              <div
                className={cn(
                  "flex items-center justify-between border border-border px-1.5 py-0.5",
                  SHADCN_CONTROL_RADIUS
                )}
              >
                <span className="text-muted-foreground">ΔX</span>
                <div className="flex items-center gap-1">
                  <button
                    type="button"
                    className="size-4 cursor-pointer rounded-xs bg-muted hover:bg-accent style-lyra:rounded-none"
                    onClick={() => setManualOffset(([x, y]) => [Number((x - nudgeStepMm).toFixed(3)), y])}
                  >
                    -
                  </button>
                  <span className="w-10 text-center">{manualOffset[0].toFixed(2)}</span>
                  <button
                    type="button"
                    className="size-4 cursor-pointer rounded-xs bg-muted hover:bg-accent style-lyra:rounded-none"
                    onClick={() => setManualOffset(([x, y]) => [Number((x + nudgeStepMm).toFixed(3)), y])}
                  >
                    +
                  </button>
                </div>
              </div>
              <div
                className={cn(
                  "flex items-center justify-between border border-border px-1.5 py-0.5",
                  SHADCN_CONTROL_RADIUS
                )}
              >
                <span className="text-muted-foreground">ΔY</span>
                <div className="flex items-center gap-1">
                  <button
                    type="button"
                    className="size-4 cursor-pointer rounded-xs bg-muted hover:bg-accent style-lyra:rounded-none"
                    onClick={() => setManualOffset(([x, y]) => [x, Number((y + nudgeStepMm).toFixed(3))])}
                  >
                    -
                  </button>
                  <span className="w-10 text-center">{(-manualOffset[1]).toFixed(2)}</span>
                  <button
                    type="button"
                    className="size-4 cursor-pointer rounded-xs bg-muted hover:bg-accent style-lyra:rounded-none"
                    onClick={() => setManualOffset(([x, y]) => [x, Number((y - nudgeStepMm).toFixed(3))])}
                  >
                    +
                  </button>
                </div>
              </div>
            </div>
          </div>
        </div>

        {/* Board & Stackup Overview */}
        {diff && (
          <>
            <Separator />
            <div className="space-y-1.5 font-mono text-[11px] tabular-nums">
              <div className="font-sans text-xs font-medium text-foreground">单板与叠层对比</div>
              <div className="flex justify-between gap-2">
                <span className="text-muted-foreground">外形 A</span>
                <span>
                  {fmtIbomDim(diff.boardMeta.widthA, unit, 1)}×{fmtIbomDim(diff.boardMeta.heightA, unit, 1)} {unit}
                </span>
              </div>
              <div className="flex justify-between gap-2">
                <span className="text-muted-foreground">外形 B</span>
                <span className={diff.boardMeta.sizeChanged ? "text-amber-500 font-semibold" : ""}>
                  {fmtIbomDim(diff.boardMeta.widthB, unit, 1)}×{fmtIbomDim(diff.boardMeta.heightB, unit, 1)} {unit}
                </span>
              </div>
              <div className="flex justify-between gap-2">
                <span className="text-muted-foreground">板框状态</span>
                <span className={diff.boardMeta.outlineChanged ? "text-amber-500" : "text-emerald-500"}>
                  {diff.boardMeta.outlineChanged ? "有变化" : "完全一致"}
                </span>
              </div>
              <div className="flex justify-between gap-2">
                <span className="text-muted-foreground">叠层层数</span>
                <span className={diff.boardMeta.stackupChanged ? "text-amber-500" : ""}>
                  {diff.boardMeta.stackupA.length} 层 → {diff.boardMeta.stackupB.length} 层
                </span>
              </div>
              <div className="pt-0.5 text-[10px] leading-relaxed text-muted-foreground">
                <div>A: {diff.boardMeta.stackupA.join(" / ")}</div>
                <div>B: {diff.boardMeta.stackupB.join(" / ")}</div>
              </div>
            </div>
          </>
        )}
      </div>
    </ScrollArea>
  );

  const isWindowResizing = windowTransition !== null;
  const showCollapseLabel =
    windowTransition === "expanding" || (windowTransition === null && isWide);

  return (
    <div
      className={cn(
        "flex h-full min-h-0 flex-1 flex-col overflow-hidden border border-border bg-background transition-opacity duration-150",
        SHADCN_PANEL_RADIUS,
        justRevealed && "animate-in fade-in-0"
      )}
    >
      {/* Top Action Header */}
      <div
        className={cn(
          "flex shrink-0 items-center justify-between gap-1.5 border-b border-border bg-card px-2.5 py-2",
          isWindowResizing ? "h-[45px] flex-nowrap overflow-hidden" : "flex-wrap"
        )}
      >
        {isWindowResizing ? (
          <div className="flex min-w-0 flex-1 items-center gap-2">
            <div className="h-6 w-28 shrink-0 rounded bg-muted/70" />
            <span className="truncate text-xs text-muted-foreground">
              {windowTransition === "expanding" ? "正在展开宽屏对比工作台..." : "正在收起为侧栏视图..."}
            </span>
          </div>
        ) : (
          <div
            className={cn(
              "flex min-w-0 flex-nowrap items-center gap-1",
              isWide ? "max-w-[460px] flex-1" : "w-full"
            )}
          >
            {renderSlotPicker("A", slotA)}
            <Button
              type="button"
              variant="ghost"
              size="icon-sm"
              className="shrink-0"
              title="互换 A / B 基准与新版"
              disabled={!slotA && !slotB}
              onClick={handleSwapSlots}
            >
              <IconPlaceholder
                lucide="ArrowLeftRight"
                hugeicons="ArrowLeftRightIcon"
                remixicon="RiArrowLeftRightLine"
                className="size-3.5"
              />
            </Button>
            {renderSlotPicker("B", slotB)}
          </div>
        )}

        <div
          className={cn(
            "flex shrink-0 items-center gap-1.5",
            !isWide && !isWindowResizing && "w-full justify-between"
          )}
        >
          {!isWindowResizing && (
            <div className="flex items-center gap-1.5">
              <Button
                type="button"
                variant="outline"
                size="sm"
                className="gap-1.5 px-2.5 text-xs"
                disabled={!diff}
                onClick={() => void handleExportHtmlReport()}
              >
                <IconPlaceholder
                  lucide="FileDown"
                  hugeicons="FileExportIcon"
                  remixicon="RiFileDownloadLine"
                  className="size-3.5"
                />
                <span>导出 HTML 报告</span>
              </Button>
              <Button
                type="button"
                variant="outline"
                size="icon-sm"
                title="配置 PCB 扫描目录与导出选项"
                onClick={() => setConfigOpen(true)}
              >
                <IconPlaceholder
                  lucide="FolderCog"
                  hugeicons="FolderManagementIcon"
                  remixicon="RiFolderSettingsLine"
                  className="size-3.5"
                />
              </Button>
            </div>
          )}
          <Button
            type="button"
            variant="outline"
            size="sm"
            className="gap-1 px-2 text-xs"
            onClick={() => void handleToggleWide()}
            title={showCollapseLabel ? "恢复 400px 侧栏宽度" : "展开至 1280px 宽屏工作台"}
          >
            <IconPlaceholder
              lucide={showCollapseLabel ? "Minimize2" : "Maximize2"}
              hugeicons={showCollapseLabel ? "ArrowShrink02Icon" : "ArrowExpand02Icon"}
              remixicon={showCollapseLabel ? "RiContractLeftRightLine" : "RiExpandLeftRightLine"}
              className="size-3.5"
            />
            <span>{showCollapseLabel ? "收起" : "宽屏"}</span>
          </Button>
        </div>
      </div>

      {/* Main Content Area + Ultra-lightweight Transition Skeleton */}
      <div className="relative flex min-h-0 flex-1 flex-col overflow-hidden">
        {isWindowResizing && (
          <div
            aria-hidden="true"
            style={{ contain: "strict" }}
            className="absolute inset-0 z-20 flex gap-3 bg-background p-3"
          >
            {windowTransition === "expanding" ? (
              <>
                <div className={cn("w-64 shrink-0 animate-pulse bg-muted/60", SHADCN_PANEL_RADIUS)} />
                <div className={cn("min-w-0 flex-1 animate-pulse bg-muted/40", SHADCN_PANEL_RADIUS)} />
                <div className={cn("w-56 shrink-0 animate-pulse bg-muted/60", SHADCN_PANEL_RADIUS)} />
              </>
            ) : (
              <div className={cn("flex-1 animate-pulse bg-muted/45", SHADCN_PANEL_RADIUS)} />
            )}
          </div>
        )}

        <div
          style={isWindowResizing ? { contentVisibility: "hidden", contain: "strict" } : undefined}
          className="flex min-h-0 flex-1 flex-col overflow-hidden"
        >
          {/* Main Content Area: Wide 3-Pane vs Narrow 3-Tab */}
          {isWide ? (
            <div className="flex min-h-0 flex-1 overflow-hidden">
              <aside className="flex w-72 shrink-0 flex-col border-r border-border">
                {leftSidebar}
              </aside>
              <main className="flex min-h-0 min-w-0 flex-1 flex-col">{centerStage}</main>
              <aside className="flex w-64 shrink-0 flex-col border-l border-border">
                {rightInspector}
              </aside>
            </div>
          ) : (
            <div className="flex min-h-0 flex-1 flex-col overflow-hidden">
              <div className="border-b border-border bg-card px-2 py-1.5">
                <Tabs value={narrowPane} onValueChange={(v) => setNarrowPane(v as NarrowPane)}>
                  <TabsList className="grid w-full grid-cols-3">
                    <TabsTrigger value="list" className="text-xs">
                      差异清单
                    </TabsTrigger>
                    <TabsTrigger value="canvas" className="text-xs">
                      对比画布
                    </TabsTrigger>
                    <TabsTrigger value="inspector" className="text-xs">
                      详情与对齐
                    </TabsTrigger>
                  </TabsList>
                </Tabs>
              </div>
              <div className="flex min-h-0 flex-1 flex-col overflow-hidden">
                {narrowPane === "list" && leftSidebar}
                {narrowPane === "canvas" && centerStage}
                {narrowPane === "inspector" && rightInspector}
              </div>
            </div>
          )}
        </div>
      </div>

      {/* Shared PCB Directory Config Dialog */}
      <IbomConfigDialog
        open={configOpen}
        onOpenChange={setConfigOpen}
        config={config}
        cacheDir={context?.cacheDir || ""}
        cachedCount={context?.cachedCount ?? 0}
        onSave={(next) => {
          const merged = {
            ...next,
            exportOptions: { ...next.exportOptions, includeInnerLayers: true }
          };
          setConfig(merged);
          saveStoredConfig(merged);
          void runScanDirs(merged);
        }}
        onClearCache={async () => {
          const removed = await boomflowApi.ibomClearCache();
          toast.success(`已清理 ${removed} 个缓存文件`);
          await refreshContext();
          await runScanDirs(config);
        }}
      />
    </div>
  );
}
