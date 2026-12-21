import { useCallback, useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { toast } from "sonner";

import { useTheme } from "@/components/theme-provider";
import { Alert, AlertDescription } from "@/components/ui/alert";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { IconPlaceholder } from "@/components/ui/icons/icon-placeholder";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue
} from "@/components/ui/select";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { boomflowApi } from "@/features/boomflow/api/boomflow-api";
import { COMPACT_WINDOW_WIDTH, SHADCN_PANEL_RADIUS } from "@/features/boomflow/constants";
import type {
  AllegroBridgeSession,
  RouteCopyAlignTransform,
  RouteCopyBoardSummary,
  RouteCopyCommitOptions,
  RouteCopyLayerMappingRule,
  RouteCopyNetMappingRule,
  RouteCopyPreviewPayload,
  RouteCopyPreviewResult,
  RouteCopyViaMappingRule,
  RouteCopyWidthBucketRule
} from "@/features/boomflow/generated";
import { useAppStore } from "@/features/boomflow/store";
import {
  getLogicalWindowWidth,
  loadWideModePref,
  saveWideModePref,
  setWindowExpandedByTool
} from "@/features/boomflow/utils";
import {
  RouteCopyCanvas,
  type RouteCopyCanvasHandle
} from "@/features/boomflow/views/route-copy/route-copy-canvas";
import {
  ExtractAlignPanel,
  LayersWidthsPanel,
  NetsPanel,
  ViasPanel
} from "@/features/boomflow/views/route-copy/route-copy-panels";
import { cn } from "@/lib/utils";

const WIDE_WINDOW_WIDTH = 1140;
const SPLIT_BREAKPOINT_PX = 768;
const WIDE_PREF_TOOL_ID = "route-copy";

const DEFAULT_TRANSFORM: RouteCopyAlignTransform = {
  mode: "free",
  sourceRefdes: "",
  targetRefdes: "",
  sourcePin1: "",
  targetPin1: "",
  sourcePin2: "",
  targetPin2: "",
  offsetXMm: 0,
  offsetYMm: 0,
  rotationDeg: 0,
  mirrorX: false,
  mirrorY: false,
  flipBoardSide: false
};

const DEFAULT_COMMIT_OPTIONS: RouteCopyCommitOptions = {
  snapEnabled: true,
  snapToleranceMm: 0.06,
  protectDiffCoupling: true,
  overwriteMode: "append",
  keepFixed: false,
  selectCreated: true,
  landingHitToleranceMm: 0.12
};

function extractErrMessage(err: unknown): string {
  if (err && typeof err === "object" && "meta" in err) {
    const meta = (err as { meta?: { detail?: string; message?: string } }).meta;
    if (meta?.detail) return meta.detail;
    if (meta?.message) return meta.message;
  }
  return err instanceof Error ? err.message : String(err);
}

