import { useMemo, useState } from "react";
import { useTranslation } from "react-i18next";

import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from "@/components/ui/collapsible";
import { IconPlaceholder } from "@/components/ui/icons/icon-placeholder";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import {
  Select,
  SelectContent,
  SelectGroup,
  SelectItem,
  SelectTrigger,
  SelectValue
} from "@/components/ui/select";
import { Separator } from "@/components/ui/separator";
import { Switch } from "@/components/ui/switch";
import {
  SHADCN_CONTROL_RADIUS,
  SHADCN_ITEM_RADIUS,
  SHADCN_PANEL_RADIUS
} from "@/features/boomflow/constants";
import type {
  QuickExportAssemblySource,
  QuickExportContext,
  QuickExportFabDrawingOptions,
  QuickExportFabPreset,
  QuickExportFilmMode,
  QuickExportGerberFormat,
  QuickExportIpcClass,
  QuickExportOutlineClass,
  QuickExportPdfMode,
  QuickExportSilkscreenColor,
  QuickExportSmtUnit,
  QuickExportSoldermaskColor,
  QuickExportSteps,
  QuickExportSurfaceFinish
} from "@/features/boomflow/types";
import { formatMiddleEllipsisPath } from "@/features/boomflow/utils";
import { cn } from "@/lib/utils";

import {
  buildPlannedFilms,
  isLegacyAllegro16,
  SCENE_PRESETS,
  type QuickExportScenePresetId,
  type QuickExportUiConfig
} from "./quick-export-presets";

interface ExportConfigPanelProps {
  config: QuickExportUiConfig;
  context: QuickExportContext | null;
  disabled: boolean;
  fabBusy: "place" | "clear" | null;
  onPatchConfig: (patch: Partial<QuickExportUiConfig>) => void;
  onApplyPreset: (presetId: QuickExportScenePresetId) => void;
  onToggleStep: (key: keyof QuickExportSteps, checked: boolean) => void;
  onPickOutputDir: () => void;
  onPlaceFabDrawing: () => void;
  onClearFabDrawing: () => void;
}

const CORE_STEP_KEYS: Array<keyof QuickExportSteps> = [
  "drill",
  "setGerber",
  "gerber",
  "asm",
  "smt",
  "pdf",
  "dxf",
  "ipc"
];

const FULL_WIDTH_SELECT_TRIGGER_CLASS =
  "h-8 w-full min-w-0 text-left text-xs *:data-[slot=select-value]:block! *:data-[slot=select-value]:truncate";

function OptionSwitchRow({
  id,
  label,
  checked,
  disabled,
  onChange
}: {
  id: string;
  label: string;
  checked: boolean;
  disabled: boolean;
  onChange: (checked: boolean) => void;
}) {
  return (
    <label
      htmlFor={id}
      className={cn(
        "flex cursor-pointer items-center justify-between gap-3 py-1 text-xs text-foreground select-none",
        disabled && "cursor-not-allowed opacity-60"
      )}
    >
      <span className="leading-snug">{label}</span>
      <Switch
        id={id}
        size="sm"
        checked={checked}
        disabled={disabled}
        onCheckedChange={onChange}
      />
    </label>
  );
}

function isImperialDesignUnits(units?: string): boolean {
  const low = (units ?? "").trim().toLowerCase();
  if (
    !low ||
    low.includes("milli") ||
    low === "mm" ||
    low.includes("centi") ||
    low === "cm" ||
    low.includes("micro")
  ) {
    return false;
  }
  return low === "mil" || low === "mils" || low.includes("inch") || low === "in";
}

