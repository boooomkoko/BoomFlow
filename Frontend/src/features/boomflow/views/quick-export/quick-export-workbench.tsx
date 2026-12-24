import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { useNavigate } from "react-router-dom";
import { toast } from "sonner";

import { useTheme } from "@/components/theme-provider";
import { Button } from "@/components/ui/button";
import { IconPlaceholder } from "@/components/ui/icons/icon-placeholder";
import { ScrollArea } from "@/components/ui/scroll-area";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { boomflowApi, isNativeBridgeAvailable } from "@/features/boomflow/api/boomflow-api";
import { SHADCN_PANEL_RADIUS } from "@/features/boomflow/constants";
import { useToolAction } from "@/features/boomflow/hooks/use-tool-action";
import { buildToolRoutePath } from "@/features/boomflow/router";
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
  formatResolvedError,
  getLogicalWindowWidth,
  resolveError,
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
  extractProfileSnapshot,
  isLegacyAllegro16,
  loadCustomExportProfiles,
  loadQuickExportConfig,
  NAMING_PRESET_TEMPLATES,
  parseCustomProfileJson,
  persistCustomExportProfiles,
  persistQuickExportConfig,
  SCENE_PRESETS,
  serializeCustomProfileJson,
  type QuickExportCustomProfile,
  type QuickExportScenePresetId,
  type QuickExportUiConfig
} from "./quick-export-presets";

