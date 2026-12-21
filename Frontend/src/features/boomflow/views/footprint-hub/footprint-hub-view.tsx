import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { toast } from "sonner";

import { useTheme } from "@/components/theme-provider";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import { IconPlaceholder } from "@/components/ui/icons/icon-placeholder";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { Progress } from "@/components/ui/progress";
import { ScrollArea } from "@/components/ui/scroll-area";
import { SearchCombobox, type SearchComboboxOption } from "@/components/ui/search-combobox";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Separator } from "@/components/ui/separator";
import { Slider } from "@/components/ui/slider";
import { Switch } from "@/components/ui/switch";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { ToggleGroup, ToggleGroupItem } from "@/components/ui/toggle-group";
import { boomflowApi } from "@/features/boomflow/api/boomflow-api";
import {
  COMPACT_WINDOW_WIDTH,
  SHADCN_CONTROL_RADIUS,
  SHADCN_ITEM_RADIUS,
  SHADCN_PANEL_RADIUS
} from "@/features/boomflow/constants";
import type {
  BatchFileReceipt,
  FootprintAuditSummary,
  FootprintCatalogItem,
  FootprintDetailData,
  FootprintEngineStatus,
  FootprintHubConfig,
  FootprintHubProgress,
  NormalizeOps,
  PinEditOp,
  PlaceBoundEditOp,
  SavePadResult,
  TextEditOp
} from "@/features/boomflow/types";
import { loadWideModePref, saveWideModePref, setWindowExpandedByTool } from "@/features/boomflow/utils";
import { cn } from "@/lib/utils";

import { AuditPanel } from "./audit-panel";
import { DirsDialog } from "./dirs-dialog";
import { EditBatchPanel } from "./edit-batch-panel";
import { PadEditorDialog, type PadCreatePreset } from "./pad-editor-dialog";
import {
  FootprintCanvas,
  type CalibrationState,
  type DiffDisplayOptions,
  type FootprintCanvasHandle,
  type LiveTextDraft,
  type OverlayState,
  type WorkbenchCanvasMode
} from "./footprint-canvas";
import {
  compileFootprintDetail,
  computeFootprintDiff,
  DARK_PALETTE,
  defaultLayerVisibility,
  fmtDim,
  fmtHeightDim,
  LAYER_DEFS,
  LIGHT_PALETTE,
  SWATCH_KEY,
  type CompiledFootprint,
  type CompiledPin,
  type DiffAlignMode,
  type LayerVisibility,
  type Point2
} from "./geometry";
import { ThumbnailCard } from "./thumbnail-card";

const STORAGE_KEY_CONFIG = "boomflow.footprintHub.config.v1";
const WIDE_WINDOW_WIDTH = 1240;
const WIDE_BREAKPOINT_PX = 860;
const GRID_ROW_HEIGHT = 158;
const LIST_ROW_HEIGHT = 48;
const CATALOG_OVERSCAN_ROWS = 3;
const MAX_MEM_DETAILS = 80;
// Module-level LRU cache survives tab switches away from Footprint Workbench (0 ms reopen).
const MODULE_DETAIL_CACHE = new Map<string, CompiledFootprint>();

function putDetailCache(key: string, fp: CompiledFootprint): void {
  if (MODULE_DETAIL_CACHE.has(key)) MODULE_DETAIL_CACHE.delete(key);
  MODULE_DETAIL_CACHE.set(key, fp);
  if (MODULE_DETAIL_CACHE.size > MAX_MEM_DETAILS) {
    const oldest = MODULE_DETAIL_CACHE.keys().next().value;
    if (oldest !== undefined) MODULE_DETAIL_CACHE.delete(oldest);
  }
}

const EMPTY_SUMMARY: FootprintAuditSummary = {
  total: 0,
  indexed: 0,
  bothCount: 0,
  draOnlyCount: 0,
  psmOnlyCount: 0,
  outdatedCount: 0,
  duplicateNameCount: 0,
  loadErrorCount: 0,
  missingPadstackCount: 0,
  missingPlaceBoundCount: 0,
  missingHeightCount: 0,
  missingRefDesCount: 0,
  silkOverPadItems: 0,
  missingMaskPasteItems: 0,
  itemsWithErrors: 0,
  itemsWithWarnings: 0,
  totalPadFiles: 0,
  orphanPads: [],
  orphanPadsComplete: false
};

type MainTab = WorkbenchCanvasMode | "audit";
type SortKey = "name" | "pins" | "width" | "issues" | "mtime";
type RightTab = "layers" | "edit";
type NarrowPane = "list" | "canvas" | "inspector";

// Defer shutdown briefly on unmount so React StrictMode double-mount does not kill a just-spawned worker.
const WIDE_PREF_TOOL_ID = "footprint-hub";
let pendingWorkerShutdownTimer: number | null = null;

function loadStoredConfig(): FootprintHubConfig | null {
  try {
    const raw = localStorage.getItem(STORAGE_KEY_CONFIG);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as Partial<FootprintHubConfig>;
    return {
      draDirs: Array.isArray(parsed.draDirs) ? parsed.draDirs : [],
      psmDirs: Array.isArray(parsed.psmDirs) ? parsed.psmDirs : [],
      padDirs: Array.isArray(parsed.padDirs) ? parsed.padDirs : [],
      psmOutputDir: typeof parsed.psmOutputDir === "string" ? parsed.psmOutputDir : "",
      includeSubdirs: parsed.includeSubdirs === true,
      encryptedEnvMode: parsed.encryptedEnvMode === true
    };
  } catch {
    return null;
  }
}

function saveStoredConfig(cfg: FootprintHubConfig): void {
  try {
    localStorage.setItem(STORAGE_KEY_CONFIG, JSON.stringify(cfg));
  } catch {
    // ignore storage errors
  }
}

function similarityScore(base: FootprintCatalogItem, cand: FootprintCatalogItem): number {
  if (base.id === cand.id) return -1;
  const a = base.nameKey;
  const b = cand.nameKey;
  let prefix = 0;
  const lim = Math.min(a.length, b.length);
  while (prefix < lim && a[prefix] === b[prefix]) prefix++;
  const tokA = new Set(a.split(/[_\-.]+/).filter(Boolean));
  const tokB = b.split(/[_\-.]+/).filter(Boolean);
  let shared = 0;
  for (const t of tokB) {
    if (tokA.has(t)) shared++;
  }
  const pinBonus =
    base.indexed && cand.indexed && base.pinCount > 0 && base.pinCount === cand.pinCount ? 4 : 0;
  return prefix * 0.8 + shared * 3 + pinBonus;
}

