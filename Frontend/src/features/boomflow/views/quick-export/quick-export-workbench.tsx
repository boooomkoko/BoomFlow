import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { toast } from "sonner";

import { useTheme } from "@/components/theme-provider";
import { Button } from "@/components/ui/button";
import { IconPlaceholder } from "@/components/ui/icons/icon-placeholder";
import { ScrollArea } from "@/components/ui/scroll-area";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { boomflowApi } from "@/features/boomflow/api/boomflow-api";
import { COMPACT_WINDOW_WIDTH, SHADCN_PANEL_RADIUS } from "@/features/boomflow/constants";
import { useToolAction } from "@/features/boomflow/hooks/use-tool-action";
import { useAppStore } from "@/features/boomflow/store";
import type {
  QuickExportContext,
  QuickExportDiagnostic,
  QuickExportFileItem,
  QuickExportProgressEvent,
  QuickExportRunResult,
  QuickExportStepStatus,
  QuickExportSteps,
  ResolvedError
} from "@/features/boomflow/types";
import {
  loadWideModePref,
  saveWideModePref,
  setWindowExpandedByTool,
  toFiniteNumber
} from "@/features/boomflow/utils";
import { buildStandaloneIbomHtml } from "@/features/boomflow/views/ibom/ibom-html-exporter";
import type { IbomRawDocument } from "@/features/boomflow/views/ibom/ibom-model";
import { cn } from "@/lib/utils";

import { ExportConfigPanel } from "./export-config-panel";
import { ExportProgressResults } from "./export-progress-results";
import { PreflightCard } from "./preflight-card";
import {
  buildRunPayload,
  isLegacyAllegro16,
  loadQuickExportConfig,
  persistQuickExportConfig,
  SCENE_PRESETS,
  type QuickExportScenePresetId,
  type QuickExportUiConfig
} from "./quick-export-presets";

const WIDE_WINDOW_WIDTH = 980;
const WIDE_BREAKPOINT_PX = 780;
const WIDE_PREF_TOOL_ID = "quick-export";

const STEP_KEYS: Array<keyof QuickExportSteps> = [
  "drill",
  "setGerber",
  "gerber",
  "asm",
  "smt",
  "pdf",
  "dxf",
  "ipc"
];

function resolveErrorText(
  error: ResolvedError,
  t: (key: string, options?: Record<string, unknown>) => string
): string {
  const detail = String(error.detail || "").trim();
  const fallback = error.message || t("checkAllegroAndLogs");
  if (!detail) return fallback;
  const low = detail.toLowerCase();
  if (low.includes("no design is open")) return t("errorNoDesign");
  return detail || fallback;
}

