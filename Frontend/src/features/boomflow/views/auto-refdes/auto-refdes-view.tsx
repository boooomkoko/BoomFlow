import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { toast } from "sonner";

import { Alert, AlertDescription } from "@/components/ui/alert";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import {
  Card,
  CardAction,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle
} from "@/components/ui/card";
import { IconPlaceholder } from "@/components/ui/icons/icon-placeholder";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { boomflowApi } from "@/features/boomflow/api/boomflow-api";
import { COMPACT_WINDOW_WIDTH } from "@/features/boomflow/constants";
import type { AutoRefDesItemResult, AutoRefDesOptions } from "@/features/boomflow/generated";
import { useAppStore } from "@/features/boomflow/store";
import { useAutoRefDesStore } from "@/features/boomflow/stores/auto-refdes-store";
import {
  getLogicalWindowWidth,
  loadWideModePref,
  saveWideModePref,
  setWindowExpandedByTool
} from "@/features/boomflow/utils";
import { AutoRefDesControlsPanel } from "@/features/boomflow/views/auto-refdes/auto-refdes-controls-panel";
import type { AutoRefDesPresetId } from "@/features/boomflow/views/auto-refdes/auto-refdes-presets";
import { AutoRefDesResultsPanel } from "@/features/boomflow/views/auto-refdes/auto-refdes-results-panel";
import { AutoRefDesTextBlockDialog } from "@/features/boomflow/views/auto-refdes/auto-refdes-textblock-dialog";
import { cn } from "@/lib/utils";

const WIDE_WINDOW_WIDTH = 860;
const SPLIT_BREAKPOINT_PX = 740;
const WIDE_PREF_TOOL_ID = "auto-refdes";

function extractErrMessage(err: unknown): string {
  if (err && typeof err === "object" && "meta" in err) {
    const meta = (err as { meta?: { detail?: string; message?: string } }).meta;
    if (meta?.detail) return meta.detail;
    if (meta?.message) return meta.message;
  }
  return err instanceof Error ? err.message : String(err);
}

const LINK_CYCLE: Array<"OFF" | "TOP" | "BOTTOM" | "BOTH"> = ["OFF", "TOP", "BOTTOM", "BOTH"];

function targetLayerToDljlSel(targetLayer: string): string {
  const u = targetLayer.toUpperCase();
  if (u.includes("ASSEMBLY_BOTTOM")) return "Ref_Ass_Bot";
  if (u.includes("ASSEMBLY_TOP")) return "Ref_Ass_Top";
  if (u.includes("SILKSCREEN_BOTTOM")) return "Ref_Silk_Bot";
  return "Ref_Silk_Top";
}