export function ExportConfigPanel({
  config,
  context,
  disabled,
  fabBusy,
  onPatchConfig,
  onApplyPreset,
  onToggleStep,
  onPickOutputDir,
  onPlaceFabDrawing,
  onClearFabDrawing
}: ExportConfigPanelProps) {
  const { t } = useTranslation("quick-export");
  const [fabKitOpen, setFabKitOpen] = useState(true);
  const [fabSpecsOpen, setFabSpecsOpen] = useState(false);
  const [engineeringOpen, setEngineeringOpen] = useState(false);
  const [filmsOpen, setFilmsOpen] = useState(false);

  const patchFabDrawing = (patch: Partial<QuickExportFabDrawingOptions>) => {
    onPatchConfig({
      fabDrawing: {
        ...config.fabDrawing,
        ...patch
      }
    });
  };

  const fabOpts = config.fabDrawing;
  const anyFabModuleSelected =
    fabOpts.includeSheetFrame ||
    fabOpts.includeCrossSectionChart ||
    fabOpts.includeStackupTable ||
    fabOpts.arrangeHdiDrillLegends ||
    fabOpts.includeFabNotes ||
    fabOpts.includeDimensions ||
    fabOpts.includeTitleBlock ||
    fabOpts.includeFilmBlock ||
    fabOpts.includeToolingCorners;
  const isHdiContext =
    (context?.drillStats.blindBuriedViaCount ?? 0) > 0 ||
    (context?.drillStats.drillSpans?.length ?? 0) > 1;

  const plannedFilms = useMemo(() => buildPlannedFilms(context, config), [context, config]);
  const camFilms = useMemo(() => plannedFilms.filter((f) => !f.isHelper), [plannedFilms]);
  const disabledSet = useMemo(() => new Set(config.disabledFilms), [config.disabledFilms]);
  const enabledCamCount = useMemo(
    () => camFilms.filter((f) => !disabledSet.has(f.name)).length,
    [camFilms, disabledSet]
  );

  const handleToggleRefDesInSilk = (next: boolean) => {
    const patch: Partial<QuickExportUiConfig> = {
      includeRefDesInSilk: next,
      activePreset: "custom"
    };
    if (config.filmMode === "rebuild" && config.steps.gerber && !config.steps.setGerber) {
      patch.steps = {
        ...config.steps,
        setGerber: true
      };
    }
    onPatchConfig(patch);
  };

  const handleToggleFilm = (filmName: string, enabled: boolean) => {
    const next = new Set(config.disabledFilms);
    if (enabled) {
      next.delete(filmName);
    } else {
      next.add(filmName);
    }
    onPatchConfig({ disabledFilms: Array.from(next), activePreset: "custom" });
  };

  const handleSelectAllSteps = () => {
    onPatchConfig({
      activePreset: "custom",
      steps: {
        drill: true,
        setGerber: true,
        gerber: true,
        asm: true,
        smt: true,
        pdf: true,
        dxf: true,
        ipc: true
      },
      includeIbom: true,
      fabDrawing: {
        ...config.fabDrawing,
        enabled: true
      }
    });
  };

  const handleFabOnlySteps = () => {
    onPatchConfig({
      activePreset: "custom",
      steps: {
        drill: true,
        setGerber: true,
        gerber: true,
        asm: false,
        smt: false,
        pdf: false,
        dxf: false,
        ipc: false
      },
      includeIbom: false,
      fabDrawing: {
        ...config.fabDrawing,
        enabled: false
      }
    });
  };

  const resolvedOutputPreview = config.outputDir.trim()
    ? config.outputDir.trim()
    : context?.defaultOutputDir || t("delivery.defaultDirHint");

  return (
    <div className="space-y-3">
      {/* 1. Fab & Delivery Presets */}
      <section
        className={cn(
          "space-y-2 border border-border/75 bg-card p-3 shadow-xs",
          SHADCN_PANEL_RADIUS
        )}
      >
        <div className="flex items-center justify-between gap-2">
          <div className="flex items-center gap-1.5 text-xs font-semibold text-foreground">
            <IconPlaceholder
              lucide="Zap"
              hugeicons="ZapIcon"
              remixicon="RiFlashlightLine"
              className="size-3.5 text-primary"
            />
            <span>{t("presets.title")}</span>
          </div>
          {config.activePreset === "custom" && (
            <Badge variant="outline" className="h-4 px-1.5 text-[10px]">
              Custom
            </Badge>
          )}
        </div>
        <div className="grid grid-cols-2 gap-1.5">
          {SCENE_PRESETS.map((preset) => {
            const active = config.activePreset === preset.id;
            const isFullWidth = preset.id === "allegro_native";
            return (
              <button
                key={preset.id}
                type="button"
                disabled={disabled}
                onClick={() => onApplyPreset(preset.id)}
                className={cn(
                  "flex flex-col items-start gap-0.5 border px-2.5 py-2 text-left transition-colors",
                  SHADCN_ITEM_RADIUS,
                  isFullWidth && "col-span-2",
                  active
                    ? "border-primary bg-primary/8 text-foreground shadow-xs"
                    : "border-border/70 bg-muted/20 text-foreground hover:border-border hover:bg-muted/45",
                  disabled && "cursor-not-allowed opacity-60"
                )}
              >
                <div className="flex w-full items-center justify-between gap-1">
                  <span className="truncate text-xs font-medium">
                    {t(`presets.${preset.id}.label`)}
                  </span>
                  <Badge
                    variant={active ? "default" : "secondary"}
                    className="h-4 shrink-0 px-1 font-mono text-[9px]"
                  >
                    {preset.badge}
                  </Badge>
                </div>
                <span className="line-clamp-2 text-[10px] leading-tight text-muted-foreground">
                  {t(`presets.${preset.id}.desc`)}
                </span>
              </button>
            );
          })}
        </div>
      </section>

      {/* 2. Export Steps Grid (+ iBOM) */}
      <section
        className={cn(
          "space-y-2.5 border border-border/75 bg-card p-3 shadow-xs",
          SHADCN_PANEL_RADIUS
        )}
      >
        <div className="flex items-center justify-between gap-2">
          <div className="flex items-center gap-1.5 text-xs font-semibold text-foreground">
            <IconPlaceholder
              lucide="Package"
              hugeicons="PackageIcon"
              remixicon="RiArchiveLine"
              className="size-3.5 text-primary"
            />
            <span>{t("exportSteps.title")}</span>
          </div>
          <div className="flex items-center gap-1">
            <Button
              type="button"
              size="xs"
              variant="ghost"
              className="h-6 px-2 text-[11px]"
              disabled={disabled}
              onClick={handleFabOnlySteps}
            >
              {t("exportSteps.fabOnly")}
            </Button>
            <Button
              type="button"
              size="xs"
              variant="ghost"
              className="h-6 px-2 text-[11px]"
              disabled={disabled}
              onClick={handleSelectAllSteps}
            >
              {t("exportSteps.selectAll")}
            </Button>
          </div>
        </div>

        <div className="grid grid-cols-1 gap-1.5 sm:grid-cols-2">
          {CORE_STEP_KEYS.map((key) => {
            const checked = config.steps[key];
            return (
              <label
                key={key}
                htmlFor={`qe-step-${key}`}
                className={cn(
                  "flex cursor-pointer items-start gap-2 border px-2.5 py-2 transition-colors select-none",
                  SHADCN_ITEM_RADIUS,
                  checked
                    ? "border-primary/40 bg-primary/5"
                    : "border-border/60 bg-muted/15 opacity-75 hover:opacity-100",
                  disabled && "cursor-not-allowed opacity-55"
                )}
              >
                <Checkbox
                  id={`qe-step-${key}`}
                  checked={checked}
                  disabled={disabled}
                  onCheckedChange={(v) => onToggleStep(key, v === true)}
                  className="mt-0.5"
                />
                <div className="min-w-0 space-y-0.5">
                  <div className="text-xs font-medium leading-tight text-foreground">
                    {t(`exportSteps.${key}`)}
                  </div>
                  <div className="text-[10px] leading-snug text-muted-foreground">
                    {t(`exportSteps.${key}Desc`)}
                  </div>
                </div>
              </label>
            );
          })}

          {/* Linked PCB Fab Drawing Toggle (first-class export step synced with lower Fab Drawing Kit) */}
          <label
            htmlFor="qe-step-fab-drawing"
            className={cn(
              "flex cursor-pointer items-start gap-2 border px-2.5 py-2 transition-colors select-none",
              SHADCN_ITEM_RADIUS,
              fabOpts.enabled
                ? "border-primary/45 bg-primary/6"
                : "border-border/60 bg-muted/15 opacity-80 hover:opacity-100",
              disabled && "cursor-not-allowed opacity-55"
            )}
          >
            <Checkbox
              id="qe-step-fab-drawing"
              checked={fabOpts.enabled}
              disabled={disabled}
              onCheckedChange={(v) => patchFabDrawing({ enabled: v === true })}
              className="mt-0.5"
            />
            <div className="min-w-0 flex-1 space-y-0.5">
              <div className="text-xs font-medium leading-tight text-foreground">
                {t("exportSteps.fabDrawing")}
              </div>
              <div className="text-[10px] leading-snug text-muted-foreground">
                {t("exportSteps.fabDrawingDesc")}
              </div>
            </div>
          </label>

          {/* Chained iBOM Toggle */}
          <label
            htmlFor="qe-step-ibom"
            className={cn(
              "flex cursor-pointer items-start gap-2 border px-2.5 py-2 transition-colors select-none",
              SHADCN_ITEM_RADIUS,
              config.includeIbom
                ? "border-primary/45 bg-primary/6"
                : "border-border/60 bg-muted/15 opacity-80 hover:opacity-100",
              disabled && "cursor-not-allowed opacity-55"
            )}
          >
            <Checkbox
              id="qe-step-ibom"
              checked={config.includeIbom}
              disabled={disabled}
              onCheckedChange={(v) =>
                onPatchConfig({ includeIbom: v === true, activePreset: "custom" })
              }
              className="mt-0.5"
            />
            <div className="min-w-0 flex-1 space-y-0.5">
              <div className="flex items-center gap-1.5 text-xs font-medium leading-tight text-foreground">
                <span>{t("exportSteps.ibom")}</span>
                <Badge variant="secondary" className="h-4 px-1 text-[9px]">
                  HTML
                </Badge>
              </div>
              <div className="text-[10px] leading-snug text-muted-foreground">
                {t("exportSteps.ibomDesc")}
              </div>
            </div>
          </label>
        </div>
      </section>

      {/* 2b. PCB Fab Drawing Kit (NVIDIA-style Cross-Section, Stackup, HDI Drill Grid, Notes, Dims, Title, Film Blocks) */}
      <section
        className={cn(
          "border border-border/75 bg-card shadow-xs",
          SHADCN_PANEL_RADIUS
        )}
      >
        <Collapsible open={fabKitOpen} onOpenChange={setFabKitOpen}>
          <CollapsibleTrigger className="flex w-full items-center justify-between gap-2 px-3 py-2.5 text-left transition-colors hover:bg-muted/35">
            <div className="flex min-w-0 items-center gap-1.5 text-xs font-semibold text-foreground">
              <IconPlaceholder
                lucide="DraftingCompass"
                hugeicons="RulerIcon"
                remixicon="RiCompasses2Line"
                className="size-3.5 shrink-0 text-primary"
              />
              <span className="truncate">{t("fabDrawing.title")}</span>
              {fabOpts.enabled ? (
                <Badge
                  variant="outline"
                  className="h-4 shrink-0 border-emerald-500/35 bg-emerald-500/10 px-1.5 text-[9px] text-emerald-700 dark:text-emerald-300"
                >
                  {t("fabDrawing.linkedBadge")}
                </Badge>
              ) : (
                context?.subclasses.hasFabDrawing && (
                  <Badge
                    variant="outline"
                    className="h-4 shrink-0 border-amber-500/35 bg-amber-500/10 px-1.5 text-[9px] text-amber-700 dark:text-amber-300"
                  >
                    {t("fabDrawing.placedBadge")}
                  </Badge>
                )
              )}
            </div>
            <div className="flex shrink-0 items-center gap-1.5">
              {isHdiContext && (
                <Badge
                  variant="secondary"
                  className="h-4 px-1.5 font-mono text-[9px] text-violet-700 dark:text-violet-300"
                >
                  HDI
                </Badge>
              )}
              <IconPlaceholder
                lucide={fabKitOpen ? "ChevronUp" : "ChevronDown"}
                hugeicons={fabKitOpen ? "ArrowUp01Icon" : "ArrowDown01Icon"}
                remixicon={fabKitOpen ? "RiArrowUpSLine" : "RiArrowDownSLine"}
                className="size-3.5 text-muted-foreground"
              />
            </div>
          </CollapsibleTrigger>

          <CollapsibleContent className="space-y-2.5 border-t border-border/60 px-3 py-3">
            <p className="text-[11px] leading-relaxed text-muted-foreground">
              {t("fabDrawing.subtitle")}
            </p>

            {/* Standalone Preview & Clear Action Bar (preview auto-links into 1-Click Export) */}
            <div className="flex flex-wrap items-center gap-2">
              <Button
                type="button"
                size="sm"
                variant="default"
                className="flex-1"
                disabled={disabled || !anyFabModuleSelected}
                onClick={onPlaceFabDrawing}
              >
                <IconPlaceholder
                  lucide={fabBusy === "place" ? "Loader2" : "PenTool"}
                  hugeicons={fabBusy === "place" ? "Loading03Icon" : "PenTool02Icon"}
                  remixicon={fabBusy === "place" ? "RiLoader4Line" : "RiDraftLine"}
                  className={cn("size-3.5", fabBusy === "place" && "animate-spin")}
                />
                {fabBusy === "place" ? t("fabDrawing.placing") : t("fabDrawing.placeNow")}
              </Button>
              <Button
                type="button"
                size="sm"
                variant="outline"
                disabled={disabled}
                onClick={onClearFabDrawing}
              >
                <IconPlaceholder
                  lucide={fabBusy === "clear" ? "Loader2" : "Trash2"}
                  hugeicons={fabBusy === "clear" ? "Loading03Icon" : "Delete02Icon"}
                  remixicon={fabBusy === "clear" ? "RiLoader4Line" : "RiDeleteBinLine"}
                  className={cn("size-3.5", fabBusy === "clear" && "animate-spin")}
                />
                {fabBusy === "clear" ? t("fabDrawing.clearing") : t("fabDrawing.clearNow")}
              </Button>
            </div>

            {/* Adaptive Engineering Sheet Frame (full-width top card) + 8 granular content modules in 2-col grid */}
            <div className="grid grid-cols-1 gap-1.5 sm:grid-cols-2">
              {(
                [
                  {
                    key: "includeSheetFrame",
                    title: t("fabDrawing.modules.sheetFrame"),
                    desc: t("fabDrawing.modules.sheetFrameDesc"),
                    badge: "ANSI",
                    fullSpan: true
                  },
                  {
                    key: "includeCrossSectionChart",
                    title: t("fabDrawing.modules.crossSection"),
                    desc: t("fabDrawing.modules.crossSectionDesc"),
                    badge: isHdiContext ? "HDI" : undefined
                  },
                  {
                    key: "includeStackupTable",
                    title: t("fabDrawing.modules.stackupTable"),
                    desc: t("fabDrawing.modules.stackupTableDesc")
                  },
                  {
                    key: "arrangeHdiDrillLegends",
                    title: t("fabDrawing.modules.arrangeDrills"),
                    desc: t("fabDrawing.modules.arrangeDrillsDesc")
                  },
                  {
                    key: "includeFabNotes",
                    title: t("fabDrawing.modules.fabNotes"),
                    desc: t("fabDrawing.modules.fabNotesDesc")
                  },
                  {
                    key: "includeDimensions",
                    title: t("fabDrawing.modules.dimensions"),
                    desc: t("fabDrawing.modules.dimensionsDesc")
                  },
                  {
                    key: "includeTitleBlock",
                    title: t("fabDrawing.modules.titleBlock"),
                    desc: t("fabDrawing.modules.titleBlockDesc")
                  },
                  {
                    key: "includeFilmBlock",
                    title: t("fabDrawing.modules.filmBlock"),
                    desc: t("fabDrawing.modules.filmBlockDesc"),
                    badge: "CAM"
                  },
                  {
                    key: "includeToolingCorners",
                    title: t("fabDrawing.modules.toolingCorners"),
                    desc: t("fabDrawing.modules.toolingCornersDesc"),
                    badge: "CAM"
                  }
                ] as const
              ).map((mod) => {
                const checked = fabOpts[mod.key];
                const fullSpan = "fullSpan" in mod && mod.fullSpan;
                return (
                  <label
                    key={mod.key}
                    htmlFor={`qe-fab-${mod.key}`}
                    className={cn(
                      "flex cursor-pointer items-start gap-2 border px-2.5 py-2 transition-colors select-none",
                      SHADCN_ITEM_RADIUS,
                      fullSpan && "sm:col-span-2",
                      checked
                        ? "border-primary/45 bg-primary/5"
                        : "border-border/60 bg-muted/15 opacity-80 hover:opacity-100",
                      disabled && "cursor-not-allowed opacity-55"
                    )}
                  >
                    <Checkbox
                      id={`qe-fab-${mod.key}`}
                      checked={checked}
                      disabled={disabled}
                      onCheckedChange={(v) => patchFabDrawing({ [mod.key]: v === true })}
                      className="mt-0.5"
                    />
                    <div className="min-w-0 flex-1 space-y-0.5">
                      <div className="flex items-center gap-1 text-xs font-medium leading-tight text-foreground">
                        <span className="truncate">{mod.title}</span>
                        {"badge" in mod && mod.badge && (
                          <Badge variant="secondary" className="h-4 shrink-0 px-1 text-[9px]">
                            {mod.badge}
                          </Badge>
                        )}
                      </div>
                      <div className="text-[10px] leading-snug text-muted-foreground">
                        {mod.desc}
                      </div>
                    </div>
                  </label>
                );
              })}
            </div>

            {/* Collapsible Fab Specs (IPC Class, Surface Finish, Soldermask, Silkscreen, HDI rules) */}
            <Collapsible open={fabSpecsOpen} onOpenChange={setFabSpecsOpen}>
              <CollapsibleTrigger
                className={cn(
                  "flex w-full items-center justify-between border border-border/60 bg-muted/25 px-2.5 py-1.5 text-[11px] font-medium text-muted-foreground transition-colors hover:bg-muted/45 hover:text-foreground",
                  SHADCN_ITEM_RADIUS
                )}
              >
                <span>{t("fabDrawing.specsTitle")}</span>
                <div className="flex items-center gap-1.5">
                  <Badge variant="outline" className="h-4 px-1.5 font-mono text-[9px] uppercase">
                    {fabOpts.ipcClass} · {fabOpts.surfaceFinish}
                  </Badge>
                  <IconPlaceholder
                    lucide={fabSpecsOpen ? "ChevronUp" : "ChevronDown"}
                    hugeicons={fabSpecsOpen ? "ArrowUp01Icon" : "ArrowDown01Icon"}
                    remixicon={fabSpecsOpen ? "RiArrowUpSLine" : "RiArrowDownSLine"}
                    className="size-3.5"
                  />
                </div>
              </CollapsibleTrigger>
              <CollapsibleContent className="space-y-2.5 pt-2.5">
                <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
                  <div className="min-w-0 space-y-1">
                    <Label htmlFor="qe-fab-ipc" className="text-[11px] text-muted-foreground">
                      {t("fabDrawing.ipcClass")}
                    </Label>
                    <Select
                      value={fabOpts.ipcClass}
                      disabled={disabled}
                      onValueChange={(v) => patchFabDrawing({ ipcClass: v as QuickExportIpcClass })}
                    >
                      <SelectTrigger id="qe-fab-ipc" className={FULL_WIDTH_SELECT_TRIGGER_CLASS}>
                        <SelectValue />
                      </SelectTrigger>
                      <SelectContent>
                        <SelectGroup>
                          <SelectItem value="class2">IPC-6012 Class 2</SelectItem>
                          <SelectItem value="class3">IPC-6012 Class 3</SelectItem>
                        </SelectGroup>
                      </SelectContent>
                    </Select>
                  </div>
                  <div className="min-w-0 space-y-1">
                    <Label htmlFor="qe-fab-finish" className="text-[11px] text-muted-foreground">
                      {t("fabDrawing.surfaceFinish")}
                    </Label>
                    <Select
                      value={fabOpts.surfaceFinish}
                      disabled={disabled}
                      onValueChange={(v) =>
                        patchFabDrawing({ surfaceFinish: v as QuickExportSurfaceFinish })
                      }
                    >
                      <SelectTrigger id="qe-fab-finish" className={FULL_WIDTH_SELECT_TRIGGER_CLASS}>
                        <SelectValue />
                      </SelectTrigger>
                      <SelectContent>
                        <SelectGroup>
                          <SelectItem value="enig">{t("fabDrawing.finishes.enig")}</SelectItem>
                          <SelectItem value="hasl_lf">{t("fabDrawing.finishes.hasl_lf")}</SelectItem>
                          <SelectItem value="osp">{t("fabDrawing.finishes.osp")}</SelectItem>
                          <SelectItem value="immersion_silver">
                            {t("fabDrawing.finishes.immersion_silver")}
                          </SelectItem>
                          <SelectItem value="immersion_tin">
                            {t("fabDrawing.finishes.immersion_tin")}
                          </SelectItem>
                        </SelectGroup>
                      </SelectContent>
                    </Select>
                  </div>
                  <div className="min-w-0 space-y-1">
                    <Label htmlFor="qe-fab-sm" className="text-[11px] text-muted-foreground">
                      {t("fabDrawing.soldermaskColor")}
                    </Label>
                    <Select
                      value={fabOpts.soldermaskColor}
                      disabled={disabled}
                      onValueChange={(v) =>
                        patchFabDrawing({ soldermaskColor: v as QuickExportSoldermaskColor })
                      }
                    >
                      <SelectTrigger id="qe-fab-sm" className={FULL_WIDTH_SELECT_TRIGGER_CLASS}>
                        <SelectValue />
                      </SelectTrigger>
                      <SelectContent>
                        <SelectGroup>
                          <SelectItem value="green">{t("fabDrawing.colors.green")}</SelectItem>
                          <SelectItem value="black">{t("fabDrawing.colors.black")}</SelectItem>
                          <SelectItem value="matte_black">
                            {t("fabDrawing.colors.matte_black")}
                          </SelectItem>
                          <SelectItem value="blue">{t("fabDrawing.colors.blue")}</SelectItem>
                          <SelectItem value="red">{t("fabDrawing.colors.red")}</SelectItem>
                          <SelectItem value="white">{t("fabDrawing.colors.white")}</SelectItem>
                          <SelectItem value="yellow">{t("fabDrawing.colors.yellow")}</SelectItem>
                        </SelectGroup>
                      </SelectContent>
                    </Select>
                  </div>
                  <div className="min-w-0 space-y-1">
                    <Label htmlFor="qe-fab-silk" className="text-[11px] text-muted-foreground">
                      {t("fabDrawing.silkscreenColor")}
                    </Label>
                    <Select
                      value={fabOpts.silkscreenColor}
                      disabled={disabled}
                      onValueChange={(v) =>
                        patchFabDrawing({ silkscreenColor: v as QuickExportSilkscreenColor })
                      }
                    >
                      <SelectTrigger id="qe-fab-silk" className={FULL_WIDTH_SELECT_TRIGGER_CLASS}>
                        <SelectValue />
                      </SelectTrigger>
                      <SelectContent>
                        <SelectGroup>
                          <SelectItem value="white">{t("fabDrawing.colors.white")}</SelectItem>
                          <SelectItem value="black">{t("fabDrawing.colors.black")}</SelectItem>
                          <SelectItem value="yellow">{t("fabDrawing.colors.yellow")}</SelectItem>
                        </SelectGroup>
                      </SelectContent>
                    </Select>
                  </div>
                </div>
                <div className="space-y-0.5">
                  <OptionSwitchRow
                    id="qe-fab-cu-fill"
                    label={t("fabDrawing.copperFillMicrovias")}
                    checked={fabOpts.copperFillMicrovias}
                    disabled={disabled}
                    onChange={(v) => patchFabDrawing({ copperFillMicrovias: v })}
                  />
                  <OptionSwitchRow
                    id="qe-fab-keep-nfp"
                    label={t("fabDrawing.keepNonFunctionalPads")}
                    checked={fabOpts.keepNonFunctionalPads}
                    disabled={disabled}
                    onChange={(v) => patchFabDrawing({ keepNonFunctionalPads: v })}
                  />
                </div>
              </CollapsibleContent>
            </Collapsible>
          </CollapsibleContent>
        </Collapsible>
      </section>

      {/* 3. Output Path & Delivery Packaging */}
      <section
        className={cn(
          "space-y-2.5 border border-border/75 bg-card p-3 shadow-xs",
          SHADCN_PANEL_RADIUS
        )}
      >
        <div className="flex items-center gap-1.5 text-xs font-semibold text-foreground">
          <IconPlaceholder
            lucide="FolderCog"
            hugeicons="FolderManagementIcon"
            remixicon="RiFolderSettingsLine"
            className="size-3.5 text-primary"
          />
          <span>{t("delivery.title")}</span>
        </div>

        {/* Output Directory */}
        <div className="space-y-1">
          <Label className="text-[11px] text-muted-foreground">{t("delivery.outputDir")}</Label>
          <div className="flex items-center gap-1.5">
            <div
              className={cn(
                "flex h-8 min-w-0 flex-1 items-center border border-input bg-muted/25 px-2.5 font-mono text-[11px] text-foreground",
                SHADCN_CONTROL_RADIUS
              )}
              title={resolvedOutputPreview}
            >
              <span className="truncate">{formatMiddleEllipsisPath(resolvedOutputPreview, 44)}</span>
            </div>
            <Button
              type="button"
              size="sm"
              variant="outline"
              disabled={disabled}
              onClick={onPickOutputDir}
            >
              <IconPlaceholder
                lucide="FolderOpen"
                hugeicons="FolderOpenIcon"
                remixicon="RiFolderOpenLine"
                className="size-3.5"
              />
              {t("delivery.browse")}
            </Button>
            {config.outputDir.trim() && (
              <Button
                type="button"
                size="sm"
                variant="ghost"
                disabled={disabled}
                onClick={() => onPatchConfig({ outputDir: "" })}
              >
                {t("delivery.resetDefault")}
              </Button>
            )}
          </div>
        </div>

        {/* Fab Naming + Revision */}
        <div className="grid grid-cols-1 gap-2 sm:grid-cols-5">
          <div className="min-w-0 space-y-1 sm:col-span-3">
            <Label htmlFor="qe-fab-preset" className="text-[11px] text-muted-foreground">
              {t("delivery.fabNaming")}
            </Label>
            <Select
              value={config.fabPreset}
              disabled={disabled}
              onValueChange={(v) =>
                onPatchConfig({ fabPreset: v as QuickExportFabPreset, activePreset: "custom" })
              }
            >
              <SelectTrigger id="qe-fab-preset" className={FULL_WIDTH_SELECT_TRIGGER_CLASS}>
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                <SelectGroup>
                  <SelectItem value="jlcpcb">{t("delivery.fabPresets.jlcpcb")}</SelectItem>
                  <SelectItem value="hqpcb">{t("delivery.fabPresets.hqpcb")}</SelectItem>
                  <SelectItem value="protel">{t("delivery.fabPresets.protel")}</SelectItem>
                  <SelectItem value="allegro_raw">{t("delivery.fabPresets.allegro_raw")}</SelectItem>
                </SelectGroup>
              </SelectContent>
            </Select>
          </div>
          <div className="min-w-0 space-y-1 sm:col-span-2">
            <Label htmlFor="qe-revision" className="text-[11px] text-muted-foreground">
              {t("delivery.revision")}
            </Label>
            <Input
              id="qe-revision"
              className="h-8 w-full font-mono text-xs"
              placeholder={t("delivery.revisionPlaceholder")}
              value={config.revision}
              disabled={disabled}
              onChange={(e) => onPatchConfig({ revision: e.target.value })}
            />
          </div>
        </div>

        <Separator className="bg-border/60" />

        <div className="space-y-0.5">
          <OptionSwitchRow
            id="qe-gerber-zip"
            label={t("delivery.createGerberZip")}
            checked={config.createGerberZip}
            disabled={disabled}
            onChange={(v) => onPatchConfig({ createGerberZip: v, activePreset: "custom" })}
          />
          <OptionSwitchRow
            id="qe-full-zip"
            label={t("delivery.createFullArchiveZip")}
            checked={config.createFullArchiveZip}
            disabled={disabled}
            onChange={(v) => onPatchConfig({ createFullArchiveZip: v, activePreset: "custom" })}
          />
          <OptionSwitchRow
            id="qe-readme"
            label={t("delivery.generateReadme")}
            checked={config.generateReadme}
            disabled={disabled}
            onChange={(v) => onPatchConfig({ generateReadme: v, activePreset: "custom" })}
          />
          <OptionSwitchRow
            id="qe-ts-folder"
            label={t("delivery.useTimestampFolder")}
            checked={config.useTimestampFolder}
            disabled={disabled}
            onChange={(v) => onPatchConfig({ useTimestampFolder: v })}
          />
          <OptionSwitchRow
            id="qe-backup-brd"
            label={t("delivery.backupBeforeExport")}
            checked={config.backupBeforeExport}
            disabled={disabled}
            onChange={(v) => onPatchConfig({ backupBeforeExport: v })}
          />
          <OptionSwitchRow
            id="qe-update-shapes"
            label={t("delivery.updateShapesBeforeExport")}
            checked={config.updateShapesBeforeExport}
            disabled={disabled}
            onChange={(v) => onPatchConfig({ updateShapesBeforeExport: v })}
          />
        </div>
      </section>

      {/* 4. Engineering Parameters (Collapsible) */}
      <Collapsible open={engineeringOpen} onOpenChange={setEngineeringOpen}>
        <div
          className={cn(
            "border border-border/75 bg-card shadow-xs",
            SHADCN_PANEL_RADIUS
          )}
        >
          <CollapsibleTrigger className="flex w-full items-center justify-between gap-2 px-3 py-2.5 text-left transition-colors hover:bg-muted/35">
            <div className="flex min-w-0 items-center gap-1.5 text-xs font-semibold text-foreground">
              <IconPlaceholder
                lucide="SlidersHorizontal"
                hugeicons="FilterHorizontalIcon"
                remixicon="RiEqualizerLine"
                className="size-3.5 shrink-0 text-primary"
              />
              <span className="truncate">{t("engineering.title")}</span>
            </div>
            <div className="flex shrink-0 items-center gap-1.5">
              {!config.includeRefDesInSilk && config.filmMode !== "keep_existing" && (
                <Badge
                  variant="outline"
                  className="h-4 border-amber-500/40 bg-amber-500/10 px-1.5 text-[10px] text-amber-700 dark:text-amber-300"
                >
                  {t("engineering.refDesOffBadge")}
                </Badge>
              )}
              <Badge variant="secondary" className="h-4 px-1.5 font-mono text-[10px]">
                {config.outlineClass} ·{" "}
                {config.gerberFormat === "auto"
                  ? context?.designUnits
                    ? isImperialDesignUnits(context.designUnits)
                      ? "Auto 2:5 in"
                      : "Auto 4:4 mm"
                    : "Auto"
                  : config.gerberFormat === "mm_4_4"
                    ? "4:4 mm"
                    : config.gerberFormat === "inch_2_5"
                      ? "2:5 in"
                      : "5:5"}
              </Badge>
              <IconPlaceholder
                lucide={engineeringOpen ? "ChevronUp" : "ChevronDown"}
                hugeicons={engineeringOpen ? "ArrowUp01Icon" : "ArrowDown01Icon"}
                remixicon={engineeringOpen ? "RiArrowUpSLine" : "RiArrowDownSLine"}
                className="size-3.5 text-muted-foreground"
              />
            </div>
          </CollapsibleTrigger>

          <CollapsibleContent className="space-y-3 border-t border-border/60 px-3 py-3">
            {/* Row 1: Outline + Line Width */}
            <div className="grid grid-cols-1 gap-2 sm:grid-cols-3">
              <div className="min-w-0 space-y-1 sm:col-span-2">
                <Label htmlFor="qe-outline-class" className="text-[11px] text-muted-foreground">
                  {t("engineering.outlineClass")}
                </Label>
                <Select
                  value={config.outlineClass}
                  disabled={disabled}
                  onValueChange={(v) =>
                    onPatchConfig({
                      outlineClass: v as QuickExportOutlineClass,
                      outlineTouchedByUser: true
                    })
                  }
                >
                  <SelectTrigger id="qe-outline-class" className={FULL_WIDTH_SELECT_TRIGGER_CLASS}>
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    <SelectGroup>
                      <SelectItem value="OUTLINE">
                        OUTLINE
                        {context?.outlineDetection.recommended === "OUTLINE"
                          ? ` (${t("engineering.outlineRecommended")})`
                          : ""}
                      </SelectItem>
                      <SelectItem
                        value="DESIGN_OUTLINE"
                        disabled={
                          isLegacyAllegro16(context?.allegroVersion) &&
                          !context?.outlineDetection.hasDesignOutline
                        }
                      >
                        DESIGN_OUTLINE
                        {context?.outlineDetection.recommended === "DESIGN_OUTLINE"
                          ? ` (${t("engineering.outlineRecommended")})`
                          : ""}
                      </SelectItem>
                    </SelectGroup>
                  </SelectContent>
                </Select>
              </div>
              <div className="min-w-0 space-y-1">
                <Label htmlFor="qe-line-width" className="text-[11px] text-muted-foreground">
                  {t("engineering.lineWidth")}
                </Label>
                <Input
                  id="qe-line-width"
                  type="number"
                  step="0.5"
                  min="0.5"
                  className="h-8 w-full font-mono text-xs"
                  value={config.lineWidth}
                  disabled={disabled}
                  onChange={(e) => onPatchConfig({ lineWidth: e.target.value })}
                />
              </div>
            </div>

            {/* Row 2: Gerber Format + Film Strategy */}
            <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
              <div className="min-w-0 space-y-1">
                <Label htmlFor="qe-gerber-fmt" className="text-[11px] text-muted-foreground">
                  {t("engineering.gerberFormat")}
                </Label>
                <Select
                  value={config.gerberFormat}
                  disabled={disabled}
                  onValueChange={(v) =>
                    onPatchConfig({
                      gerberFormat: v as QuickExportGerberFormat,
                      activePreset: "custom"
                    })
                  }
                >
                  <SelectTrigger id="qe-gerber-fmt" className={FULL_WIDTH_SELECT_TRIGGER_CLASS}>
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    <SelectGroup>
                      <SelectItem value="auto">
                        {context?.designUnits
                          ? isImperialDesignUnits(context.designUnits)
                            ? t("engineering.formats.autoResolvedInch")
                            : t("engineering.formats.autoResolvedMm")
                          : t("engineering.formats.auto")}
                      </SelectItem>
                      <SelectItem value="mm_4_4">{t("engineering.formats.mm_4_4")}</SelectItem>
                      <SelectItem value="inch_2_5">{t("engineering.formats.inch_2_5")}</SelectItem>
                      <SelectItem value="legacy_5_5">{t("engineering.formats.legacy_5_5")}</SelectItem>
                    </SelectGroup>
                  </SelectContent>
                </Select>
              </div>
              <div className="min-w-0 space-y-1">
                <Label htmlFor="qe-film-mode" className="text-[11px] text-muted-foreground">
                  {t("engineering.filmMode")}
                </Label>
                <Select
                  value={config.filmMode}
                  disabled={disabled}
                  onValueChange={(v) =>
                    onPatchConfig({ filmMode: v as QuickExportFilmMode, activePreset: "custom" })
                  }
                >
                  <SelectTrigger id="qe-film-mode" className={FULL_WIDTH_SELECT_TRIGGER_CLASS}>
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    <SelectGroup>
                      <SelectItem value="rebuild">{t("engineering.filmModes.rebuild")}</SelectItem>
                      <SelectItem value="keep_existing">
                        {t("engineering.filmModes.keep_existing")}
                      </SelectItem>
                    </SelectGroup>
                  </SelectContent>
                </Select>
              </div>
            </div>

            {/* Row 3: Assembly Source (full row) + PDF Mode (2 cols) + SMT Unit (1 col) */}
            <div className="grid grid-cols-1 gap-2 sm:grid-cols-3">
              <div className="min-w-0 space-y-1 sm:col-span-3">
                <Label htmlFor="qe-asm-src" className="text-[11px] text-muted-foreground">
                  {t("engineering.assemblySource")}
                </Label>
                <Select
                  value={config.assemblySource}
                  disabled={disabled}
                  onValueChange={(v) =>
                    onPatchConfig({ assemblySource: v as QuickExportAssemblySource })
                  }
                >
                  <SelectTrigger id="qe-asm-src" className={FULL_WIDTH_SELECT_TRIGGER_CLASS}>
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    <SelectGroup>
                      <SelectItem value="assembly">
                        {t("engineering.assemblySources.assembly")}
                      </SelectItem>
                      <SelectItem value="silkscreen">
                        {t("engineering.assemblySources.silkscreen")}
                      </SelectItem>
                      <SelectItem value="both">{t("engineering.assemblySources.both")}</SelectItem>
                    </SelectGroup>
                  </SelectContent>
                </Select>
              </div>
              <div className="min-w-0 space-y-1 sm:col-span-2">
                <Label htmlFor="qe-pdf-mode" className="text-[11px] text-muted-foreground">
                  {t("engineering.pdfMode")}
                </Label>
                <Select
                  value={config.pdfMode}
                  disabled={disabled}
                  onValueChange={(v) => onPatchConfig({ pdfMode: v as QuickExportPdfMode })}
                >
                  <SelectTrigger id="qe-pdf-mode" className={FULL_WIDTH_SELECT_TRIGGER_CLASS}>
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    <SelectGroup>
                      <SelectItem value="both">{t("engineering.pdfModes.both")}</SelectItem>
                      <SelectItem value="top">{t("engineering.pdfModes.top")}</SelectItem>
                      <SelectItem value="bottom">{t("engineering.pdfModes.bottom")}</SelectItem>
                      <SelectItem value="all_films">
                        {t("engineering.pdfModes.all_films")}
                      </SelectItem>
                    </SelectGroup>
                  </SelectContent>
                </Select>
              </div>
              <div className="min-w-0 space-y-1">
                <Label htmlFor="qe-smt-unit" className="text-[11px] text-muted-foreground">
                  {t("engineering.smtUnit")}
                </Label>
                <Select
                  value={config.smtUnit}
                  disabled={disabled}
                  onValueChange={(v) => onPatchConfig({ smtUnit: v as QuickExportSmtUnit })}
                >
                  <SelectTrigger id="qe-smt-unit" className={FULL_WIDTH_SELECT_TRIGGER_CLASS}>
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    <SelectGroup>
                      <SelectItem value="mm">mm (毫米)</SelectItem>
                      <SelectItem value="mil">mil (密耳)</SelectItem>
                    </SelectGroup>
                  </SelectContent>
                </Select>
              </div>
            </div>

            <Separator className="bg-border/60" />

            {/* Core Engineering Switches */}
            <div className="space-y-0.5">
              <OptionSwitchRow
                id="qe-silk-refdes"
                label={t("engineering.includeRefDesInSilk")}
                checked={config.includeRefDesInSilk}
                disabled={disabled || config.filmMode === "keep_existing"}
                onChange={handleToggleRefDesInSilk}
              />
              <OptionSwitchRow
                id="qe-via-mask"
                label={t("engineering.includeViaSoldermask")}
                checked={config.includeViaSoldermask}
                disabled={disabled}
                onChange={(v) => onPatchConfig({ includeViaSoldermask: v })}
              />
              <OptionSwitchRow
                id="qe-outline-all"
                label={t("engineering.includeOutlineInAllFilms")}
                checked={config.includeOutlineInAllFilms}
                disabled={disabled}
                onChange={(v) => onPatchConfig({ includeOutlineInAllFilms: v })}
              />
              <OptionSwitchRow
                id="qe-board-paste"
                label={t("engineering.includeBoardPaste")}
                checked={config.includeBoardPaste}
                disabled={disabled}
                onChange={(v) => onPatchConfig({ includeBoardPaste: v })}
              />
              <OptionSwitchRow
                id="qe-sep-pth"
                label={t("engineering.separatePthNpth")}
                checked={config.separatePthNpth}
                disabled={disabled}
                onChange={(v) => onPatchConfig({ separatePthNpth: v })}
              />
              <OptionSwitchRow
                id="qe-dxf-cutout"
                label={t("engineering.dxfIncludeCutout")}
                checked={config.dxfIncludeCutout}
                disabled={disabled}
                onChange={(v) => onPatchConfig({ dxfIncludeCutout: v })}
              />
              <OptionSwitchRow
                id="qe-dxf-placebound"
                label={t("engineering.dxfIncludePlaceBound")}
                checked={config.dxfIncludePlaceBound}
                disabled={disabled}
                onChange={(v) => onPatchConfig({ dxfIncludePlaceBound: v })}
              />
              <OptionSwitchRow
                id="qe-smt-dnp"
                label={t("engineering.smtExcludeDnp")}
                checked={config.smtExcludeDnp}
                disabled={disabled}
                onChange={(v) => onPatchConfig({ smtExcludeDnp: v })}
              />
              <OptionSwitchRow
                id="qe-keep-raw-art"
                label={t("delivery.keepRawArtFiles")}
                checked={config.keepRawArtFiles}
                disabled={disabled || config.fabPreset === "allegro_raw"}
                onChange={(v) => onPatchConfig({ keepRawArtFiles: v })}
              />
              <OptionSwitchRow
                id="qe-dbdoctor"
                label={t("delivery.runDbDoctor")}
                checked={config.runDbDoctor}
                disabled={disabled}
                onChange={(v) => onPatchConfig({ runDbDoctor: v })}
              />
              <OptionSwitchRow
                id="qe-vec-pad"
                label={t("engineering.vectorBasedPad")}
                checked={config.vectorBasedPad}
                disabled={disabled}
                onChange={(v) => onPatchConfig({ vectorBasedPad: v })}
              />
            </div>
          </CollapsibleContent>
        </div>
      </Collapsible>

      {/* 5. Expandable Planned Film Preview & Toggle Drawer */}
      <Collapsible open={filmsOpen} onOpenChange={setFilmsOpen}>
        <div
          className={cn(
            "border border-border/75 bg-card shadow-xs",
            SHADCN_PANEL_RADIUS
          )}
        >
          <CollapsibleTrigger className="flex w-full items-center justify-between gap-2 px-3 py-2.5 text-left transition-colors hover:bg-muted/35">
            <div className="flex min-w-0 items-center gap-1.5 text-xs font-semibold text-foreground">
              <IconPlaceholder
                lucide="Layers"
                hugeicons="Layers01Icon"
                remixicon="RiStackLine"
                className="size-3.5 shrink-0 text-primary"
              />
              <span className="truncate">{t("films.title")}</span>
            </div>
            <div className="flex shrink-0 items-center gap-1.5">
              {!config.includeRefDesInSilk && config.filmMode !== "keep_existing" && (
                <Badge
                  variant="outline"
                  className="h-4 border-amber-500/40 bg-amber-500/10 px-1.5 text-[10px] text-amber-700 dark:text-amber-300"
                >
                  {t("engineering.refDesOffBadge")}
                </Badge>
              )}
              <Badge variant="secondary" className="h-4 px-1.5 font-mono text-[10px]">
                {t("films.summary", { enabled: enabledCamCount, total: camFilms.length })}
              </Badge>
              <IconPlaceholder
                lucide={filmsOpen ? "ChevronUp" : "ChevronDown"}
                hugeicons={filmsOpen ? "ArrowUp01Icon" : "ArrowDown01Icon"}
                remixicon={filmsOpen ? "RiArrowUpSLine" : "RiArrowDownSLine"}
                className="size-3.5 text-muted-foreground"
              />
            </div>
          </CollapsibleTrigger>

          <CollapsibleContent className="space-y-2 border-t border-border/60 px-3 py-2.5">
            {config.filmMode === "keep_existing" && (
              <div
                className={cn(
                  "border border-border/60 bg-muted/30 px-2.5 py-1.5 text-[11px] text-muted-foreground",
                  SHADCN_ITEM_RADIUS
                )}
              >
                {t("films.keepExistingNotice", { count: context?.existingFilms.length ?? 0 })}
              </div>
            )}

            {config.disabledFilms.length > 0 && (
              <div className="flex justify-end">
                <Button
                  type="button"
                  size="xs"
                  variant="ghost"
                  className="h-6 text-[11px]"
                  disabled={disabled}
                  onClick={() => onPatchConfig({ disabledFilms: [] })}
                >
                  {t("films.enableAll")}
                </Button>
              </div>
            )}

            <div className="max-h-60 space-y-1 overflow-y-auto pr-1">
              {plannedFilms.map((film) => {
                const isEnabled = film.isHelper || !disabledSet.has(film.name);
                return (
                  <div
                    key={film.name}
                    className={cn(
                      "flex items-start justify-between gap-2 border px-2 py-1.5 text-xs transition-colors",
                      SHADCN_ITEM_RADIUS,
                      isEnabled
                        ? "border-border/60 bg-muted/15"
                        : "border-border/40 bg-muted/5 opacity-55"
                    )}
                    title={film.layers.join("\n")}
                  >
                    <div className="flex min-w-0 items-start gap-2">
                      {!film.isHelper ? (
                        <Checkbox
                          checked={isEnabled}
                          disabled={disabled}
                          onCheckedChange={(v) => handleToggleFilm(film.name, v === true)}
                          className="mt-0.5"
                        />
                      ) : (
                        <span className="mt-1 inline-block size-3.5 shrink-0 text-center text-[10px] text-muted-foreground">
                          •
                        </span>
                      )}
                      <div className="min-w-0">
                        <div className="flex flex-wrap items-center gap-1.5">
                          <span className="font-mono text-[11px] font-medium text-foreground">
                            {film.name}
                          </span>
                          <Badge variant="outline" className="h-4 px-1 font-mono text-[9px]">
                            {film.mappedExt}
                          </Badge>
                          {film.isHelper && (
                            <Badge variant="secondary" className="h-4 px-1 text-[9px]">
                              {t("films.helperBadge")}
                            </Badge>
                          )}
                          {film.isNegative && (
                            <Badge variant="destructive" className="h-4 px-1 text-[9px]">
                              {t("films.negativeBadge")}
                            </Badge>
                          )}
                        </div>
                        <p className="truncate text-[10px] text-muted-foreground">
                          {film.layers.join(" · ")}
                        </p>
                      </div>
                    </div>
                    <span className="shrink-0 text-[10px] text-muted-foreground">
                      {t("films.layersCount", { count: film.layers.length })}
                    </span>
                  </div>
                );
              })}
            </div>
          </CollapsibleContent>
        </div>
      </Collapsible>
    </div>
  );
}