export function RouteCopyView() {
  const { t } = useTranslation("route-copy");
  const { resolvedTheme } = useTheme();
  const isDark = resolvedTheme === "dark";
  const bridgeAvailable = useAppStore((s) => s.bridgeAvailable);

  const canvasRef = useRef<RouteCopyCanvasHandle | null>(null);
  const resizingRef = useRef(false);
  const resizeSeqRef = useRef(0);
  const previewSeqRef = useRef(0);
  const previewTimerRef = useRef<number | null>(null);

  const [isSplitLayout, setIsSplitLayout] = useState(() =>
    typeof window !== "undefined" ? getLogicalWindowWidth() >= SPLIT_BREAKPOINT_PX : false
  );

  // Dual Allegro session state
  const [sessions, setSessions] = useState<AllegroBridgeSession[]>([]);
  const [sourcePort, setSourcePort] = useState<number | null>(null);
  const [targetPort, setTargetPort] = useState<number | null>(null);
  const [sourceBoard, setSourceBoard] = useState<RouteCopyBoardSummary | null>(null);
  const [targetBoard, setTargetBoard] = useState<RouteCopyBoardSummary | null>(null);
  const [refreshing, setRefreshing] = useState(false);

  // Extract settings
  const [extractMode, setExtractMode] = useState<"selection" | "nets" | "component">("selection");
  const [filterCsv, setFilterCsv] = useState("");
  const [includeGndVias, setIncludeGndVias] = useState(true);
  const [gndRadiusMm, setGndRadiusMm] = useState(0.8);
  const [skipFillets, setSkipFillets] = useState(true);
  const [extracting, setExtracting] = useState(false);

  // Active plan & preview state
  const [transform, setTransform] = useState<RouteCopyAlignTransform>(DEFAULT_TRANSFORM);
  const [layerMappings, setLayerMappings] = useState<RouteCopyLayerMappingRule[]>([]);
  const [widthOverrides, setWidthOverrides] = useState<RouteCopyWidthBucketRule[]>([]);
  const [viaMappings, setViaMappings] = useState<RouteCopyViaMappingRule[]>([]);
  const [netMappings, setNetMappings] = useState<RouteCopyNetMappingRule[]>([]);
  const [options, setOptions] = useState<RouteCopyCommitOptions>(DEFAULT_COMMIT_OPTIONS);
  const [preview, setPreview] = useState<RouteCopyPreviewResult | null>(null);

  const [selectedNet, setSelectedNet] = useState<string | null>(null);
  const [unit, setUnit] = useState<"mm" | "mil">("mil");
  const [committing, setCommitting] = useState(false);
  const [undoing, setUndoing] = useState(false);
  const [hasUndo, setHasUndo] = useState(false);

  const [leftTab, setLeftTab] = useState<"extract" | "layers" | "vias" | "nets">("extract");
  const [compactTab, setCompactTab] = useState<"extract" | "layers" | "vias" | "nets" | "preview">(
    "extract"
  );

  // Refs holding latest plan state for debounced callbacks
  const planStateRef = useRef({
    transform,
    layerMappings,
    widthOverrides,
    viaMappings,
    netMappings,
    options
  });
  planStateRef.current = {
    transform,
    layerMappings,
    widthOverrides,
    viaMappings,
    netMappings,
    options
  };

  useEffect(() => {
    const onResize = () => {
      if (resizingRef.current) return;
      setIsSplitLayout(getLogicalWindowWidth() >= SPLIT_BREAKPOINT_PX);
    };
    window.addEventListener("resize", onResize);
    return () => window.removeEventListener("resize", onResize);
  }, []);

  const runWindowWidthTransition = useCallback(async (nextWide: boolean, persistPref: boolean) => {
    const seq = ++resizeSeqRef.current;
    const backgroundHex = document.documentElement.classList.contains("dark")
      ? "#0a0a0a"
      : "#ffffff";
    if (persistPref) saveWideModePref(WIDE_PREF_TOOL_ID, nextWide);
    setWindowExpandedByTool(nextWide);
    resizingRef.current = true;
    await new Promise<void>((resolve) =>
      window.requestAnimationFrame(() => window.requestAnimationFrame(() => resolve()))
    );
    if (resizeSeqRef.current !== seq) return;
    try {
      await boomflowApi.setWindowSize({
        width: nextWide ? WIDE_WINDOW_WIDTH : COMPACT_WINDOW_WIDTH,
        animate: true,
        durationMs: nextWide ? 185 : 165,
        backgroundHex
      });
    } catch {
      // Browser dev fallback
    } finally {
      if (resizeSeqRef.current === seq) {
        resizingRef.current = false;
        setIsSplitLayout(
          nextWide ? bridgeAvailable || getLogicalWindowWidth() >= SPLIT_BREAKPOINT_PX : false
        );
      }
    }
  }, [bridgeAvailable]);

  useEffect(() => {
    if (loadWideModePref(WIDE_PREF_TOOL_ID) && getLogicalWindowWidth() < SPLIT_BREAKPOINT_PX) {
      void runWindowWidthTransition(true, false);
    } else if (getLogicalWindowWidth() >= SPLIT_BREAKPOINT_PX) {
      setWindowExpandedByTool(true);
      setIsSplitLayout(true);
    }
    return () => {
      resizeSeqRef.current += 1;
      if (previewTimerRef.current !== null) {
        window.clearTimeout(previewTimerRef.current);
      }
    };
  }, [runWindowWidthTransition]);

  const refreshSessions = useCallback(
    async (srcOverride?: number | null, dstOverride?: number | null) => {
      if (!bridgeAvailable) return;
      setRefreshing(true);
      try {
        const res = await boomflowApi.routeCopyGetSessions({
          sourcePort: srcOverride !== undefined ? srcOverride : sourcePort,
          targetPort: dstOverride !== undefined ? dstOverride : targetPort
        });
        setSessions(res.sessions);
        setSourcePort(res.sourcePort);
        setTargetPort(res.targetPort);
        setSourceBoard(res.sourceBoard);
        setTargetBoard(res.targetBoard);
        if (res.targetBoard) {
          setHasUndo(res.targetBoard.hasUndo);
          setUnit(res.targetBoard.units.toLowerCase().includes("millimeter") ? "mm" : "mil");
        }
      } catch (err) {
        toast.error(extractErrMessage(err));
      } finally {
        setRefreshing(false);
      }
    },
    [bridgeAvailable, sourcePort, targetPort]
  );

  useEffect(() => {
    void refreshSessions(null, null);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [bridgeAvailable]);

  const runPreviewNow = useCallback(
    async (
      overrides: Partial<RouteCopyPreviewPayload> = {},
      toastKey?: "reInferred" | "regexApplied"
    ) => {
      const seq = ++previewSeqRef.current;
      const cur = planStateRef.current;
      const req: RouteCopyPreviewPayload = {
        transform: overrides.transform ?? cur.transform,
        layerMappings: overrides.layerMappings ?? cur.layerMappings,
        widthOverrides: overrides.widthOverrides ?? cur.widthOverrides,
        viaMappings: overrides.viaMappings ?? cur.viaMappings,
        netMappings: overrides.netMappings ?? cur.netMappings,
        options: overrides.options ?? cur.options,
        recomputeLayers: overrides.recomputeLayers ?? false,
        recomputeNets: overrides.recomputeNets ?? false,
        regexFind: overrides.regexFind ?? "",
        regexReplace: overrides.regexReplace ?? ""
      };
      try {
        const next = await boomflowApi.routeCopyPreview(req);
        if (previewSeqRef.current !== seq) return;
        setPreview(next);
        setLayerMappings(next.layerMappings);
        setWidthOverrides(next.widthOverrides);
        setViaMappings(next.viaMappings);
        setNetMappings(next.netMappings);
        if (toastKey === "reInferred") toast.success(t("toasts.reInferred"));
        if (toastKey === "regexApplied") toast.success(t("toasts.regexApplied"));
      } catch (err) {
        toast.error(extractErrMessage(err));
      }
    },
    [t]
  );

  const schedulePreview = useCallback(
    (overrides: Partial<RouteCopyPreviewPayload> = {}, delayMs = 60) => {
      if (previewTimerRef.current !== null) {
        window.clearTimeout(previewTimerRef.current);
      }
      previewTimerRef.current = window.setTimeout(() => {
        previewTimerRef.current = null;
        void runPreviewNow(overrides);
      }, delayMs);
    },
    [runPreviewNow]
  );

  const handleExtract = useCallback(async () => {
    if (sourcePort == null || targetPort == null) return;
    setExtracting(true);
    try {
      const res = await boomflowApi.routeCopyExtract({
        sourcePort,
        targetPort,
        mode: extractMode,
        filterCsv: filterCsv.trim(),
        includeGndVias,
        gndRadiusMm,
        skipFillets
      });
      setSourceBoard(res.sourceBoard);
      setTargetBoard(res.targetBoard);
      setHasUndo(res.targetBoard.hasUndo);
      setTransform(res.transform);
      setPreview(res.preview);
      setLayerMappings(res.preview.layerMappings);
      setWidthOverrides(res.preview.widthOverrides);
      setViaMappings(res.preview.viaMappings);
      setNetMappings(res.preview.netMappings);
      setSelectedNet(null);
      toast.success(
        t("toasts.extracted", {
          clines: res.preview.stats.totalClines,
          segs: res.preview.stats.totalSegs,
          vias: res.preview.stats.totalVias,
          ms: res.extractMs
        })
      );
      if (!isSplitLayout) {
        setCompactTab("preview");
      }
      window.requestAnimationFrame(() => canvasRef.current?.fitPreview());
    } catch (err) {
      toast.error(extractErrMessage(err));
    } finally {
      setExtracting(false);
    }
  }, [
    extractMode,
    filterCsv,
    gndRadiusMm,
    includeGndVias,
    isSplitLayout,
    skipFillets,
    sourcePort,
    t,
    targetPort
  ]);

  const handleTransformChange = useCallback(
    (patch: Partial<RouteCopyAlignTransform>, recomputeLayers = false) => {
      const nextTransform = { ...planStateRef.current.transform, ...patch };
      setTransform(nextTransform);
      if (preview) {
        schedulePreview({
          transform: nextTransform,
          recomputeLayers,
          recomputeNets: patch.sourceRefdes !== undefined || patch.targetRefdes !== undefined
        });
      }
    },
    [preview, schedulePreview]
  );

  const handleDragDeltaMm = useCallback(
    (dxMm: number, dyMm: number) => {
      const cur = planStateRef.current.transform;
      const nextTransform: RouteCopyAlignTransform = {
        ...cur,
        offsetXMm: cur.offsetXMm + dxMm,
        offsetYMm: cur.offsetYMm + dyMm
      };
      setTransform(nextTransform);
      if (preview) {
        void runPreviewNow({ transform: nextTransform });
      }
    },
    [preview, runPreviewNow]
  );

  const handleResetAlign = useCallback(() => {
    const nextTransform: RouteCopyAlignTransform = {
      ...planStateRef.current.transform,
      offsetXMm: 0,
      offsetYMm: 0,
      rotationDeg: 0,
      mirrorX: false,
      mirrorY: false,
      flipBoardSide: false
    };
    setTransform(nextTransform);
    if (preview) {
      void runPreviewNow({ transform: nextTransform, recomputeLayers: true });
    }
  }, [preview, runPreviewNow]);

  const handleOptionsChange = useCallback(
    (patch: Partial<RouteCopyCommitOptions>) => {
      const nextOpts = { ...planStateRef.current.options, ...patch };
      setOptions(nextOpts);
      if (preview) {
        schedulePreview({ options: nextOpts });
      }
    },
    [preview, schedulePreview]
  );

  const handleLayerChange = useCallback(
    (sourceLayer: string, targetLayer: string | null) => {
      const next = planStateRef.current.layerMappings.map((r) =>
        r.sourceLayer === sourceLayer ? { ...r, targetLayer } : r
      );
      setLayerMappings(next);
      if (preview) void runPreviewNow({ layerMappings: next });
    },
    [preview, runPreviewNow]
  );

  const handleWidthChange = useCallback(
    (sourceLayer: string, sourceWidthMm: number, targetWidthMm: number | null) => {
      const next = planStateRef.current.widthOverrides.map((r) =>
        r.sourceLayer === sourceLayer && Math.abs(r.sourceWidthMm - sourceWidthMm) < 0.0005
          ? { ...r, targetWidthMm }
          : r
      );
      setWidthOverrides(next);
      if (preview) schedulePreview({ widthOverrides: next }, 120);
    },
    [preview, schedulePreview]
  );

  const handleViaChange = useCallback(
    (sourcePadstack: string, targetPadstack: string | null) => {
      const next = planStateRef.current.viaMappings.map((r) =>
        r.sourcePadstack === sourcePadstack
          ? { ...r, targetPadstack, status: targetPadstack ? "matched" : "skip" }
          : r
      );
      setViaMappings(next);
      if (preview) void runPreviewNow({ viaMappings: next });
    },
    [preview, runPreviewNow]
  );

  const handleNetChange = useCallback(
    (sourceNet: string, action: "map" | "dummy" | "skip", targetNet: string | null) => {
      const next = planStateRef.current.netMappings.map((r) =>
        r.sourceNet === sourceNet
          ? { ...r, action, targetNet, matchSource: "manual", confidence: action === "map" ? 1 : 0 }
          : r
      );
      setNetMappings(next);
      if (preview) void runPreviewNow({ netMappings: next });
    },
    [preview, runPreviewNow]
  );

  const handleCommit = useCallback(async () => {
    if (!preview || targetPort == null) return;
    setCommitting(true);
    try {
      const cur = planStateRef.current;
      const res = await boomflowApi.routeCopyCommit({
        transform: cur.transform,
        layerMappings: cur.layerMappings,
        widthOverrides: cur.widthOverrides,
        viaMappings: cur.viaMappings,
        netMappings: cur.netMappings,
        options: cur.options,
        recomputeLayers: false,
        recomputeNets: false,
        regexFind: "",
        regexReplace: ""
      });
      setHasUndo(res.hasUndo);
      const totalFailed = res.failedClines + res.failedVias;
      if (totalFailed > 0) {
        toast.warning(
          t("toasts.committedWithWarn", {
            clines: res.createdClines,
            vias: res.createdVias,
            failed: totalFailed
          })
        );
      } else {
        toast.success(
          t("toasts.committed", {
            clines: res.createdClines,
            segs: res.createdSegs,
            vias: res.createdVias,
            ms: res.elapsedMs
          })
        );
      }
    } catch (err) {
      toast.error(extractErrMessage(err));
    } finally {
      setCommitting(false);
    }
  }, [preview, t, targetPort]);

  const handleUndo = useCallback(async () => {
    if (targetPort == null) return;
    setUndoing(true);
    try {
      const res = await boomflowApi.routeCopyUndo({ targetPort });
      setHasUndo(res.hasUndo);
      toast.success(t("toasts.undone", { count: res.removedCount }));
    } catch (err) {
      toast.error(extractErrMessage(err));
    } finally {
      setUndoing(false);
    }
  }, [t, targetPort]);

  const handleFocusTarget = useCallback(async () => {
    if (targetPort == null || !preview) return;
    try {
      await boomflowApi.routeCopyFocusBbox({
        port: targetPort,
        bboxMm: preview.previewBboxMm
      });
    } catch (err) {
      toast.error(extractErrMessage(err));
    }
  }, [preview, targetPort]);

  const handleSwapPorts = useCallback(() => {
    if (sourcePort == null || targetPort == null || sourcePort === targetPort) return;
    setPreview(null);
    void refreshSessions(targetPort, sourcePort);
  }, [refreshSessions, sourcePort, targetPort]);

  const sameBoard = sourcePort != null && targetPort != null && sourcePort === targetPort;
  const canExtract = sourcePort != null && targetPort != null && !refreshing;
  const isPickMode = extractMode === "selection";
  const extractBtnLabel = extracting
    ? isPickMode
      ? t("actions.extracting")
      : t("actions.extractingFilter")
    : preview
      ? isPickMode
        ? t("actions.reExtract")
        : t("actions.reExtractFilter")
      : isPickMode
        ? t("actions.extract")
        : t("actions.extractFilter");

  const renderExtractAlign = (
    <ExtractAlignPanel
      sourceBoard={sourceBoard}
      targetBoard={targetBoard}
      extractMode={extractMode}
      onExtractModeChange={setExtractMode}
      filterCsv={filterCsv}
      onFilterCsvChange={setFilterCsv}
      includeGndVias={includeGndVias}
      onIncludeGndViasChange={setIncludeGndVias}
      gndRadiusMm={gndRadiusMm}
      onGndRadiusMmChange={setGndRadiusMm}
      skipFillets={skipFillets}
      onSkipFilletsChange={setSkipFillets}
      extracting={extracting}
      hasExtracted={Boolean(preview)}
      transform={transform}
      onTransformChange={handleTransformChange}
      onResetAlign={handleResetAlign}
      options={options}
      onOptionsChange={handleOptionsChange}
    />
  );

  const renderLayers = (
    <LayersWidthsPanel
      targetBoard={targetBoard}
      layerMappings={layerMappings}
      widthOverrides={widthOverrides}
      unit={unit}
      onLayerChange={handleLayerChange}
      onAutoRemapLayers={() => {
        if (preview) void runPreviewNow({ recomputeLayers: true });
      }}
      onWidthChange={handleWidthChange}
    />
  );

  const renderVias = (
    <ViasPanel
      targetBoard={targetBoard}
      viaMappings={viaMappings}
      unit={unit}
      onViaChange={handleViaChange}
    />
  );

  const renderNets = (
    <NetsPanel
      targetBoard={targetBoard}
      netMappings={netMappings}
      selectedNet={selectedNet}
      onSelectNet={setSelectedNet}
      onNetChange={handleNetChange}
      onReInferNets={() => {
        if (preview) void runPreviewNow({ recomputeNets: true }, "reInferred");
      }}
      onApplyRegex={(find, replace) => {
        if (preview) {
          void runPreviewNow({ regexFind: find, regexReplace: replace }, "regexApplied");
        }
      }}
    />
  );

  const renderCanvas = (
    <RouteCopyCanvas
      ref={canvasRef}
      preview={preview}
      isDark={isDark}
      unit={unit}
      selectedNet={selectedNet}
      canExtract={canExtract}
      extracting={extracting}
      extractLabel={extractBtnLabel}
      onExtract={() => void handleExtract()}
      onSelectNet={setSelectedNet}
      onDragDeltaMm={handleDragDeltaMm}
      onUnitChange={setUnit}
    />
  );

  const renderActionFooter = (
    <div className="flex items-center gap-1.5 border-t border-border pt-2">
      <Button
        size="sm"
        variant={preview ? "outline" : "default"}
        className="flex-1"
        disabled={!canExtract || extracting}
        onClick={() => void handleExtract()}
      >
        <IconPlaceholder
          lucide={extracting ? "Loader2" : isPickMode ? "MousePointerClick" : "RefreshCw"}
          hugeicons={extracting ? "Loading03Icon" : isPickMode ? "Cursor02Icon" : "RefreshIcon"}
          remixicon={extracting ? "RiLoader4Line" : isPickMode ? "RiCursorLine" : "RiRefreshLine"}
          className={cn("size-3.5", extracting && "animate-spin")}
        />
        <span>{extractBtnLabel}</span>
      </Button>
      <Button
        size="sm"
        variant={preview ? "default" : "secondary"}
        className="flex-1"
        disabled={!preview || committing || targetPort == null}
        onClick={() => void handleCommit()}
      >
        <IconPlaceholder
          lucide={committing ? "Loader2" : "Check"}
          hugeicons={committing ? "Loading03Icon" : "Tick02Icon"}
          remixicon={committing ? "RiLoader4Line" : "RiCheckLine"}
          className={cn("size-3.5", committing && "animate-spin")}
        />
        <span>{committing ? t("actions.committing") : t("actions.commit")}</span>
      </Button>
      <Button
        size="icon-sm"
        variant="outline"
        title={t("actions.undoTitle")}
        disabled={!hasUndo || undoing || targetPort == null}
        onClick={() => void handleUndo()}
      >
        <IconPlaceholder
          lucide={undoing ? "Loader2" : "Undo2"}
          hugeicons={undoing ? "Loading03Icon" : "Undo02Icon"}
          remixicon={undoing ? "RiLoader4Line" : "RiArrowGoBackLine"}
          className={cn("size-3.5", undoing && "animate-spin")}
        />
      </Button>
    </div>
  );

  const formatSessionLabel = (s: AllegroBridgeSession) =>
    `${s.designName || "Allegro"} (:${s.port})`;

  return (
    <div className="flex min-h-0 flex-1 flex-col gap-2.5">
      {/* Top Dual-Allegro Connection Bar ONLY (strictly sm tier, zero competing primary buttons) */}
      <div
        className={cn(
          "flex items-center justify-between gap-2 border border-border bg-card px-2.5 py-2",
          SHADCN_PANEL_RADIUS
        )}
      >
        <div className="grid min-w-0 flex-1 grid-cols-[minmax(0,1fr)_auto_minmax(0,1fr)_auto] items-center gap-1.5 md:flex md:flex-wrap md:items-center md:gap-2">
          <div className="flex min-w-0 items-center gap-1.5">
            {isSplitLayout && (
              <span className="shrink-0 text-xs font-medium text-muted-foreground">
                {t("header.source")}
              </span>
            )}
            <Select
              value={sourcePort != null ? String(sourcePort) : undefined}
              onValueChange={(v) => {
                const nextPort = Number(v);
                setPreview(null);
                void refreshSessions(nextPort, targetPort);
              }}
              disabled={sessions.length === 0 || refreshing}
            >
              <SelectTrigger size="sm" className="min-w-0 w-full md:w-48">
                <SelectValue placeholder={t("header.selectSource")} />
              </SelectTrigger>
              <SelectContent>
                {sessions.map((s) => (
                  <SelectItem key={`src-${s.port}`} value={String(s.port)}>
                    {formatSessionLabel(s)}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          </div>

          <Button
            size="icon-sm"
            variant="ghost"
            title={t("header.swap")}
            disabled={sameBoard || sessions.length < 2 || refreshing}
            onClick={handleSwapPorts}
          >
            <IconPlaceholder
              lucide="ArrowLeftRight"
              hugeicons="ArrowLeftRightIcon"
              remixicon="RiArrowLeftRightLine"
              className="size-3.5"
            />
          </Button>

          <div className="flex min-w-0 items-center gap-1.5">
            {isSplitLayout && (
              <span className="shrink-0 text-xs font-medium text-muted-foreground">
                {t("header.target")}
              </span>
            )}
            <Select
              value={targetPort != null ? String(targetPort) : undefined}
              onValueChange={(v) => {
                const nextPort = Number(v);
                setPreview(null);
                void refreshSessions(sourcePort, nextPort);
              }}
              disabled={sessions.length === 0 || refreshing}
            >
              <SelectTrigger size="sm" className="min-w-0 w-full md:w-48">
                <SelectValue placeholder={t("header.selectTarget")} />
              </SelectTrigger>
              <SelectContent>
                {sessions.map((s) => (
                  <SelectItem key={`dst-${s.port}`} value={String(s.port)}>
                    {formatSessionLabel(s)}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          </div>

          <Button
            size="icon-sm"
            variant="outline"
            title={t("header.refresh")}
            disabled={refreshing}
            onClick={() => void refreshSessions(sourcePort, targetPort)}
          >
            <IconPlaceholder
              lucide={refreshing ? "Loader2" : "RefreshCw"}
              hugeicons={refreshing ? "Loading03Icon" : "RefreshIcon"}
              remixicon={refreshing ? "RiLoader4Line" : "RiRefreshLine"}
              className={cn("size-3.5", refreshing && "animate-spin")}
            />
          </Button>

          {sameBoard && isSplitLayout && (
            <Badge variant="secondary">{t("header.sameBoardBadge")}</Badge>
          )}
        </div>

        <div className="flex shrink-0 items-center gap-1.5">
          {preview && (
            <Button
              size={isSplitLayout ? "sm" : "icon-sm"}
              variant="outline"
              title={t("actions.focusTarget")}
              onClick={() => void handleFocusTarget()}
            >
              <IconPlaceholder
                lucide="Crosshair"
                hugeicons="Target01Icon"
                remixicon="RiCrosshair2Line"
                className="size-3.5"
              />
              {isSplitLayout && <span>{t("actions.focusTarget")}</span>}
            </Button>
          )}
          <Button
            size="icon-sm"
            variant="ghost"
            title={isSplitLayout ? t("header.collapse") : t("header.expand")}
            onClick={() => void runWindowWidthTransition(!isSplitLayout, true)}
          >
            <IconPlaceholder
              lucide={isSplitLayout ? "Minimize2" : "Maximize2"}
              hugeicons={isSplitLayout ? "ArrowShrink01Icon" : "ArrowExpand01Icon"}
              remixicon={isSplitLayout ? "RiFullscreenExitLine" : "RiFullscreenLine"}
              className="size-3.5"
            />
          </Button>
        </div>
      </div>

      {/* Session guidance alerts */}
      {sessions.length === 0 && (
        <Alert>
          <AlertDescription className="text-xs">{t("header.noWindowHint")}</AlertDescription>
        </Alert>
      )}
      {sessions.length === 1 && (
        <Alert>
          <AlertDescription className="text-xs">{t("header.singleWindowHint")}</AlertDescription>
        </Alert>
      )}
      {preview && preview.warnings.length > 0 && (
        <Alert variant="destructive">
          <AlertDescription className="text-xs">
            {preview.warnings.slice(0, 3).join(" · ")}
          </AlertDescription>
        </Alert>
      )}

      {/* Main Workbench: Wide 2-Pane Split vs Compact Single-Pane Tabs */}
      {isSplitLayout ? (
        <div className="flex min-h-0 flex-1 gap-2.5">
          {/* Left Control Panel with Unified Sticky Action Footer */}
          <div
            className={cn(
              "flex min-h-0 w-[410px] shrink-0 flex-col gap-2 border border-border bg-card p-2",
              SHADCN_PANEL_RADIUS
            )}
          >
            <Tabs
              value={leftTab}
              onValueChange={(v) => setLeftTab(v as typeof leftTab)}
              className="flex min-h-0 flex-1 flex-col gap-2"
            >
              <TabsList className="grid w-full grid-cols-4">
                <TabsTrigger value="extract">{t("tabs.extractAlign")}</TabsTrigger>
                <TabsTrigger value="layers">{t("tabs.layersWidths")}</TabsTrigger>
                <TabsTrigger value="vias">
                  {t("tabs.vias")}
                  {viaMappings.length > 0 ? ` (${viaMappings.length})` : ""}
                </TabsTrigger>
                <TabsTrigger value="nets">
                  {t("tabs.nets")}
                  {netMappings.length > 0 ? ` (${netMappings.length})` : ""}
                </TabsTrigger>
              </TabsList>
              <TabsContent value="extract" className="mt-0 flex min-h-0 flex-1 flex-col">
                {renderExtractAlign}
              </TabsContent>
              <TabsContent value="layers" className="mt-0 flex min-h-0 flex-1 flex-col">
                {renderLayers}
              </TabsContent>
              <TabsContent value="vias" className="mt-0 flex min-h-0 flex-1 flex-col">
                {renderVias}
              </TabsContent>
              <TabsContent value="nets" className="mt-0 flex min-h-0 flex-1 flex-col">
                {renderNets}
              </TabsContent>
            </Tabs>
            {renderActionFooter}
          </div>

          {/* Right 2D Interactive Overlay Canvas */}
          <div className="flex min-h-0 min-w-0 flex-1 flex-col">{renderCanvas}</div>
        </div>
      ) : (
        <div
          className={cn(
            "flex min-h-0 flex-1 flex-col gap-2 border border-border bg-card p-2",
            SHADCN_PANEL_RADIUS
          )}
        >
          <Tabs
            value={compactTab}
            onValueChange={(v) => setCompactTab(v as typeof compactTab)}
            className="flex min-h-0 flex-1 flex-col gap-2"
          >
            <TabsList className="grid w-full grid-cols-5">
              <TabsTrigger value="extract">{t("tabs.extractAlign")}</TabsTrigger>
              <TabsTrigger value="layers">{t("tabs.layersWidths")}</TabsTrigger>
              <TabsTrigger value="vias">{t("tabs.vias")}</TabsTrigger>
              <TabsTrigger value="nets">{t("tabs.nets")}</TabsTrigger>
              <TabsTrigger value="preview">{t("tabs.preview")}</TabsTrigger>
            </TabsList>
            <TabsContent value="extract" className="mt-0 flex min-h-0 flex-1 flex-col">
              {renderExtractAlign}
            </TabsContent>
            <TabsContent value="layers" className="mt-0 flex min-h-0 flex-1 flex-col">
              {renderLayers}
            </TabsContent>
            <TabsContent value="vias" className="mt-0 flex min-h-0 flex-1 flex-col">
              {renderVias}
            </TabsContent>
            <TabsContent value="nets" className="mt-0 flex min-h-0 flex-1 flex-col">
              {renderNets}
            </TabsContent>
            <TabsContent value="preview" className="mt-0 flex min-h-0 flex-1 flex-col">
              {renderCanvas}
            </TabsContent>
          </Tabs>
          {renderActionFooter}
        </div>
      )}
    </div>
  );
}
