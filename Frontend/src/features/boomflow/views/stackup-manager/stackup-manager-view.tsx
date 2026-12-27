import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { toast } from "sonner";
import { save as saveDialog } from "@tauri-apps/plugin-dialog";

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
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger
} from "@/components/ui/dropdown-menu";
import { IconPlaceholder } from "@/components/ui/icons/icon-placeholder";
import { Separator } from "@/components/ui/separator";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { ToggleGroup, ToggleGroupItem } from "@/components/ui/toggle-group";
import { TooltipProvider } from "@/components/ui/tooltip";
import { boomflowApi } from "@/features/boomflow/api/boomflow-api";
import type {
  ImpedanceRuleConfig,
  StackupLayer,
  StackupPreset
} from "@/features/boomflow/generated";
import { useResponsiveWide } from "@/features/boomflow/hooks/use-responsive-wide";
import { useAppStore } from "@/features/boomflow/store";
import {
  MM_PER_MIL,
  useStackupStore,
  type StackupDisplayUnit
} from "@/features/boomflow/stores/stackup-store";
import { cn } from "@/lib/utils";

import { StackupCmSyncPanel } from "./stackup-cm-sync-panel";
import { StackupImpedancePanel } from "./stackup-impedance-panel";
import { StackupImportDialog } from "./stackup-import-dialog";
import { StackupLayersPanel } from "./stackup-layers-panel";
import { StackupSandboxPanel } from "./stackup-sandbox-panel";
import { StackupSaveTemplateDialog } from "./stackup-save-template-dialog";

const SPLIT_BREAKPOINT_PX = 960;

function extractErrMessage(err: unknown): string {
  if (err && typeof err === "object" && "meta" in err) {
    const meta = (err as { meta?: { detail?: string; message?: string } }).meta;
    if (meta?.message) return meta.message;
    if (meta?.detail) return meta.detail;
  }
  return err instanceof Error ? err.message : String(err);
}

