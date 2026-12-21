import { useCallback, useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { useNavigate } from "react-router-dom";
import { toast } from "sonner";

import { Alert, AlertDescription } from "@/components/ui/alert";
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
import {
  Popover,
  PopoverContent,
  PopoverDescription,
  PopoverHeader,
  PopoverTitle,
  PopoverTrigger
} from "@/components/ui/popover";
import { ScrollArea } from "@/components/ui/scroll-area";
import { Separator } from "@/components/ui/separator";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { boomflowApi } from "@/features/boomflow/api/boomflow-api";
import { COMPACT_WINDOW_WIDTH, SHADCN_CONTROL_RADIUS, SHADCN_ITEM_RADIUS } from "@/features/boomflow/constants";
import { buildToolRoutePath } from "@/features/boomflow/router";
import { useAppStore } from "@/features/boomflow/store";
import {
  useLayerViewStore,
  type SavedLayerSnapshot
} from "@/features/boomflow/stores/layer-view-store";
import {
  getLogicalWindowWidth,
  loadWideModePref,
  saveWideModePref,
  setWindowExpandedByTool
} from "@/features/boomflow/utils";
import { cn } from "@/lib/utils";

import { LayerFilmsPanel } from "./layer-films-panel";
import { LayerHotkeysPanel } from "./layer-hotkeys-panel";
import { LayerStackupPanel } from "./layer-stackup-panel";
import { QUICK_COLOR_PRESETS, type QuickColorPresetItem } from "./layer-view-helpers";

const WIDE_WINDOW_WIDTH = 920;
const SPLIT_BREAKPOINT_PX = 768;
const WIDE_PREF_TOOL_ID = "layer-view";

function extractErrMessage(err: unknown): string {
  if (err && typeof err === "object" && "meta" in err) {
    const meta = (err as { meta?: { detail?: string; message?: string } }).meta;
    if (meta?.detail) return meta.detail;
    if (meta?.message) return meta.message;
  }
  return err instanceof Error ? err.message : String(err);
}

export function LayerView() {
  const { t } = useTranslation("layer-view");
  const navigate = useNavigate();

  const bridgeAvailable = useAppStore((s) => s.bridgeAvailable);
  const allegroReady = useAppStore((s) => Boolean(s.bridgeStatus?.bridgeReady));

  const prefs = useLayerViewStore((s) => s.prefs);
  const context = useLayerViewStore((s) => s.context);
  const hotkeyStatus = useLayerViewStore((s) => s.hotkeyStatus);
  const recordingAction = useLayerViewStore((s) => s.recordingAction);
  const updatePrefs = useLayerViewStore((s) => s.updatePrefs);
  const applyHotkeyPreset = useLayerViewStore((s) => s.applyHotkeyPreset);
  const setBindingShortcut = useLayerViewStore((s) => s.setBindingShortcut);
  const resetDefaultBindings = useLayerViewStore((s) => s.resetDefaultBindings);
  const addSnapshot = useLayerViewStore((s) => s.addSnapshot);
  const removeSnapshot = useLayerViewStore((s) => s.removeSnapshot);
  const setContext = useLayerViewStore((s) => s.setContext);
  const setRecordingAction = useLayerViewStore((s) => s.setRecordingAction);

  const [loadingContext, setLoadingContext] = useState(false);
  const [actionBusy, setActionBusy] = useState(false);
  const [settingUpArtwork, setSettingUpArtwork] = useState(false);
  const [colorPopoverOpen, setColorPopoverOpen] = useState(false);
  const [applyingColor, setApplyingColor] = useState(false);

  const [activeTab, setActiveTab] = useState<"stackup" | "films" | "hotkeys">("stackup");
  const [wideRightTab, setWideRightTab] = useState<"films" | "hotkeys">("films");

  // Responsive layout mode: >= 768px side-by-side split; < 768px full-height native Tabs
  const [isSplitLayout, setIsSplitLayout] = useState(() =>
    typeof window !== "undefined" ? getLogicalWindowWidth() >= SPLIT_BREAKPOINT_PX : false
  );
  const [windowTransition, setWindowTransition] = useState<"expanding" | "collapsing" | null>(null);
  const resizingWindowRef = useRef(false);
  const windowTransitionSeqRef = useRef(0);

  useEffect(() => {
    const onResize = () => {
      if (resizingWindowRef.current) return;
      setIsSplitLayout(getLogicalWindowWidth() >= SPLIT_BREAKPOINT_PX);
    };
    window.addEventListener("resize", onResize);
    return () => window.removeEventListener("resize", onResize);
  }, []);

  const runWindowWidthTransition = useCallback(
    async (nextWide: boolean, persistPref: boolean) => {
      const seq = ++windowTransitionSeqRef.current;
      const backgroundHex = document.documentElement.classList.contains("dark")
        ? "#0a0a0a"
        : "#ffffff";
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
        // Ignore in browser preview
      }
      if (windowTransitionSeqRef.current !== seq) return;
      resizingWindowRef.current = false;
      setIsSplitLayout(
        nextWide ? bridgeAvailable || getLogicalWindowWidth() >= SPLIT_BREAKPOINT_PX : false
      );
      setWindowTransition(null);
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
      windowTransitionSeqRef.current += 1;
      setRecordingAction(null);
    };
  }, [runWindowWidthTransition, setRecordingAction]);

  const handleToggleWide = useCallback(async () => {
    const effectiveWide =
      windowTransition === "expanding"
        ? true
        : windowTransition === "collapsing"
          ? false
          : isSplitLayout;
    await runWindowWidthTransition(!effectiveWide, true);
  }, [isSplitLayout, runWindowWidthTransition, windowTransition]);

  const showCollapseWide =
    windowTransition === "expanding"
      ? true
      : windowTransition === "collapsing"
        ? false
        : isSplitLayout;

  // Load current PCB stackup, RGB colors, films & overlays from Allegro
  const loadBoardContext = useCallback(
    async (silent = false) => {
      if (!bridgeAvailable || !allegroReady) {
        return;
      }
      setLoadingContext(true);
      try {
        const ctx = await boomflowApi.layerViewGetContext();
        setContext(ctx);
        if (!silent) {
          toast.success(
            t("toast.refreshed", {
              design: ctx.designName || "PCB",
              layers: ctx.layerCount,
              films: ctx.films.length
            })
          );
        }
      } catch (err) {
        if (!silent) {
          toast.error(t("toast.loadFailed"), { description: extractErrMessage(err) });
        }
      } finally {
        setLoadingContext(false);
      }
    },
    [bridgeAvailable, allegroReady, setContext, t]
  );

  // Auto-read on enter and whenever Allegro connects
  useEffect(() => {
    if (bridgeAvailable && allegroReady) {
      void loadBoardContext(true);
    }
  }, [bridgeAvailable, allegroReady, loadBoardContext]);

  // Auto-refresh when switching .brd inside Allegro
  useEffect(() => {
    if (!bridgeAvailable) return;
    let dispose: (() => void) | null = null;
    try {
      dispose = boomflowApi.onAllegroBridgeEvent((env) => {
        if (env?.event === "design.changed") {
          void loadBoardContext(true);
          toast.info(t("toast.designChanged"));
        }
      });
    } catch {
      // Ignore outside desktop bridge
    }
    return () => {
      if (dispose) dispose();
    };
  }, [bridgeAvailable, loadBoardContext, t]);

  const isDisabled = !bridgeAvailable || !allegroReady || actionBusy;

  const handleExecuteAction = useCallback(
    async (action: string, overrideSignalOnly?: boolean) => {
      if (!bridgeAvailable || !allegroReady) return;
      setActionBusy(true);
      try {
        const next = await boomflowApi.layerViewExecuteAction({
          action,
          includeRefPlane: prefs.includeRefPlane,
          syncActiveLayer: prefs.syncActiveLayer,
          signalOnly:
            typeof overrideSignalOnly === "boolean" ? overrideSignalOnly : prefs.signalOnly
        });
        setContext(next);
      } catch (err) {
        toast.error(t("toast.actionFailed"), { description: extractErrMessage(err) });
      } finally {
        setActionBusy(false);
      }
    },
    [
      bridgeAvailable,
      allegroReady,
      prefs.includeRefPlane,
      prefs.syncActiveLayer,
      prefs.signalOnly,
      setContext,
      t
    ]
  );

  const handleSoloLayer = useCallback(
    (layerIndex: number) => {
      // Clicking a specific row in the UI matrix always targets that exact physical layer index
      void handleExecuteAction(`layer:${layerIndex}`, false);
    },
    [handleExecuteAction]
  );

  const handleToggleLayers = useCallback(
    async (layers: string[], mode: "on" | "off" | "toggle", label: string) => {
      if (!bridgeAvailable || !allegroReady || layers.length === 0) return;
      setActionBusy(true);
      try {
        const next = await boomflowApi.layerViewToggleLayers({ layers, mode, label });
        setContext(next);
      } catch (err) {
        toast.error(t("toast.actionFailed"), { description: extractErrMessage(err) });
      } finally {
        setActionBusy(false);
      }
    },
    [bridgeAvailable, allegroReady, setContext, t]
  );

  const handleApplyFilm = useCallback(
    async (filmName: string, overlay: boolean) => {
      if (!bridgeAvailable || !allegroReady) return;
      setActionBusy(true);
      try {
        const next = await boomflowApi.layerViewApplyFilm({ filmName, overlay });
        setContext(next);
      } catch (err) {
        toast.error(t("toast.actionFailed"), { description: extractErrMessage(err) });
      } finally {
        setActionBusy(false);
      }
    },
    [bridgeAvailable, allegroReady, setContext, t]
  );

  const handleQuickSetupArtwork = useCallback(async () => {
    if (!bridgeAvailable || !allegroReady) return;
    setSettingUpArtwork(true);
    try {
      const res = await boomflowApi.layerViewQuickSetupArtwork();
      setContext(res.context);
      toast.success(t("toast.artworkConfigured", { count: res.filmCount }));
    } catch (err) {
      toast.error(t("toast.artworkFailed"), { description: extractErrMessage(err) });
    } finally {
      setSettingUpArtwork(false);
    }
  }, [bridgeAvailable, allegroReady, setContext, t]);

  const handleCaptureSnapshot = useCallback(
    async (rawName: string): Promise<boolean> => {
      if (!bridgeAvailable || !allegroReady) return false;
      setActionBusy(true);
      try {
        const snap = await boomflowApi.layerViewCaptureSnapshot();
        const name = rawName || t("snapshots.defaultName", { n: prefs.snapshots.length + 1 });
        addSnapshot({
          id: `${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
          name,
          layerIndices: snap.layerIndices,
          extraLayers: snap.extraLayers
        });
        toast.success(t("toast.snapshotSaved", { name }));
        return true;
      } catch (err) {
        toast.error(t("toast.snapshotFailed"), { description: extractErrMessage(err) });
        return false;
      } finally {
        setActionBusy(false);
      }
    },
    [bridgeAvailable, allegroReady, prefs.snapshots.length, addSnapshot, t]
  );

  const handleApplySnapshot = useCallback(
    async (snapshot: SavedLayerSnapshot) => {
      if (!bridgeAvailable || !allegroReady) return;
      setActionBusy(true);
      try {
        const next = await boomflowApi.layerViewApplySnapshot({
          layerIndices: snapshot.layerIndices,
          extraLayers: snapshot.extraLayers,
          syncActiveLayer: prefs.syncActiveLayer,
          label: snapshot.name
        });
        setContext(next);
      } catch (err) {
        toast.error(t("toast.actionFailed"), { description: extractErrMessage(err) });
      } finally {
        setActionBusy(false);
      }
    },
    [bridgeAvailable, allegroReady, prefs.syncActiveLayer, setContext, t]
  );

  const handleQuickApplyColor = useCallback(
    async (preset: QuickColorPresetItem) => {
      if (!bridgeAvailable || !allegroReady) return;
      setApplyingColor(true);
      try {
        const res = await boomflowApi.colorPresetApply({
          presetId: preset.id,
          highlightGnd: true,
          gndColor: preset.defaultGndIndex,
          transparencyGlobal: Math.round((70 * 255) / 100),
          transparencyShape: Math.round((30 * 255) / 100),
          resetPalette: true
        });
        setColorPopoverOpen(false);
        await loadBoardContext(true);
        toast.success(
          t("toast.colorApplied", {
            preset: t(preset.nameKey),
            layers: res.layersUpdated
          })
        );
      } catch (err) {
        toast.error(t("toast.colorFailed"), { description: extractErrMessage(err) });
      } finally {
        setApplyingColor(false);
      }
    },
    [bridgeAvailable, allegroReady, loadBoardContext, t]
  );

  const handleRestoreColor = useCallback(async () => {
    if (!bridgeAvailable || !allegroReady) return;
    setApplyingColor(true);
    try {
      await boomflowApi.colorPresetRestoreBackup();
      setColorPopoverOpen(false);
      await loadBoardContext(true);
      toast.success(t("toast.colorRestored"));
    } catch (err) {
      toast.error(t("toast.colorRestoreFailed"), { description: extractErrMessage(err) });
    } finally {
      setApplyingColor(false);
    }
  }, [bridgeAvailable, allegroReady, loadBoardContext, t]);

  const handleJumpToHotkeys = useCallback(() => {
    if (isSplitLayout) {
      setWideRightTab("hotkeys");
    } else {
      setActiveTab("hotkeys");
    }
  }, [isSplitLayout]);

  const handleNavigateColorTool = useCallback(() => {
    setColorPopoverOpen(false);
    navigate(buildToolRoutePath("color-preset"));
  }, [navigate]);

  const handleNavigateQuickExport = useCallback(() => {
    navigate(buildToolRoutePath("quick-export"));
  }, [navigate]);

  const hotkeyPillLabel = !prefs.hotkeyEnabled
    ? t("header.hotkeyOff")
    : prefs.hotkeyPreset === "alt_safe"
      ? prefs.hotkeyScope === "global"
        ? t("header.hotkeyAltSafe")
        : t("header.hotkeyToolOnlyAltSafe")
      : prefs.hotkeyPreset === "numpad_only"
        ? prefs.hotkeyScope === "global"
          ? t("header.hotkeyNumpadOnly")
          : t("header.hotkeyToolOnlyNumpadOnly")
        : prefs.hotkeyScope === "global"
          ? t("header.hotkeyGlobal")
          : t("header.hotkeyToolOnly");

  const boardSubtitle = context
    ? [
        t("header.layerCount", { count: context.layerCount }),
        t("header.filmCount", { count: context.films.length }),
        context.lastActionLabel || context.activeEtch
      ]
        .filter(Boolean)
        .join(" · ")
    : allegroReady
      ? t("header.loading")
      : t("header.disconnected");

  return (
    <div className="flex h-full min-h-0 w-full flex-col gap-2.5">
      {/* Top Status & Quick Action Bar */}
      <Card size="sm" className="shrink-0">
        <CardHeader>
          <CardTitle className="truncate text-sm">
            {context?.designName || t("header.defaultTitle")}
          </CardTitle>
          <CardDescription className="truncate text-[11px]">{boardSubtitle}</CardDescription>
          <CardAction>
            <div className="flex items-center gap-1">
              <Button
                type="button"
                size="xs"
                variant="outline"
                disabled={isDisabled}
                onClick={() => void handleExecuteAction("preset:global_on", false)}
                title={t("header.globalOnTitle")}
              >
                {t("header.globalOn")}
              </Button>
              <Button
                type="button"
                size="xs"
                variant="outline"
                disabled={isDisabled}
                onClick={() => void handleExecuteAction("preset:global_off", false)}
                title={t("header.globalOffTitle")}
              >
                {t("header.globalOff")}
              </Button>
              <Button
                type="button"
                size="xs"
                variant="outline"
                disabled={isDisabled || !context || context.undoDepth === 0}
                onClick={() => void handleExecuteAction("history:undo", false)}
                title={t("header.undoTitle")}
              >
                <IconPlaceholder
                  lucide="Undo2"
                  hugeicons="Undo02Icon"
                  remixicon="RiArrowGoBackLine"
                  className="size-3"
                />
                {context && context.undoDepth > 0 && (
                  <span className="font-mono text-[10px]">{context.undoDepth}</span>
                )}
              </Button>
              <Button
                type="button"
                size="icon-xs"
                variant="outline"
                disabled={!bridgeAvailable || !allegroReady || loadingContext}
                onClick={() => void loadBoardContext(false)}
                title={t("header.refreshTitle")}
              >
                <IconPlaceholder
                  lucide="RefreshCw"
                  hugeicons="RefreshIcon"
                  remixicon="RiRefreshLine"
                  className={cn("size-3", loadingContext && "animate-spin")}
                />
              </Button>
              <Button
                type="button"
                size="icon-xs"
                variant="outline"
                disabled={windowTransition !== null}
                onClick={() => void handleToggleWide()}
                title={showCollapseWide ? t("header.collapseWide") : t("header.expandWide")}
              >
                <IconPlaceholder
                  lucide={showCollapseWide ? "Minimize2" : "MoveHorizontal"}
                  hugeicons={showCollapseWide ? "ArrowShrink02Icon" : "ArrowExpand02Icon"}
                  remixicon={showCollapseWide ? "RiContractLeftRightLine" : "RiExpandLeftRightLine"}
                  className="size-3"
                />
              </Button>
            </div>
          </CardAction>
        </CardHeader>

        <CardContent>
          <div className="flex flex-wrap items-center justify-between gap-1.5">
            <div className="flex flex-wrap items-center gap-1.5">
              {/* + Adjacent Reference Plane */}
              <Button
                type="button"
                size="xs"
                variant={prefs.includeRefPlane ? "secondary" : "outline"}
                onClick={() => updatePrefs({ includeRefPlane: !prefs.includeRefPlane })}
                title={t("header.refPlaneTitle")}
                className={cn(prefs.includeRefPlane && "ring-1 ring-primary/40")}
              >
                <span
                  className={cn(
                    "size-1.5 rounded-full",
                    prefs.includeRefPlane ? "bg-primary" : "bg-muted-foreground/40"
                  )}
                />
                <span>{t("header.refPlane")}</span>
              </Button>

              {/* Allegro Shadow Mode */}
              <Button
                type="button"
                size="xs"
                variant={context?.shadowMode ? "secondary" : "outline"}
                disabled={isDisabled}
                onClick={() => void handleExecuteAction("shadow:toggle", false)}
                title={t("header.shadowTitle")}
                className={cn(context?.shadowMode && "ring-1 ring-primary/40")}
              >
                <IconPlaceholder
                  lucide="Moon"
                  hugeicons="Moon02Icon"
                  remixicon="RiMoonLine"
                  className="size-3"
                />
                <span>{t("header.shadow")}</span>
              </Button>

              {/* Inline Color Preset Popover (Linkage to PCB Color Tool) */}
              <Popover open={colorPopoverOpen} onOpenChange={setColorPopoverOpen}>
                <PopoverTrigger asChild>
                  <Button
                    type="button"
                    size="xs"
                    variant="outline"
                    disabled={applyingColor}
                    title={t("colorPopover.triggerTitle")}
                  >
                    <IconPlaceholder
                      lucide={applyingColor ? "Loader2" : "Palette"}
                      hugeicons={applyingColor ? "Loading03Icon" : "PaintBoardIcon"}
                      remixicon={applyingColor ? "RiLoader4Line" : "RiPaletteLine"}
                      className={cn("size-3", applyingColor && "animate-spin")}
                    />
                    <span>{t("colorPopover.trigger")}</span>
                  </Button>
                </PopoverTrigger>
                <PopoverContent align="start" className="w-72 space-y-2.5 p-3">
                  <PopoverHeader>
                    <PopoverTitle>{t("colorPopover.title")}</PopoverTitle>
                    <PopoverDescription>{t("colorPopover.description")}</PopoverDescription>
                  </PopoverHeader>

                  <div className="space-y-1">
                    {QUICK_COLOR_PRESETS.map((preset) => (
                      <button
                        key={preset.id}
                        type="button"
                        disabled={!bridgeAvailable || !allegroReady || applyingColor}
                        onClick={() => void handleQuickApplyColor(preset)}
                        className={cn(
                          "flex w-full cursor-pointer items-center justify-between gap-2 border border-border/70 px-2 py-1.5 text-left text-xs transition-colors hover:bg-accent disabled:pointer-events-none disabled:opacity-50",
                          SHADCN_ITEM_RADIUS
                        )}
                      >
                        <span className="truncate font-medium">{t(preset.nameKey)}</span>
                        <span
                          className={cn(
                            "inline-flex shrink-0 items-center gap-1 border border-border/70 bg-neutral-950 px-1.5 py-0.5",
                            SHADCN_CONTROL_RADIUS
                          )}
                        >
                          {preset.swatches.map((hex, i) => (
                            <span
                              key={`${preset.id}-${i}`}
                              className="size-2.5 rounded-full ring-1 ring-white/15"
                              style={{ backgroundColor: hex }}
                            />
                          ))}
                        </span>
                      </button>
                    ))}
                  </div>

                  <Separator />

                  <div className="flex items-center justify-between gap-1.5">
                    <Button
                      type="button"
                      size="xs"
                      variant="outline"
                      disabled={!bridgeAvailable || !allegroReady || applyingColor}
                      onClick={() => void handleRestoreColor()}
                    >
                      <IconPlaceholder
                        lucide="RotateCcw"
                        hugeicons="RotateLeft01Icon"
                        remixicon="RiRestartLine"
                        className="size-3"
                      />
                      <span>{t("colorPopover.restore")}</span>
                    </Button>
                    <Button
                      type="button"
                      size="xs"
                      variant="ghost"
                      onClick={handleNavigateColorTool}
                    >
                      <span>{t("colorPopover.openFullTool")}</span>
                      <IconPlaceholder
                        lucide="ExternalLink"
                        hugeicons="LinkSquare02Icon"
                        remixicon="RiExternalLinkLine"
                        className="size-3"
                      />
                    </Button>
                  </div>
                </PopoverContent>
              </Popover>
            </div>

            {/* Hotkey Scope Indicator Pill */}
            <Button
              type="button"
              size="xs"
              variant="ghost"
              onClick={handleJumpToHotkeys}
              title={t("header.hotkeyPillTitle")}
              className="text-muted-foreground hover:text-foreground"
            >
              <span
                className={cn(
                  "size-1.5 rounded-full",
                  prefs.hotkeyEnabled && allegroReady && hotkeyStatus?.active
                    ? "bg-emerald-500"
                    : prefs.hotkeyEnabled
                      ? "bg-amber-500"
                      : "bg-muted-foreground/40"
                )}
              />
              <span>{hotkeyPillLabel}</span>
            </Button>
          </div>
        </CardContent>
      </Card>

      {!allegroReady && (
        <Alert className="shrink-0">
          <IconPlaceholder
            lucide="Info"
            hugeicons="InformationCircleIcon"
            remixicon="RiInformationLine"
            className="size-4"
          />
          <AlertDescription className="text-xs">{t("disconnectedAlert")}</AlertDescription>
        </Alert>
      )}

      {/* Main Content: Responsive Split (>= 768px) or Native 3-Tab (< 768px) */}
      {isSplitLayout ? (
        <div className="grid min-h-0 flex-1 grid-cols-[minmax(0,1.05fr)_minmax(0,1fr)] gap-2.5">
          <ScrollArea className="min-h-0 flex-1" viewportClassName="[&>div]:!block">
            <div className="p-0.5">
              <LayerStackupPanel
                context={context}
                prefs={prefs}
                disabled={isDisabled}
                onSoloLayer={handleSoloLayer}
                onToggleLayers={(layers, mode, label) => void handleToggleLayers(layers, mode, label)}
                onExecuteAction={(action, override) => void handleExecuteAction(action, override)}
              />
            </div>
          </ScrollArea>

          <Tabs
            value={wideRightTab}
            onValueChange={(v) => setWideRightTab(v as "films" | "hotkeys")}
            className="flex min-h-0 flex-1 flex-col"
          >
            <TabsList className="grid w-full shrink-0 grid-cols-2">
              <TabsTrigger value="films">{t("tabs.films")}</TabsTrigger>
              <TabsTrigger value="hotkeys">{t("tabs.hotkeys")}</TabsTrigger>
            </TabsList>
            <TabsContent value="films" className="mt-2 flex min-h-0 flex-1 flex-col">
              <ScrollArea className="min-h-0 flex-1" viewportClassName="[&>div]:!block">
                <div className="p-0.5">
                  <LayerFilmsPanel
                    context={context}
                    snapshots={prefs.snapshots}
                    disabled={isDisabled}
                    settingUpArtwork={settingUpArtwork}
                    onApplyFilm={(film, ov) => void handleApplyFilm(film, ov)}
                    onQuickSetupArtwork={() => void handleQuickSetupArtwork()}
                    onNavigateQuickExport={handleNavigateQuickExport}
                    onExecuteAction={(action, override) => void handleExecuteAction(action, override)}
                    onToggleLayers={(layers, mode, label) =>
                      void handleToggleLayers(layers, mode, label)
                    }
                    onCaptureSnapshot={handleCaptureSnapshot}
                    onApplySnapshot={(snap) => void handleApplySnapshot(snap)}
                    onRemoveSnapshot={removeSnapshot}
                  />
                </div>
              </ScrollArea>
            </TabsContent>
            <TabsContent value="hotkeys" className="mt-2 flex min-h-0 flex-1 flex-col">
              <ScrollArea className="min-h-0 flex-1" viewportClassName="[&>div]:!block">
                <div className="p-0.5">
                  <LayerHotkeysPanel
                    prefs={prefs}
                    hotkeyStatus={hotkeyStatus}
                    layers={context?.layers ?? []}
                    recordingAction={recordingAction}
                    allegroReady={allegroReady}
                    onUpdatePrefs={updatePrefs}
                    onApplyPreset={applyHotkeyPreset}
                    onSetBinding={setBindingShortcut}
                    onResetDefaults={resetDefaultBindings}
                    onSetRecordingAction={setRecordingAction}
                  />
                </div>
              </ScrollArea>
            </TabsContent>
          </Tabs>
        </div>
      ) : (
        <Tabs
          value={activeTab}
          onValueChange={(v) => setActiveTab(v as "stackup" | "films" | "hotkeys")}
          className="flex min-h-0 flex-1 flex-col"
        >
          <TabsList className="grid w-full shrink-0 grid-cols-3">
            <TabsTrigger value="stackup">{t("tabs.stackup")}</TabsTrigger>
            <TabsTrigger value="films">{t("tabs.films")}</TabsTrigger>
            <TabsTrigger value="hotkeys">{t("tabs.hotkeys")}</TabsTrigger>
          </TabsList>

          <TabsContent value="stackup" className="mt-2 flex min-h-0 flex-1 flex-col">
            <ScrollArea className="min-h-0 flex-1" viewportClassName="[&>div]:!block">
              <div className="p-0.5">
                <LayerStackupPanel
                  context={context}
                  prefs={prefs}
                  disabled={isDisabled}
                  onSoloLayer={handleSoloLayer}
                  onToggleLayers={(layers, mode, label) => void handleToggleLayers(layers, mode, label)}
                  onExecuteAction={(action, override) => void handleExecuteAction(action, override)}
                />
              </div>
            </ScrollArea>
          </TabsContent>

          <TabsContent value="films" className="mt-2 flex min-h-0 flex-1 flex-col">
            <ScrollArea className="min-h-0 flex-1" viewportClassName="[&>div]:!block">
              <div className="p-0.5">
                <LayerFilmsPanel
                  context={context}
                  snapshots={prefs.snapshots}
                  disabled={isDisabled}
                  settingUpArtwork={settingUpArtwork}
                  onApplyFilm={(film, ov) => void handleApplyFilm(film, ov)}
                  onQuickSetupArtwork={() => void handleQuickSetupArtwork()}
                  onNavigateQuickExport={handleNavigateQuickExport}
                  onExecuteAction={(action, override) => void handleExecuteAction(action, override)}
                  onToggleLayers={(layers, mode, label) =>
                    void handleToggleLayers(layers, mode, label)
                  }
                  onCaptureSnapshot={handleCaptureSnapshot}
                  onApplySnapshot={(snap) => void handleApplySnapshot(snap)}
                  onRemoveSnapshot={removeSnapshot}
                />
              </div>
            </ScrollArea>
          </TabsContent>

          <TabsContent value="hotkeys" className="mt-2 flex min-h-0 flex-1 flex-col">
            <ScrollArea className="min-h-0 flex-1" viewportClassName="[&>div]:!block">
              <div className="p-0.5">
                <LayerHotkeysPanel
                  prefs={prefs}
                  hotkeyStatus={hotkeyStatus}
                  layers={context?.layers ?? []}
                  recordingAction={recordingAction}
                  allegroReady={allegroReady}
                  onUpdatePrefs={updatePrefs}
                  onApplyPreset={applyHotkeyPreset}
                  onSetBinding={setBindingShortcut}
                  onResetDefaults={resetDefaultBindings}
                  onSetRecordingAction={setRecordingAction}
                />
              </div>
            </ScrollArea>
          </TabsContent>
        </Tabs>
      )}
    </div>
  );
}