export function AutoRefDesView() {
  const { t } = useTranslation("auto-refdes");
  const bridgeAvailable = useAppStore((s) => s.bridgeAvailable);
  const allegroReady = useAppStore((s) => Boolean(s.bridgeStatus?.bridgeReady));

  const options = useAutoRefDesStore((s) => s.options);
  const activePreset = useAutoRefDesStore((s) => s.activePreset);
  const result = useAutoRefDesStore((s) => s.result);
  const selectedRefdes = useAutoRefDesStore((s) => s.selectedRefdes);
  const setOptions = useAutoRefDesStore((s) => s.setOptions);
  const applyPreset = useAutoRefDesStore((s) => s.applyPreset);
  const resetOptions = useAutoRefDesStore((s) => s.resetOptions);
  const setResult = useAutoRefDesStore((s) => s.setResult);
  const setSelectedRefdes = useAutoRefDesStore((s) => s.setSelectedRefdes);

  const [scanning, setScanning] = useState(false);
  const [planState, setPlanState] = useState<"idle" | "preview" | "applied" | "stale">(() =>
    useAutoRefDesStore.getState().result ? "stale" : "idle"
  );
  const [picking, setPicking] = useState(false);
  const [applying, setApplying] = useState(false);
  const [applyingFont, setApplyingFont] = useState(false);
  const [undoing, setUndoing] = useState(false);
  const [tbDialogOpen, setTbDialogOpen] = useState(false);
  const [hasUndo, setHasUndo] = useState(false);
  const [hasSavedView, setHasSavedView] = useState(false);
  const [linkSide, setLinkSide] = useState<"OFF" | "TOP" | "BOTTOM" | "BOTH">("OFF");

  const [compactTab, setCompactTab] = useState<"controls" | "results">("controls");

  // Optional wide split (Parameters left | Results list right; NO inaccurate 2D preview)
  const [isSplitLayout, setIsSplitLayout] = useState(() =>
    typeof window !== "undefined" ? getLogicalWindowWidth() >= SPLIT_BREAKPOINT_PX : false
  );
  const resizingRef = useRef(false);
  const seqRef = useRef(0);
  const viewSyncSeqRef = useRef(0);
  const silentRefreshingRef = useRef(false);

  const handleRefreshBoardSilent = useCallback(async () => {
    if (!allegroReady || silentRefreshingRef.current) return;
    silentRefreshingRef.current = true;
    try {
      const currentOpts = useAutoRefDesStore.getState().options;
      const refreshed = await boomflowApi.autoRefdesScan(currentOpts);
      setResult(refreshed);
      setHasUndo(refreshed.context.hasUndo);
      setHasSavedView(refreshed.context.hasSavedView);
    } finally {
      silentRefreshingRef.current = false;
    }
  }, [allegroReady, setResult]);

  const syncAllegroView = useCallback(
    (targetLayer: string) => {
      if (!allegroReady) return;
      const mySeq = ++viewSyncSeqRef.current;
      void boomflowApi
        .autoRefdesSyncView({ targetLayer })
        .then((res) => {
          if (viewSyncSeqRef.current === mySeq) {
            setHasSavedView(res.hasSavedView);
          }
        })
        .catch(() => {
          // Silent fallback if Allegro is busy or disconnected during quick preset toggling
        });
    },
    [allegroReady]
  );

  useEffect(() => {
    const onResize = () => {
      if (resizingRef.current) return;
      setIsSplitLayout(getLogicalWindowWidth() >= SPLIT_BREAKPOINT_PX);
    };
    window.addEventListener("resize", onResize);
    return () => window.removeEventListener("resize", onResize);
  }, []);

  const runWindowWidthTransition = useCallback(
    async (nextWide: boolean, persistPref: boolean) => {
      const seq = ++seqRef.current;
      const backgroundHex = document.documentElement.classList.contains("dark")
        ? "#0a0a0a"
        : "#ffffff";
      if (persistPref) saveWideModePref(WIDE_PREF_TOOL_ID, nextWide);
      setWindowExpandedByTool(nextWide);
      resizingRef.current = true;
      await new Promise<void>((resolve) =>
        window.requestAnimationFrame(() => window.requestAnimationFrame(() => resolve()))
      );
      if (seqRef.current !== seq) return;
      try {
        await boomflowApi.setWindowSize({
          width: nextWide ? WIDE_WINDOW_WIDTH : COMPACT_WINDOW_WIDTH,
          animate: true,
          durationMs: nextWide ? 185 : 165,
          backgroundHex
        });
      } catch {
        // Browser dev fallback
      }
      if (seqRef.current !== seq) return;
      resizingRef.current = false;
      setIsSplitLayout(
        nextWide ? bridgeAvailable || getLogicalWindowWidth() >= SPLIT_BREAKPOINT_PX : false
      );
    },
    [bridgeAvailable]
  );

  useEffect(() => {
    if (loadWideModePref(WIDE_PREF_TOOL_ID) && getLogicalWindowWidth() < SPLIT_BREAKPOINT_PX) {
      void runWindowWidthTransition(true, false);
    } else if (getLogicalWindowWidth() >= SPLIT_BREAKPOINT_PX) {
      setWindowExpandedByTool(true);
      setIsSplitLayout(true);
    }
    return () => {
      seqRef.current += 1;
      void boomflowApi.autoRefdesDljlExit().catch(() => {});
    };
  }, [runWindowWidthTransition]);

  const handleChangeOptions = useCallback(
    (patch: Partial<AutoRefDesOptions>) => {
      setOptions(patch);
      const merged = { ...useAutoRefDesStore.getState().options, ...patch };
      if (useAutoRefDesStore.getState().result) {
        setPlanState("stale");
      } else if (patch.fontMode === "block" && allegroReady) {
        void handleRefreshBoardSilent().catch(() => {});
      }
      if (patch.targetLayer !== undefined) {
        syncAllegroView(merged.targetLayer);
      }
    },
    [allegroReady, handleRefreshBoardSilent, setOptions, syncAllegroView]
  );

  const handleApplyPreset = useCallback(
    (preset: AutoRefDesPresetId) => {
      const next = applyPreset(preset);
      if (useAutoRefDesStore.getState().result) {
        setPlanState("stale");
      }
      syncAllegroView(next.targetLayer);
    },
    [applyPreset, syncAllegroView]
  );

  const handleResetDefaults = useCallback(() => {
    resetOptions();
    const next = useAutoRefDesStore.getState().options;
    if (useAutoRefDesStore.getState().result) {
      setPlanState("stale");
    }
    syncAllegroView(next.targetLayer);
  }, [resetOptions, syncAllegroView]);

  const handlePreviewScan = useCallback(async () => {
    if (!allegroReady) return;
    setScanning(true);
    try {
      const currentOpts = useAutoRefDesStore.getState().options;
      const solved = await boomflowApi.autoRefdesScan(currentOpts);
      setResult(solved);
      setPlanState("preview");
      setHasUndo(solved.context.hasUndo);
      setHasSavedView(solved.context.hasSavedView);
      const ls = solved.context.linkSide.toUpperCase();
      if (ls === "TOP" || ls === "BOTTOM" || ls === "BOTH" || ls === "OFF") {
        setLinkSide(ls);
      }
      toast.success(
        t("toast.scanDone", {
          clean: solved.stats.placedClean + solved.stats.placedInside + solved.stats.angleFixed,
          fallback: solved.stats.fallbackCenter,
          ms: solved.stats.solveMs
        })
      );
    } catch (err) {
      toast.error(extractErrMessage(err));
    } finally {
      setScanning(false);
    }
  }, [allegroReady, setResult, t]);

  const handlePickInAllegro = useCallback(async () => {
    if (!allegroReady) return;
    setPicking(true);
    try {
      const picked = await boomflowApi.autoRefdesPick();
      if (picked.count > 0) {
        handleChangeOptions({
          scopeMode: "selected",
          selectedRefdes: picked.refdesList
        });
        toast.success(t("toast.pickDone", { count: picked.count }));
      } else {
        toast.info(t("toast.pickEmpty"));
      }
    } catch (err) {
      toast.error(extractErrMessage(err));
    } finally {
      setPicking(false);
    }
  }, [allegroReady, handleChangeOptions, t]);

  const handleRunPlace = useCallback(async () => {
    if (!allegroReady) return;
    setApplying(true);
    try {
      const currentOpts = useAutoRefDesStore.getState().options;
      const useCachedPreview = planState === "preview";
      const { solve, apply } = await boomflowApi.autoRefdesRun({
        options: currentOpts,
        useCachedPreview
      });
      setResult(solve);
      setHasUndo(apply.canUndo);
      setHasSavedView(apply.hasSavedView);
      const totalChanged = apply.appliedCount + apply.createdCount + apply.removedCount;
      if (totalChanged === 0 && apply.failedCount > 0) {
        setPlanState("preview");
        toast.error(t("toast.applyFailedAll", { failed: apply.failedCount }));
      } else {
        setPlanState("applied");
        if (apply.failedCount > 0) {
          toast.warning(
            t("toast.applyPartial", {
              applied: apply.appliedCount,
              created: apply.createdCount,
              failed: apply.failedCount,
              ms: apply.durationMs
            })
          );
        } else {
          toast.success(
            apply.removedCount > 0
              ? t("toast.applyDoneWithRemoved", {
                  applied: apply.appliedCount,
                  removed: apply.removedCount,
                  created: apply.createdCount,
                  ms: apply.durationMs
                })
              : t("toast.applyDone", {
                  applied: apply.appliedCount,
                  created: apply.createdCount,
                  ms: apply.durationMs
                })
          );
        }
      }
    } catch (err) {
      toast.error(extractErrMessage(err));
    } finally {
      setApplying(false);
    }
  }, [allegroReady, planState, setResult, t]);

  const handleApplyFontOnly = useCallback(async () => {
    if (!allegroReady) return;
    setApplyingFont(true);
    try {
      const currentOpts = useAutoRefDesStore.getState().options;
      const useCachedPreview = planState === "preview";
      const { solve, apply } = await boomflowApi.autoRefdesRunFontOnly({
        options: currentOpts,
        useCachedPreview
      });
      setResult(solve);
      setHasUndo(apply.canUndo);
      setHasSavedView(apply.hasSavedView);
      const tbLabel =
        apply.resolvedTextBlock !== null ? `TB#${apply.resolvedTextBlock}` : "";
      if (apply.appliedCount === 0 && apply.failedCount > 0) {
        toast.error(t("toast.applyFailedAll", { failed: apply.failedCount }));
      } else {
        setPlanState("applied");
        if (apply.failedCount > 0) {
          toast.warning(
            t("toast.applyPartial", {
              applied: apply.appliedCount,
              created: 0,
              failed: apply.failedCount,
              ms: apply.durationMs
            })
          );
        } else {
          toast.success(
            t("toast.applyFontDone", {
              applied: apply.appliedCount,
              tb: tbLabel,
              ms: apply.durationMs
            })
          );
        }
      }
    } catch (err) {
      toast.error(extractErrMessage(err));
    } finally {
      setApplyingFont(false);
    }
  }, [allegroReady, planState, setResult, t]);

  const handleUndo = useCallback(async () => {
    if (!allegroReady) return;
    setUndoing(true);
    try {
      const res = await boomflowApi.autoRefdesUndo();
      setHasUndo(res.canUndo);
      if (useAutoRefDesStore.getState().result) {
        setPlanState("stale");
      }
      toast.success(
        t("toast.undoDone", {
          restored: res.restoredCount,
          deleted: res.deletedCreatedCount
        })
      );
    } catch (err) {
      toast.error(extractErrMessage(err));
    } finally {
      setUndoing(false);
    }
  }, [allegroReady, t]);

  const handleFocusItem = useCallback(
    async (item: AutoRefDesItemResult) => {
      setSelectedRefdes(item.refdes);
      if (!allegroReady) return;
      try {
        const cx = (item.newInkBox[0] + item.newInkBox[2]) * 0.5;
        const cy = (item.newInkBox[1] + item.newInkBox[3]) * 0.5;
        const res = await boomflowApi.autoRefdesFocus({
          refdes: item.refdes,
          side: item.side,
          x: cx,
          y: cy,
          autoSwitchLayer: true,
          targetLayer: item.targetLayer
        });
        setHasSavedView(res.hasSavedView);
      } catch (err) {
        toast.error(extractErrMessage(err));
      }
    },
    [allegroReady, setSelectedRefdes]
  );

  const handleDragItem = useCallback(
    async (item: AutoRefDesItemResult) => {
      setSelectedRefdes(item.refdes);
      if (!allegroReady) return;
      try {
        const res = await boomflowApi.autoRefdesDljlLocatePlace({
          refdes: item.refdes,
          layerSel: targetLayerToDljlSel(item.targetLayer)
        });
        if (res.found) {
          toast.success(t("toast.locateStarted", { refdes: item.refdes }));
        } else {
          toast.error(t("toast.locateNotFound", { refdes: item.refdes }));
        }
      } catch (err) {
        toast.error(extractErrMessage(err));
      }
    },
    [allegroReady, setSelectedRefdes, t]
  );

  const handleCycleLinks = useCallback(async () => {
    if (!allegroReady) return;
    const nextIdx = (LINK_CYCLE.indexOf(linkSide) + 1) % LINK_CYCLE.length;
    const nextSide = LINK_CYCLE[nextIdx];
    try {
      const res = await boomflowApi.autoRefdesToggleLinks({ side: nextSide });
      setLinkSide(nextSide);
      if (nextSide !== "OFF") {
        setHasSavedView(true);
      }
      toast.success(t("toast.linksUpdated", { side: res.side, count: res.linkCount }));
    } catch (err) {
      toast.error(extractErrMessage(err));
    }
  }, [allegroReady, linkSide, t]);

  const handleRestoreView = useCallback(async () => {
    if (!allegroReady) return;
    try {
      const res = await boomflowApi.autoRefdesClearOverlay({ restoreView: true });
      setHasSavedView(res.hasSavedView);
      setLinkSide("OFF");
      toast.success(t("toast.viewRestored"));
    } catch (err) {
      toast.error(extractErrMessage(err));
    }
  }, [allegroReady, t]);

  const linkButtonLabel = useMemo(() => {
    switch (linkSide) {
      case "TOP":
        return t("actions.linksTop");
      case "BOTTOM":
        return t("actions.linksBottom");
      case "BOTH":
        return t("actions.linksBoth");
      default:
        return t("actions.linksOff");
    }
  }, [linkSide, t]);

  const applyableCount = useMemo(
    () => (result ? result.items.filter((it) => it.willApply).length : 0),
    [result]
  );

  const fontOnlyReady =
    options.fontMode === "auto" ||
    options.fontMode === "custom" ||
    (options.fontMode === "block" && options.textBlockId !== null) ||
    (options.targetLayer.startsWith("assy_") && options.assyFitInsideBody);

  const busy = scanning || applying || applyingFont || undoing || picking;

  const controlsElement = (
    <AutoRefDesControlsPanel
      options={options}
      activePreset={activePreset}
      textBlocks={result?.context.textBlocks ?? []}
      picking={picking}
      disabled={!allegroReady || busy}
      onChangeOptions={handleChangeOptions}
      onApplyPreset={handleApplyPreset}
      onPickInAllegro={handlePickInAllegro}
      onResetDefaults={handleResetDefaults}
      onOpenTextBlockManager={() => {
        setTbDialogOpen(true);
        if (!result && allegroReady && !busy) {
          void handleRefreshBoardSilent().catch(() => {});
        }
      }}
    />
  );

  const resultsElement = (
    <AutoRefDesResultsPanel
      items={result?.items ?? []}
      selectedRefdes={selectedRefdes}
      allegroReady={allegroReady}
      onFocusItem={handleFocusItem}
      onDragItem={handleDragItem}
    />
  );

  return (
    <div className="flex min-h-0 flex-1 flex-col gap-3">
      {/* Top Workbench Action Header Card */}
      <Card size="sm">
        <CardHeader>
          <CardTitle className="flex flex-wrap items-center gap-2 text-sm">
            <IconPlaceholder
              lucide="Sparkles"
              hugeicons="SparklesIcon"
              remixicon="RiSparklingLine"
              className="size-4 text-primary"
            />
            <span>{t("title")}</span>
            {result && (
              <Badge variant="outline" className="font-mono text-[11px]">
                {result.context.designName} · {result.context.units}
              </Badge>
            )}
          </CardTitle>
          <CardDescription className="text-xs">
            {result
              ? t("stats.timing", {
                  exportMs: result.stats.exportMs,
                  solveMs: result.stats.solveMs
                })
              : t("subtitle")}
          </CardDescription>
          <CardAction>
            <Button
              type="button"
              size="icon-sm"
              variant="ghost"
              title={isSplitLayout ? t("actions.collapseCompact") : t("actions.expandWide")}
              onClick={() => void runWindowWidthTransition(!isSplitLayout, true)}
            >
              <IconPlaceholder
                lucide={isSplitLayout ? "Minimize2" : "Maximize2"}
                hugeicons={isSplitLayout ? "ArrowShrink01Icon" : "ArrowExpand01Icon"}
                remixicon={isSplitLayout ? "RiFullscreenExitLine" : "RiFullscreenLine"}
                className="size-4"
              />
            </Button>
          </CardAction>
        </CardHeader>

        <CardContent className="space-y-2.5">
          {!allegroReady && (
            <Alert>
              <AlertDescription className="text-xs">{t("offlineNotice")}</AlertDescription>
            </Alert>
          )}

          {/* Primary Action Bar (uniform sm tier): 1-click Place + Optional Dry-Run Preview + Font-Only + Undo */}
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex flex-wrap items-center gap-1.5">
              <Button
                type="button"
                size="sm"
                variant="default"
                disabled={
                  !allegroReady ||
                  busy ||
                  (planState === "preview" && applyableCount === 0)
                }
                title={
                  planState === "preview"
                    ? t("actions.applyPreviewHint")
                    : t("actions.runPlaceHint")
                }
                onClick={handleRunPlace}
              >
                <IconPlaceholder
                  lucide={applying ? "Loader2" : planState === "preview" ? "Check" : "Zap"}
                  hugeicons={
                    applying
                      ? "Loading03Icon"
                      : planState === "preview"
                        ? "Tick02Icon"
                        : "ZapIcon"
                  }
                  remixicon={
                    applying
                      ? "RiLoader4Line"
                      : planState === "preview"
                        ? "RiCheckLine"
                        : "RiFlashlightLine"
                  }
                  className={cn("size-3.5", applying && "animate-spin")}
                />
                <span>
                  {applying
                    ? t("actions.runningPlace")
                    : planState === "preview"
                      ? `${t("actions.applyPreview")}${applyableCount > 0 ? ` (${applyableCount})` : ""}`
                      : t("actions.runPlace")}
                </span>
              </Button>

              <Button
                type="button"
                size="sm"
                variant="outline"
                disabled={!allegroReady || busy}
                title={t("actions.previewScanHint")}
                onClick={handlePreviewScan}
              >
                <IconPlaceholder
                  lucide={scanning ? "Loader2" : "Search"}
                  hugeicons={scanning ? "Loading03Icon" : "Search01Icon"}
                  remixicon={scanning ? "RiLoader4Line" : "RiSearchLine"}
                  className={cn("size-3.5", scanning && "animate-spin")}
                />
                <span>{scanning ? t("actions.previewing") : t("actions.previewScan")}</span>
              </Button>

              <Button
                type="button"
                size="sm"
                variant="secondary"
                disabled={!allegroReady || busy || !fontOnlyReady}
                title={t("actions.applyFontOnlyHint")}
                onClick={handleApplyFontOnly}
              >
                <IconPlaceholder
                  lucide={applyingFont ? "Loader2" : "Type"}
                  hugeicons={applyingFont ? "Loading03Icon" : "TextFontIcon"}
                  remixicon={applyingFont ? "RiLoader4Line" : "RiFontSize2"}
                  className={cn("size-3.5", applyingFont && "animate-spin")}
                />
                <span>{applyingFont ? t("actions.applyingFont") : t("actions.applyFontOnly")}</span>
              </Button>

              <Button
                type="button"
                size="sm"
                variant="outline"
                disabled={!allegroReady || busy || !hasUndo}
                onClick={handleUndo}
              >
                <IconPlaceholder
                  lucide={undoing ? "Loader2" : "Undo2"}
                  hugeicons={undoing ? "Loading03Icon" : "Undo02Icon"}
                  remixicon={undoing ? "RiLoader4Line" : "RiArrowGoBackLine"}
                  className={cn("size-3.5", undoing && "animate-spin")}
                />
                <span>{undoing ? t("actions.undoing") : t("actions.undo")}</span>
              </Button>
            </div>

            <div className="flex flex-wrap items-center gap-1.5">
              <Button
                type="button"
                size="sm"
                variant={linkSide !== "OFF" ? "secondary" : "outline"}
                disabled={!allegroReady || busy}
                onClick={handleCycleLinks}
              >
                <IconPlaceholder
                  lucide={linkSide !== "OFF" ? "Link2" : "Unlink2"}
                  hugeicons={linkSide !== "OFF" ? "Link01Icon" : "Unlink01Icon"}
                  remixicon={linkSide !== "OFF" ? "RiLinkM" : "RiLinkUnlinkM"}
                  className="size-3.5"
                />
                <span>{linkButtonLabel}</span>
              </Button>

              {(hasSavedView || linkSide !== "OFF") && (
                <Button
                  type="button"
                  size="sm"
                  variant="ghost"
                  disabled={!allegroReady || busy}
                  onClick={handleRestoreView}
                >
                  <IconPlaceholder
                    lucide="Eye"
                    hugeicons="ViewIcon"
                    remixicon="RiEyeLine"
                    className="size-3.5"
                  />
                  <span>{t("actions.restoreView")}</span>
                </Button>
              )}
            </div>
          </div>

          {/* Live Solve KPI Summary Strip */}
          {result && (
            <div className="flex flex-wrap items-center gap-1.5 text-xs">
              {planState === "preview" && (
                <Badge variant="outline" className="text-amber-600 dark:text-amber-400">
                  {t("stats.statePreview")}
                </Badge>
              )}
              {planState === "applied" && (
                <Badge variant="secondary">{t("stats.stateApplied")}</Badge>
              )}
              {planState === "stale" && (
                <Badge variant="outline" className="text-muted-foreground">
                  {t("stats.stateStale")}
                </Badge>
              )}
              <Badge variant="default" className="font-mono">
                {t("stats.cleanRate")}: {result.stats.cleanRatePct.toFixed(1)}%
              </Badge>
              <Badge variant="secondary" className="font-mono">
                {t("stats.placedClean")}: {result.stats.placedClean}
              </Badge>
              {result.stats.placedInside > 0 && (
                <Badge variant="secondary" className="font-mono">
                  {t("stats.placedInside")}: {result.stats.placedInside}
                </Badge>
              )}
              {result.stats.bodyOverflowCount > 0 && (
                <Badge variant="outline" className="font-mono text-amber-600 dark:text-amber-400">
                  {t("stats.bodyOverflow")}: {result.stats.bodyOverflowCount}
                </Badge>
              )}
              {result.stats.angleFixed > 0 && (
                <Badge variant="secondary" className="font-mono">
                  {t("stats.angleFixed")}: {result.stats.angleFixed}
                </Badge>
              )}
              {result.stats.omittedSilk > 0 && (
                <Badge variant="outline" className="font-mono">
                  {t("stats.omittedSilk")}: {result.stats.omittedSilk}
                </Badge>
              )}
              {result.stats.fallbackCenter > 0 && (
                <Badge variant="outline" className="font-mono text-amber-600 dark:text-amber-400">
                  {t("stats.fallbackCenter")}: {result.stats.fallbackCenter}
                </Badge>
              )}
              {result.stats.unplaced > 0 && (
                <Badge variant="destructive" className="font-mono">
                  {t("stats.unplaced")}: {result.stats.unplaced}
                </Badge>
              )}
              {result.stats.crossingCount > 0 && (
                <Badge variant="destructive" className="font-mono">
                  {t("stats.crossings")}: {result.stats.crossingCount}
                </Badge>
              )}
              {result.stats.ripupSwaps > 0 && (
                <Badge variant="outline" className="font-mono">
                  {t("stats.swaps")}: {result.stats.ripupSwaps}
                </Badge>
              )}
              {result.stats.skippedFixed + result.stats.skippedMissing + result.stats.skippedIgnored > 0 && (
                <Badge variant="outline" className="font-mono">
                  {t("stats.skipped")}:{" "}
                  {result.stats.skippedFixed + result.stats.skippedMissing + result.stats.skippedIgnored}
                </Badge>
              )}
            </div>
          )}
        </CardContent>
      </Card>

      {/* Main Content Area: Wide 2-Pane Split (Controls | Results) vs Compact 2-Tab (NO 2D Canvas Preview) */}
      {isSplitLayout ? (
        <div className="grid min-h-0 flex-1 grid-cols-[minmax(300px,360px)_minmax(0,1fr)] gap-3">
          <Card size="sm" className="flex min-h-0 flex-col">
            <CardContent className="flex min-h-0 flex-1 flex-col">
              {controlsElement}
            </CardContent>
          </Card>

          <Card size="sm" className="flex min-h-0 flex-col">
            <CardHeader>
              <CardTitle className="text-xs font-semibold">
                {t("tabs.results")}
                {result ? ` (${result.items.length})` : ""}
              </CardTitle>
            </CardHeader>
            <CardContent className="flex min-h-0 flex-1 flex-col">
              {resultsElement}
            </CardContent>
          </Card>
        </div>
      ) : (
        <Card size="sm" className="flex min-h-0 flex-1 flex-col">
          <CardContent className="flex min-h-0 flex-1 flex-col">
            <Tabs
              value={compactTab}
              onValueChange={(v) => setCompactTab(v as "controls" | "results")}
              className="flex min-h-0 flex-1 flex-col"
            >
              <TabsList className="w-full">
                <TabsTrigger value="controls" className="flex-1">
                  {t("tabs.controls")}
                </TabsTrigger>
                <TabsTrigger value="results" className="flex-1">
                  {t("tabs.results")}
                  {result ? ` (${result.items.length})` : ""}
                </TabsTrigger>
              </TabsList>
              <TabsContent value="controls" className="mt-2 flex min-h-0 flex-1 flex-col">
                {controlsElement}
              </TabsContent>
              <TabsContent value="results" className="mt-2 flex min-h-0 flex-1 flex-col">
                {resultsElement}
              </TabsContent>
            </Tabs>
          </CardContent>
        </Card>
      )}

      <AutoRefDesTextBlockDialog
        open={tbDialogOpen}
        onOpenChange={setTbDialogOpen}
        textBlocks={result?.context.textBlocks ?? []}
        allegroReady={allegroReady}
        onSelectForPlacement={(tbId) =>
          handleChangeOptions({
            fontMode: "block",
            textBlockId: tbId,
            modifySelectedBlock: false
          })
        }
        onBoardMutated={handleRefreshBoardSilent}
      />
    </div>
  );
}
