import { useMemo, useState } from "react";
import { useTranslation } from "react-i18next";

import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from "@/components/ui/collapsible";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle
} from "@/components/ui/dialog";
import { IconPlaceholder } from "@/components/ui/icons/icon-placeholder";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { ScrollArea } from "@/components/ui/scroll-area";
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
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { SHADCN_ITEM_RADIUS } from "@/features/boomflow/constants";
import type {
  QuickExportAssemblySource,
  QuickExportContext,
  QuickExportFabDrawingOptions,
  QuickExportFilmMode,
  QuickExportIpcClass,
  QuickExportOutlineClass,
  QuickExportSilkscreenColor,
  QuickExportSmtFormat,
  QuickExportSmtUnit,
  QuickExportSoldermaskColor,
  QuickExportSurfaceFinish
} from "@/features/boomflow/types";
import { cn } from "@/lib/utils";

import { AllegroLayerPickerDialog } from "./allegro-layer-picker-dialog";
import {
  buildPlannedFilms,
  isLegacyAllegro16,
  type PlannedFilmItem,
  type QuickExportUiConfig
} from "./quick-export-presets";

const FULL_WIDTH_SELECT =
  "w-full min-w-0 text-left text-xs *:data-[slot=select-value]:block! *:data-[slot=select-value]:truncate";