const WIDE_WINDOW_WIDTH = 980;
const WIDE_BREAKPOINT_PX = 780;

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
  const navigate = useNavigate();
  const { resolvedTheme } = useTheme();
  const isDark = resolvedTheme
    ? resolvedTheme === "dark"
    : typeof document !== "undefined" && document.documentElement.classList.contains("dark");

  const busy = useAppStore((s) => s.busy);
  const bridgeAvailable = useAppStore((s) => s.bridgeAvailable);
  const pickDirectory = useAppStore((s) => s.pickDirectory);
  const runToolAction = useToolAction();

  const [config, setConfig] = useState<QuickExportUiConfig>(() => loadQuickExportConfig());
  const [customProfiles, setCustomProfiles] = useState<QuickExportCustomProfile[]>(() =>
    loadCustomExportProfiles()
  );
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
    typeof window !== "undefined"
      ? isNativeBridgeAvailable() || getLogicalWindowWidth() >= WIDE_BREAKPOINT_PX
      : true
  );
  const [windowTransition, setWindowTransition] = useState<"expanding" | null>(() =>
    typeof window !== "undefined" &&
    isNativeBridgeAvailable() &&
    getLogicalWindowWidth() < WIDE_BREAKPOINT_PX
      ? "expanding"
      : null
  );
  const [justRevealed, setJustRevealed] = useState(false);

  const activeRunIdRef = useRef<string | null>(null);
  const runningRef = useRef(false);
  const mountedRef = useRef(true);
  const resizingRef = useRef(false);
  const windowTransitionSeqRef = useRef(0);
  const revealTimerRef = useRef<number | null>(null);

  useEffect(() => {
    runningRef.current = running;
  }, [running]);

  // Persist config & custom profiles
  useEffect(() => {
    persistQuickExportConfig(config);
  }, [config]);

  useEffect(() => {
    persistCustomExportProfiles(customProfiles);
  }, [customProfiles]);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  // Track manual window resizes while idle
  useEffect(() => {
    const onResize = () => {
      if (resizingRef.current) return;
      setIsWide(getLogicalWindowWidth() >= WIDE_BREAKPOINT_PX);
    };
    window.addEventListener("resize", onResize);
    return () => window.removeEventListener("resize", onResize);
  }, []);

  // Always force wide workbench on entry with smooth ease-in-out glide & skeleton reveal
  useEffect(() => {
    const seq = ++windowTransitionSeqRef.current;
    setWindowExpandedByTool(true);

    const currentWidth = getLogicalWindowWidth();
    const needsWideGlide =
      isNativeBridgeAvailable() && currentWidth < WIDE_WINDOW_WIDTH - 20;

    if (!needsWideGlide) {
      setWindowTransition(null);
      setIsWide(isNativeBridgeAvailable() || currentWidth >= WIDE_BREAKPOINT_PX);
      return () => {
        windowTransitionSeqRef.current += 1;
        if (revealTimerRef.current !== null) {
          window.clearTimeout(revealTimerRef.current);
          revealTimerRef.current = null;
        }
      };
    }

    const crossesBreakpoint = currentWidth < WIDE_BREAKPOINT_PX;
    const backgroundHex = document.documentElement.classList.contains("dark")
      ? "#0a0a0a"
      : "#ffffff";

    resizingRef.current = true;
    if (crossesBreakpoint) {
      setWindowTransition("expanding");
    }

    void (async () => {
      if (crossesBreakpoint) {
        await new Promise<void>((resolve) =>
          window.requestAnimationFrame(() =>
            window.requestAnimationFrame(() => resolve())
          )
        );
        if (windowTransitionSeqRef.current !== seq) return;
      }

      try {
        await boomflowApi.setWindowSize({
          width: WIDE_WINDOW_WIDTH,
          animate: true,
          durationMs: crossesBreakpoint ? 220 : 185,
          easing: "easeInOut",
          backgroundHex
        });
      } catch {
        // Ignore in browser preview
      }

      if (windowTransitionSeqRef.current !== seq) return;
      resizingRef.current = false;
      setIsWide(
        isNativeBridgeAvailable() || getLogicalWindowWidth() >= WIDE_BREAKPOINT_PX
      );
      if (crossesBreakpoint) {
        setWindowTransition(null);
        setJustRevealed(true);
        revealTimerRef.current = window.setTimeout(() => {
          revealTimerRef.current = null;
          setJustRevealed(false);
        }, 220);
      }
    })();

    return () => {
      windowTransitionSeqRef.current += 1;
      resizingRef.current = false;
      if (revealTimerRef.current !== null) {
        window.clearTimeout(revealTimerRef.current);
        revealTimerRef.current = null;
      }
    };
  }, []);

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
        // Auto-select detected outline subclass without silently overriding the user's Fab Drawing checkbox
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
          return next;
        });
      } catch (err) {
        if (!mountedRef.current) return;
        setContext(null);
        if (!silent) {
          const resolved = resolveError(err, "QUICK_EXPORT_CONTEXT_FAILED");
          const desc =
            resolved.detail.toLowerCase().includes("no design is open") ||
            resolved.message.toLowerCase().includes("no design is open")
              ? t("errorNoDesign")
              : formatResolvedError(resolved);
          toast.error(t("noDesignLoaded"), {
            description: desc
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
        setConfig((prev) =>
          prev.outlineTouchedByUser ? { ...prev, outlineTouchedByUser: false } : prev
        );
        void refreshContext(true);
      }
    });
    return () => dispose();
  }, [refreshContext]);

  const patchConfig = useCallback((patch: Partial<QuickExportUiConfig>) => {
    setConfig((prev) => ({ ...prev, ...patch }));
  }, []);

  const applyPreset = useCallback((presetId: QuickExportScenePresetId) => {
    const found = SCENE_PRESETS.find((p) => p.id === presetId);
    if (!found) return;
    setConfig((prev) => {
      const targetFab = found.patch.fabPreset ?? prev.fabPreset;
      const tpl = NAMING_PRESET_TEMPLATES[targetFab] ?? NAMING_PRESET_TEMPLATES.jlcpcb;
      return {
        ...prev,
        ...found.patch,
        activePreset: presetId,
        activeCustomProfileId: null,
        disabledFilms: [],
        filmLayerOverrides: [],
        fabDrawing:
          typeof found.fabDrawingEnabled === "boolean"
            ? { ...prev.fabDrawing, enabled: found.fabDrawingEnabled }
            : prev.fabDrawing,
        namingOptions: {
          ...tpl,
          boardPrefixOverride: prev.namingOptions.boardPrefixOverride,
          appendRevisionToFiles: prev.namingOptions.appendRevisionToFiles,
          gerberZipTemplate: prev.namingOptions.gerberZipTemplate
        }
      };
    });
  }, []);

  const handleApplyCustomProfile = useCallback(
    (profile: QuickExportCustomProfile) => {
      setConfig((prev) => ({
        ...prev,
        ...profile.config,
        activePreset: "custom",
        activeCustomProfileId: profile.id,
        outlineTouchedByUser: false
      }));
      toast.success(t("profiles.toastApplied", { name: profile.name }));
    },
    [t]
  );

  const handleSaveCustomProfile = useCallback(
    (name: string, description: string) => {
      const id = `profile-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
      const nextProfile: QuickExportCustomProfile = {
        id,
        name,
        description: description || undefined,
        updatedAt: new Date().toISOString(),
        config: extractProfileSnapshot(config)
      };
      setCustomProfiles((prev) => [nextProfile, ...prev]);
      setConfig((prev) => ({
        ...prev,
        activePreset: "custom",
        activeCustomProfileId: id
      }));
      toast.success(t("profiles.toastSaved", { name }));
    },
    [config, t]
  );

  const handleUpdateActiveProfile = useCallback(() => {
    const targetId = config.activeCustomProfileId;
    if (!targetId) return;
    const snap = extractProfileSnapshot(config);
    let updatedName = "";
    setCustomProfiles((prev) =>
      prev.map((p) => {
        if (p.id !== targetId) return p;
        updatedName = p.name;
        return {
          ...p,
          updatedAt: new Date().toISOString(),
          config: snap
        };
      })
    );
    if (updatedName) {
      toast.success(t("profiles.toastUpdated", { name: updatedName }));
    }
  }, [config, t]);

  const handleDeleteCustomProfile = useCallback(
    (id: string) => {
      setCustomProfiles((prev) => prev.filter((p) => p.id !== id));
      setConfig((prev) =>
        prev.activeCustomProfileId === id ? { ...prev, activeCustomProfileId: null } : prev
      );
      toast.info(t("profiles.toastDeleted"));
    },
    [t]
  );

  const handleExportCustomProfile = useCallback(
    async (profile: QuickExportCustomProfile) => {
      const content = serializeCustomProfileJson(profile);
      const safeName =
        profile.name.replace(/[\\/:*?"<>|]/g, "_").trim() || "boomflow-gerber-profile";
      const defaultFile = `${safeName}.boomflow-gerber.json`;
      try {
        const picked = await boomflowApi.pickSaveJsonPath(defaultFile);
        if (picked) {
          await boomflowApi.writeTextFile({ path: picked, content });
          toast.success(t("profiles.toastExported", { name: profile.name }));
          return;
        }
      } catch {
        // Fallback to browser download below
      }
      try {
        const blob = new Blob([content], { type: "application/json;charset=utf-8" });
        const url = URL.createObjectURL(blob);
        const a = document.createElement("a");
        a.href = url;
        a.download = defaultFile;
        document.body.appendChild(a);
        a.click();
        a.remove();
        URL.revokeObjectURL(url);
        toast.success(t("profiles.toastExported", { name: profile.name }));
      } catch (err) {
        toast.error(err instanceof Error ? err.message : String(err));
      }
    },
    [t]
  );

  const handleImportCustomProfileJson = useCallback(
    (rawJson: string) => {
      const parsed = parseCustomProfileJson(rawJson);
      if (!parsed) {
        toast.error(t("profiles.toastImportInvalid"));
        return;
      }
      setCustomProfiles((prev) => [parsed, ...prev]);
      setConfig((prev) => ({
        ...prev,
        ...parsed.config,
        activePreset: "custom",
        activeCustomProfileId: parsed.id,
        outlineTouchedByUser: false
      }));
      toast.success(t("profiles.toastImported", { name: parsed.name }));
    },
    [t]
  );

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

  const handleOpenDesignQa = useCallback(() => {
    navigate(buildToolRoutePath("design-qa"));
  }, [navigate]);

  const handleOpenAutoRefdes = useCallback(() => {
    navigate(buildToolRoutePath("auto-refdes"));
  }, [navigate]);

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

    if (hasCoreStep || hasFabStep) {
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
            stepKey: "ibom",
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
    hasFabStep,
    isDark,
    isWide,
    refreshContext,
    runToolAction,
    t
  ]);

  const exportButtonLabel = running
    ? t("actions.exporting", { percent: Math.max(2, Math.min(99, progress?.percent ?? 5)) })
    : t("actions.runExport");

  const isWindowResizing = windowTransition !== null;

  return (
    <div className="flex h-full min-h-0 flex-1 flex-col gap-2.5">
      {/* Compact Header Bar (forced wide mode — no compact toggle button) */}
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
      </div>

      {/* Main Workbench with Lightweight Expanding Skeleton & Ease-In-Out Reveal */}
      <div className="relative flex min-h-0 flex-1 flex-col">
        {isWindowResizing && (
          <div
            aria-hidden="true"
            style={{ contain: "strict" }}
            className="animate-in fade-in duration-150 ease-in-out absolute inset-0 z-20 grid grid-cols-12 gap-3 bg-background"
          >
            <div
              className={cn(
                "col-span-7 flex flex-col gap-2.5 border border-border/70 bg-card p-3",
                SHADCN_PANEL_RADIUS
              )}
            >
              <div className="h-14 shrink-0 rounded-md bg-muted/55" />
              <div className="grid shrink-0 grid-cols-2 gap-2">
                <div className="h-14 rounded-md bg-muted/45" />
                <div className="h-14 rounded-md bg-muted/45" />
              </div>
              <div className="flex flex-1 flex-col gap-2 overflow-hidden">
                <div className="h-11 rounded-md bg-muted/40" />
                <div className="h-11 rounded-md bg-muted/35" />
                <div className="h-11 rounded-md bg-muted/35" />
                <div className="h-11 rounded-md bg-muted/30" />
              </div>
            </div>
            <div className="col-span-5 flex flex-col gap-2.5">
              <div
                className={cn(
                  "flex flex-1 flex-col items-center justify-center gap-2 border border-border/70 bg-card p-3",
                  SHADCN_PANEL_RADIUS
                )}
              >
                <div className="h-2.5 w-32 rounded-full bg-muted/60" />
                <span className="text-xs text-muted-foreground">{t("expandingWorkbench")}</span>
              </div>
              <div
                className={cn(
                  "h-14 shrink-0 border border-border/70 bg-card p-2",
                  SHADCN_PANEL_RADIUS
                )}
              >
                <div className="h-full w-full rounded-md bg-muted/55" />
              </div>
            </div>
          </div>
        )}

        <div
          style={isWindowResizing ? { contentVisibility: "hidden", contain: "strict" } : undefined}
          className={cn(
            "flex min-h-0 flex-1 flex-col",
            isWindowResizing && "pointer-events-none select-none",
            justRevealed && "animate-in fade-in duration-200 ease-in-out"
          )}
        >
          {isWide ? (
            <div className="grid min-h-0 flex-1 grid-cols-12 gap-3">
          {/* Left Column: Pre-flight & Configuration */}
          <ScrollArea className="col-span-7 min-h-0 [&_[data-slot=scroll-area-viewport]>div]:!block">
            <div className="space-y-3 p-0.5 pr-2 pb-1">
              <PreflightCard
                context={context}
                loading={loadingContext}
                bridgeAvailable={bridgeAvailable}
                updateShapesBeforeExport={config.updateShapesBeforeExport}
                onRefresh={() => void refreshContext(false)}
                onEnableUpdateShapes={() => patchConfig({ updateShapesBeforeExport: true })}
                onOpenDesignQa={handleOpenDesignQa}
                onOpenAutoRefdes={handleOpenAutoRefdes}
              />
              <ExportConfigPanel
                config={config}
                context={context}
                customProfiles={customProfiles}
                disabled={isInteractionLocked}
                fabBusy={fabBusy}
                onPatchConfig={patchConfig}
                onApplyPreset={applyPreset}
                onApplyCustomProfile={handleApplyCustomProfile}
                onSaveCustomProfile={handleSaveCustomProfile}
                onUpdateActiveProfile={handleUpdateActiveProfile}
                onDeleteCustomProfile={handleDeleteCustomProfile}
                onExportCustomProfile={(p) => void handleExportCustomProfile(p)}
                onImportCustomProfileJson={handleImportCustomProfileJson}
                onToggleStep={toggleStep}
                onPickOutputDir={() => void handlePickOutputDir()}
                onPlaceFabDrawing={() => void handlePlaceFabDrawing()}
                onClearFabDrawing={() => void handleClearFabDrawing()}
              />
            </div>
          </ScrollArea>

          {/* Right Column: Live Pipeline, Verification Manifest & Pinned Bottom CTA */}
          <div className="col-span-5 flex min-h-0 flex-col gap-2.5">
            <ScrollArea className="min-h-0 flex-1 [&_[data-slot=scroll-area-viewport]>div]:!block">
              <div className="p-0.5 pr-2 pb-1">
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
        <div className="flex min-h-0 flex-1 flex-col gap-2.5">
          <Tabs
            value={narrowTab}
            onValueChange={(v) => setNarrowTab(v as "config" | "output")}
            className="flex min-h-0 flex-1 flex-col"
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
              className="mt-2.5 min-h-0 flex-1 data-[state=active]:flex data-[state=active]:flex-col data-[state=inactive]:hidden"
            >
              <ScrollArea className="min-h-0 flex-1 [&_[data-slot=scroll-area-viewport]>div]:!block">
                <div className="space-y-3 p-0.5 pr-2 pb-1">
                  <PreflightCard
                    context={context}
                    loading={loadingContext}
                    bridgeAvailable={bridgeAvailable}
                    updateShapesBeforeExport={config.updateShapesBeforeExport}
                    onRefresh={() => void refreshContext(false)}
                    onEnableUpdateShapes={() => patchConfig({ updateShapesBeforeExport: true })}
                    onOpenDesignQa={handleOpenDesignQa}
                    onOpenAutoRefdes={handleOpenAutoRefdes}
                  />
                  <ExportConfigPanel
                    config={config}
                    context={context}
                    customProfiles={customProfiles}
                    disabled={isInteractionLocked}
                    fabBusy={fabBusy}
                    onPatchConfig={patchConfig}
                    onApplyPreset={applyPreset}
                    onApplyCustomProfile={handleApplyCustomProfile}
                    onSaveCustomProfile={handleSaveCustomProfile}
                    onUpdateActiveProfile={handleUpdateActiveProfile}
                    onDeleteCustomProfile={handleDeleteCustomProfile}
                    onExportCustomProfile={(p) => void handleExportCustomProfile(p)}
                    onImportCustomProfileJson={handleImportCustomProfileJson}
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
              className="mt-2.5 min-h-0 flex-1 data-[state=active]:flex data-[state=active]:flex-col data-[state=inactive]:hidden"
            >
              <ScrollArea className="min-h-0 flex-1 [&_[data-slot=scroll-area-viewport]>div]:!block">
                <div className="p-0.5 pr-2 pb-1">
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
      </div>
    </div>
  );
}