export function StackupManagerView() {
  const { t } = useTranslation("stackup-manager");

  const bridgeAvailable = useAppStore((s) => s.bridgeAvailable);
  const allegroReady = useAppStore((s) => Boolean(s.bridgeStatus?.bridgeReady));

  const initialized = useStackupStore((s) => s.initialized);
  const unit = useStackupStore((s) => s.unit);
  const profileName = useStackupStore((s) => s.profileName);
  const selectedLayerId = useStackupStore((s) => s.selectedLayerId);
  const presets = useStackupStore((s) => s.presets);
  const layers = useStackupStore((s) => s.layers);
  const rules = useStackupStore((s) => s.rules);
  const solverOptions = useStackupStore((s) => s.solverOptions);
  const spacing = useStackupStore((s) => s.spacing);
  const applyOptions = useStackupStore((s) => s.applyOptions);
  const overrides = useStackupStore((s) => s.overrides);
  const matrixResult = useStackupStore((s) => s.matrixResult);
  const boardContext = useStackupStore((s) => s.boardContext);
  const lastApplyResult = useStackupStore((s) => s.lastApplyResult);

  const setUnit = useStackupStore((s) => s.setUnit);
  const setProfileName = useStackupStore((s) => s.setProfileName);
  const setSelectedLayerId = useStackupStore((s) => s.setSelectedLayerId);
  const initFromBundle = useStackupStore((s) => s.initFromBundle);
  const setPresets = useStackupStore((s) => s.setPresets);
  const loadPreset = useStackupStore((s) => s.loadPreset);
  const setLayers = useStackupStore((s) => s.setLayers);
  const updateLayer = useStackupStore((s) => s.updateLayer);
  const updateRule = useStackupStore((s) => s.updateRule);
  const setRuleLayerOverride = useStackupStore((s) => s.setRuleLayerOverride);
  const addRule = useStackupStore((s) => s.addRule);
  const removeRule = useStackupStore((s) => s.removeRule);
  const updateSolverOptions = useStackupStore((s) => s.updateSolverOptions);
  const updateSpacing = useStackupStore((s) => s.updateSpacing);
  const updateApplyOptions = useStackupStore((s) => s.updateApplyOptions);
  const setCellOverride = useStackupStore((s) => s.setCellOverride);
  const clearOverrides = useStackupStore((s) => s.clearOverrides);
  const setMatrixResult = useStackupStore((s) => s.setMatrixResult);
  const setBoardContext = useStackupStore((s) => s.setBoardContext);
  const setLastApplyResult = useStackupStore((s) => s.setLastApplyResult);
  const applyImported = useStackupStore((s) => s.applyImported);

  const [importOpen, setImportOpen] = useState(false);
  const [saveTemplateOpen, setSaveTemplateOpen] = useState(false);
  const [solving, setSolving] = useState(false);
  const [readingBoard, setReadingBoard] = useState(false);
  const [applying, setApplying] = useState(false);
  const [undoing, setUndoing] = useState(false);

  const [narrowTab, setNarrowTab] = useState<"stackup" | "impedance" | "cmSync" | "sandbox">(
    "stackup"
  );
  const [wideRightTab, setWideRightTab] = useState<"impedance" | "cmSync" | "sandbox">(
    "impedance"
  );

  // Responsive layout mode: >= 768px side-by-side split; < 768px full-height native Tabs
  const isSplitLayout = useResponsiveWide(SPLIT_BREAKPOINT_PX);
  const solveSeqRef = useRef(0);

  // 1. Load built-in presets on mount
  useEffect(() => {
    if (initialized && presets.length > 0) return;
    void boomflowApi
      .stackupGetPresets()
      .then((bundle) => {
        initFromBundle(bundle.presets, bundle.defaultRules, bundle.defaultSpacing);
      })
      .catch(() => {
        // Ignore in web preview without Tauri
      });
  }, [initFromBundle, initialized, presets.length]);

  // 2. Refresh live Allegro board context silently when connected
  const refreshBoardContext = useCallback(
    async (importBoardLayers: boolean) => {
      if (!bridgeAvailable || !allegroReady) return;
      setReadingBoard(true);
      try {
        const ctx = await boomflowApi.stackupGetBoardContext();
        setBoardContext(ctx);
        if (importBoardLayers && ctx.importedLayers.length >= 2) {
          applyImported(ctx.designName || "Live Allegro Board", ctx.importedLayers);
          const copperCount = ctx.importedLayers.filter(
            (l) => l.role === "signal" || l.role === "plane"
          ).length;
          toast.success(t("toast.boardLoaded", { count: copperCount }));
        }
      } catch (err) {
        if (importBoardLayers) {
          toast.error(t("toast.boardReadFailed", { msg: extractErrMessage(err) }));
        }
      } finally {
        setReadingBoard(false);
      }
    },
    [allegroReady, applyImported, bridgeAvailable, setBoardContext, t]
  );

  useEffect(() => {
    if (!allegroReady) {
      if (boardContext) setBoardContext(null);
      return;
    }
    if (bridgeAvailable && !boardContext) {
      void refreshBoardContext(false);
    }
  }, [allegroReady, boardContext, bridgeAvailable, refreshBoardContext, setBoardContext]);

  // 3. Automatically run 2D EM field solver whenever stackup, rules, options, or manual overrides change
  const runMatrixSolve = useCallback(async () => {
    if (layers.length < 2) return;
    const seq = ++solveSeqRef.current;
    setSolving(true);
    try {
      const res = await boomflowApi.stackupSolveMatrix({
        layers,
        rules,
        options: solverOptions,
        overrides
      });
      if (solveSeqRef.current === seq) {
        setMatrixResult(res);
      }
    } catch {
      // Ignore transient invalid edits
    } finally {
      if (solveSeqRef.current === seq) {
        setSolving(false);
      }
    }
  }, [layers, overrides, rules, setMatrixResult, solverOptions]);

  useEffect(() => {
    const timer = window.setTimeout(() => {
      void runMatrixSolve();
    }, 160);
    return () => window.clearTimeout(timer);
  }, [runMatrixSolve]);

  // Handlers
  const handleSelectPreset = useCallback(
    (preset: StackupPreset) => {
      loadPreset(preset);
      toast.success(t("toast.presetLoaded", { name: preset.name }));
    },
    [loadPreset, t]
  );

  const handleImported = useCallback(
    (
      name: string,
      importedLayers: StackupLayer[],
      suggestedRules?: ImpedanceRuleConfig[],
      format?: string
    ) => {
      applyImported(name, importedLayers, suggestedRules);
      toast.success(
        t("toast.fileImported", {
          count: importedLayers.length,
          format: format ?? "file"
        })
      );
    },
    [applyImported, t]
  );

  const handleExport = useCallback(
    async (format: "json" | "csv") => {
      try {
        const ext = format === "csv" ? "csv" : "json";
        const defaultName = `${profileName.replace(/[^A-Za-z0-9_-]+/g, "_") || "stackup"}.${ext}`;
        const path = await saveDialog({
          defaultPath: defaultName,
          filters: [
            {
              name: format === "csv" ? "CSV Stackup & Impedance Table" : "BoomFlow Stackup JSON",
              extensions: [ext]
            }
          ]
        });
        if (!path) return;
        const saved = await boomflowApi.stackupExportProfile({
          path,
          format,
          profile: {
            version: 1,
            name: profileName,
            layers,
            rules,
            solverOptions,
            spacing
          },
          solvedCells: matrixResult?.cells ?? []
        });
        toast.success(t("toast.exported", { path: saved }));
      } catch (err) {
        toast.error(extractErrMessage(err));
      }
    },
    [layers, matrixResult, profileName, rules, solverOptions, spacing, t]
  );

  const handleApply = useCallback(
    async (mode: "all" | "stackup" | "cm") => {
      if (!allegroReady) return;
      setApplying(true);
      try {
        const effectiveApplyOptions = {
          ...applyOptions,
          applyStackup: mode === "cm" ? false : mode === "stackup" ? true : applyOptions.applyStackup,
          applyPhysicalCsets:
            mode === "stackup" ? false : mode === "cm" ? true : applyOptions.applyPhysicalCsets,
          applySpacingCsets:
            mode === "stackup" ? false : mode === "cm" ? applyOptions.applySpacingCsets : applyOptions.applySpacingCsets,
          createNetClasses: mode === "stackup" ? false : applyOptions.createNetClasses,
          applyElectricalCsets: mode === "stackup" ? false : applyOptions.applyElectricalCsets
        };

        // Ensure freshly solved impedance cells are always sent to Allegro (never stale pre-debounce values)
        let freshCells = matrixResult?.cells ?? [];
        if (
          mode !== "stackup" &&
          layers.length >= 2 &&
          (effectiveApplyOptions.applyPhysicalCsets ||
            effectiveApplyOptions.applySpacingCsets ||
            effectiveApplyOptions.applyElectricalCsets)
        ) {
          const solved = await boomflowApi.stackupSolveMatrix({
            layers,
            rules,
            options: solverOptions,
            overrides
          });
          setMatrixResult(solved);
          freshCells = solved.cells;
        }

        const res = await boomflowApi.stackupApplyToAllegro({
          layers,
          rules,
          solvedCells: freshCells,
          solverOptions,
          spacing,
          applyOptions: effectiveApplyOptions
        });
        setLastApplyResult(res);
        toast.success(t("toast.applySuccess", { summary: res.summary }));
        void refreshBoardContext(false);
      } catch (err) {
        toast.error(t("toast.applyFailed", { msg: extractErrMessage(err) }));
      } finally {
        setApplying(false);
      }
    },
    [
      allegroReady,
      applyOptions,
      layers,
      matrixResult,
      overrides,
      refreshBoardContext,
      rules,
      setLastApplyResult,
      setMatrixResult,
      solverOptions,
      spacing,
      t
    ]
  );

  const handleUndo = useCallback(async () => {
    if (!allegroReady) return;
    setUndoing(true);
    try {
      await boomflowApi.stackupUndoLast();
      toast.success(t("toast.undoSuccess"));
      void refreshBoardContext(false);
    } catch (err) {
      toast.error(t("toast.undoFailed", { msg: extractErrMessage(err) }));
    } finally {
      setUndoing(false);
    }
  }, [allegroReady, refreshBoardContext, t]);

  const handleAddCustomRule = useCallback(() => {
    const used = new Set(rules.map((r) => r.name.trim().toUpperCase()));
    let seq = rules.length + 1;
    while (used.has(`IMP_${seq}`)) {
      seq += 1;
    }
    addRule({
      id: `rule_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 5)}`,
      name: `IMP_${seq}`,
      mode: "differential",
      targetOhm: 100,
      preferredSpacingMm: 5.0 * MM_PER_MIL,
      spacingRatio: null,
      coplanarGapMm: null,
      topologyOverride: null,
      layerOverrides: {},
      enabled: true,
      createSpacingCset: true,
      spacingMultiplier: 3.0,
      description: ""
    });
  }, [addRule, rules]);

  const handleAdoptSandboxRule = useCallback(
    (rule: ImpedanceRuleConfig) => {
      addRule(rule);
      toast.success(t("toast.adoptedRule", { name: rule.name }));
    },
    [addRule, t]
  );

  const customTemplates = useMemo(
    () => presets.filter((p) => p.isCustom),
    [presets]
  );

  const handleTemplateSaved = useCallback(
    (updatedPresets: StackupPreset[], savedName: string) => {
      setPresets(updatedPresets);
      setProfileName(savedName);
      toast.success(t("toast.templateSaved", { name: savedName }));
    },
    [setPresets, setProfileName, t]
  );

  const handleDeleteTemplate = useCallback(
    async (id: string, name: string) => {
      try {
        const updatedPresets = await boomflowApi.stackupDeleteCustomTemplate({ id });
        setPresets(updatedPresets);
        toast.success(t("toast.templateDeleted", { name }));
      } catch (err) {
        toast.error(extractErrMessage(err));
      }
    },
    [setPresets, t]
  );

  const canUndo = Boolean(boardContext?.hasUndo || lastApplyResult?.hasUndo);

  const stackupPanelNode = (
    <StackupLayersPanel
      layers={layers}
      unit={unit}
      selectedLayerId={selectedLayerId}
      matrixResult={matrixResult}
      boardContext={boardContext}
      onSelectLayer={setSelectedLayerId}
      onUpdateLayer={updateLayer}
      onSetLayers={setLayers}
      onSaveTemplate={() => setSaveTemplateOpen(true)}
    />
  );

  const impedancePanelNode = (
    <StackupImpedancePanel
      unit={unit}
      rules={rules}
      solverOptions={solverOptions}
      overrides={overrides}
      matrixResult={matrixResult}
      solving={solving}
      hideTopActions={isSplitLayout}
      onUpdateRule={updateRule}
      onSetRuleLayerOverride={setRuleLayerOverride}
      onAddRule={addRule}
      onRemoveRule={removeRule}
      onUpdateSolverOptions={updateSolverOptions}
      onSetCellOverride={setCellOverride}
      onClearOverrides={clearOverrides}
      onRecompute={() => void runMatrixSolve()}
    />
  );

  const cmSyncPanelNode = (
    <StackupCmSyncPanel
      unit={unit}
      layers={layers}
      rules={rules}
      spacing={spacing}
      applyOptions={applyOptions}
      boardContext={boardContext}
      lastApplyResult={lastApplyResult}
      onUpdateSpacing={updateSpacing}
      onUpdateApplyOptions={updateApplyOptions}
    />
  );

  const sandboxPanelNode = (
    <StackupSandboxPanel
      unit={unit}
      layers={layers}
      solverOptions={solverOptions}
      onAdoptRule={handleAdoptSandboxRule}
    />
  );

  return (
    <TooltipProvider delayDuration={200}>
      <div className="flex min-h-0 flex-1 flex-col gap-3">
        {/* Top Toolbar Card (uniform sm controls, zero Input) */}
        <Card size="sm" className="shrink-0">
          <CardHeader className="min-w-0">
            <CardTitle
              className="min-w-0 truncate text-sm"
              title={profileName}
            >
              {profileName}
            </CardTitle>
            <CardDescription className="min-w-0 text-xs">
              {t("subtitle")}
            </CardDescription>
          </CardHeader>
          <CardContent className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex flex-wrap items-center gap-1.5">
              <Button size="sm" onClick={() => setImportOpen(true)}>
                <IconPlaceholder
                  lucide="FileInput"
                  hugeicons="FileImportIcon"
                  remixicon="RiImportLine"
                />
                {t("toolbar.importBtn")}
              </Button>

              <Button
                variant="outline"
                size="sm"
                disabled={!allegroReady || readingBoard}
                onClick={() => void refreshBoardContext(true)}
              >
                <IconPlaceholder
                  lucide="Cpu"
                  hugeicons="ChipIcon"
                  remixicon="RiCpuLine"
                />
                {t("toolbar.readBoard")}
              </Button>
            </div>

            <div className="flex flex-wrap items-center gap-1.5">
              <ToggleGroup
                type="single"
                size="sm"
                variant="outline"
                value={unit}
                onValueChange={(v) => {
                  if (v === "mil" || v === "mm") {
                    setUnit(v as StackupDisplayUnit);
                  }
                }}
              >
                <ToggleGroupItem value="mil">{t("units.mil")}</ToggleGroupItem>
                <ToggleGroupItem value="mm">{t("units.mm")}</ToggleGroupItem>
              </ToggleGroup>

              <DropdownMenu>
                <DropdownMenuTrigger asChild>
                  <Button variant="outline" size="icon-sm" title={t("toolbar.export")}>
                    <IconPlaceholder
                      lucide="FileOutput"
                      hugeicons="FileExportIcon"
                      remixicon="RiExportLine"
                    />
                  </Button>
                </DropdownMenuTrigger>
                <DropdownMenuContent align="end">
                  <DropdownMenuItem onClick={() => void handleExport("json")}>
                    {t("toolbar.exportJson")}
                  </DropdownMenuItem>
                  <DropdownMenuItem onClick={() => void handleExport("csv")}>
                    {t("toolbar.exportCsv")}
                  </DropdownMenuItem>
                </DropdownMenuContent>
              </DropdownMenu>
            </div>
          </CardContent>
        </Card>

      {/* Main Content Area: Wide Split-Pane vs Narrow Full-Height Native Tabs */}
      {isSplitLayout ? (
        <div className="grid min-h-0 flex-1 grid-cols-[minmax(0,1fr)_minmax(0,1.22fr)] gap-3">
          {/* Left Pane: Cross-Section & Editable Stackup */}
          <Card size="sm" className="flex min-h-0 flex-col">
            <CardHeader>
              <CardTitle className="text-sm">{t("stackup.title")}</CardTitle>
              <CardDescription className="text-xs">
                {t("stackup.description")}
              </CardDescription>
            </CardHeader>
            <CardContent className="flex min-h-0 flex-1 flex-col">
              {stackupPanelNode}
            </CardContent>
          </Card>

          {/* Right Pane: Impedance Matrix / CM Sync / Sandbox */}
          <Card size="sm" className="flex min-h-0 flex-col">
            <Tabs
              value={wideRightTab}
              onValueChange={(v) => setWideRightTab(v as typeof wideRightTab)}
              className="flex min-h-0 flex-1 flex-col"
            >
              <CardHeader className="items-center">
                <TabsList>
                  <TabsTrigger value="impedance">{t("tabs.impedance")}</TabsTrigger>
                  <TabsTrigger value="cmSync">{t("tabs.cmSync")}</TabsTrigger>
                  <TabsTrigger value="sandbox">{t("tabs.sandbox")}</TabsTrigger>
                </TabsList>
                {wideRightTab === "impedance" ? (
                  <CardAction className="flex flex-wrap items-center justify-end gap-1.5 self-center">
                    {matrixResult ? (
                      <Badge variant="outline" className="hidden font-mono xl:inline-flex">
                        {t("kpi.solveTime", { ms: matrixResult.elapsedMs })}
                      </Badge>
                    ) : null}
                    {overrides.length > 0 ? (
                      <Button variant="ghost" size="sm" onClick={clearOverrides}>
                        {t("impedance.clearOverrides")} ({overrides.length})
                      </Button>
                    ) : null}
                    <Button
                      variant="outline"
                      size="icon-sm"
                      title={t("impedance.recompute")}
                      onClick={() => void runMatrixSolve()}
                      disabled={solving}
                    >
                      <IconPlaceholder
                        lucide="RefreshCw"
                        hugeicons="RefreshIcon"
                        remixicon="RiRefreshLine"
                        className={cn(solving && "animate-spin")}
                      />
                    </Button>
                    <Button variant="outline" size="sm" onClick={handleAddCustomRule}>
                      <IconPlaceholder
                        lucide="Plus"
                        hugeicons="PlusSignIcon"
                        remixicon="RiAddLine"
                      />
                      {t("impedance.addRule")}
                    </Button>
                  </CardAction>
                ) : null}
              </CardHeader>
              <CardContent className="flex min-h-0 flex-1 flex-col">
                <TabsContent
                  value="impedance"
                  forceMount
                  className="mt-0 flex min-h-0 flex-1 flex-col data-[state=inactive]:hidden"
                >
                  {impedancePanelNode}
                </TabsContent>
                <TabsContent
                  value="cmSync"
                  forceMount
                  className="mt-0 flex min-h-0 flex-1 flex-col data-[state=inactive]:hidden"
                >
                  {cmSyncPanelNode}
                </TabsContent>
                <TabsContent
                  value="sandbox"
                  forceMount
                  className="mt-0 flex min-h-0 flex-1 flex-col data-[state=inactive]:hidden"
                >
                  {sandboxPanelNode}
                </TabsContent>
              </CardContent>
            </Tabs>
          </Card>
        </div>
      ) : (
        <Card size="sm" className="flex min-h-0 flex-1 flex-col">
          <Tabs
            value={narrowTab}
            onValueChange={(v) => setNarrowTab(v as typeof narrowTab)}
            className="flex min-h-0 flex-1 flex-col"
          >
            <CardHeader>
              <TabsList className="w-full">
                <TabsTrigger value="stackup" className="flex-1">
                  {t("tabs.stackup")}
                </TabsTrigger>
                <TabsTrigger value="impedance" className="flex-1">
                  {t("tabs.impedance")}
                </TabsTrigger>
                <TabsTrigger value="cmSync" className="flex-1">
                  {t("tabs.cmSync")}
                </TabsTrigger>
                <TabsTrigger value="sandbox" className="flex-1">
                  {t("tabs.sandbox")}
                </TabsTrigger>
              </TabsList>
            </CardHeader>
            <CardContent className="flex min-h-0 flex-1 flex-col">
              <TabsContent
                value="stackup"
                forceMount
                className="mt-0 flex min-h-0 flex-1 flex-col data-[state=inactive]:hidden"
              >
                {stackupPanelNode}
              </TabsContent>
              <TabsContent
                value="impedance"
                forceMount
                className="mt-0 flex min-h-0 flex-1 flex-col data-[state=inactive]:hidden"
              >
                {impedancePanelNode}
              </TabsContent>
              <TabsContent
                value="cmSync"
                forceMount
                className="mt-0 flex min-h-0 flex-1 flex-col data-[state=inactive]:hidden"
              >
                {cmSyncPanelNode}
              </TabsContent>
              <TabsContent
                value="sandbox"
                forceMount
                className="mt-0 flex min-h-0 flex-1 flex-col data-[state=inactive]:hidden"
              >
                {sandboxPanelNode}
              </TabsContent>
            </CardContent>
          </Tabs>
        </Card>
      )}

      {/* Bottom Unified Action Bar (uniform sm tier) */}
      <Card size="sm" className="shrink-0">
        <CardContent className="flex min-w-0 flex-wrap items-center justify-between gap-2">
          <div className="flex min-w-[min(100%,180px)] max-w-full flex-1 flex-wrap items-center gap-2">
            <Badge
              variant={allegroReady ? "secondary" : "outline"}
              className="min-w-0 max-w-full"
              title={
                allegroReady && boardContext
                  ? t("footer.connected", {
                      name: boardContext.designName,
                      units: boardContext.units
                    })
                  : t("footer.offline")
              }
            >
              <span className="min-w-0 truncate">
                {allegroReady && boardContext
                  ? t("footer.connected", {
                      name: boardContext.designName,
                      units: boardContext.units
                    })
                  : t("footer.offline")}
              </span>
            </Badge>
            {canUndo ? (
              <Button
                variant="outline"
                size="sm"
                disabled={!allegroReady || undoing || applying}
                onClick={() => void handleUndo()}
              >
                <IconPlaceholder
                  lucide="Undo2"
                  hugeicons="Undo02Icon"
                  remixicon="RiArrowGoBackLine"
                />
                {t("footer.undo")}
              </Button>
            ) : null}
          </div>

          <div className="flex flex-wrap items-center gap-1.5">
            <Button
              variant="outline"
              size="sm"
              disabled={!allegroReady || applying || solving || layers.length < 2}
              onClick={() => void handleApply("stackup")}
            >
              {t("footer.applyStackupOnly")}
            </Button>
            <Button
              variant="outline"
              size="sm"
              disabled={
                !allegroReady ||
                applying ||
                solving ||
                (matrixResult?.cells.length ?? 0) === 0
              }
              onClick={() => void handleApply("cm")}
            >
              {t("footer.applyCmOnly")}
            </Button>
            <Separator orientation="vertical" className="mx-0.5 hidden h-5 sm:block" />
            <Button
              size="sm"
              disabled={
                !allegroReady ||
                applying ||
                solving ||
                layers.length < 2 ||
                (!applyOptions.applyStackup &&
                  !applyOptions.applyPhysicalCsets &&
                  !applyOptions.applySpacingCsets &&
                  !applyOptions.createNetClasses &&
                  !applyOptions.applyElectricalCsets)
              }
              onClick={() => void handleApply("all")}
            >
              <IconPlaceholder
                lucide="Zap"
                hugeicons="FlashIcon"
                remixicon="RiFlashlightLine"
              />
              {t("footer.applyAll")}
            </Button>
          </div>
        </CardContent>
      </Card>

      {/* 1-Click Stackup Import Dialog */}
      <StackupImportDialog
        open={importOpen}
        onOpenChange={setImportOpen}
        presets={presets}
        allegroReady={allegroReady}
        onSelectPreset={handleSelectPreset}
        onDeleteTemplate={handleDeleteTemplate}
        onImported={handleImported}
        onReadLiveBoard={() => refreshBoardContext(true)}
      />

      {/* Save Current Stackup as Reusable Template Dialog */}
      <StackupSaveTemplateDialog
        open={saveTemplateOpen}
        onOpenChange={setSaveTemplateOpen}
        defaultName={profileName}
        layers={layers}
        rules={rules}
        solverOptions={solverOptions}
        spacing={spacing}
        existingCustomTemplates={customTemplates}
        onSaved={handleTemplateSaved}
      />
      </div>
    </TooltipProvider>
  );
}