export function FootprintHubView() {
  const { resolvedTheme } = useTheme();
  const isDark = resolvedTheme
    ? resolvedTheme === "dark"
    : typeof document !== "undefined" && document.documentElement.classList.contains("dark");
  const palette = isDark ? DARK_PALETTE : LIGHT_PALETTE;
  const canvasRef = useRef<FootprintCanvasHandle | null>(null);
  const catalogViewportRef = useRef<HTMLDivElement | null>(null);
  const catalogScrollRafRef = useRef<number | null>(null);
  const catalogScrollTopRef = useRef(0);
  const overlayFileInputRef = useRef<HTMLInputElement | null>(null);
  const expandedByUserRef = useRef(false);
  const resizingWindowRef = useRef(false);
  const windowTransitionSeqRef = useRef(0);
  const revealTimerRef = useRef<number | null>(null);
  const isWideRef = useRef(false);
  const mainTabRef = useRef<MainTab>("inspect");
  const loadDetailRef = useRef<(id: string, target: "primary" | "compare", force?: boolean) => Promise<void>>(
    async () => {}
  );
  const loadSeqRef = useRef(0);
  const configRef = useRef<FootprintHubConfig | null>(null);
  const engineModeRef = useRef<FootprintEngineStatus["mode"] | null>(null);
  const overlayUrlRef = useRef<string | null>(null);

  const [isWide, setIsWide] = useState(() =>
    typeof window !== "undefined" ? window.innerWidth >= WIDE_BREAKPOINT_PX : false
  );
  const [windowTransition, setWindowTransition] = useState<"expanding" | "collapsing" | null>(null);
  const [justRevealed, setJustRevealed] = useState(false);
  const [narrowPane, setNarrowPane] = useState<NarrowPane>("list");
  const [mainTab, setMainTab] = useState<MainTab>("inspect");
  const [rightTab, setRightTab] = useState<RightTab>("layers");

  const [config, setConfig] = useState<FootprintHubConfig>(
    () =>
      loadStoredConfig() ?? {
        draDirs: [],
        psmDirs: [],
        padDirs: [],
        psmOutputDir: "",
        includeSubdirs: false,
        encryptedEnvMode: false
      }
  );
  const [dirsOpen, setDirsOpen] = useState(false);
  const [cacheDir, setCacheDir] = useState("");
  const [cadenceLabel, setCadenceLabel] = useState("");
  const [engineStatus, setEngineStatus] = useState<FootprintEngineStatus | null>(null);
  const [items, setItems] = useState<FootprintCatalogItem[]>([]);
  const [padNames, setPadNames] = useState<string[]>([]);
  const [summary, setSummary] = useState<FootprintAuditSummary>(EMPTY_SUMMARY);
  const [scanning, setScanning] = useState(false);
  const [busy, setBusy] = useState(false);
  const [progress, setProgress] = useState<FootprintHubProgress | null>(null);

  // Catalog view & filters
  const [viewMode, setViewMode] = useState<"grid" | "list">("grid");
  const [query, setQuery] = useState("");
  const [mountFilter, setMountFilter] = useState<"ALL" | "SMD" | "PTH" | "MIX">("ALL");
  const [sourceFilter, setSourceFilter] = useState<"ALL" | "both" | "dra_only" | "psm_only" | "outdated">("ALL");
  const [minPins, setMinPins] = useState("");
  const [maxPins, setMaxPins] = useState("");
  const [maxWidth, setMaxWidth] = useState("");
  const [maxHeight, setMaxHeight] = useState("");
  const [targetPitch, setTargetPitch] = useState("");
  const [onlyIssues, setOnlyIssues] = useState(false);
  const [sortKey, setSortKey] = useState<SortKey>("name");
  const [catalogScrollTop, setCatalogScrollTop] = useState(0);
  const [catalogViewportHeight, setCatalogViewportHeight] = useState(640);
  const [catalogViewportWidth, setCatalogViewportWidth] = useState(376);
  const [checkedIds, setCheckedIds] = useState<Set<string>>(() => new Set());

  // Active & compare footprints
  const [activeId, setActiveId] = useState<string | null>(null);
  const [activeFp, setActiveFp] = useState<CompiledFootprint | null>(null);
  const [detailLoading, setDetailLoading] = useState(false);
  const [detailLoadingLabel, setDetailLoadingLabel] = useState("正在读取本地缓存...");
  const [detailError, setDetailError] = useState<string | null>(null);

  const [compareId, setCompareId] = useState<string>("");
  const [compareFp, setCompareFp] = useState<CompiledFootprint | null>(null);
  const [compareLoading, setCompareLoading] = useState(false);
  const [diffAlign, setDiffAlign] = useState<DiffAlignMode>("origin");
  const [diffTolMm, setDiffTolMm] = useState(0.02);
  const [diffOptions, setDiffOptions] = useState<DiffDisplayOptions>({
    showSame: true,
    showOnlyA: true,
    showOnlyB: true,
    showGraphics: true
  });

  // Canvas view toggles
  const [unit, setUnit] = useState<"mm" | "mil">("mm");
  const [flipX, setFlipX] = useState(false);
  const [layerVis, setLayerVis] = useState<LayerVisibility>(() => defaultLayerVisibility());
  const [showPinNum, setShowPinNum] = useState(true);
  const [showGrid, setShowGrid] = useState(true);
  const [showOrigin, setShowOrigin] = useState(true);
  const [measureMode, setMeasureMode] = useState(false);
  const [selectedPin, setSelectedPin] = useState<CompiledPin | null>(null);
  const [hoveredPin, setHoveredPin] = useState<CompiledPin | null>(null);
  const [pendingPins, setPendingPins] = useState<PinEditOp[]>([]);
  const [pendingTexts, setPendingTexts] = useState<TextEditOp[]>([]);
  const [pendingPlaceBound, setPendingPlaceBound] = useState<PlaceBoundEditOp | null>(null);
  const [selectedTextIdx, setSelectedTextIdx] = useState<number | null>(null);
  const [liveTextDraft, setLiveTextDraft] = useState<LiveTextDraft | null>(null);
  const liveTextDraftRef = useRef<LiveTextDraft | null>(null);
  liveTextDraftRef.current = liveTextDraft;
  const [padEditorOpen, setPadEditorOpen] = useState(false);
  const [padEditorMode, setPadEditorMode] = useState<"edit" | "create">("edit");
  const [padEditorPreset, setPadEditorPreset] = useState<PadCreatePreset>("smd");
  const [padEditorName, setPadEditorName] = useState("");
  const [padHubPopoverOpen, setPadHubPopoverOpen] = useState(false);
  const [padHubSearch, setPadHubSearch] = useState("");

  useEffect(() => {
    setPendingPins([]);
    setPendingTexts([]);
    setPendingPlaceBound(null);
    setSelectedTextIdx(null);
    setLiveTextDraft(null);
  }, [activeId]);

  const upsertPendingText = useCallback((op: TextEditOp) => {
    setPendingTexts((prev) => {
      if (op.op === "add") {
        return [...prev, op];
      }
      const matchLayer = (op.origLayer || op.layer).toUpperCase();
      return [
        ...prev.filter(
          (t) =>
            !(
              t.op !== "add" &&
              (t.origLayer || t.layer).toUpperCase() === matchLayer &&
              t.origText === op.origText &&
              Math.hypot(t.origXMm - op.origXMm, t.origYMm - op.origYMm) < 0.08
            )
        ),
        op
      ];
    });
  }, []);

  const handleSelectText = useCallback(
    (idx: number | null, opts?: { switchToEdit?: boolean }) => {
      setSelectedTextIdx(idx);
      if (idx === null) {
        setLiveTextDraft(null);
        return;
      }
      const tx = activeFp?.texts.find((t) => t.idx === idx) ?? activeFp?.texts[idx];
      if (!tx) {
        setLiveTextDraft(null);
        return;
      }
      if (opts?.switchToEdit) {
        const curItem = items.find((i) => i.id === activeId);
        if (curItem?.draPath) {
          setRightTab("edit");
        }
      }
      const existing = pendingTexts.find(
        (t) =>
          t.op === "update" &&
          (t.origLayer || t.layer).toUpperCase() === tx.lyName.toUpperCase() &&
          t.origText === tx.text &&
          Math.hypot(t.origXMm - tx.x, t.origYMm - tx.y) < 0.08
      );
      setLiveTextDraft({
        sourceIdx: tx.idx,
        origLayer: tx.lyName,
        origText: tx.text,
        origXMm: tx.x,
        origYMm: tx.y,
        layer: existing ? existing.layer : tx.lyName,
        text: existing ? existing.text : tx.text,
        xMm: existing ? existing.xMm : tx.x,
        yMm: existing ? existing.yMm : tx.y,
        rotation: existing ? existing.rotation : tx.r,
        justify: (existing ? existing.justify : tx.j || "LEFT").toUpperCase(),
        mirrored: existing ? existing.mirrored : tx.m,
        textBlock: existing ? existing.textBlock : tx.tb || "1"
      });
    },
    [activeFp, activeId, items, pendingTexts]
  );

  const handleSelectTextFromCanvas = useCallback(
    (idx: number | null) => {
      handleSelectText(idx, { switchToEdit: idx !== null });
    },
    [handleSelectText]
  );

  const handleMoveTextDraft = useCallback(
    (xMm: number, yMm: number, commit: boolean) => {
      setLiveTextDraft((prev) => (prev ? { ...prev, xMm, yMm } : null));
      if (commit) {
        const cur = liveTextDraftRef.current;
        if (cur && cur.sourceIdx !== null) {
          upsertPendingText({
            op: "update",
            origLayer: cur.origLayer,
            layer: cur.layer,
            origText: cur.origText,
            origXMm: cur.origXMm,
            origYMm: cur.origYMm,
            text: cur.text,
            xMm,
            yMm,
            rotation: cur.rotation,
            justify: cur.justify.toLowerCase(),
            mirrored: cur.mirrored,
            textBlock: cur.textBlock.trim() || "1"
          });
        }
      }
    },
    [upsertPendingText]
  );

  const handleOpenPadEditor = useCallback((name: string) => {
    const trimmed = name.trim();
    if (!trimmed) return;
    setPadEditorMode("edit");
    setPadEditorName(trimmed);
    setPadHubPopoverOpen(false);
    setPadEditorOpen(true);
  }, []);

  const handleOpenCreatePad = useCallback((preset: PadCreatePreset = "smd") => {
    setPadEditorMode("create");
    setPadEditorPreset(preset);
    setPadEditorName("");
    setPadHubPopoverOpen(false);
    setPadEditorOpen(true);
  }, []);

  const handlePadSaved = useCallback(
    (res: SavePadResult) => {
      if (res.scan) {
        setItems(res.scan.items);
        setPadNames(res.scan.padNames);
        setSummary(res.scan.summary);
        setCacheDir(res.scan.cacheDir);
      }
      if (res.updatedItem && res.updatedDetail) {
        const compiled = compileFootprintDetail(res.updatedDetail);
        const cacheKey = `${res.updatedItem.id}:${res.updatedItem.draMtimeMs}:${res.updatedItem.psmMtimeMs}`;
        putDetailCache(cacheKey, compiled);
        if (res.updatedItem.id === activeId) {
          setActiveFp(compiled);
          setSelectedPin((prev) =>
            prev
              ? compiled.pins.find(
                  (p) => p.num === prev.num && Math.hypot(p.x - prev.x, p.y - prev.y) < 0.05
                ) || null
              : null
          );
        }
      }
    },
    [activeId]
  );

  // Datasheet overlay state
  const [overlay, setOverlay] = useState<OverlayState | null>(null);
  const [moveOverlayActive, setMoveOverlayActive] = useState(true);
  const [calibration, setCalibration] = useState<CalibrationState>({ stage: "idle", imgPts: [], fpPts: [] });
  const [calibDistInput, setCalibDistInput] = useState("");

  useEffect(() => {
    isWideRef.current = isWide;
  }, [isWide]);

  useEffect(() => {
    mainTabRef.current = mainTab;
  }, [mainTab]);

  useEffect(() => {
    const onResize = () => {
      if (resizingWindowRef.current) return;
      setIsWide(window.innerWidth >= WIDE_BREAKPOINT_PX);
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
    expandedByUserRef.current = nextWide;
    setWindowExpandedByTool(nextWide);
    resizingWindowRef.current = true;

    // Step 1: immediately swap visible area to the ultra-lightweight skeleton while suspending
    // layout/paint on the heavy workbench via content-visibility: hidden (preserving all state).
    setWindowTransition(nextWide ? "expanding" : "collapsing");

    // Step 2: wait two animation frames so the lightweight skeleton is committed to the compositor
    // before the native Win32 SetWindowPos glide begins.
    await new Promise<void>((resolve) =>
      window.requestAnimationFrame(() => window.requestAnimationFrame(() => resolve()))
    );
    if (windowTransitionSeqRef.current !== seq) return;

    // Step 3: smoothly glide window bounds while Chromium only paints ~15 flat skeleton divs.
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

    // Step 4: settle at the exact final width and fade the real workbench back in cleanly.
    resizingWindowRef.current = false;
    setIsWide(nextWide ? window.innerWidth >= WIDE_BREAKPOINT_PX : false);
    setWindowTransition(null);
    setJustRevealed(true);
    revealTimerRef.current = window.setTimeout(() => {
      revealTimerRef.current = null;
      setJustRevealed(false);
    }, 180);
  }, []);

  useEffect(() => {
    if (loadWideModePref(WIDE_PREF_TOOL_ID) && window.innerWidth < WIDE_BREAKPOINT_PX) {
      void runWindowWidthTransition(true, false);
    }
    return () => {
      windowTransitionSeqRef.current += 1;
      if (revealTimerRef.current !== null) {
        window.clearTimeout(revealTimerRef.current);
        revealTimerRef.current = null;
      }
      if (catalogScrollRafRef.current !== null) {
        window.cancelAnimationFrame(catalogScrollRafRef.current);
        catalogScrollRafRef.current = null;
      }
      if (overlayUrlRef.current) {
        URL.revokeObjectURL(overlayUrlRef.current);
      }
    };
  }, [runWindowWidthTransition]);

  useEffect(() => {
    configRef.current = config;
  }, [config]);

  useEffect(() => {
    engineModeRef.current = engineStatus?.mode ?? null;
  }, [engineStatus]);

  useEffect(() => {
    return boomflowApi.onFootprintHubEngine((raw) => {
      const ev = raw as FootprintEngineStatus;
      if (ev && typeof ev.mode === "string") {
        setEngineStatus(ev);
      }
    });
  }, []);

  // Pre-warm the background headless Allegro worker (or attach to an active GUI LAYOUT bridge)
  // as soon as the Footprint Manager opens, and shut it down cleanly when leaving this tool.
  useEffect(() => {
    let alive = true;
    if (pendingWorkerShutdownTimer !== null) {
      window.clearTimeout(pendingWorkerShutdownTimer);
      pendingWorkerShutdownTimer = null;
    }
    const cfg = configRef.current ?? config;
    void boomflowApi
      .footprintHubWarmupWorker(cfg)
      .then((status) => {
        if (alive && status && typeof status.mode === "string") {
          setEngineStatus(status);
        }
      })
      .catch(() => {});
    return () => {
      alive = false;
      pendingWorkerShutdownTimer = window.setTimeout(() => {
        pendingWorkerShutdownTimer = null;
        void boomflowApi.footprintHubShutdownWorker().catch(() => {});
      }, 350);
    };
    // Only re-trigger lifecycle when encryptedEnvMode switches between headless and visible modes.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [config.encryptedEnvMode]);

  useEffect(() => {
    return boomflowApi.onFootprintHubProgress((raw) => {
      const ev = raw as FootprintHubProgress;
      if (!ev || typeof ev.phase !== "string") return;
      if (ev.phase === "done") {
        setProgress(null);
      } else if (ev.phase === "chunk") {
        setProgress(ev);
        // Refresh cached thumbnails incrementally after each completed chunk.
        const cfg = configRef.current;
        if (cfg) {
          void boomflowApi
            .footprintHubScan(cfg)
            .then((res) => {
              setItems(res.items);
              setSummary(res.summary);
            })
            .catch(() => {});
        }
      } else {
        setProgress(ev);
      }
    });
  }, []);

  const handleToggleWide = useCallback(async () => {
    const effectiveWide =
      windowTransition === "expanding"
        ? true
        : windowTransition === "collapsing"
          ? false
          : isWide;
    await runWindowWidthTransition(!effectiveWide, true);
  }, [isWide, windowTransition, runWindowWidthTransition]);

  const runScan = useCallback(async (cfg: FootprintHubConfig) => {
    setScanning(true);
    try {
      const res = await boomflowApi.footprintHubScan(cfg);
      setItems(res.items);
      setPadNames(res.padNames);
      setSummary(res.summary);
      setCacheDir(res.cacheDir);
    } catch (err) {
      toast.error(err instanceof Error ? err.message : String(err));
    } finally {
      setScanning(false);
    }
  }, []);

  // Auto-detect directories on first load if config is empty
  useEffect(() => {
    let alive = true;
    void (async () => {
      try {
        const env = await boomflowApi.footprintHubDetectDirs();
        if (!alive) return;
        const ver = (env.cadenceVersion || "").trim();
        setCadenceLabel(
          env.allegroDetected
            ? ver
              ? /^spb/i.test(ver)
                ? ver.replace(/^spb[_\s-]*/i, "SPB ")
                : `SPB ${ver}`
              : "Allegro"
            : "未检测 Allegro"
        );
        const stored = loadStoredConfig();
        const hasDirs = stored && (stored.draDirs.length > 0 || stored.psmDirs.length > 0);
        const initial: FootprintHubConfig = hasDirs
          ? stored
          : {
              draDirs: env.draDirs,
              psmDirs: env.psmDirs,
              padDirs: env.padDirs,
              psmOutputDir: env.defaultPsmOutputDir,
              includeSubdirs: false,
              encryptedEnvMode: false
            };
        setConfig(initial);
        saveStoredConfig(initial);
        if (initial.draDirs.length > 0 || initial.psmDirs.length > 0) {
          await runScan(initial);
        }
      } catch (err) {
        if (alive) toast.error(err instanceof Error ? err.message : String(err));
      }
    })();
    return () => {
      alive = false;
    };
  }, [runScan]);

  const loadFootprintDetail = useCallback(
    async (id: string, target: "primary" | "compare", force = false) => {
      const meta = items.find((i) => i.id === id);
      const sourcePath = meta?.draPath || meta?.psmPath || undefined;
      const versionTag = meta ? `${meta.draMtimeMs || meta.psmMtimeMs}:${meta.draSize || meta.psmSize}` : "";
      const cacheKey = `${id}:${versionTag}`;

      if (!force) {
        const hit = MODULE_DETAIL_CACHE.get(cacheKey);
        if (hit && meta?.indexed && !meta.loadError) {
          if (target === "primary") {
            setDetailLoading(false);
            setActiveFp(hit);
            setDetailError(null);
            setSelectedPin(null);
          } else {
            setCompareFp(hit);
          }
          return;
        }
        if (meta?.indexed && meta.loadError) {
          if (target === "primary") {
            setDetailLoading(false);
            setActiveFp(null);
            setDetailError(meta.loadError);
          }
          return;
        }
      }

      const seq = target === "primary" ? ++loadSeqRef.current : 0;
      const expectCacheHit = !force && Boolean(meta?.indexed);
      let spinnerTimer: number | null = null;

      if (target === "primary") {
        setDetailError(null);
        const liveMode = engineModeRef.current;
        setDetailLoadingLabel(
          expectCacheHit
            ? "正在读取本地缓存..."
            : liveMode === "gui_bridge"
              ? "正在通过 Allegro GUI 读取封装..."
              : liveMode === "warm_worker"
                ? "正在通过常驻无头引擎解析..."
                : "正在通过 Allegro 解析封装..."
        );
        if (expectCacheHit) {
          // Avoid flashing a spinner on sub-10ms disk cache reads; if it takes >120ms,
          // clear the previous footprint so no stale part lingers behind the loading card.
          spinnerTimer = window.setTimeout(() => {
            if (loadSeqRef.current === seq) {
              setActiveFp(null);
              setSelectedPin(null);
              setHoveredPin(null);
              setDetailLoading(true);
            }
          }, 120);
        } else {
          // Unindexed / forced re-read: clear previous footprint immediately to avoid confusion.
          setActiveFp(null);
          setSelectedPin(null);
          setHoveredPin(null);
          setDetailLoading(true);
        }
      } else {
        setCompareLoading(true);
      }
      try {
        const res = await boomflowApi.footprintHubGetDetail({ config, id, sourcePath, force });
        if (target === "primary" && loadSeqRef.current !== seq) return;
        const compiled = compileFootprintDetail(res.detail as FootprintDetailData);
        const updatedMeta = res.item ?? meta;
        const finalTag = updatedMeta
          ? `${updatedMeta.draMtimeMs || updatedMeta.psmMtimeMs}:${updatedMeta.draSize || updatedMeta.psmSize}`
          : versionTag;
        putDetailCache(`${id}:${finalTag}`, compiled);
        if (res.item) {
          const itemUpdate = res.item;
          setItems((prev) => prev.map((it) => (it.id === itemUpdate.id ? itemUpdate : it)));
        }
        if (target === "primary") {
          setActiveFp(compiled);
          setSelectedPin(null);
          setSelectedTextIdx(null);
          setLiveTextDraft(null);
        } else {
          setCompareFp(compiled);
        }
      } catch (err) {
        if (target === "primary" && loadSeqRef.current !== seq) return;
        const msg = err instanceof Error ? err.message : String(err);
        if (target === "primary") {
          setActiveFp(null);
          setDetailError(msg);
        } else {
          setCompareFp(null);
        }
        toast.error(msg);
      } finally {
        if (spinnerTimer !== null) window.clearTimeout(spinnerTimer);
        if (target === "primary") {
          if (loadSeqRef.current === seq) setDetailLoading(false);
        } else {
          setCompareLoading(false);
        }
      }
    },
    [config, items]
  );

  loadDetailRef.current = loadFootprintDetail;

  const handleSelectItem = useCallback((id: string) => {
    setActiveId(id);
    if (mainTabRef.current === "audit") setMainTab("inspect");
    if (!isWideRef.current) setNarrowPane("canvas");
    void loadDetailRef.current(id, "primary", false);
  }, []);

  const handleToggleCheck = useCallback((id: string, checked: boolean) => {
    setCheckedIds((prev) => {
      const next = new Set(prev);
      if (checked) next.add(id);
      else next.delete(id);
      return next;
    });
  }, []);

  const handleMountOverlayFile = useCallback(
    (file: File) => {
      const url = URL.createObjectURL(file);
      const img = new Image();
      img.onload = () => {
        if (overlayUrlRef.current) URL.revokeObjectURL(overlayUrlRef.current);
        overlayUrlRef.current = url;
        const spanMm = activeFp ? Math.max(activeFp.w, activeFp.h, 4) : 10;
        const cx = activeFp ? (activeFp.bb[0] + activeFp.bb[2]) / 2 : 0;
        const cy = activeFp ? (activeFp.bb[1] + activeFp.bb[3]) / 2 : 0;
        setOverlay({
          image: img,
          fileName: file.name || "clipboard.png",
          centerX: cx,
          centerY: cy,
          mmPerPx: (spanMm * 1.15) / Math.max(img.width, img.height, 1),
          rotDeg: 0,
          flipH: false,
          flipV: false,
          opacity: 0.52,
          onTop: false
        });
        setCalibration({ stage: "idle", imgPts: [], fpPts: [] });
        setMainTab("overlay");
        if (!isWide) setNarrowPane("canvas");
        toast.success("已载入规格书参考图，拖拽即可对齐或点击“两点校准”");
      };
      img.onerror = () => {
        URL.revokeObjectURL(url);
        toast.error("图片解码失败");
      };
      img.src = url;
    },
    [activeFp, isWide]
  );

  // Paste screenshot straight into Overlay mode via Ctrl+V
  useEffect(() => {
    const onPaste = (e: ClipboardEvent) => {
      const tag = (e.target as HTMLElement | null)?.tagName;
      if (tag === "INPUT" || tag === "TEXTAREA") return;
      const file = Array.from(e.clipboardData?.items || [])
        .find((it) => it.type.startsWith("image/"))
        ?.getAsFile();
      if (file) {
        e.preventDefault();
        handleMountOverlayFile(file);
      }
    };
    window.addEventListener("paste", onPaste);
    return () => window.removeEventListener("paste", onPaste);
  }, [handleMountOverlayFile]);

  // Keyboard shortcuts
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const tag = (e.target as HTMLElement | null)?.tagName;
      if (tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT") return;
      const k = e.key.toLowerCase();
      if (k === "f") canvasRef.current?.fitView();
      else if (k === "v") setFlipX((v) => !v);
      else if (k === "m") setMeasureMode((v) => !v);
      else if (k === "u") setUnit((u) => (u === "mm" ? "mil" : "mm"));
      else if (k === "escape") {
        if (canvasRef.current?.cancelActiveMeasure()) return;
        setMeasureMode(false);
        setCalibration({ stage: "idle", imgPts: [], fpPts: [] });
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, []);

  const handleCompletePinCalibration = useCallback(
    (imgPts: [Point2, Point2], fpPts: [Point2, Point2]) => {
      setOverlay((prev) => {
        if (!prev) return null;
        const m1: Point2 = [prev.flipH ? -imgPts[0][0] : imgPts[0][0], prev.flipV ? -imgPts[0][1] : imgPts[0][1]];
        const m2: Point2 = [prev.flipH ? -imgPts[1][0] : imgPts[1][0], prev.flipV ? -imgPts[1][1] : imgPts[1][1]];
        const ivx = m2[0] - m1[0];
        const ivy = m2[1] - m1[1];
        const wvx = fpPts[1][0] - fpPts[0][0];
        const wvy = fpPts[1][1] - fpPts[0][1];
        const ilen = Math.hypot(ivx, ivy);
        const wlen = Math.hypot(wvx, wvy);
        if (ilen < 2 || wlen < 0.01) {
          toast.error("两个参考点距离过近，请重新选择");
          return prev;
        }
        const mmPerPx = wlen / ilen;
        const rotRad = Math.atan2(wvy, wvx) - Math.atan2(ivy, ivx);
        const c = Math.cos(rotRad);
        const s = Math.sin(rotRad);
        const centerX = fpPts[0][0] - mmPerPx * (m1[0] * c - m1[1] * s);
        const centerY = fpPts[0][1] - mmPerPx * (m1[0] * s + m1[1] * c);
        const rotDeg = ((rotRad * 180) / Math.PI + 540) % 360 - 180;
        toast.success(`两点校准完成（比例 ${(1 / mmPerPx).toFixed(1)} px/mm，旋转 ${rotDeg.toFixed(2)}°）`);
        return { ...prev, mmPerPx, rotDeg, centerX, centerY };
      });
      setCalibration({ stage: "idle", imgPts: [], fpPts: [] });
    },
    []
  );

  const handleApplyDistanceCalibration = () => {
    if (!overlay || calibration.imgPts.length !== 2) return;
    const raw = Number(calibDistInput);
    if (!Number.isFinite(raw) || raw <= 0) {
      toast.error("请输入大于 0 的实际距离");
      return;
    }
    const distMm = unit === "mil" ? raw * 0.0254 : raw;
    const [p1, p2] = calibration.imgPts;
    const ilen = Math.hypot(p2[0] - p1[0], p2[1] - p1[1]);
    if (ilen < 2) {
      toast.error("截图两点过近");
      return;
    }
    const mmPerPx = distMm / ilen;
    setOverlay((prev) => (prev ? { ...prev, mmPerPx } : null));
    setCalibration({ stage: "idle", imgPts: [], fpPts: [] });
    toast.success(`比例尺已校准：${(1 / mmPerPx).toFixed(1)} px/mm`);
  };

  const handleIndexBatch = useCallback(
    async (ids: string[], force = false) => {
      setBusy(true);
      try {
        const res = await boomflowApi.footprintHubIndexBatch({ config, ids, force, batchSize: 80 });
        setItems(res.scan.items);
        setPadNames(res.scan.padNames);
        setSummary(res.scan.summary);
        setCacheDir(res.scan.cacheDir);
        if (force) MODULE_DETAIL_CACHE.clear();
        if (res.warning) {
          toast.warning(`索引中断：${res.warning}`);
        } else if (res.cancelled) {
          toast.info(`已取消，保留已索引的 ${res.succeeded} 个封装`);
        } else {
          toast.success(
            `索引完成：成功 ${res.succeeded}${res.failed > 0 ? `，失败 ${res.failed}` : ""}（${(res.elapsedMs / 1000).toFixed(1)}s）`
          );
        }
      } catch (err) {
        toast.error(err instanceof Error ? err.message : String(err));
      } finally {
        setBusy(false);
        setProgress(null);
      }
    },
    [config]
  );

  const handleCompilePaths = useCallback(
    async (draPaths: string[]) => {
      if (draPaths.length === 0) return;
      setBusy(true);
      try {
        const res = await boomflowApi.footprintHubCompilePsm({
          config,
          draPaths,
          outputDir: config.psmOutputDir
        });
        setItems(res.scan.items);
        setSummary(res.scan.summary);
        if (res.failed === 0) {
          toast.success(`已编译 ${res.succeeded} 个 .psm（${(res.elapsedMs / 1000).toFixed(1)}s）`);
        } else {
          toast.warning(`编译完成：成功 ${res.succeeded}，失败 ${res.failed}`);
        }
      } catch (err) {
        toast.error(err instanceof Error ? err.message : String(err));
      } finally {
        setBusy(false);
        setProgress(null);
      }
    },
    [config]
  );

  const handleApplyDraEdits = useCallback(
    async (arg: {
      pinEdits: PinEditOp[];
      textEdits: TextEditOp[];
      placeBoundEdit?: PlaceBoundEditOp | null;
      createBackup: boolean;
      compilePsm: boolean;
    }): Promise<boolean> => {
      const current = items.find((i) => i.id === activeId);
      if (!current?.draPath) return false;
      setBusy(true);
      try {
        const res = await boomflowApi.footprintHubEditDra({
          config,
          id: current.id,
          draPath: current.draPath,
          createBackup: arg.createBackup,
          compilePsm: arg.compilePsm,
          psmOutputDir: config.psmOutputDir,
          pinEdits: arg.pinEdits,
          textEdits: arg.textEdits,
          placeBoundEdit: arg.placeBoundEdit ?? null
        });
        setItems((prev) => prev.map((it) => (it.id === res.item.id ? res.item : it)));
        if (res.summary) {
          setSummary(res.summary);
        }
        if (res.detail) {
          const compiled = compileFootprintDetail(res.detail as FootprintDetailData);
          const tag = `${res.item.draMtimeMs || res.item.psmMtimeMs}:${res.item.draSize || res.item.psmSize}`;
          putDetailCache(`${current.id}:${tag}`, compiled);
          setActiveFp(compiled);
          setSelectedPin(null);
          setSelectedTextIdx(null);
          setLiveTextDraft(null);
        } else {
          MODULE_DETAIL_CACHE.clear();
        }
        toast.success(
          `已保存 ${current.name}.dra（${(res.elapsedMs / 1000).toFixed(2)}s）${res.appliedNotes.length ? ` · ${res.appliedNotes.join("，")}` : ""}`
        );
        return true;
      } catch (err) {
        toast.error(err instanceof Error ? err.message : String(err));
        return false;
      } finally {
        setBusy(false);
      }
    },
    [activeId, config, items]
  );

  const handleBatchNormalize = useCallback(
    async (arg: {
      draPaths: string[];
      ops: NormalizeOps;
      createBackup: boolean;
      compilePsm: boolean;
    }): Promise<BatchFileReceipt[]> => {
      setBusy(true);
      try {
        const res = await boomflowApi.footprintHubBatchNormalize({
          config,
          draPaths: arg.draPaths,
          ops: arg.ops,
          createBackup: arg.createBackup,
          compilePsm: arg.compilePsm,
          psmOutputDir: config.psmOutputDir
        });
        MODULE_DETAIL_CACHE.clear();
        setItems(res.scan.items);
        setSummary(res.scan.summary);
        if (activeId) {
          void loadFootprintDetail(activeId, "primary", false);
        }
        if (res.failed === 0) {
          toast.success(`批量规范完成：${res.succeeded}/${res.total} 成功（${(res.elapsedMs / 1000).toFixed(1)}s）`);
        } else {
          toast.warning(`批量规范完成：成功 ${res.succeeded}，失败 ${res.failed}`);
        }
        return res.results;
      } catch (err) {
        toast.error(err instanceof Error ? err.message : String(err));
        return [];
      } finally {
        setBusy(false);
      }
    },
    [activeId, config, loadFootprintDetail]
  );

  const handleOpenInAllegro = useCallback((path: string) => {
    void boomflowApi.footprintHubOpenInAllegro({ path }).catch((err) => {
      toast.error(err instanceof Error ? err.message : String(err));
    });
  }, []);

  const handleRevealPath = useCallback((path: string) => {
    void boomflowApi.footprintHubRevealInExplorer({ path }).catch((err) => {
      toast.error(err instanceof Error ? err.message : String(err));
    });
  }, []);

  const handleRefreshInBoard = useCallback((symbolName: string) => {
    void boomflowApi
      .footprintHubRefreshInBoard({ symbolName })
      .then((res) => {
        const text = String(res.result ?? "");
        if (text.includes("OK:")) {
          toast.success(`已在当前 Allegro .brd 中刷新封装 ${symbolName}`);
        } else {
          toast.info(`已发送刷新指令（当前板子可能未使用 ${symbolName}）`);
        }
      })
      .catch((err) => {
        const raw = err instanceof Error ? err.message : String(err);
        const low = raw.toLowerCase();
        if (low.includes("not running") || low.includes("allegro_not_running")) {
          toast.error("未检测到打开的 Allegro PCB Editor：请先打开目标 .brd（待底部显示 Allegro 已连接）后再点刷新");
        } else if (low.includes("bridge is offline") || low.includes("bridge_offline")) {
          toast.error("检测到 Allegro 正在运行，但当前窗口未连上 BoomFlow 桥接（请确认已安装/加载桥接或重启 Allegro）");
        } else {
          toast.error(`刷新当前 .brd 失败：${raw}`);
        }
      });
  }, []);

  const handleIndexAllUnindexed = useCallback(() => {
    void handleIndexBatch([], false);
  }, [handleIndexBatch]);

  const handleCompilePathsCb = useCallback(
    (paths: string[]) => {
      void handleCompilePaths(paths);
    },
    [handleCompilePaths]
  );

  const filteredItems = useMemo(() => {
    const q = query.trim().toLowerCase();
    const pMin = minPins.trim() !== "" ? Number(minPins) : null;
    const pMax = maxPins.trim() !== "" ? Number(maxPins) : null;
    const wMax = maxWidth.trim() !== "" ? Number(maxWidth) : null;
    const hMax = maxHeight.trim() !== "" ? Number(maxHeight) : null;
    const pitch = targetPitch.trim() !== "" ? Number(targetPitch) : null;
    const uf = unit === "mil" ? 0.0254 : 1;

    const out = items.filter((it) => {
      if (q) {
        const hitName = it.nameKey.includes(q);
        const hitPad = it.padstacks.some((ps) => ps.toLowerCase().includes(q));
        if (!hitName && !hitPad) return false;
      }
      if (mountFilter !== "ALL" && it.mountType !== mountFilter) return false;
      if (sourceFilter === "outdated" && !it.psmOutdated) return false;
      if (sourceFilter !== "ALL" && sourceFilter !== "outdated" && it.sourceKind !== sourceFilter) return false;
      if (onlyIssues && it.issues.length === 0) return false;
      if (pMin !== null && Number.isFinite(pMin) && (!it.indexed || it.pinCount < pMin)) return false;
      if (pMax !== null && Number.isFinite(pMax) && (!it.indexed || it.pinCount > pMax)) return false;
      if (wMax !== null && Number.isFinite(wMax) && (!it.indexed || it.widthMm > wMax * uf)) return false;
      if (hMax !== null && Number.isFinite(hMax) && (!it.indexed || it.heightMm > hMax * uf)) return false;
      if (
        pitch !== null &&
        Number.isFinite(pitch) &&
        (!it.indexed || it.estimatedPitchMm == null || Math.abs(it.estimatedPitchMm - pitch * uf) > 0.05)
      ) {
        return false;
      }
      return true;
    });

    out.sort((a, b) => {
      if (sortKey === "pins") return b.pinCount - a.pinCount || a.nameKey.localeCompare(b.nameKey);
      if (sortKey === "width") return b.widthMm - a.widthMm || a.nameKey.localeCompare(b.nameKey);
      if (sortKey === "issues") return b.issues.length - a.issues.length || a.nameKey.localeCompare(b.nameKey);
      if (sortKey === "mtime") {
        return Math.max(b.draMtimeMs, b.psmMtimeMs) - Math.max(a.draMtimeMs, a.psmMtimeMs);
      }
      return a.nameKey.localeCompare(b.nameKey);
    });
    return out;
  }, [items, query, mountFilter, sourceFilter, minPins, maxPins, maxWidth, maxHeight, targetPitch, onlyIssues, sortKey, unit]);

  const activeItem = useMemo(() => items.find((i) => i.id === activeId) || null, [items, activeId]);
  const checkedDraItems = useMemo(
    () => items.filter((i) => checkedIds.has(i.id) && i.draPath),
    [items, checkedIds]
  );

  const diffResult = useMemo(() => {
    if (mainTab !== "diff" || !activeFp || !compareFp) return null;
    return computeFootprintDiff(activeFp, compareFp, diffAlign, diffTolMm);
  }, [mainTab, activeFp, compareFp, diffAlign, diffTolMm]);

  const similarSuggestions = useMemo(() => {
    if (!activeItem) return [];
    return items
      .map((it) => ({ it, score: similarityScore(activeItem, it) }))
      .filter((x) => x.score > 2.5)
      .sort((a, b) => b.score - a.score)
      .slice(0, 6)
      .map((x) => x.it);
  }, [activeItem, items]);

  const compareOptions = useMemo<SearchComboboxOption[]>(
    () =>
      items
        .filter((i) => i.id !== activeId)
        .map((i) => ({
          value: i.id,
          label: i.name,
          searchKey: i.nameKey,
          meta: i.indexed && !i.loadError ? `${i.pinCount}P` : undefined
        })),
    [items, activeId]
  );

  const filteredPadHubNames = useMemo(() => {
    const q = padHubSearch.trim().toLowerCase();
    if (!q) return padNames;
    return padNames.filter((name) => name.toLowerCase().includes(q));
  }, [padNames, padHubSearch]);

  const catalogQuickOptions = useMemo<SearchComboboxOption[]>(() => {
    const out: SearchComboboxOption[] = [];
    for (const it of items) {
      out.push({
        value: `fp:${it.id}`,
        label: it.name,
        searchKey: it.nameKey,
        meta: it.indexed && !it.loadError ? `${it.pinCount}P` : "封装"
      });
    }
    for (const name of padNames) {
      out.push({
        value: `pad:${name}`,
        label: name,
        searchKey: name.toLowerCase(),
        meta: "焊盘"
      });
    }
    return out;
  }, [items, padNames]);

  const hasExtraFilter =
    mountFilter !== "ALL" ||
    sourceFilter !== "ALL" ||
    minPins !== "" ||
    maxPins !== "" ||
    maxWidth !== "" ||
    maxHeight !== "" ||
    targetPitch !== "" ||
    onlyIssues;

  const unindexedCount = Math.max(0, summary.total - summary.indexed);
  const inspectedPin = hoveredPin || selectedPin;

  const catalogCols =
    viewMode === "list"
      ? 1
      : isWide
        ? 2
        : Math.max(2, Math.min(5, Math.floor((catalogViewportWidth - 8) / 172)));

  // Restore previous scroll offset synchronously whenever the virtual catalog remounts or column count changes
  // (e.g., returning from narrow Canvas pane, Audit tab, or dragging the window wider) so scrollTop and paddingTop never desync.
  // Skip completely while `windowTransition` is active so we never break `content-visibility: hidden` with a forced reflow.
  useLayoutEffect(() => {
    if (windowTransition !== null) return;
    const vp = catalogViewportRef.current;
    if (!vp) return;
    const saved = catalogScrollTopRef.current;
    const maxScroll = Math.max(0, vp.scrollHeight - vp.clientHeight);
    const target = Math.min(saved, maxScroll);
    if (vp.scrollTop !== target) {
      vp.scrollTop = target;
    }
    setCatalogScrollTop((prev) => (prev === target ? prev : target));
  }, [isWide, narrowPane, mainTab, windowTransition, catalogCols]);

  // Keep virtual catalog viewport dimensions in sync with the scroll container.
  useEffect(() => {
    if (windowTransition !== null) return;
    const vp = catalogViewportRef.current;
    if (!vp || typeof ResizeObserver === "undefined") return;
    let rafId: number | null = null;
    const applySize = (w: number, h: number) => {
      if (resizingWindowRef.current) return;
      if (h > 40) setCatalogViewportHeight((prev) => (Math.abs(prev - h) > 2 ? h : prev));
      if (w > 80) setCatalogViewportWidth((prev) => (Math.abs(prev - w) > 2 ? w : prev));
    };
    applySize(vp.clientWidth, vp.clientHeight);
    const obs = new ResizeObserver((entries) => {
      if (resizingWindowRef.current) return;
      const cr = entries[0]?.contentRect;
      const w = cr ? cr.width : vp.clientWidth;
      const h = cr ? cr.height : vp.clientHeight;
      if (rafId !== null) window.cancelAnimationFrame(rafId);
      rafId = window.requestAnimationFrame(() => {
        rafId = null;
        applySize(w, h);
      });
    });
    obs.observe(vp);
    return () => {
      obs.disconnect();
      if (rafId !== null) window.cancelAnimationFrame(rafId);
    };
  }, [isWide, narrowPane, mainTab, windowTransition]);

  useEffect(() => {
    const vp = catalogViewportRef.current;
    if (vp) vp.scrollTop = 0;
    catalogScrollTopRef.current = 0;
    setCatalogScrollTop(0);
  }, [viewMode, query, mountFilter, sourceFilter, minPins, maxPins, maxWidth, maxHeight, targetPitch, onlyIssues, sortKey]);

  const handleCatalogScroll = useCallback((e: React.UIEvent<HTMLDivElement>) => {
    const top = e.currentTarget.scrollTop;
    catalogScrollTopRef.current = top;
    if (catalogScrollRafRef.current !== null) return;
    catalogScrollRafRef.current = window.requestAnimationFrame(() => {
      catalogScrollRafRef.current = null;
      const latest = catalogViewportRef.current?.scrollTop ?? top;
      catalogScrollTopRef.current = latest;
      setCatalogScrollTop(latest);
    });
  }, []);

  const catalogRowStride = viewMode === "grid" ? GRID_ROW_HEIGHT : LIST_ROW_HEIGHT;
  const catalogTotalRows = Math.ceil(filteredItems.length / catalogCols);
  const catalogStartRow = Math.max(
    0,
    Math.floor(catalogScrollTop / catalogRowStride) - CATALOG_OVERSCAN_ROWS
  );
  const catalogEndRow = Math.min(
    catalogTotalRows,
    Math.ceil((catalogScrollTop + catalogViewportHeight) / catalogRowStride) + CATALOG_OVERSCAN_ROWS
  );
  const virtualCatalogItems = filteredItems.slice(
    catalogStartRow * catalogCols,
    catalogEndRow * catalogCols
  );
  const catalogPadTop = catalogStartRow * catalogRowStride;
  const catalogPadBottom = Math.max(0, catalogTotalRows - catalogEndRow) * catalogRowStride;

  // Reusable Catalog Sidebar Content
  const catalogSection = (
    <div className="flex min-h-0 flex-1 flex-col bg-card">
      <div className="space-y-1.5 border-b border-border p-2">
        <div className="flex items-center gap-1">
          <SearchCombobox
            mode="free"
            value={query}
            onChange={setQuery}
            onSelectOption={(opt) => {
              if (opt.value.startsWith("fp:")) {
                handleSelectItem(opt.value.slice(3));
              } else if (opt.value.startsWith("pad:")) {
                setQuery(opt.label);
              }
            }}
            options={catalogQuickOptions}
            openOnFocus={false}
            openOnType={false}
            placeholder="搜封装名 / 焊盘名..."
            emptyText="无匹配的封装或焊盘"
            chevronTitle="按封装快跳或按焊盘名筛选 (↓)"
            clearTitle="清空搜索"
            className="min-w-0 flex-1"
            inputClassName="text-xs"
          />
          <Popover>
            <PopoverTrigger asChild>
              <Button
                type="button"
                size="icon"
                variant={hasExtraFilter ? "secondary" : "outline"}
                className="shrink-0"
                title="按尺寸 / 引脚 / 间距筛选"
              >
                <IconPlaceholder lucide="SlidersHorizontal" hugeicons="FilterHorizontalIcon" remixicon="RiEqualizerLine" className="size-3.5" />
              </Button>
            </PopoverTrigger>
            <PopoverContent align="end" className="w-64 gap-2.5 p-3 text-xs">
              <div className="flex items-center justify-between">
                <span className="font-medium">条件筛选</span>
                <button
                  type="button"
                  className="text-[11px] text-primary hover:underline"
                  onClick={() => {
                    setMountFilter("ALL");
                    setSourceFilter("ALL");
                    setMinPins("");
                    setMaxPins("");
                    setMaxWidth("");
                    setMaxHeight("");
                    setTargetPitch("");
                    setOnlyIssues(false);
                  }}
                >
                  重置
                </button>
              </div>
              <div className="grid grid-cols-2 gap-2">
                <div className="min-w-0 space-y-1">
                  <Label className="text-[11px] text-muted-foreground">安装类型</Label>
                  <Select value={mountFilter} onValueChange={(v) => setMountFilter(v as typeof mountFilter)}>
                    <SelectTrigger className="w-full text-xs"><SelectValue /></SelectTrigger>
                    <SelectContent>
                      <SelectItem value="ALL">全部</SelectItem>
                      <SelectItem value="SMD">SMD 贴片</SelectItem>
                      <SelectItem value="PTH">PTH 通孔</SelectItem>
                      <SelectItem value="MIX">MIX 混合</SelectItem>
                    </SelectContent>
                  </Select>
                </div>
                <div className="min-w-0 space-y-1">
                  <Label className="text-[11px] text-muted-foreground">文件状态</Label>
                  <Select value={sourceFilter} onValueChange={(v) => setSourceFilter(v as typeof sourceFilter)}>
                    <SelectTrigger className="w-full text-xs"><SelectValue /></SelectTrigger>
                    <SelectContent>
                      <SelectItem value="ALL">全部</SelectItem>
                      <SelectItem value="both">DRA + PSM</SelectItem>
                      <SelectItem value="dra_only">仅 DRA</SelectItem>
                      <SelectItem value="psm_only">仅 PSM</SelectItem>
                      <SelectItem value="outdated">.psm 过期</SelectItem>
                    </SelectContent>
                  </Select>
                </div>
                <div className="min-w-0 space-y-1">
                  <Label className="text-[11px] text-muted-foreground">最少引脚</Label>
                  <Input value={minPins} onChange={(e) => setMinPins(e.target.value)} placeholder="如 16" className="font-mono text-xs" />
                </div>
                <div className="min-w-0 space-y-1">
                  <Label className="text-[11px] text-muted-foreground">最多引脚</Label>
                  <Input value={maxPins} onChange={(e) => setMaxPins(e.target.value)} placeholder="如 144" className="font-mono text-xs" />
                </div>
                <div className="min-w-0 space-y-1">
                  <Label className="text-[11px] text-muted-foreground">最大宽 ({unit})</Label>
                  <Input value={maxWidth} onChange={(e) => setMaxWidth(e.target.value)} placeholder="不限" className="font-mono text-xs" />
                </div>
                <div className="min-w-0 space-y-1">
                  <Label className="text-[11px] text-muted-foreground">最大高 ({unit})</Label>
                  <Input value={maxHeight} onChange={(e) => setMaxHeight(e.target.value)} placeholder="不限" className="font-mono text-xs" />
                </div>
              </div>
              <div className="space-y-1">
                <Label className="text-[11px] text-muted-foreground">典型间距 Pitch ({unit}, ±0.05mm)</Label>
                <Input value={targetPitch} onChange={(e) => setTargetPitch(e.target.value)} placeholder={unit === "mil" ? "如 50" : "如 0.5 / 1.27"} className="font-mono text-xs" />
              </div>
              <label className="flex cursor-pointer items-center justify-between pt-0.5">
                <span>仅显示存在告警项</span>
                <Switch checked={onlyIssues} onCheckedChange={setOnlyIssues} />
              </label>
            </PopoverContent>
          </Popover>
          <Button
            type="button"
            size="icon"
            variant="outline"
            className="shrink-0"
            title={viewMode === "grid" ? "切换紧凑列表" : "切换缩略图网格"}
            onClick={() => setViewMode((v) => (v === "grid" ? "list" : "grid"))}
          >
            <IconPlaceholder
              lucide={viewMode === "grid" ? "List" : "LayoutGrid"}
              hugeicons={viewMode === "grid" ? "Menu01Icon" : "GridViewIcon"}
              remixicon={viewMode === "grid" ? "RiListUnordered" : "RiLayoutGridLine"}
              className="size-3.5"
            />
          </Button>
        </div>
        <div className="flex items-center justify-between gap-1 text-[11px] text-muted-foreground">
          <span className="font-mono tabular-nums">
            {filteredItems.length}/{summary.total} · 索引 {summary.indexed}
          </span>
          <div className="flex items-center gap-1">
            <Select value={sortKey} onValueChange={(v) => setSortKey(v as SortKey)}>
              <SelectTrigger size="sm" className="w-auto gap-1 border-none bg-transparent px-1 text-[11px] shadow-none">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value="name">按名称</SelectItem>
                <SelectItem value="pins">引脚数 ↓</SelectItem>
                <SelectItem value="width">宽度 ↓</SelectItem>
                <SelectItem value="issues">告警数 ↓</SelectItem>
                <SelectItem value="mtime">最近修改</SelectItem>
              </SelectContent>
            </Select>
          </div>
        </div>
        {checkedDraItems.length > 0 && (
          <div className="flex items-center justify-between rounded bg-primary/10 px-2 py-1 text-[11px]">
            <span>已勾 {checkedDraItems.length} 个 .dra</span>
            <div className="flex items-center gap-2">
              <button
                type="button"
                className="text-primary hover:underline"
                onClick={() => {
                  setRightTab("edit");
                  if (mainTab === "audit") setMainTab("inspect");
                  if (!isWide) setNarrowPane("inspector");
                }}
              >
                去批量
              </button>
              <button type="button" className="text-muted-foreground hover:text-foreground" onClick={() => setCheckedIds(new Set())}>
                清空
              </button>
            </div>
          </div>
        )}
      </div>

      <ScrollArea
        className="min-h-0 flex-1 [&_[data-slot=scroll-area-viewport]>div]:!block [&_[data-slot=scroll-area-viewport]>div]:!w-full [&_[data-slot=scroll-area-viewport]>div]:!min-w-0"
        viewportRef={catalogViewportRef}
        onViewportScroll={handleCatalogScroll}
      >
        {filteredItems.length === 0 ? (
          <div className="flex flex-col items-center justify-center gap-2 px-4 py-10 text-center text-xs text-muted-foreground">
            <span>{scanning ? "正在扫描目录..." : summary.total === 0 ? "尚未扫描到 .dra / .psm" : "无匹配筛选条件的封装"}</span>
            {!scanning && summary.total === 0 && (
              <Button type="button" size="sm" variant="outline" className="text-xs" onClick={() => setDirsOpen(true)}>
                配置封装库目录
              </Button>
            )}
          </div>
        ) : (
          <div className="p-2">
            <div
              style={{
                paddingTop: catalogPadTop,
                paddingBottom: catalogPadBottom,
                gridTemplateColumns: viewMode === "grid" ? `repeat(${catalogCols}, minmax(0, 1fr))` : undefined
              }}
              className={cn(viewMode === "grid" ? "grid gap-1.5" : "space-y-0.5")}
            >
              {virtualCatalogItems.map((item) => (
                <ThumbnailCard
                  key={item.id}
                  item={item}
                  selected={item.id === activeId}
                  checked={checkedIds.has(item.id)}
                  unit={unit}
                  isDark={isDark}
                  compact={viewMode === "list"}
                  onSelect={handleSelectItem}
                  onToggleCheck={handleToggleCheck}
                />
              ))}
            </div>
          </div>
        )}
      </ScrollArea>

      <div className="flex items-center justify-between gap-1 border-t border-border px-2 py-1.5 text-[11px]">
        <button
          type="button"
          className="text-muted-foreground hover:text-foreground"
          onClick={() => {
            const next = new Set(checkedIds);
            for (const it of filteredItems.slice(0, 100)) {
              if (it.draPath) next.add(it.id);
            }
            setCheckedIds(next);
          }}
        >
          勾选筛选(.dra)
        </button>
        <div className="flex items-center gap-2">
          {engineStatus && engineStatus.mode !== "stopped" && (
            <span
              className="inline-flex items-center gap-1 text-[10px] text-muted-foreground"
              title={engineStatus.detail || undefined}
            >
              <span
                className={cn(
                  "h-1.5 w-1.5 rounded-full",
                  engineStatus.mode === "gui_bridge"
                    ? "bg-emerald-500"
                    : engineStatus.mode === "warm_worker"
                      ? "bg-sky-500"
                      : engineStatus.mode === "warming"
                        ? "animate-pulse bg-amber-500"
                        : "bg-muted-foreground/50"
                )}
              />
              {engineStatus.mode === "gui_bridge"
                ? "GUI 桥接"
                : engineStatus.mode === "warm_worker"
                  ? "后台就绪"
                  : engineStatus.mode === "warming"
                    ? "引擎预热中"
                    : "按需启动"}
            </span>
          )}
          <span className="font-mono text-muted-foreground">{cadenceLabel}</span>
        </div>
      </div>
    </div>
  );

  // Reusable Right Inspector Sidebar Content
  const inspectorSection = (
    <ScrollArea className="min-h-0 flex-1 bg-card [&_[data-slot=scroll-area-viewport]>div]:!block [&_[data-slot=scroll-area-viewport]>div]:!w-full [&_[data-slot=scroll-area-viewport]>div]:!min-w-0">
      <div className="space-y-3 p-3 text-xs">
        {mainTab === "overlay" ? (
          <div className="space-y-3">
            <div className="flex items-center justify-between">
              <span className="font-medium">Datasheet 叠图核对</span>
              <input
                ref={overlayFileInputRef}
                type="file"
                accept="image/*"
                className="hidden"
                onChange={(e) => {
                  const f = e.target.files?.[0];
                  if (f) handleMountOverlayFile(f);
                  e.target.value = "";
                }}
              />
              <Button type="button" size="xs" variant="outline" className="px-2 text-[11px]" onClick={() => overlayFileInputRef.current?.click()}>
                选图
              </Button>
            </div>
            {!overlay ? (
              <div className={cn("space-y-2 border border-dashed border-border p-3 text-center text-muted-foreground", SHADCN_ITEM_RADIUS)}>
                <p>直接按 <kbd className="rounded border border-border px-1 font-mono text-[10px]">Ctrl+V</kbd> 粘贴规格书推荐焊盘截图，或拖图到画布中。</p>
                <Button type="button" size="sm" variant="secondary" className="text-xs" onClick={() => overlayFileInputRef.current?.click()}>
                  选择本地截图
                </Button>
              </div>
            ) : (
              <>
                <div className="flex items-center justify-between gap-2 text-[11px]">
                  <span className="truncate font-mono text-muted-foreground" title={overlay.fileName}>
                    {overlay.fileName} ({overlay.image.width}×{overlay.image.height})
                  </span>
                  <button
                    type="button"
                    className="shrink-0 text-destructive hover:underline"
                    onClick={() => {
                      setOverlay(null);
                      setCalibration({ stage: "idle", imgPts: [], fpPts: [] });
                    }}
                  >
                    移除
                  </button>
                </div>

                <div className="space-y-1.5">
                  <Button
                    type="button"
                    size="sm"
                    variant={calibration.stage !== "idle" ? "outline" : "secondary"}
                    className="w-full text-xs"
                    onClick={() =>
                      setCalibration(
                        calibration.stage === "idle"
                          ? { stage: "img1", imgPts: [], fpPts: [] }
                          : { stage: "idle", imgPts: [], fpPts: [] }
                      )
                    }
                  >
                    <IconPlaceholder lucide="Crosshair" hugeicons="Target01Icon" remixicon="RiCrosshair2Line" className="mr-1.5 size-3.5" />
                    {calibration.stage === "idle" ? "开始两点校准对齐" : "取消校准"}
                  </Button>
                  {calibration.imgPts.length === 2 && (
                    <div className={cn("space-y-1.5 border border-primary/40 bg-primary/5 p-2", SHADCN_ITEM_RADIUS)}>
                      <div className="text-[11px] text-muted-foreground">
                        继续点击封装上对应的 2 个焊盘，或直接输入两点实际距离标定比例尺：
                      </div>
                      <div className="flex gap-1">
                        <Input
                          value={calibDistInput}
                          onChange={(e) => setCalibDistInput(e.target.value)}
                          placeholder={`距离 (${unit})`}
                          className="font-mono text-xs"
                        />
                        <Button type="button" className="shrink-0 text-xs" onClick={handleApplyDistanceCalibration}>
                          定标
                        </Button>
                      </div>
                    </div>
                  )}
                </div>

                <Separator />

                <label className="flex cursor-pointer items-center justify-between">
                  <span>左键直接拖拽底图 (或 Shift+拖)</span>
                  <Switch checked={moveOverlayActive} onCheckedChange={setMoveOverlayActive} />
                </label>
                <label className="flex cursor-pointer items-center justify-between">
                  <span>截图叠在封装上方</span>
                  <Switch
                    checked={overlay.onTop}
                    onCheckedChange={(v) => setOverlay((p) => (p ? { ...p, onTop: v } : null))}
                  />
                </label>

                <div className="space-y-1">
                  <div className="flex justify-between text-[11px]">
                    <span className="text-muted-foreground">不透明度</span>
                    <span className="font-mono">{Math.round(overlay.opacity * 100)}%</span>
                  </div>
                  <Slider
                    min={10}
                    max={95}
                    step={1}
                    value={[Math.round(overlay.opacity * 100)]}
                    onValueChange={([val]) => setOverlay((p) => (p ? { ...p, opacity: val / 100 } : null))}
                  />
                </div>

                <div className="space-y-1.5">
                  <div className="flex items-center justify-between text-[11px]">
                    <span className="text-muted-foreground">旋转角度</span>
                    <span className="font-mono">{overlay.rotDeg.toFixed(2)}°</span>
                  </div>
                  <div className="grid grid-cols-4 gap-1">
                    <Button type="button" size="xs" variant="outline" className="px-1 font-mono text-[11px]" onClick={() => setOverlay((p) => (p ? { ...p, rotDeg: p.rotDeg - 90 } : null))}>-90°</Button>
                    <Button type="button" size="xs" variant="outline" className="px-1 font-mono text-[11px]" onClick={() => setOverlay((p) => (p ? { ...p, rotDeg: p.rotDeg + 90 } : null))}>+90°</Button>
                    <Button type="button" size="xs" variant="outline" className="px-1 text-[11px]" onClick={() => setOverlay((p) => (p ? { ...p, rotDeg: Math.round(p.rotDeg / 90) * 90 } : null))}>取整</Button>
                    <Button type="button" size="xs" variant="outline" className="px-1 text-[11px]" onClick={() => setOverlay((p) => (p ? { ...p, rotDeg: 0 } : null))}>归零</Button>
                  </div>
                  <Slider
                    min={-180}
                    max={180}
                    step={0.1}
                    value={[((overlay.rotDeg + 540) % 360) - 180]}
                    onValueChange={([val]) => setOverlay((p) => (p ? { ...p, rotDeg: val } : null))}
                  />
                </div>

                <div className="grid grid-cols-2 gap-1.5">
                  <Button
                    type="button"
                    size="sm"
                    variant={overlay.flipH ? "secondary" : "outline"}
                    className="text-[11px]"
                    onClick={() => setOverlay((p) => (p ? { ...p, flipH: !p.flipH } : null))}
                  >
                    水平镜像
                  </Button>
                  <Button
                    type="button"
                    size="sm"
                    variant={overlay.flipV ? "secondary" : "outline"}
                    className="text-[11px]"
                    onClick={() => setOverlay((p) => (p ? { ...p, flipV: !p.flipV } : null))}
                  >
                    垂直镜像
                  </Button>
                </div>

                <div className="space-y-1">
                  <div className="flex items-center justify-between text-[11px]">
                    <span className="text-muted-foreground">比例 (px/mm)</span>
                    <span className="font-mono">{(1 / overlay.mmPerPx).toFixed(2)}</span>
                  </div>
                  <div className="flex gap-1">
                    <Button type="button" variant="outline" className="px-2.5 font-mono text-xs" onClick={() => setOverlay((p) => (p ? { ...p, mmPerPx: p.mmPerPx * 0.98 } : null))}>−</Button>
                    <Input
                      type="number"
                      step="0.5"
                      value={Number((1 / overlay.mmPerPx).toFixed(2))}
                      onChange={(e) => {
                        const pxPerMm = Number(e.target.value);
                        if (pxPerMm > 0.1) setOverlay((p) => (p ? { ...p, mmPerPx: 1 / pxPerMm } : null));
                      }}
                      className="font-mono text-xs"
                    />
                    <Button type="button" variant="outline" className="px-2.5 font-mono text-xs" onClick={() => setOverlay((p) => (p ? { ...p, mmPerPx: p.mmPerPx * 1.02 } : null))}>+</Button>
                  </div>
                </div>
              </>
            )}
          </div>
        ) : mainTab === "diff" ? (
          <div className="space-y-3">
            <div className="space-y-1.5">
              <div className="space-y-0.5">
                <span className="font-medium">选择对比封装 B</span>
                <div className="truncate font-mono text-[11px] text-muted-foreground" title={activeItem?.name || undefined}>
                  基准 A：{activeItem?.name || "未选择"}
                </div>
              </div>
              <SearchCombobox
                mode="select"
                value={compareId}
                onChange={(id) => {
                  setCompareId(id);
                  if (id) {
                    void loadFootprintDetail(id, "compare", false);
                  } else {
                    setCompareFp(null);
                  }
                }}
                options={compareOptions}
                loading={compareLoading}
                placeholder={compareLoading ? "正在加载对比封装..." : "搜索或选择封装 B..."}
                emptyText={items.length <= 1 ? "封装库中暂无可对比的其他封装" : "未找到匹配的封装"}
                chevronTitle="展开封装列表"
                clearTitle="清除对比封装 B"
                inputClassName="font-mono"
              />
            </div>

            {similarSuggestions.length > 0 && (
              <div className="space-y-1">
                <div className="text-[11px] text-muted-foreground">猜你想对比（近亲封装）</div>
                <div className="flex flex-wrap gap-1">
                  {similarSuggestions.map((s) => (
                    <button
                      key={s.id}
                      type="button"
                      onClick={() => {
                        setCompareId(s.id);
                        void loadFootprintDetail(s.id, "compare", false);
                      }}
                      className={cn(
                        "max-w-full cursor-pointer truncate border px-1.5 py-0.5 font-mono text-[11px] transition-colors",
                        SHADCN_CONTROL_RADIUS,
                        compareId === s.id
                          ? "border-primary bg-primary/15 text-foreground"
                          : "border-border text-muted-foreground hover:bg-muted/50"
                      )}
                    >
                      {s.name}
                    </button>
                  ))}
                </div>
              </div>
            )}

            <div className="grid grid-cols-2 gap-2">
              <div className="min-w-0 space-y-1">
                <Label className="text-[11px] text-muted-foreground">对齐基准</Label>
                <Select value={diffAlign} onValueChange={(v) => setDiffAlign(v as DiffAlignMode)}>
                  <SelectTrigger className="w-full text-xs"><SelectValue /></SelectTrigger>
                  <SelectContent>
                    <SelectItem value="origin">原点 (0,0)</SelectItem>
                    <SelectItem value="center">外框中心</SelectItem>
                    <SelectItem value="pin1">Pin 1 / A1</SelectItem>
                  </SelectContent>
                </Select>
              </div>
              <div className="min-w-0 space-y-1">
                <Label className="text-[11px] text-muted-foreground">容差 (mm)</Label>
                <Input
                  type="number"
                  step="0.01"
                  min="0.005"
                  value={diffTolMm}
                  onChange={(e) => {
                    const n = Number(e.target.value);
                    if (Number.isFinite(n) && n >= 0) setDiffTolMm(n);
                  }}
                  className="font-mono text-xs"
                />
              </div>
            </div>

            <div className="grid grid-cols-2 gap-1.5 text-[11px]">
              <label className="flex cursor-pointer items-center gap-1.5">
                <Checkbox checked={diffOptions.showOnlyA} onCheckedChange={(v) => setDiffOptions((o) => ({ ...o, showOnlyA: v === true }))} />
                <span>显示 A (红)</span>
              </label>
              <label className="flex cursor-pointer items-center gap-1.5">
                <Checkbox checked={diffOptions.showOnlyB} onCheckedChange={(v) => setDiffOptions((o) => ({ ...o, showOnlyB: v === true }))} />
                <span>显示 B (青)</span>
              </label>
              <label className="flex cursor-pointer items-center gap-1.5">
                <Checkbox checked={diffOptions.showSame} onCheckedChange={(v) => setDiffOptions((o) => ({ ...o, showSame: v === true }))} />
                <span>显示一致</span>
              </label>
              <label className="flex cursor-pointer items-center gap-1.5">
                <Checkbox checked={diffOptions.showGraphics} onCheckedChange={(v) => setDiffOptions((o) => ({ ...o, showGraphics: v === true }))} />
                <span>轮廓对比</span>
              </label>
            </div>

            <Separator />

            {diffResult ? (
              <div className="space-y-2">
                <div className="grid grid-cols-3 gap-1 text-center font-mono text-[11px]">
                  <div className={cn("border border-border p-1.5", SHADCN_ITEM_RADIUS)}>
                    <div className="text-muted-foreground">Δ引脚</div>
                    <div className="font-semibold">{diffResult.deltaPins >= 0 ? `+${diffResult.deltaPins}` : diffResult.deltaPins}</div>
                  </div>
                  <div className={cn("border border-border p-1.5", SHADCN_ITEM_RADIUS)}>
                    <div className="text-muted-foreground">Δ宽</div>
                    <div className="font-semibold">{diffResult.deltaWMm >= 0 ? "+" : ""}{fmtDim(diffResult.deltaWMm, unit, 2)}</div>
                  </div>
                  <div className={cn("border border-border p-1.5", SHADCN_ITEM_RADIUS)}>
                    <div className="text-muted-foreground">Δ高</div>
                    <div className="font-semibold">{diffResult.deltaHMm >= 0 ? "+" : ""}{fmtDim(diffResult.deltaHMm, unit, 2)}</div>
                  </div>
                </div>
                <div className="font-medium">
                  引脚差异清单 ({diffResult.entries.length})
                </div>
                {diffResult.entries.length === 0 ? (
                  <div className="text-emerald-600 dark:text-emerald-400">
                    全部焊盘位置、角度与 Padstack 均在容差内完全一致。
                  </div>
                ) : (
                  <div className="space-y-1">
                    {diffResult.entries.slice(0, 150).map((e, idx) => (
                      <button
                        key={`${e.pinNum}-${e.kind}-${idx}`}
                        type="button"
                        onClick={() => canvasRef.current?.focusPoint(e.xMm, e.yMm, 2.5)}
                        className={cn(
                          "w-full border border-border/70 px-2 py-1 text-left font-mono text-[11px] hover:bg-muted/40",
                          SHADCN_ITEM_RADIUS
                        )}
                      >
                        <div className="flex items-center justify-between">
                          <span className="font-semibold">Pin {e.pinNum}</span>
                          <span
                            className={cn(
                              "text-[10px]",
                              e.kind === "removed"
                                ? "text-red-500"
                                : e.kind === "added"
                                  ? "text-cyan-500"
                                  : "text-amber-500"
                            )}
                          >
                            {e.kind === "removed" ? "仅 A" : e.kind === "added" ? "仅 B" : "变更"}
                          </span>
                        </div>
                        <div className="truncate text-[10px] text-muted-foreground" title={e.summary}>
                          {e.summary}
                        </div>
                      </button>
                    ))}
                  </div>
                )}
              </div>
            ) : (
              <div className="text-muted-foreground">
                选择基准封装 A 与对比封装 B 后自动高亮差异。
              </div>
            )}
          </div>
        ) : (
          <Tabs value={rightTab} onValueChange={(v) => setRightTab(v as RightTab)}>
            <TabsList className="grid w-full grid-cols-2">
              <TabsTrigger value="layers" className="text-xs">图层 / 属性</TabsTrigger>
              <TabsTrigger value="edit" className="text-xs">微调 / 批量</TabsTrigger>
            </TabsList>

            <TabsContent value="layers" className="mt-3 space-y-3">
              {/* Layer toggles */}
              <div className="space-y-1.5">
                <div className="flex items-center justify-between">
                  <span className="font-medium">显示图层</span>
                  <div className="flex gap-2 text-[11px]">
                    <button
                      type="button"
                      className="text-primary hover:underline"
                      onClick={() => {
                        const all = {} as LayerVisibility;
                        for (const d of LAYER_DEFS) all[d.id] = true;
                        setLayerVis(all);
                      }}
                    >
                      全选
                    </button>
                    <button
                      type="button"
                      className="text-muted-foreground hover:text-foreground"
                      onClick={() => setLayerVis(defaultLayerVisibility())}
                    >
                      默认
                    </button>
                  </div>
                </div>
                {LAYER_DEFS.map((d) => {
                  const cnt = activeFp?.counts[d.id] ?? 0;
                  return (
                    <label
                      key={d.id}
                      className={cn("flex cursor-pointer items-center justify-between gap-2 py-0.5", cnt === 0 && "opacity-45")}
                    >
                      <span className="flex min-w-0 items-center gap-1.5">
                        <Checkbox
                          checked={layerVis[d.id]}
                          onCheckedChange={(v) => setLayerVis((prev) => ({ ...prev, [d.id]: v === true }))}
                        />
                        <span
                          className="size-2.5 shrink-0 rounded-[2px]"
                          style={{ background: palette[SWATCH_KEY[d.id]] }}
                        />
                        <span className="truncate text-[11px]">{d.fallbackLabel}</span>
                      </span>
                      <span className="shrink-0 font-mono text-[11px] tabular-nums text-muted-foreground">
                        {cnt}
                      </span>
                    </label>
                  );
                })}
              </div>

              <Separator />

              <div className="space-y-1.5 text-[11px]">
                <label className="flex cursor-pointer items-center gap-2">
                  <Checkbox checked={showPinNum} onCheckedChange={(v) => setShowPinNum(v === true)} />
                  <span>引脚编号（放大显示）</span>
                </label>
                <label className="flex cursor-pointer items-center gap-2">
                  <Checkbox checked={showGrid} onCheckedChange={(v) => setShowGrid(v === true)} />
                  <span>自适应网格</span>
                </label>
                <label className="flex cursor-pointer items-center gap-2">
                  <Checkbox checked={showOrigin} onCheckedChange={(v) => setShowOrigin(v === true)} />
                  <span>原点十字</span>
                </label>
              </div>

              <Separator />

              {/* Pin inspector */}
              <div className="space-y-2">
                <div className="flex items-center justify-between gap-2">
                  <span className="font-medium">焊盘属性</span>
                  {selectedPin && (
                    <span className="font-mono text-[10px] text-muted-foreground">
                      Pin {selectedPin.num || "MECH"}
                    </span>
                  )}
                </div>
                {!inspectedPin ? (
                  <div className="text-[11px] text-muted-foreground">悬停或点击焊盘查看参数</div>
                ) : (
                  <div className="space-y-0.5 font-mono text-[11px] tabular-nums">
                    <div className="flex justify-between"><span className="text-muted-foreground">引脚</span><span>{inspectedPin.num || "MECH"}</span></div>
                    <div className="flex justify-between"><span className="text-muted-foreground">类型</span><span>{inspectedPin.th ? "PTH 通孔" : "SMD 贴片"}</span></div>
                    <div className="flex justify-between gap-2"><span className="shrink-0 text-muted-foreground">焊盘</span><span className="break-all text-right">{inspectedPin.ps || "-"}</span></div>
                    <div className="flex justify-between"><span className="text-muted-foreground">坐标</span><span>{fmtDim(inspectedPin.x, unit)}, {fmtDim(inspectedPin.y, unit)} {unit}</span></div>
                    <div className="flex justify-between"><span className="text-muted-foreground">旋转</span><span>{inspectedPin.r}°</span></div>
                    <div className="flex justify-between"><span className="text-muted-foreground">尺寸</span><span>{fmtDim(inspectedPin.bb[2] - inspectedPin.bb[0], unit, 2)}×{fmtDim(inspectedPin.bb[3] - inspectedPin.bb[1], unit, 2)} {unit}</span></div>
                    {inspectedPin.hole && (
                      <div className="flex justify-between"><span className="text-muted-foreground">钻/槽孔</span><span>{fmtDim(inspectedPin.hole.w, unit, 2)}×{fmtDim(inspectedPin.hole.h, unit, 2)} {unit}</span></div>
                    )}
                  </div>
                )}
                {selectedPin && (selectedPin.ps || activeItem?.draPath) && (
                  <div className="flex items-center gap-1.5 pt-0.5">
                    {selectedPin.ps && (
                      <Button
                        type="button"
                        size="sm"
                        variant="outline"
                        className="flex-1 gap-1.5 border-primary/40 bg-primary/8 px-2 text-[11px] font-medium text-primary hover:bg-primary/15 hover:text-primary"
                        title={`编辑 ${selectedPin.ps}.pad（铜皮尺寸、阻焊开窗、钢网、异形 .ssm 与钻孔）`}
                        onClick={() => handleOpenPadEditor(selectedPin.ps)}
                      >
                        <IconPlaceholder
                          lucide="SlidersHorizontal"
                          hugeicons="FilterHorizontalIcon"
                          remixicon="RiEqualizerLine"
                          className="size-3.5 shrink-0"
                        />
                        <span>编辑 .pad</span>
                      </Button>
                    )}
                    {activeItem?.draPath && (
                      <Button
                        type="button"
                        size="sm"
                        variant="outline"
                        className="flex-1 gap-1 px-2 text-[11px]"
                        onClick={() => setRightTab("edit")}
                      >
                        <IconPlaceholder
                          lucide="Pencil"
                          hugeicons="PencilEdit01Icon"
                          remixicon="RiPencilLine"
                          className="size-3 shrink-0"
                        />
                        <span>去微调</span>
                      </Button>
                    )}
                  </div>
                )}
              </div>

              {/* Active symbol summary & audit findings */}
              {activeItem && (
                <>
                  <Separator />
                  <div className="space-y-1 font-mono text-[11px] tabular-nums">
                    <div className="font-sans text-xs font-medium text-foreground">封装信息</div>
                    <div className="flex justify-between"><span className="text-muted-foreground">外框</span><span>{fmtDim(activeItem.widthMm, unit, 2)}×{fmtDim(activeItem.heightMm, unit, 2)} {unit}</span></div>
                    <div className="flex justify-between"><span className="text-muted-foreground">引脚</span><span>{activeItem.pinCount} ({activeItem.mountType})</span></div>
                    {activeItem.estimatedPitchMm && (
                      <div className="flex justify-between"><span className="text-muted-foreground">估算间距</span><span>{fmtDim(activeItem.estimatedPitchMm, unit, 2)} {unit}</span></div>
                    )}
                    {activeItem.units && (
                      <div className="flex justify-between"><span className="text-muted-foreground">原生单位</span><span>{activeItem.units}</span></div>
                    )}
                    <div className="flex items-center justify-between gap-2">
                      <span className="text-muted-foreground">最大高度</span>
                      <span className="flex items-center gap-1.5">
                        <span
                          className={cn(!activeItem.placeBoundHeightMax && "font-sans text-amber-600 dark:text-amber-400")}
                          title={activeItem.placeBoundHeightMax ? `原生属性：${activeItem.placeBoundHeightMax}` : undefined}
                        >
                          {activeItem.placeBoundHeightMax
                            ? fmtHeightDim(activeItem.placeBoundHeightMax, activeItem.units, unit, 2)
                            : activeItem.hasPlaceBound
                              ? "未填写"
                              : "缺少占位框"}
                        </span>
                        {activeItem.draPath && (
                          <button
                            type="button"
                            onClick={() => setRightTab("edit")}
                            className="cursor-pointer font-sans text-[10px] text-primary hover:underline"
                            title="前往单件微调修改 PLACE_BOUND_TOP 器件高度"
                          >
                            {activeItem.placeBoundHeightMax ? "修改" : "去填写"}
                          </button>
                        )}
                      </span>
                    </div>
                    {activeItem.placeBoundHeightMin && (
                      <div className="flex justify-between">
                        <span className="text-muted-foreground">最小高度</span>
                        <span title={`原生属性：${activeItem.placeBoundHeightMin}`}>
                          {fmtHeightDim(activeItem.placeBoundHeightMin, activeItem.units, unit, 2)}
                        </span>
                      </div>
                    )}
                    {activeItem.padstacks.length > 0 && (
                      <div className="space-y-1 pt-1.5 font-sans">
                        <div className="text-[11px] text-muted-foreground">引用焊盘（点击编辑 .pad）</div>
                        <div className="flex flex-wrap gap-1">
                          {activeItem.padstacks.map((ps) => (
                            <button
                              key={ps}
                              type="button"
                              onClick={() => handleOpenPadEditor(ps)}
                              title={`打开 ${ps}.pad 焊盘参数编辑器`}
                              className={cn(
                                "inline-flex max-w-full cursor-pointer items-center gap-1 border border-primary/35 bg-primary/6 px-1.5 py-0.5 font-mono text-[10px] font-medium text-primary transition-colors hover:border-primary/60 hover:bg-primary/14",
                                SHADCN_CONTROL_RADIUS
                              )}
                            >
                              <IconPlaceholder
                                lucide="SlidersHorizontal"
                                hugeicons="FilterHorizontalIcon"
                                remixicon="RiEqualizerLine"
                                className="size-2.5 shrink-0"
                              />
                              <span className="truncate">{ps}</span>
                            </button>
                          ))}
                        </div>
                      </div>
                    )}
                    {activeItem.issues.length > 0 && (
                      <div className="flex min-w-0 flex-wrap gap-1 pt-1 font-sans">
                        {activeItem.issues.map((iss, i) => (
                          <span
                            key={`${iss.code}-${i}`}
                            className={cn(
                              "inline-block max-w-full border px-2 py-0.5 text-left text-[10px] leading-snug font-normal whitespace-normal break-words",
                              SHADCN_CONTROL_RADIUS,
                              iss.severity === "error"
                                ? "border-destructive/50 bg-destructive/5 text-destructive"
                                : iss.severity === "warn"
                                  ? "border-amber-500/45 bg-amber-500/5 text-amber-600 dark:text-amber-400"
                                  : "border-border text-muted-foreground"
                            )}
                          >
                            {iss.message}
                          </span>
                        ))}
                      </div>
                    )}
                  </div>
                </>
              )}
            </TabsContent>

            <TabsContent value="edit" className="mt-3">
              <EditBatchPanel
                activeItem={activeItem}
                footprint={activeFp}
                selectedPin={selectedPin}
                selectedTextIdx={selectedTextIdx}
                onSelectText={handleSelectText}
                liveTextDraft={liveTextDraft}
                setLiveTextDraft={setLiveTextDraft}
                onUpsertPendingText={upsertPendingText}
                checkedDraItems={checkedDraItems}
                padNames={padNames}
                unit={unit}
                busy={busy}
                pendingPins={pendingPins}
                setPendingPins={setPendingPins}
                pendingTexts={pendingTexts}
                setPendingTexts={setPendingTexts}
                pendingPlaceBound={pendingPlaceBound}
                setPendingPlaceBound={setPendingPlaceBound}
                onEditPadstack={handleOpenPadEditor}
                onCreatePadstack={handleOpenCreatePad}
                onApplyDraEdits={handleApplyDraEdits}
                onBatchNormalize={handleBatchNormalize}
                onBatchCompile={handleCompilePathsCb}
                onRefreshInBoard={handleRefreshInBoard}
                onOpenInAllegro={handleOpenInAllegro}
              />
            </TabsContent>
          </Tabs>
        )}
      </div>
    </ScrollArea>
  );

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
            <div className="h-6 w-20 shrink-0 rounded bg-muted/70" />
            <span className="truncate text-xs text-muted-foreground">
              {windowTransition === "expanding" ? "正在展开宽屏工作台..." : "正在收起为侧栏视图..."}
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
              <ToggleGroupItem value="inspect" className="text-xs">预览</ToggleGroupItem>
              <ToggleGroupItem value="overlay" className="text-xs">叠图核对</ToggleGroupItem>
              <ToggleGroupItem value="diff" className="text-xs">对比 Diff</ToggleGroupItem>
              <ToggleGroupItem value="audit" className="text-xs">
                体检
                {summary.itemsWithErrors + summary.itemsWithWarnings > 0 && (
                  <Badge variant="secondary" className="ml-1 h-4 px-1 font-mono text-[10px]">
                    {summary.itemsWithErrors + summary.itemsWithWarnings}
                  </Badge>
                )}
              </ToggleGroupItem>
            </ToggleGroup>
          </div>
        )}

        <div className={cn("flex shrink-0 items-center gap-1", !isWindowResizing && "flex-wrap")}>
          {!isWindowResizing && mainTab !== "audit" && unindexedCount > 0 && (
            <Button
              type="button"
              size="sm"
              variant="secondary"
              className="px-2 text-xs"
              disabled={busy || scanning}
              onClick={() => void handleIndexBatch([], false)}
              title="增量提取未索引封装的几何、缩略图与体检信息（已索引的自动跳过）"
            >
              <IconPlaceholder lucide="Database" hugeicons="DatabaseIcon" remixicon="RiDatabase2Line" className="mr-1 size-3.5" />
              索引 ({unindexedCount})
            </Button>
          )}
          {!isWindowResizing && (
            <>
              <Button
                type="button"
                size="icon-sm"
                variant="outline"
                disabled={scanning || busy}
                onClick={() => void runScan(config)}
                title="重新扫描目录"
              >
                <IconPlaceholder lucide="RefreshCw" hugeicons="RefreshIcon" remixicon="RiRefreshLine" className={cn("size-3.5", scanning && "animate-spin")} />
              </Button>
              <Popover
                open={padHubPopoverOpen}
                onOpenChange={(next) => {
                  setPadHubPopoverOpen(next);
                  if (!next) setPadHubSearch("");
                }}
              >
                <PopoverTrigger asChild>
                  <Button
                    type="button"
                    size="sm"
                    variant="outline"
                    className="px-2 text-xs"
                    title="新建 .pad（SMD / PTH / Via）或搜索打开任意本地 .pad 焊盘编辑"
                  >
                    <IconPlaceholder
                      lucide="SlidersHorizontal"
                      hugeicons="FilterHorizontalIcon"
                      remixicon="RiEqualizerLine"
                      className="mr-1 size-3.5"
                    />
                    焊盘
                  </Button>
                </PopoverTrigger>
                <PopoverContent align="end" className="w-72 space-y-2.5 p-2.5 text-xs">
                  <div className="space-y-1.5">
                    <div className="flex items-center justify-between gap-2">
                      <span className="font-medium text-foreground">新建焊盘 (.pad)</span>
                      <span className="text-[10px] text-muted-foreground">无需打开 .brd</span>
                    </div>
                    <div className="grid grid-cols-3 gap-1.5">
                      <Button
                        type="button"
                        size="sm"
                        variant="outline"
                        className="border-primary/35 bg-primary/6 px-1.5 text-[11px] font-medium text-primary hover:bg-primary/14 hover:text-primary"
                        title="新建 SMD 贴片焊盘（矩形/圆/长圆/八边，含阻焊与钢网）"
                        onClick={() => handleOpenCreatePad("smd")}
                      >
                        + SMD
                      </Button>
                      <Button
                        type="button"
                        size="sm"
                        variant="outline"
                        className="border-primary/35 bg-primary/6 px-1.5 text-[11px] font-medium text-primary hover:bg-primary/14 hover:text-primary"
                        title="新建 PTH 通孔焊盘（圆孔/槽孔、金属化与 Anti-Pad）"
                        onClick={() => handleOpenCreatePad("pth")}
                      >
                        + PTH
                      </Button>
                      <Button
                        type="button"
                        size="sm"
                        variant="outline"
                        className="border-primary/35 bg-primary/6 px-1.5 text-[11px] font-medium text-primary hover:bg-primary/14 hover:text-primary"
                        title="新建 Via 过孔焊盘（默认绿油盖孔，可随时开窗）"
                        onClick={() => handleOpenCreatePad("via")}
                      >
                        + Via
                      </Button>
                    </div>
                  </div>

                  <Separator />

                  <div className="space-y-1.5">
                    <div className="flex items-center justify-between gap-2">
                      <span className="font-medium text-foreground">编辑本地焊盘库</span>
                      <span className="font-mono text-[10px] tabular-nums text-muted-foreground">
                        {padHubSearch.trim() ? `${filteredPadHubNames.length}/${padNames.length}` : padNames.length}
                      </span>
                    </div>
                    {padNames.length === 0 ? (
                      <div className={cn("space-y-1.5 border border-dashed border-border p-2.5 text-center text-[11px] text-muted-foreground", SHADCN_ITEM_RADIUS)}>
                        <div>未扫描到本地 .pad 文件</div>
                        <Button
                          type="button"
                          size="xs"
                          variant="outline"
                          className="px-2 text-[11px]"
                          onClick={() => {
                            setPadHubPopoverOpen(false);
                            setDirsOpen(true);
                          }}
                        >
                          配置 PAD 目录
                        </Button>
                      </div>
                    ) : (
                      <>
                        <Input
                          value={padHubSearch}
                          onChange={(e) => setPadHubSearch(e.target.value)}
                          placeholder="搜索本地 .pad 名称..."
                          className="font-mono text-xs"
                        />
                        {filteredPadHubNames.length === 0 ? (
                          <div className="py-4 text-center text-[11px] text-muted-foreground">
                            未找到匹配的 .pad 文件
                          </div>
                        ) : (
                          <ScrollArea viewportClassName="max-h-52 [&>div]:!block [&>div]:!w-full">
                            <div className="space-y-0.5 pr-1">
                              {filteredPadHubNames.slice(0, 100).map((name) => (
                                <button
                                  key={name}
                                  type="button"
                                  onClick={() => handleOpenPadEditor(name)}
                                  title={`打开编辑 ${name}.pad`}
                                  className={cn(
                                    "flex w-full cursor-pointer items-center justify-between gap-2 px-2 py-1 text-left font-mono text-[11px] text-foreground transition-colors hover:bg-muted/70",
                                    SHADCN_CONTROL_RADIUS
                                  )}
                                >
                                  <span className="min-w-0 flex-1 truncate">{name}</span>
                                  <span className="shrink-0 text-[10px] text-muted-foreground">编辑</span>
                                </button>
                              ))}
                              {filteredPadHubNames.length > 100 && (
                                <div className="px-2 py-1 text-center text-[10px] text-muted-foreground">
                                  仅展示前 100 项，继续输入关键字缩小范围
                                </div>
                              )}
                            </div>
                          </ScrollArea>
                        )}
                      </>
                    )}
                  </div>
                </PopoverContent>
              </Popover>
              <Button
                type="button"
                size="sm"
                variant="outline"
                className="px-2 text-xs"
                onClick={() => setDirsOpen(true)}
                title="配置 DRA / PSM / PAD 目录"
              >
                <IconPlaceholder lucide="FolderCog" hugeicons="FolderManagementIcon" remixicon="RiFolderSettingsLine" className="mr-1 size-3.5" />
                目录
              </Button>
            </>
          )}
          <Button
            type="button"
            size="sm"
            variant="outline"
            className="px-2 text-xs"
            onClick={() => void handleToggleWide()}
            title={showCollapseLabel ? "恢复 400px 侧栏宽度" : "展开至 1240px 宽屏工作台"}
          >
            <IconPlaceholder
              lucide={showCollapseLabel ? "Minimize2" : "Maximize2"}
              hugeicons={showCollapseLabel ? "ArrowShrink02Icon" : "ArrowExpand02Icon"}
              remixicon={showCollapseLabel ? "RiContractLeftRightLine" : "RiExpandLeftRightLine"}
              className="mr-1 size-3.5"
            />
            {showCollapseLabel ? "收起" : "宽屏"}
          </Button>
        </div>
      </div>

      {/* Live Batch Progress Strip */}
      {progress && !isWindowResizing && (
        <div className={cn("flex shrink-0 items-center gap-3 border border-primary/40 bg-card px-3 py-1.5 text-xs", SHADCN_ITEM_RADIUS)}>
          <div className="min-w-0 flex-1 space-y-1">
            <div className="flex items-center justify-between gap-2 font-mono text-[11px] tabular-nums">
              <span className="truncate">
                {progress.phase === "compile" ? "正在编译 .psm" : "正在增量索引"}：{progress.current || "..."}
              </span>
              <span className="shrink-0">
                {progress.done}/{progress.total}
              </span>
            </div>
            <Progress value={progress.total > 0 ? (progress.done / progress.total) * 100 : 0} className="h-1.5" />
          </div>
          {progress.phase === "index" && (
            <Button
              type="button"
              size="xs"
              variant="ghost"
              className="px-2 text-xs"
              onClick={() => void boomflowApi.footprintHubCancelIndex()}
            >
              停止
            </Button>
          )}
        </div>
      )}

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
                {/* Left catalog skeleton */}
                <div className="flex w-[26%] max-w-68 min-w-28 shrink-0 flex-col gap-2 border-r border-border/80 bg-background/60 p-2.5">
                  <div className="h-7 w-full rounded bg-muted/70" />
                  <div className="grid grid-cols-2 gap-1.5 pt-1">
                    <div className="h-20 rounded bg-muted/55" />
                    <div className="h-20 rounded bg-muted/45" />
                    <div className="h-20 rounded bg-muted/45" />
                    <div className="h-20 rounded bg-muted/35" />
                    <div className="h-20 rounded bg-muted/35" />
                    <div className="h-20 rounded bg-muted/25" />
                  </div>
                </div>
                {/* Center canvas skeleton */}
                <div className="flex min-w-0 flex-1 flex-col bg-background">
                  <div className="flex h-8 shrink-0 items-center justify-between border-b border-border/80 bg-card/70 px-3">
                    <div className="h-3.5 w-28 rounded bg-muted/70" />
                    <div className="flex gap-1.5">
                      <div className="h-4 w-9 rounded bg-muted/55" />
                      <div className="h-4 w-9 rounded bg-muted/55" />
                      <div className="h-4 w-9 rounded bg-muted/55" />
                    </div>
                  </div>
                  <div className="flex flex-1 items-center justify-center p-6">
                    <div className="flex flex-col items-center gap-3">
                      <div className="h-24 w-32 rounded-md border border-dashed border-border bg-muted/30" />
                      <div className="flex items-center gap-1.5 rounded-full border border-border/80 bg-card px-3 py-1 text-[11px] text-muted-foreground">
                        <IconPlaceholder
                          lucide="Maximize2"
                          hugeicons="ArrowExpand02Icon"
                          remixicon="RiExpandLeftRightLine"
                          className="size-3"
                        />
                        <span>宽屏工作台</span>
                      </div>
                    </div>
                  </div>
                </div>
                {/* Right inspector skeleton */}
                <div className="flex w-[26%] max-w-72 min-w-28 shrink-0 flex-col gap-2.5 border-l border-border/80 bg-card p-3">
                  <div className="h-7 w-full rounded bg-muted/65" />
                  <div className="space-y-2 pt-1">
                    <div className="h-3.5 w-3/4 rounded bg-muted/55" />
                    <div className="h-3.5 w-full rounded bg-muted/45" />
                    <div className="h-3.5 w-5/6 rounded bg-muted/45" />
                    <div className="h-20 w-full rounded bg-muted/35" />
                    <div className="h-24 w-full rounded bg-muted/30" />
                  </div>
                </div>
              </>
            ) : (
              /* Collapsing single-column sidebar skeleton */
              <div className="flex h-full w-full flex-col gap-2.5 bg-background p-3">
                <div className="grid shrink-0 grid-cols-3 gap-1.5">
                  <div className="h-7 rounded bg-muted/70" />
                  <div className="h-7 rounded bg-muted/45" />
                  <div className="h-7 rounded bg-muted/45" />
                </div>
                <div className="flex flex-1 flex-col gap-2 overflow-hidden pt-1">
                  <div className="h-7 w-full rounded bg-muted/60" />
                  <div className="grid grid-cols-2 gap-2">
                    <div className="h-24 rounded bg-muted/50" />
                    <div className="h-24 rounded bg-muted/40" />
                    <div className="h-24 rounded bg-muted/40" />
                    <div className="h-24 rounded bg-muted/30" />
                  </div>
                  <div className="mt-auto flex items-center justify-center pb-2">
                    <div className="flex items-center gap-1.5 rounded-full border border-border/80 bg-card px-3 py-1 text-[11px] text-muted-foreground">
                      <IconPlaceholder
                        lucide="Minimize2"
                        hugeicons="ArrowShrink02Icon"
                        remixicon="RiContractLeftRightLine"
                        className="size-3"
                      />
                      <span>侧栏视图</span>
                    </div>
                  </div>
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
          {mainTab === "audit" ? (
            <div className={cn("flex min-h-0 flex-1 flex-col overflow-hidden border border-border bg-background", SHADCN_PANEL_RADIUS)}>
              <AuditPanel
                items={items}
                summary={summary}
                busy={busy}
                onIndexAllUnindexed={handleIndexAllUnindexed}
                onCompilePaths={handleCompilePathsCb}
                onInspectItem={handleSelectItem}
                onOpenInAllegro={handleOpenInAllegro}
                onRevealPath={handleRevealPath}
              />
            </div>
          ) : (
            <>
              {/* Compact switcher for narrow 400px sidebar (official shadcn Tabs) */}
              {!isWide && (
                <Tabs
                  value={narrowPane}
                  onValueChange={(v) => setNarrowPane(v as NarrowPane)}
                  className="shrink-0"
                >
                  <TabsList className="grid w-full grid-cols-3">
                    <TabsTrigger
                      value="list"
                      title={`封装库 (${filteredItems.length})`}
                      className="min-w-0 truncate text-xs"
                    >
                      封装库 ({filteredItems.length})
                    </TabsTrigger>
                    <TabsTrigger
                      value="canvas"
                      title={activeItem ? `画布 · ${activeItem.name}` : "画布"}
                      className="min-w-0 truncate text-xs"
                    >
                      画布
                    </TabsTrigger>
                    <TabsTrigger
                      value="inspector"
                      title={mainTab === "overlay" ? "叠图核对" : mainTab === "diff" ? "差异对比" : "属性与编辑"}
                      className="min-w-0 truncate text-xs"
                    >
                      {mainTab === "overlay" ? "叠图" : mainTab === "diff" ? "差异" : "属性/编辑"}
                    </TabsTrigger>
                  </TabsList>
                </Tabs>
              )}

              <div className={cn("flex min-h-0 flex-1 overflow-hidden border border-border bg-background", SHADCN_PANEL_RADIUS)}>
                {(isWide || narrowPane === "list") && (
                  <div className={cn("flex min-h-0 flex-col", isWide ? "w-68 shrink-0 border-r border-border" : "w-full")}>
                    {catalogSection}
                  </div>
                )}

                {(isWide || narrowPane === "canvas") && (
                  <div className="flex min-h-0 min-w-0 flex-1 flex-col">
                    {/* Canvas sub-toolbar */}
                    <div className="flex shrink-0 flex-nowrap items-center justify-between gap-2 border-b border-border bg-card/80 px-2.5 py-1">
                      <div className="flex min-w-0 flex-1 items-center gap-1.5 text-xs">
                        <span
                          className="min-w-0 truncate font-mono font-medium"
                          title={
                            activeItem
                              ? `${activeItem.name}\n${activeItem.draPath || activeItem.psmPath || ""}`
                              : undefined
                          }
                        >
                          {activeItem?.name || "未选择封装"}
                        </span>
                        {activeItem && (
                          <Badge variant="outline" className="hidden h-4 shrink-0 px-1 font-mono text-[10px] sm:inline-flex">
                            {activeItem.draPath ? "DRA" : "PSM"}
                          </Badge>
                        )}
                      </div>
                      <div className="flex shrink-0 items-center gap-1">
                        {selectedPin?.ps && (
                          <button
                            type="button"
                            onClick={() => handleOpenPadEditor(selectedPin.ps)}
                            title={`编辑所选引脚焊盘 ${selectedPin.ps}.pad（铜皮、阻焊、钢网与异形 .ssm）`}
                            className={cn(
                              "hidden h-6.5 cursor-pointer items-center gap-1 border border-primary/40 bg-primary/10 px-2 font-mono text-[11px] font-medium text-primary transition-colors hover:bg-primary/18 sm:inline-flex",
                              SHADCN_CONTROL_RADIUS
                            )}
                          >
                            <IconPlaceholder
                              lucide="SlidersHorizontal"
                              hugeicons="FilterHorizontalIcon"
                              remixicon="RiEqualizerLine"
                              className="size-3 shrink-0"
                            />
                            <span>编辑 .pad</span>
                          </button>
                        )}
                        {/* Segmented view controls (uniform compact text pills) */}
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
                              "inline-flex h-5.5 items-center justify-center px-1.5 font-mono text-[11px] font-medium text-muted-foreground transition-colors hover:bg-background/80 hover:text-foreground cursor-pointer",
                              SHADCN_CONTROL_RADIUS
                            )}
                          >
                            适配
                          </button>
                          <button
                            type="button"
                            onClick={() => setFlipX((v) => !v)}
                            title="顶底翻转 (V)"
                            className={cn(
                              "inline-flex h-5.5 items-center justify-center px-1.5 font-mono text-[11px] font-medium transition-colors cursor-pointer",
                              SHADCN_CONTROL_RADIUS,
                              flipX
                                ? "bg-primary text-primary-foreground shadow-2xs"
                                : "text-muted-foreground hover:bg-background/80 hover:text-foreground"
                            )}
                          >
                            {flipX ? "BOT" : "TOP"}
                          </button>
                          <button
                            type="button"
                            onClick={() => setMeasureMode((v) => !v)}
                            title="多点吸附测距：支持中心、边角、垂足、钻孔与丝印/装配图形，自动保留多条记录 (M)"
                            className={cn(
                              "inline-flex h-5.5 items-center justify-center px-1.5 font-mono text-[11px] font-medium transition-colors cursor-pointer",
                              SHADCN_CONTROL_RADIUS,
                              measureMode
                                ? "bg-primary text-primary-foreground shadow-2xs"
                                : "text-muted-foreground hover:bg-background/80 hover:text-foreground"
                            )}
                          >
                            测距
                          </button>
                          <button
                            type="button"
                            onClick={() => setUnit((u) => (u === "mm" ? "mil" : "mm"))}
                            title="切换单位 (U)"
                            className={cn(
                              "inline-flex h-5.5 items-center justify-center px-1.5 font-mono text-[11px] font-medium text-muted-foreground transition-colors hover:bg-background/80 hover:text-foreground cursor-pointer",
                              SHADCN_CONTROL_RADIUS
                            )}
                          >
                            {unit}
                          </button>
                        </div>

                        {/* Segmented file actions (uniform icon buttons) */}
                        {activeItem && (
                          <div
                            className={cn(
                              "inline-flex items-center gap-0.5 border border-border/80 bg-muted/40 p-0.5",
                              SHADCN_CONTROL_RADIUS
                            )}
                          >
                            <button
                              type="button"
                              disabled={detailLoading}
                              onClick={() => void loadFootprintDetail(activeItem.id, "primary", true)}
                              title="强制从 Allegro 重新读取"
                              className={cn(
                                "inline-flex h-5.5 w-6 items-center justify-center text-muted-foreground transition-colors hover:bg-background/80 hover:text-foreground disabled:pointer-events-none disabled:opacity-45 cursor-pointer",
                                SHADCN_CONTROL_RADIUS
                              )}
                            >
                              <IconPlaceholder
                                lucide="RotateCw"
                                hugeicons="RefreshIcon"
                                remixicon="RiRestartLine"
                                className={cn("size-3.5", detailLoading && "animate-spin")}
                              />
                            </button>
                            {activeItem.draPath && (
                              <button
                                type="button"
                                onClick={() => handleOpenInAllegro(activeItem.draPath as string)}
                                title="在 Allegro PCB Editor 中打开该 .dra"
                                className={cn(
                                  "inline-flex h-5.5 w-6 items-center justify-center text-muted-foreground transition-colors hover:bg-background/80 hover:text-foreground cursor-pointer",
                                  SHADCN_CONTROL_RADIUS
                                )}
                              >
                                <IconPlaceholder
                                  lucide="ExternalLink"
                                  hugeicons="LinkSquare02Icon"
                                  remixicon="RiExternalLinkLine"
                                  className="size-3.5"
                                />
                              </button>
                            )}
                            <button
                              type="button"
                              onClick={() => handleRevealPath((activeItem.draPath || activeItem.psmPath) as string)}
                              title="在资源管理器中定位"
                              className={cn(
                                "inline-flex h-5.5 w-6 items-center justify-center text-muted-foreground transition-colors hover:bg-background/80 hover:text-foreground cursor-pointer",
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
                          </div>
                        )}
                      </div>
                    </div>

                    <FootprintCanvas
                      ref={canvasRef}
                      mode={mainTab}
                      footprint={activeFp}
                      compareFootprint={compareFp}
                      diffResult={diffResult}
                      diffOptions={diffOptions}
                      loading={detailLoading}
                      loadingLabel={detailLoadingLabel}
                      loadingTargetName={activeItem?.name}
                      loadingEngineMode={engineStatus?.mode}
                      errorText={detailError}
                      unit={unit}
                      isDark={isDark}
                      flipX={flipX}
                      layerVis={layerVis}
                      showPinNum={showPinNum}
                      showGrid={showGrid}
                      showOrigin={showOrigin}
                      measureMode={measureMode}
                      onMeasureModeChange={setMeasureMode}
                      selectedPinIdx={selectedPin?.idx ?? null}
                      onSelectPin={setSelectedPin}
                      onHoverPin={setHoveredPin}
                      overlay={overlay}
                      moveOverlayActive={moveOverlayActive}
                      onOverlayChange={setOverlay}
                      onDropOverlayFile={handleMountOverlayFile}
                      calibration={calibration}
                      onCalibrationChange={setCalibration}
                      onCompletePinCalibration={handleCompletePinCalibration}
                      pendingPins={pendingPins}
                      pendingTexts={pendingTexts}
                      selectedTextIdx={selectedTextIdx}
                      liveTextDraft={liveTextDraft}
                      textDragEnabled={Boolean(activeItem?.draPath && mainTab === "inspect")}
                      onSelectText={handleSelectTextFromCanvas}
                      onMoveTextDraft={handleMoveTextDraft}
                    />
                  </div>
                )}

                {(isWide || narrowPane === "inspector") && (
                  <div className={cn("flex min-h-0 flex-col", isWide ? "w-72 shrink-0 border-l border-border" : "w-full")}>
                    {inspectorSection}
                  </div>
                )}
              </div>
            </>
          )}
        </div>
      </div>

      <DirsDialog
        open={dirsOpen}
        config={config}
        cacheDir={cacheDir}
        onOpenChange={setDirsOpen}
        onSave={(next) => {
          setConfig(next);
          saveStoredConfig(next);
          void runScan(next);
        }}
        onClearCache={async () => {
          await boomflowApi.footprintHubClearCache();
          MODULE_DETAIL_CACHE.clear();
          setActiveFp(null);
          setCompareFp(null);
          await runScan(config);
        }}
      />

      <PadEditorDialog
        open={padEditorOpen}
        mode={padEditorMode}
        initialPreset={padEditorPreset}
        padName={padEditorName}
        config={config}
        unit={unit}
        isDark={isDark}
        activeDraPath={
          padEditorMode === "edit" &&
          activeItem?.draPath &&
          activeItem.padstacks.some((ps) => ps.toLowerCase() === padEditorName.toLowerCase())
            ? activeItem.draPath
            : null
        }
        activeDraId={
          padEditorMode === "edit" &&
          activeItem?.draPath &&
          activeItem.padstacks.some((ps) => ps.toLowerCase() === padEditorName.toLowerCase())
            ? activeItem.id
            : null
        }
        activeDraName={
          padEditorMode === "edit" &&
          activeItem?.draPath &&
          activeItem.padstacks.some((ps) => ps.toLowerCase() === padEditorName.toLowerCase())
            ? activeItem.name
            : null
        }
        onOpenChange={setPadEditorOpen}
        onSaved={handlePadSaved}
      />
    </div>
  );
}