export function QuickExportWorkbench() {
  const { t } = useTranslation("quick-export");
  const { resolvedTheme } = useTheme();
  const isDark = resolvedTheme
    ? resolvedTheme === "dark"
    : typeof document !== "undefined" && document.documentElement.classList.contains("dark");

  const busy = useAppStore((s) => s.busy);
  const bridgeAvailable = useAppStore((s) => s.bridgeAvailable);
  const pickDirectory = useAppStore((s) => s.pickDirectory);
  const runToolAction = useToolAction();

  const [config, setConfig] = useState<QuickExportUiConfig>(() => loadQuickExportConfig());
  const [context, setContext] = useState<QuickExportContext | null>(null);
  const [loadingContext, setLoadingContext] = useState(false);

  const [running, setRunning] = useState(false);
  const [fabBusy, setFabBusy] = useState<"place" | "clear" | null>(null);
  const [progress, setProgress] = useState<QuickExportProgressEvent | null>(null);
  const [result, setResult] = useState<QuickExportRunResult | null>(null);
  const [extraFiles, setExtraFiles] = useState<QuickExportFileItem[]>([]);
  const [extraSteps, setExtraSteps] = useState<QuickExportStepStatus[]>([]);
  const [extraDiagnostics, setExtraDiagnostics] = useState<QuickExportDiagnostic[]>([]);

  const [narrowTab, setNarrowTab] = useState<"config" | "output">("config");
  const [isWide, setIsWide] = useState(() =>
    typeof window !== "undefined" ? window.innerWidth >= WIDE_BREAKPOINT_PX : false
  );

  const activeRunIdRef = useRef<string | null>(null);
  const fabTouchedByUserRef = useRef(false);
  const runningRef = useRef(false);
  const mountedRef = useRef(true);
  const resizingRef = useRef(false);

  useEffect(() => {
    runningRef.current = running;
  }, [running]);

  // Persist config changes
  useEffect(() => {
    persistQuickExportConfig(config);
  }, [config]);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  // Track window width & restore wide preference on mount
  useEffect(() => {
    const onResize = () => {
      if (resizingRef.current) return;
      setIsWide(window.innerWidth >= WIDE_BREAKPOINT_PX);
    };
    window.addEventListener("resize", onResize);
    return () => window.removeEventListener("resize", onResize);
  }, []);

  const applyWindowWidth = useCallback(async (nextWide: boolean, persist: boolean) => {
    if (persist) {
      saveWideModePref(WIDE_PREF_TOOL_ID, nextWide);
    }
    setWindowExpandedByTool(nextWide);
    const backgroundHex = document.documentElement.classList.contains("dark")
      ? "#0a0a0a"
      : "#ffffff";
    resizingRef.current = true;
    try {
      await boomflowApi.setWindowSize({
        width: nextWide ? WIDE_WINDOW_WIDTH : COMPACT_WINDOW_WIDTH,
        animate: true,
        durationMs: 175,
        backgroundHex
      });
    } catch {
      // ignore in browser preview
    } finally {
      resizingRef.current = false;
      if (mountedRef.current) {
        setIsWide(nextWide);
      }
    }
  }, []);

  useEffect(() => {
    if (loadWideModePref(WIDE_PREF_TOOL_ID)) {
      void applyWindowWidth(true, false);
    }
  }, [applyWindowWidth]);

  // Subscribe to real-time Rust pipeline progress events
  useEffect(() => {
    const dispose = boomflowApi.onQuickExportProgress((event) => {
      if (!mountedRef.current) return;
      if (activeRunIdRef.current && event.runId && event.runId !== activeRunIdRef.current) {
        return;
      }
      setProgress(event);
    });
    return () => dispose();
  }, []);

  // Load board context from Allegro
  const refreshContext = useCallback(
    async (silent = false) => {
      if (!bridgeAvailable) {
        setContext(null);
        return;
      }
      setLoadingContext(true);
      try {
        const ctx = await boomflowApi.quickExportGetContext();
        if (!mountedRef.current) return;
        setContext(ctx);
        // Auto-select detected outline subclass & sync Fab Drawing state when board already has BoomFlow Fab Drawing placed
        setConfig((prev) => {
          let next = prev;
          const legacy16NoDesignOutline =
            isLegacyAllegro16(ctx.allegroVersion) && !ctx.outlineDetection.hasDesignOutline;
          if (legacy16NoDesignOutline && prev.outlineClass === "DESIGN_OUTLINE") {
            next = { ...next, outlineClass: "OUTLINE", outlineTouchedByUser: false };
          } else if (
            !prev.outlineTouchedByUser &&
            ctx.outlineDetection.recommended &&
            prev.outlineClass !== ctx.outlineDetection.recommended
          ) {
            next = { ...next, outlineClass: ctx.outlineDetection.recommended };
          }
          if (
            !fabTouchedByUserRef.current &&
            ctx.subclasses.hasFabDrawing &&
            !next.fabDrawing.enabled
          ) {
            next = {
              ...next,
              fabDrawing: { ...next.fabDrawing, enabled: true }
            };
          }
          return next;
        });
      } catch (err) {
        if (!mountedRef.current) return;
        setContext(null);
        if (!silent) {
          toast.error(t("noDesignLoaded"), {
            description: err instanceof Error ? err.message : String(err)
          });
        }
      } finally {
        if (mountedRef.current) {
          setLoadingContext(false);
        }
      }
    },
    [bridgeAvailable, t]
  );

  useEffect(() => {
    if (bridgeAvailable) {
      void refreshContext(true);
    } else {
      setContext(null);
    }
  }, [bridgeAvailable, refreshContext]);

  // Subscribe to BridgeEventHub (4e29991 P1-2) for live board-switch auto-preflight
  useEffect(() => {
    const dispose = boomflowApi.onAllegroBridgeEvent((envelope) => {
      if (!mountedRef.current || runningRef.current) return;
      if (envelope.event === "design.changed") {
        fabTouchedByUserRef.current = false;
        setConfig((prev) =>
          prev.outlineTouchedByUser ? { ...prev, outlineTouchedByUser: false } : prev
        );
        void refreshContext(true);
      }
    });
    return () => dispose();
  }, [refreshContext]);

  const patchConfig = useCallback((patch: Partial<QuickExportUiConfig>) => {
    if (patch.fabDrawing && "enabled" in patch.fabDrawing) {
      fabTouchedByUserRef.current = true;
    }
    setConfig((prev) => ({ ...prev, ...patch }));
  }, []);

  const applyPreset = useCallback((presetId: QuickExportScenePresetId) => {
    const found = SCENE_PRESETS.find((p) => p.id === presetId);
    if (!found) return;
    setConfig((prev) => ({
      ...prev,
      ...found.patch,
      activePreset: presetId,
      disabledFilms: []
    }));
  }, []);

  const toggleStep = useCallback((key: keyof QuickExportSteps, checked: boolean) => {
    setConfig((prev) => ({
      ...prev,
      activePreset: "custom",
      steps: { ...prev.steps, [key]: checked }
    }));
  }, []);

  const handlePickOutputDir = useCallback(async () => {
    const dir = await pickDirectory();
    if (dir) {
      patchConfig({ outputDir: dir });
    }
  }, [patchConfig, pickDirectory]);

  const handleRevealPath = useCallback(async (path: string) => {
    if (!path) return;
    try {
      await boomflowApi.quickExportRevealPath({ path });
    } catch (err) {
      toast.error(err instanceof Error ? err.message : String(err));
    }
  }, []);

  const hasCoreStep = useMemo(
    () => STEP_KEYS.some((key) => config.steps[key]),
    [config.steps]
  );
  const hasFabStep =
    config.fabDrawing.enabled &&
    (config.fabDrawing.includeSheetFrame ||
      config.fabDrawing.includeCrossSectionChart ||
      config.fabDrawing.includeStackupTable ||
      config.fabDrawing.arrangeHdiDrillLegends ||
      config.fabDrawing.includeFabNotes ||
      config.fabDrawing.includeDimensions ||
      config.fabDrawing.includeTitleBlock ||
      config.fabDrawing.includeFilmBlock ||
      config.fabDrawing.includeToolingCorners);
  const hasAnySelected = hasCoreStep || config.includeIbom || hasFabStep;
  const isInteractionLocked = busy || running || fabBusy !== null || !bridgeAvailable;

  const handlePlaceFabDrawing = useCallback(async () => {
    if (!bridgeAvailable) {
      toast.error(t("bridgeNotAvailable"));
      return;
    }
    const opts = config.fabDrawing;
    const anyMod =
      opts.includeSheetFrame ||
      opts.includeCrossSectionChart ||
      opts.includeStackupTable ||
      opts.arrangeHdiDrillLegends ||
      opts.includeFabNotes ||
      opts.includeDimensions ||
      opts.includeTitleBlock ||
      opts.includeFilmBlock ||
      opts.includeToolingCorners;
    if (!anyMod) {
      toast.warning(t("fabDrawing.toastSelectModule"));
      return;
    }
    setFabBusy("place");
    const res = await runToolAction(() =>
      boomflowApi.quickExportPlaceFabDrawing({
        outlineClass: config.outlineClass,
        revision: config.revision.trim() || undefined,
        options: { ...opts, enabled: true }
      })
    );
    if (!mountedRef.current) return;
    setFabBusy(null);
    if (!res.ok) {
      toast.error(t("fabDrawing.toastFailed"), {
        description: resolveErrorText(res.error, t)
      });
      return;
    }
    // Automatically link Fab Drawing into 1-Click Export once placed in PCB preview!
    fabTouchedByUserRef.current = true;
    setConfig((prev) =>
      prev.fabDrawing.enabled
        ? prev
        : { ...prev, fabDrawing: { ...prev.fabDrawing, enabled: true } }
    );
    const data = res.data;
    if (data.drillSpanCount > 1 || data.stackedViaCombos > 0) {
      toast.success(
        t("fabDrawing.toastPlacedHdi", {
          objects: data.createdObjects,
          spans: data.drillSpanCount,
          combos: data.stackedViaCombos,
          drills: data.arrangedDrillTables
        })
      );
    } else {
      toast.success(
        t("fabDrawing.toastPlaced", {
          objects: data.createdObjects,
          drills: data.arrangedDrillTables
        })
      );
    }
    void refreshContext(true);
  }, [
    bridgeAvailable,
    config.fabDrawing,
    config.outlineClass,
    config.revision,
    refreshContext,
    runToolAction,
    t
  ]);

  const handleClearFabDrawing = useCallback(async () => {
    if (!bridgeAvailable) {
      toast.error(t("bridgeNotAvailable"));
      return;
    }
    setFabBusy("clear");
    const res = await runToolAction(() => boomflowApi.quickExportClearFabDrawing());
    if (!mountedRef.current) return;
    setFabBusy(null);
    if (!res.ok) {
      toast.error(t("fabDrawing.toastFailed"), {
        description: resolveErrorText(res.error, t)
      });
      return;
    }
    // Unlink Fab Drawing from 1-Click Export when user explicitly clears it from PCB
    fabTouchedByUserRef.current = true;
    setConfig((prev) =>
      prev.fabDrawing.enabled
        ? { ...prev, fabDrawing: { ...prev.fabDrawing, enabled: false } }
        : prev
    );
    const data = res.data;
    if (data.clearedObjects > 0) {
      toast.success(
        t("fabDrawing.toastCleared", {
          layers: data.clearedLayers,
          objects: data.clearedObjects
        })
      );
    } else {
      toast.info(t("fabDrawing.toastNothingToClear"));
    }
    void refreshContext(true);
  }, [bridgeAvailable, refreshContext, runToolAction, t]);

  const handleRun = useCallback(async () => {
    if (!bridgeAvailable) {
      toast.error(t("bridgeNotAvailable"));
      return;
    }
    const width = toFiniteNumber(config.lineWidth, 0);
    if (!(width > 0)) {
      toast.error(t("actions.invalidLineWidth"));
      return;
    }
    if (!hasAnySelected) {
      toast.error(t("actions.selectAtLeastOne"));
      return;
    }

    const runId = `qe-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
    activeRunIdRef.current = runId;
    setRunning(true);
    setResult(null);
    setProgress(null);
    setExtraFiles([]);
    setExtraSteps([]);
    setExtraDiagnostics([]);
    if (!isWide) {
      setNarrowTab("output");
    }

    toast.info(t("actions.toastStarted"));

    let runResult: QuickExportRunResult | null = null;
    let totalWarnings = 0;

    if (hasCoreStep) {
      const payload = buildRunPayload(config, width, runId);
      const res = await runToolAction(() => boomflowApi.quickExportRun(payload));
      if (!mountedRef.current) return;

      if (!res.ok) {
        setRunning(false);
        toast.error(t("actions.toastFailed"), {
          description: resolveErrorText(res.error, t)
        });
        return;
      }

      runResult = res.data;
      totalWarnings = runResult.stats.warningCount;
      setResult(runResult);
    }

    // Optional chained Interactive BOM (iBOM) generation
    if (config.includeIbom && (!runResult || runResult.ok)) {
      const ibomStart = Date.now();
      setExtraSteps([
        {
          key: "ibom",
          status: "running",
          elapsedMs: 0,
          message: "",
          warningCount: 0,
          errorCount: 0
        }
      ]);

      try {
        const ibomExport = await boomflowApi.ibomExportBridged({
          options: {
            includeCopper: true,
            textsAsSvgPaths: true,
            excludeDnp: config.smtExcludeDnp,
            includeInnerLayers: false,
            revision: config.revision.trim(),
            company: "",
            encryptedEnvMode: false
          }
        });
        const html = buildStandaloneIbomHtml(ibomExport.data as IbomRawDocument, {
          isDark
        });
        const designName = runResult?.designName || context?.designName || ibomExport.designName || "board";
        const baseOut =
          runResult?.outputRoot ||
          config.outputDir.trim() ||
          context?.defaultOutputDir ||
          "Output";
        const asmDir = runResult?.asmDir || `${baseOut}\\${designName}_ASM`;
        const fileItem = await boomflowApi.quickExportSaveIbom({
          outputRoot: baseOut,
          asmDir,
          fileName: `${designName}_iBOM.html`,
          html,
          fullZipPath: runResult?.fullArchiveZipPath
        });

        if (!mountedRef.current) return;
        const elapsedMs = Date.now() - ibomStart;
        setExtraSteps([
          {
            key: "ibom",
            status: "done",
            elapsedMs,
            message: fileItem.name,
            warningCount: 0,
            errorCount: 0
          }
        ]);
        setExtraFiles([fileItem]);

        // If ONLY iBOM was selected (no core steps), synthesize a minimal QuickExportRunResult
        if (!runResult) {
          runResult = {
            ok: true,
            hasWarnings: false,
            designName,
            outputRoot: baseOut,
            camDir: "",
            asmDir,
            smtDir: "",
            pdfDir: "",
            dxfDir: "",
            steps: [],
            files: [],
            diagnostics: [],
            stats: {
              totalFiles: 1,
              totalBytes: fileItem.sizeBytes,
              gerberCount: 0,
              drillCount: 0,
              warningCount: 0,
              errorCount: 0,
              elapsedMs
            }
          };
          setResult(runResult);
        }
      } catch (err) {
        if (!mountedRef.current) return;
        const detail = err instanceof Error ? err.message : String(err);
        totalWarnings += 1;
        setExtraSteps([
          {
            key: "ibom",
            status: "warning",
            elapsedMs: Date.now() - ibomStart,
            message: detail,
            warningCount: 1,
            errorCount: 0
          }
        ]);
        setExtraDiagnostics([
          {
            severity: "warning",
            source: "ibom",
            message: t("actions.ibomFailed", { detail })
          }
        ]);
      }
    }

    if (!mountedRef.current) return;
    setRunning(false);

    if (runResult?.ok) {
      if (totalWarnings > 0) {
        toast.warning(t("actions.toastSuccessWithWarnings", { count: totalWarnings }));
      } else {
        toast.success(t("actions.toastSuccess"));
      }
      // Refresh board context silently so dirty/shape states reflect latest save
      void refreshContext(true);
    } else if (runResult) {
      toast.error(t("actions.toastFailed"), {
        description: t("checkAllegroAndLogs")
      });
    }
  }, [
    bridgeAvailable,
    config,
    context,
    hasAnySelected,
    hasCoreStep,
    isDark,
    isWide,
    refreshContext,
    runToolAction,
    t
  ]);

  const exportButtonLabel = running
    ? t("actions.exporting", { percent: Math.max(2, Math.min(99, progress?.percent ?? 5)) })
    : t("actions.runExport");

  return (
    <div className="flex h-full min-h-0 flex-1 flex-col gap-2.5 overflow-hidden">
      {/* Compact Header Bar */}
      <div
        className={cn(
          "flex shrink-0 items-center justify-between gap-2 border border-border/70 bg-card/85 px-3 py-2",
          SHADCN_PANEL_RADIUS
        )}
      >
        <div className="min-w-0">
          <h2 className="truncate text-sm font-semibold tracking-tight text-foreground">
            {t("title")}
          </h2>
          <p className="truncate text-[11px] text-muted-foreground">{t("subtitle")}</p>
        </div>
        <Button
          type="button"
          size="sm"
          variant="outline"
          className="shrink-0"
          onClick={() => void applyWindowWidth(!isWide, true)}
        >
          <IconPlaceholder
            lucide={isWide ? "Minimize2" : "Maximize2"}
            hugeicons={isWide ? "ArrowShrink01Icon" : "ArrowExpand01Icon"}
            remixicon={isWide ? "RiFullscreenExitLine" : "RiFullscreenLine"}
            className="size-3.5"
          />
          <span className="hidden sm:inline">
            {isWide ? t("collapseCompact") : t("expandWide")}
          </span>
        </Button>
      </div>

      {/* Responsive Body: 2-column Wide Workbench vs Compact Tabbed Layout */}
      {isWide ? (
        <div className="grid min-h-0 flex-1 grid-cols-12 gap-3 overflow-hidden">
          {/* Left Column: Pre-flight & Configuration */}
          <ScrollArea className="col-span-7 min-h-0 [&_[data-slot=scroll-area-viewport]>div]:!block">
            <div className="space-y-3 pr-2 pb-1">
              <PreflightCard
                context={context}
                loading={loadingContext}
                bridgeAvailable={bridgeAvailable}
                updateShapesBeforeExport={config.updateShapesBeforeExport}
                onRefresh={() => void refreshContext(false)}
                onEnableUpdateShapes={() => patchConfig({ updateShapesBeforeExport: true })}
              />
              <ExportConfigPanel
                config={config}
                context={context}
                disabled={isInteractionLocked}
                fabBusy={fabBusy}
                onPatchConfig={patchConfig}
                onApplyPreset={applyPreset}
                onToggleStep={toggleStep}
                onPickOutputDir={() => void handlePickOutputDir()}
                onPlaceFabDrawing={() => void handlePlaceFabDrawing()}
                onClearFabDrawing={() => void handleClearFabDrawing()}
              />
            </div>
          </ScrollArea>

          {/* Right Column: Live Pipeline, Verification Manifest & Pinned Bottom CTA */}
          <div className="col-span-5 flex min-h-0 flex-col gap-2.5 overflow-hidden">
            <ScrollArea className="min-h-0 flex-1 [&_[data-slot=scroll-area-viewport]>div]:!block">
              <div className="pr-2 pb-1">
                <ExportProgressResults
                  running={running}
                  progress={progress}
                  result={result}
                  extraFiles={extraFiles}
                  extraSteps={extraSteps}
                  extraDiagnostics={extraDiagnostics}
                  onRevealPath={(p) => void handleRevealPath(p)}
                />
              </div>
            </ScrollArea>

            <div
              className={cn(
                "shrink-0 border border-border/75 bg-card p-2 shadow-xs",
                SHADCN_PANEL_RADIUS
              )}
            >
              <Button
                type="button"
                className="w-full"
                size="lg"
                disabled={isInteractionLocked || !hasAnySelected}
                onClick={() => void handleRun()}
              >
                <IconPlaceholder
                  lucide={running ? "Loader2" : "FileDown"}
                  hugeicons={running ? "Loading03Icon" : "FileExportIcon"}
                  remixicon={running ? "RiLoader4Line" : "RiFileDownloadLine"}
                  className={cn("size-4", running && "animate-spin")}
                />
                {exportButtonLabel}
              </Button>
            </div>
          </div>
        </div>
      ) : (
        <div className="flex min-h-0 flex-1 flex-col gap-2.5 overflow-hidden">
          <Tabs
            value={narrowTab}
            onValueChange={(v) => setNarrowTab(v as "config" | "output")}
            className="flex min-h-0 flex-1 flex-col overflow-hidden"
          >
            <TabsList className="grid w-full shrink-0 grid-cols-2">
              <TabsTrigger value="config">{t("tabs.config")}</TabsTrigger>
              <TabsTrigger value="output">
                {t("tabs.output")}
                {result ? ` (${result.files.length + extraFiles.length})` : ""}
              </TabsTrigger>
            </TabsList>

            <TabsContent
              value="config"
              className="mt-2.5 min-h-0 flex-1 overflow-hidden data-[state=active]:flex data-[state=active]:flex-col data-[state=inactive]:hidden"
            >
              <ScrollArea className="min-h-0 flex-1 [&_[data-slot=scroll-area-viewport]>div]:!block">
                <div className="space-y-3 pr-2 pb-1">
                  <PreflightCard
                    context={context}
                    loading={loadingContext}
                    bridgeAvailable={bridgeAvailable}
                    updateShapesBeforeExport={config.updateShapesBeforeExport}
                    onRefresh={() => void refreshContext(false)}
                    onEnableUpdateShapes={() => patchConfig({ updateShapesBeforeExport: true })}
                  />
                  <ExportConfigPanel
                    config={config}
                    context={context}
                    disabled={isInteractionLocked}
                    fabBusy={fabBusy}
                    onPatchConfig={patchConfig}
                    onApplyPreset={applyPreset}
                    onToggleStep={toggleStep}
                    onPickOutputDir={() => void handlePickOutputDir()}
                    onPlaceFabDrawing={() => void handlePlaceFabDrawing()}
                    onClearFabDrawing={() => void handleClearFabDrawing()}
                  />
                </div>
              </ScrollArea>
            </TabsContent>

            <TabsContent
              value="output"
              className="mt-2.5 min-h-0 flex-1 overflow-hidden data-[state=active]:flex data-[state=active]:flex-col data-[state=inactive]:hidden"
            >
              <ScrollArea className="min-h-0 flex-1 [&_[data-slot=scroll-area-viewport]>div]:!block">
                <div className="pr-2 pb-1">
                  <ExportProgressResults
                    running={running}
                    progress={progress}
                    result={result}
                    extraFiles={extraFiles}
                    extraSteps={extraSteps}
                    extraDiagnostics={extraDiagnostics}
                    onRevealPath={(p) => void handleRevealPath(p)}
                  />
                </div>
              </ScrollArea>
            </TabsContent>
          </Tabs>

          {/* Pinned Bottom Action Bar (Compact Mode) */}
          <div
            className={cn(
              "shrink-0 border border-border/75 bg-card p-2 shadow-xs",
              SHADCN_PANEL_RADIUS
            )}
          >
            <Button
              type="button"
              className="w-full"
              disabled={isInteractionLocked || !hasAnySelected}
              onClick={() => void handleRun()}
            >
              <IconPlaceholder
                lucide={running ? "Loader2" : "FileDown"}
                hugeicons={running ? "Loading03Icon" : "FileExportIcon"}
                remixicon={running ? "RiLoader4Line" : "RiFileDownloadLine"}
                className={cn("size-4", running && "animate-spin")}
              />
              {exportButtonLabel}
            </Button>
          </div>
        </div>
      )}
    </div>
  );
}