function DialogSwitchRow({
  id,
  label,
  checked,
  disabled,
  onChange
}: {
  id: string;
  label: string;
  checked: boolean;
  disabled?: boolean;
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

// =============================================================================
// 1. Film Setup & Layer Override Dialog (for "配置光绘胶片" step card)
// =============================================================================

interface FilmSetupDialogProps {
  open: boolean;
  config: QuickExportUiConfig;
  context: QuickExportContext | null;
  onOpenChange: (open: boolean) => void;
  onPatchConfig: (patch: Partial<QuickExportUiConfig>) => void;
}

export function FilmSetupDialog({
  open,
  config,
  context,
  onOpenChange,
  onPatchConfig
}: FilmSetupDialogProps) {
  const { t } = useTranslation("quick-export");
  const [editingFilm, setEditingFilm] = useState<PlannedFilmItem | null>(null);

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
      patch.steps = { ...config.steps, setGerber: true };
    }
    onPatchConfig(patch);
  };

  const handleToggleFilm = (filmName: string, enabled: boolean) => {
    const next = new Set(config.disabledFilms);
    if (enabled) next.delete(filmName);
    else next.add(filmName);
    onPatchConfig({ disabledFilms: Array.from(next), activePreset: "custom" });
  };

  const handleSaveFilmLayers = (filmName: string, layers: string[], defaultLayers: string[]) => {
    const sameAsDefault =
      layers.length === defaultLayers.length &&
      layers.every((l, idx) => l.toUpperCase() === defaultLayers[idx].toUpperCase());
    const filtered = config.filmLayerOverrides.filter(
      (o) => o.filmName.toUpperCase() !== filmName.toUpperCase()
    );
    onPatchConfig({
      activePreset: "custom",
      filmLayerOverrides: sameAsDefault ? filtered : [...filtered, { filmName, layers }]
    });
  };

  return (
    <>
      <Dialog open={open} onOpenChange={onOpenChange}>
        <DialogContent className="flex max-h-[86vh] flex-col overflow-hidden sm:max-w-2xl">
          <DialogHeader className="shrink-0">
            <DialogTitle className="flex flex-wrap items-center gap-2 pr-8 text-sm">
              <IconPlaceholder
                lucide="Layers"
                hugeicons="Layers01Icon"
                remixicon="RiStackLine"
                className="size-4 shrink-0 text-primary"
              />
              <span>{t("stepDialogs.filmSetupTitle")}</span>
              <Badge variant="secondary" className="h-5 shrink-0 px-1.5 font-mono text-[10px]">
                {t("films.summary", { enabled: enabledCamCount, total: camFilms.length })}
              </Badge>
            </DialogTitle>
            <DialogDescription className="text-xs">
              {t("stepDialogs.filmSetupDesc")}
            </DialogDescription>
          </DialogHeader>

          <Tabs
            defaultValue="rules"
            className="flex min-h-0 min-w-0 w-full flex-1 flex-col"
          >
            <TabsList className="grid w-full shrink-0 grid-cols-2">
              <TabsTrigger value="rules">{t("stepDialogs.filmTabRules")}</TabsTrigger>
              <TabsTrigger value="films">
                {t("stepDialogs.filmTabList", { enabled: enabledCamCount, total: camFilms.length })}
              </TabsTrigger>
            </TabsList>

            <TabsContent value="rules" className="mt-3 min-h-0 min-w-0 flex-1">
              <ScrollArea
                className="min-h-0 min-w-0 w-full"
                viewportClassName="max-h-[54vh] [&>div]:!block"
              >
                <div className="space-y-3 p-0.5 pr-2">
                  <div className="grid grid-cols-1 gap-2 sm:grid-cols-3">
                    <div className="min-w-0 space-y-1 sm:col-span-2">
                      <Label htmlFor="qe-dlg-outline" className="text-[11px] text-muted-foreground">
                        {t("engineering.outlineClass")}
                      </Label>
                      <Select
                        value={config.outlineClass}
                        onValueChange={(v) =>
                          onPatchConfig({
                            outlineClass: v as QuickExportOutlineClass,
                            outlineTouchedByUser: true
                          })
                        }
                      >
                        <SelectTrigger id="qe-dlg-outline" className={FULL_WIDTH_SELECT}>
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
                      <Label htmlFor="qe-dlg-lw" className="text-[11px] text-muted-foreground">
                        {t("engineering.lineWidth")}
                      </Label>
                      <Input
                        id="qe-dlg-lw"
                        type="number"
                        step="0.5"
                        min="0.5"
                        className="w-full font-mono text-xs"
                        value={config.lineWidth}
                        onChange={(e) => onPatchConfig({ lineWidth: e.target.value })}
                      />
                    </div>
                  </div>

                  <div className="min-w-0 space-y-1">
                    <Label htmlFor="qe-dlg-fmode" className="text-[11px] text-muted-foreground">
                      {t("engineering.filmMode")}
                    </Label>
                    <Select
                      value={config.filmMode}
                      onValueChange={(v) =>
                        onPatchConfig({
                          filmMode: v as QuickExportFilmMode,
                          activePreset: "custom"
                        })
                      }
                    >
                      <SelectTrigger id="qe-dlg-fmode" className={FULL_WIDTH_SELECT}>
                        <SelectValue />
                      </SelectTrigger>
                      <SelectContent>
                        <SelectGroup>
                          <SelectItem value="rebuild">
                            {t("engineering.filmModes.rebuild")}
                          </SelectItem>
                          <SelectItem value="keep_existing">
                            {t("engineering.filmModes.keep_existing")}
                          </SelectItem>
                        </SelectGroup>
                      </SelectContent>
                    </Select>
                  </div>

                  <Separator className="bg-border/60" />

                  <div className="space-y-0.5">
                    <DialogSwitchRow
                      id="qe-dlg-silk-ref"
                      label={t("engineering.includeRefDesInSilk")}
                      checked={config.includeRefDesInSilk}
                      disabled={config.filmMode === "keep_existing"}
                      onChange={handleToggleRefDesInSilk}
                    />
                    <DialogSwitchRow
                      id="qe-dlg-via-sm"
                      label={t("engineering.includeViaSoldermask")}
                      checked={config.includeViaSoldermask}
                      disabled={config.filmMode === "keep_existing"}
                      onChange={(v) =>
                        onPatchConfig({ includeViaSoldermask: v, activePreset: "custom" })
                      }
                    />
                    <DialogSwitchRow
                      id="qe-dlg-out-all"
                      label={t("engineering.includeOutlineInAllFilms")}
                      checked={config.includeOutlineInAllFilms}
                      disabled={config.filmMode === "keep_existing"}
                      onChange={(v) =>
                        onPatchConfig({ includeOutlineInAllFilms: v, activePreset: "custom" })
                      }
                    />
                    <DialogSwitchRow
                      id="qe-dlg-bpaste"
                      label={t("engineering.includeBoardPaste")}
                      checked={config.includeBoardPaste}
                      disabled={config.filmMode === "keep_existing"}
                      onChange={(v) =>
                        onPatchConfig({ includeBoardPaste: v, activePreset: "custom" })
                      }
                    />
                    <DialogSwitchRow
                      id="qe-dlg-vecpad"
                      label={t("engineering.vectorBasedPad")}
                      checked={config.vectorBasedPad}
                      disabled={config.filmMode === "keep_existing"}
                      onChange={(v) =>
                        onPatchConfig({ vectorBasedPad: v, activePreset: "custom" })
                      }
                    />
                  </div>
                </div>
              </ScrollArea>
            </TabsContent>

            <TabsContent
              value="films"
              className="mt-3 flex min-h-0 min-w-0 flex-1 flex-col gap-2 data-[state=inactive]:hidden"
            >
              {config.filmMode === "keep_existing" && (
                <div
                  className={cn(
                    "shrink-0 border border-border/60 bg-muted/30 px-2.5 py-1.5 text-[11px] text-muted-foreground",
                    SHADCN_ITEM_RADIUS
                  )}
                >
                  {t("films.keepExistingNotice", { count: context?.existingFilms.length ?? 0 })}
                </div>
              )}

              {(config.disabledFilms.length > 0 || config.filmLayerOverrides.length > 0) && (
                <div className="flex shrink-0 flex-wrap justify-end gap-1">
                  {config.filmLayerOverrides.length > 0 && (
                    <Button
                      type="button"
                      size="xs"
                      variant="ghost"
                      className="text-[11px]"
                      onClick={() => onPatchConfig({ filmLayerOverrides: [] })}
                    >
                      {t("films.resetOverrides")}
                    </Button>
                  )}
                  {config.disabledFilms.length > 0 && (
                    <Button
                      type="button"
                      size="xs"
                      variant="ghost"
                      className="text-[11px]"
                      onClick={() => onPatchConfig({ disabledFilms: [] })}
                    >
                      {t("films.enableAll")}
                    </Button>
                  )}
                </div>
              )}

              <ScrollArea
                className="min-h-0 min-w-0 w-full flex-1"
                viewportClassName="max-h-[48vh] [&>div]:!block"
              >
                <div className="space-y-1 p-0.5 pr-2">
                  {plannedFilms.map((film) => {
                    const isEnabled = film.isHelper || !disabledSet.has(film.name);
                    return (
                      <div
                        key={film.name}
                        className={cn(
                          "flex min-w-0 w-full items-start justify-between gap-2 border px-2.5 py-1.5 text-xs transition-colors",
                          SHADCN_ITEM_RADIUS,
                          isEnabled
                            ? "border-border/60 bg-muted/15"
                            : "border-border/40 bg-muted/5 opacity-55"
                        )}
                        title={film.layers.join("\n")}
                      >
                        <div className="flex min-w-0 flex-1 items-start gap-2">
                          {!film.isHelper ? (
                            <Checkbox
                              checked={isEnabled}
                              onCheckedChange={(v) => handleToggleFilm(film.name, v === true)}
                              className="mt-0.5 shrink-0"
                            />
                          ) : (
                            <span className="mt-1 inline-block size-3.5 shrink-0 text-center text-[10px] text-muted-foreground">
                              •
                            </span>
                          )}
                          <div className="min-w-0 flex-1">
                            <div className="flex flex-wrap items-center gap-1.5">
                              <span className="font-mono text-[11px] font-medium text-foreground">
                                {film.name}
                              </span>
                              <Badge
                                variant="outline"
                                className="h-4 px-1 font-mono text-[9px]"
                                title={film.mappedName}
                              >
                                {film.isHelper ? film.mappedExt : film.mappedName}
                              </Badge>
                              {film.isHelper && (
                                <Badge variant="secondary" className="h-4 px-1 text-[9px]">
                                  {t("films.helperBadge")}
                                </Badge>
                              )}
                              {film.isOverridden && (
                                <Badge variant="default" className="h-4 px-1 text-[9px]">
                                  {t("films.customizedBadge")}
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
                        <div className="flex shrink-0 items-center gap-1">
                          <span className="text-[10px] text-muted-foreground">
                            {t("films.layersCount", { count: film.layers.length })}
                          </span>
                          {config.filmMode === "rebuild" && (
                            <Button
                              type="button"
                              size="icon-xs"
                              variant="ghost"
                              onClick={() => setEditingFilm(film)}
                              title={t("films.editLayersTip")}
                            >
                              <IconPlaceholder
                                lucide="Pencil"
                                hugeicons="Edit02Icon"
                                remixicon="RiEditLine"
                                className="size-3"
                              />
                            </Button>
                          )}
                        </div>
                      </div>
                    );
                  })}
                </div>
              </ScrollArea>
            </TabsContent>
          </Tabs>

          <DialogFooter className="shrink-0">
            <Button type="button" size="sm" onClick={() => onOpenChange(false)}>
              {t("common.done")}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      <AllegroLayerPickerDialog
        open={Boolean(editingFilm)}
        title={t("films.editLayersTitle", { name: editingFilm?.name ?? "" })}
        description={t("films.editLayersDesc")}
        context={context}
        selectedLayers={editingFilm?.layers ?? []}
        defaultLayers={editingFilm?.defaultLayers}
        onOpenChange={(v) => {
          if (!v) setEditingFilm(null);
        }}
        onConfirm={(layers) => {
          if (editingFilm) {
            handleSaveFilmLayers(editingFilm.name, layers, editingFilm.defaultLayers);
          }
        }}
      />
    </>
  );
}

// =============================================================================
// 2. Fab Drawing Kit Dialog (for "制板工艺图" step card)
// =============================================================================

interface FabDrawingDialogProps {
  open: boolean;
  config: QuickExportUiConfig;
  context: QuickExportContext | null;
  disabled: boolean;
  fabBusy: "place" | "clear" | null;
  onOpenChange: (open: boolean) => void;
  onPatchConfig: (patch: Partial<QuickExportUiConfig>) => void;
  onPlaceFabDrawing: () => void;
  onClearFabDrawing: () => void;
}

export function FabDrawingDialog({
  open,
  config,
  context,
  disabled,
  fabBusy,
  onOpenChange,
  onPatchConfig,
  onPlaceFabDrawing,
  onClearFabDrawing
}: FabDrawingDialogProps) {
  const { t } = useTranslation("quick-export");
  const [fabSpecsOpen, setFabSpecsOpen] = useState(false);

  const fabOpts = config.fabDrawing;
  const patchFabDrawing = (patch: Partial<QuickExportFabDrawingOptions>) => {
    onPatchConfig({
      fabDrawing: {
        ...fabOpts,
        ...patch
      }
    });
  };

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

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="flex max-h-[86vh] flex-col overflow-hidden sm:max-w-2xl">
        <DialogHeader className="shrink-0">
          <DialogTitle className="flex flex-wrap items-center gap-2 pr-8 text-sm">
            <IconPlaceholder
              lucide="DraftingCompass"
              hugeicons="RulerIcon"
              remixicon="RiCompasses2Line"
              className="size-4 shrink-0 text-primary"
            />
            <span>{t("fabDrawing.title")}</span>
            {isHdiContext && (
              <Badge
                variant="secondary"
                className="h-4 shrink-0 px-1.5 font-mono text-[9px] text-violet-700 dark:text-violet-300"
              >
                HDI
              </Badge>
            )}
          </DialogTitle>
          <DialogDescription className="text-xs">{t("fabDrawing.subtitle")}</DialogDescription>
        </DialogHeader>

        <ScrollArea
          className="min-h-0 min-w-0 w-full flex-1"
          viewportClassName="max-h-[58vh] [&>div]:!block"
        >
          <div className="space-y-3 p-0.5 pr-2">
            {/* Standalone PCB Preview & Clear Action Bar */}
            <div className="flex flex-wrap items-center gap-2">
              <Button
                type="button"
                size="sm"
                variant="secondary"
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

            {/* 9 Modules Grid */}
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
                    htmlFor={`qe-fab-dlg-${mod.key}`}
                    className={cn(
                      "flex cursor-pointer items-start gap-2 border px-2.5 py-2 transition-colors select-none",
                      SHADCN_ITEM_RADIUS,
                      fullSpan && "sm:col-span-2",
                      checked
                        ? "border-primary/45 bg-primary/5"
                        : "border-border/60 bg-muted/15 opacity-80 hover:opacity-100"
                    )}
                  >
                    <Checkbox
                      id={`qe-fab-dlg-${mod.key}`}
                      checked={checked}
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

            {/* Process Specifications */}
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
                    <Label htmlFor="qe-fab-dlg-ipc" className="text-[11px] text-muted-foreground">
                      {t("fabDrawing.ipcClass")}
                    </Label>
                    <Select
                      value={fabOpts.ipcClass}
                      onValueChange={(v) => patchFabDrawing({ ipcClass: v as QuickExportIpcClass })}
                    >
                      <SelectTrigger id="qe-fab-dlg-ipc" className={FULL_WIDTH_SELECT}>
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
                    <Label
                      htmlFor="qe-fab-dlg-finish"
                      className="text-[11px] text-muted-foreground"
                    >
                      {t("fabDrawing.surfaceFinish")}
                    </Label>
                    <Select
                      value={fabOpts.surfaceFinish}
                      onValueChange={(v) =>
                        patchFabDrawing({ surfaceFinish: v as QuickExportSurfaceFinish })
                      }
                    >
                      <SelectTrigger id="qe-fab-dlg-finish" className={FULL_WIDTH_SELECT}>
                        <SelectValue />
                      </SelectTrigger>
                      <SelectContent>
                        <SelectGroup>
                          <SelectItem value="enig">{t("fabDrawing.finishes.enig")}</SelectItem>
                          <SelectItem value="hasl_lf">
                            {t("fabDrawing.finishes.hasl_lf")}
                          </SelectItem>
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
                    <Label htmlFor="qe-fab-dlg-sm" className="text-[11px] text-muted-foreground">
                      {t("fabDrawing.soldermaskColor")}
                    </Label>
                    <Select
                      value={fabOpts.soldermaskColor}
                      onValueChange={(v) =>
                        patchFabDrawing({ soldermaskColor: v as QuickExportSoldermaskColor })
                      }
                    >
                      <SelectTrigger id="qe-fab-dlg-sm" className={FULL_WIDTH_SELECT}>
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
                    <Label htmlFor="qe-fab-dlg-silk" className="text-[11px] text-muted-foreground">
                      {t("fabDrawing.silkscreenColor")}
                    </Label>
                    <Select
                      value={fabOpts.silkscreenColor}
                      onValueChange={(v) =>
                        patchFabDrawing({ silkscreenColor: v as QuickExportSilkscreenColor })
                      }
                    >
                      <SelectTrigger id="qe-fab-dlg-silk" className={FULL_WIDTH_SELECT}>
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
                  <DialogSwitchRow
                    id="qe-fab-dlg-cu-fill"
                    label={t("fabDrawing.copperFillMicrovias")}
                    checked={fabOpts.copperFillMicrovias}
                    onChange={(v) => patchFabDrawing({ copperFillMicrovias: v })}
                  />
                  <DialogSwitchRow
                    id="qe-fab-dlg-keep-nfp"
                    label={t("fabDrawing.keepNonFunctionalPads")}
                    checked={fabOpts.keepNonFunctionalPads}
                    onChange={(v) => patchFabDrawing({ keepNonFunctionalPads: v })}
                  />
                </div>
              </CollapsibleContent>
            </Collapsible>
          </div>
        </ScrollArea>

        <DialogFooter className="shrink-0">
          <Button type="button" size="sm" onClick={() => onOpenChange(false)}>
            {t("common.done")}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

// =============================================================================
// 3. Assembly Film Settings Dialog (for "装配图光绘" step card)
// =============================================================================

interface AsmSettingsDialogProps {
  open: boolean;
  config: QuickExportUiConfig;
  context: QuickExportContext | null;
  onOpenChange: (open: boolean) => void;
  onPatchConfig: (patch: Partial<QuickExportUiConfig>) => void;
}

export function AsmSettingsDialog({
  open,
  config,
  context,
  onOpenChange,
  onPatchConfig
}: AsmSettingsDialogProps) {
  const { t } = useTranslation("quick-export");
  const [editingSide, setEditingSide] = useState<"ADT" | "ADB" | null>(null);

  const planned = useMemo(() => buildPlannedFilms(context, config), [context, config]);
  const adtFilm = planned.find((f) => f.name === "ADT");
  const adbFilm = planned.find((f) => f.name === "ADB");
  const activeFilm = editingSide === "ADT" ? adtFilm : editingSide === "ADB" ? adbFilm : null;

  const handleSaveAsmLayers = (filmName: string, layers: string[], defaultLayers: string[]) => {
    const sameAsDefault =
      layers.length === defaultLayers.length &&
      layers.every((l, idx) => l.toUpperCase() === defaultLayers[idx].toUpperCase());
    const filtered = config.filmLayerOverrides.filter(
      (o) => o.filmName.toUpperCase() !== filmName.toUpperCase()
    );
    onPatchConfig({
      activePreset: "custom",
      filmLayerOverrides: sameAsDefault ? filtered : [...filtered, { filmName, layers }]
    });
  };

  return (
    <>
      <Dialog open={open} onOpenChange={onOpenChange}>
        <DialogContent className="sm:max-w-md">
          <DialogHeader>
            <DialogTitle className="text-sm">{t("stepDialogs.asmTitle")}</DialogTitle>
            <DialogDescription className="text-xs">{t("stepDialogs.asmDesc")}</DialogDescription>
          </DialogHeader>

          <div className="space-y-3">
            <div className="space-y-1">
              <Label htmlFor="qe-dlg-asm-src" className="text-[11px] text-muted-foreground">
                {t("engineering.assemblySource")}
              </Label>
              <Select
                value={config.assemblySource}
                onValueChange={(v) =>
                  onPatchConfig({
                    assemblySource: v as QuickExportAssemblySource,
                    activePreset: "custom"
                  })
                }
              >
                <SelectTrigger id="qe-dlg-asm-src" className={FULL_WIDTH_SELECT}>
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

            {config.filmMode === "rebuild" && (
              <div className="space-y-1.5">
                <span className="text-[11px] text-muted-foreground">
                  {t("stepDialogs.asmCustomLayers")}
                </span>
                <div className="flex flex-wrap gap-2">
                  <Button
                    type="button"
                    size="sm"
                    variant="outline"
                    onClick={() => setEditingSide("ADT")}
                  >
                    <IconPlaceholder
                      lucide="Layers"
                      hugeicons="Layers01Icon"
                      remixicon="RiStackLine"
                      className="size-3.5"
                    />
                    ADT ({adtFilm?.layers.length ?? 0})
                    {adtFilm?.isOverridden && (
                      <Badge variant="default" className="h-4 px-1 text-[9px]">
                        {t("films.customizedBadge")}
                      </Badge>
                    )}
                  </Button>
                  <Button
                    type="button"
                    size="sm"
                    variant="outline"
                    onClick={() => setEditingSide("ADB")}
                  >
                    <IconPlaceholder
                      lucide="Layers"
                      hugeicons="Layers01Icon"
                      remixicon="RiStackLine"
                      className="size-3.5"
                    />
                    ADB ({adbFilm?.layers.length ?? 0})
                    {adbFilm?.isOverridden && (
                      <Badge variant="default" className="h-4 px-1 text-[9px]">
                        {t("films.customizedBadge")}
                      </Badge>
                    )}
                  </Button>
                </div>
              </div>
            )}
          </div>

          <DialogFooter className="shrink-0">
            <Button type="button" size="sm" onClick={() => onOpenChange(false)}>
              {t("common.done")}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      <AllegroLayerPickerDialog
        open={Boolean(activeFilm)}
        title={t("films.editLayersTitle", { name: activeFilm?.name ?? "" })}
        description={t("films.editLayersDesc")}
        context={context}
        selectedLayers={activeFilm?.layers ?? []}
        defaultLayers={activeFilm?.defaultLayers}
        onOpenChange={(v) => {
          if (!v) setEditingSide(null);
        }}
        onConfirm={(layers) => {
          if (activeFilm) {
            handleSaveAsmLayers(activeFilm.name, layers, activeFilm.defaultLayers);
          }
        }}
      />
    </>
  );
}

// =============================================================================
// 4. SMT Package Settings Dialog (for "SMT 贴片包" step card)
// =============================================================================

interface SmtSettingsDialogProps {
  open: boolean;
  config: QuickExportUiConfig;
  onOpenChange: (open: boolean) => void;
  onPatchConfig: (patch: Partial<QuickExportUiConfig>) => void;
}

export function SmtSettingsDialog({
  open,
  config,
  onOpenChange,
  onPatchConfig
}: SmtSettingsDialogProps) {
  const { t } = useTranslation("quick-export");

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="sm:max-w-md">
        <DialogHeader>
          <DialogTitle className="text-sm">{t("stepDialogs.smtTitle")}</DialogTitle>
          <DialogDescription className="text-xs">{t("stepDialogs.smtDesc")}</DialogDescription>
        </DialogHeader>

        <div className="space-y-3">
          <div className="space-y-1">
            <Label htmlFor="qe-dlg-smt-format" className="text-[11px] text-muted-foreground">
              {t("engineering.smtFormat")}
            </Label>
            <Select
              value={config.smtFormat}
              onValueChange={(v) =>
                onPatchConfig({ smtFormat: v as QuickExportSmtFormat, activePreset: "custom" })
              }
            >
              <SelectTrigger id="qe-dlg-smt-format" className={FULL_WIDTH_SELECT}>
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                <SelectGroup>
                  <SelectItem value="native">{t("engineering.smtFormats.native")}</SelectItem>
                  <SelectItem value="jlcpcb">{t("engineering.smtFormats.jlcpcb")}</SelectItem>
                  <SelectItem value="both">{t("engineering.smtFormats.both")}</SelectItem>
                </SelectGroup>
              </SelectContent>
            </Select>
          </div>

          {config.smtFormat === "native" ? (
            <div
              className={cn(
                "border border-border/60 bg-muted/20 px-2.5 py-2 text-[11px] leading-relaxed text-muted-foreground",
                SHADCN_ITEM_RADIUS
              )}
            >
              {t("engineering.smtNativeHint")}
            </div>
          ) : (
            <div className="space-y-1">
              <Label htmlFor="qe-dlg-smt-unit" className="text-[11px] text-muted-foreground">
                {t("engineering.smtUnit")}
              </Label>
              <Select
                value={config.smtUnit}
                onValueChange={(v) =>
                  onPatchConfig({ smtUnit: v as QuickExportSmtUnit, activePreset: "custom" })
                }
              >
                <SelectTrigger id="qe-dlg-smt-unit" className={FULL_WIDTH_SELECT}>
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
          )}

          <Separator className="bg-border/60" />

          <div className="space-y-0.5">
            {config.smtFormat !== "native" && (
              <DialogSwitchRow
                id="qe-dlg-smt-dnp"
                label={t("engineering.smtExcludeDnp")}
                checked={config.smtExcludeDnp}
                onChange={(v) => onPatchConfig({ smtExcludeDnp: v, activePreset: "custom" })}
              />
            )}
            <DialogSwitchRow
              id="qe-dlg-smt-bpaste"
              label={t("engineering.includeBoardPaste")}
              checked={config.includeBoardPaste}
              onChange={(v) => onPatchConfig({ includeBoardPaste: v, activePreset: "custom" })}
            />
          </div>
        </div>

        <DialogFooter>
          <Button type="button" size="sm" onClick={() => onOpenChange(false)}>
            {t("common.done")}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
