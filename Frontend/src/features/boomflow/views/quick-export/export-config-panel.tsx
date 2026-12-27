import { useMemo, useState, type ReactNode } from "react";
import { useTranslation } from "react-i18next";
import { toast } from "sonner";

import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import { IconPlaceholder } from "@/components/ui/icons/icon-placeholder";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import {
  Select,
  SelectContent,
  SelectGroup,
  SelectItem,
  SelectSeparator,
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
import {
  adaptFabPresetAsset,
  usePluginSlotAssets,
  type PluginFabPresetModel
} from "@/features/boomflow/hooks/use-plugin-slot-assets";
import type {
  QuickExportContext,
  QuickExportFabDrawingOptions,
  QuickExportFabPreset,
  QuickExportSteps
} from "@/features/boomflow/types";
import { formatMiddleEllipsisPath } from "@/features/boomflow/utils";
import { cn } from "@/lib/utils";

import { NamingFormatDialog } from "./naming-format-dialog";
import { DxfCustomizeDialog, PdfCustomizeDialog } from "./pdf-dxf-customize-dialogs";
import { ProfileManagerStrip } from "./profile-manager-strip";
import {
  buildPlannedFilms,
  resolveNamingOptionsForPresetSwitch,
  SCENE_PRESETS,
  type QuickExportCustomProfile,
  type QuickExportScenePresetId,
  type QuickExportUiConfig
} from "./quick-export-presets";
import {
  AsmSettingsDialog,
  FabDrawingDialog,
  FilmSetupDialog,
  SmtSettingsDialog
} from "./step-settings-dialogs";

interface ExportConfigPanelProps {
  config: QuickExportUiConfig;
  context: QuickExportContext | null;
  customProfiles: QuickExportCustomProfile[];
  disabled: boolean;
  fabBusy: "place" | "clear" | null;
  onPatchConfig: (patch: Partial<QuickExportUiConfig>) => void;
  onApplyPreset: (presetId: QuickExportScenePresetId) => void;
  onApplyCustomProfile: (profile: QuickExportCustomProfile) => void;
  onSaveCustomProfile: (name: string, description: string) => void;
  onUpdateActiveProfile: () => void;
  onDeleteCustomProfile: (id: string) => void;
  onExportCustomProfile: (profile: QuickExportCustomProfile) => void;
  onImportCustomProfileJson: (rawJson: string) => void;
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
  "w-full min-w-0 text-left text-xs *:data-[slot=select-value]:block! *:data-[slot=select-value]:truncate";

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

function DeliverableRowCard({
  id,
  title,
  desc,
  checked,
  disabled,
  badge,
  hasCustomization,
  settingsTip,
  onCheckedChange,
  onOpenSettings
}: {
  id: string;
  title: string;
  desc: string;
  checked: boolean;
  disabled: boolean;
  badge?: ReactNode;
  hasCustomization?: boolean;
  settingsTip?: string;
  onCheckedChange: (checked: boolean) => void;
  onOpenSettings?: () => void;
}) {
  return (
    <div
      className={cn(
        "flex items-center justify-between gap-2 border px-2.5 py-2 transition-colors",
        SHADCN_ITEM_RADIUS,
        checked
          ? "border-primary/40 bg-primary/5"
          : "border-border/60 bg-muted/15 opacity-80 hover:opacity-100",
        disabled && "opacity-55"
      )}
    >
      <label
        htmlFor={id}
        className={cn(
          "flex min-w-0 flex-1 cursor-pointer items-start gap-2 select-none",
          disabled && "cursor-not-allowed"
        )}
      >
        <Checkbox
          id={id}
          checked={checked}
          disabled={disabled}
          onCheckedChange={(v) => onCheckedChange(v === true)}
          className="mt-0.5 shrink-0"
        />
        <div className="min-w-0 flex-1 space-y-0.5">
          <div className="truncate text-xs font-medium leading-tight text-foreground">{title}</div>
          <div className="line-clamp-1 text-[10px] leading-snug text-muted-foreground" title={desc}>
            {desc}
          </div>
        </div>
      </label>

      {(badge || onOpenSettings) && (
        <div className="flex shrink-0 items-center gap-1">
          {badge}
          {onOpenSettings && (
            <Button
              type="button"
              size="icon-xs"
              variant={hasCustomization ? "secondary" : "ghost"}
              disabled={disabled}
              onClick={onOpenSettings}
              title={settingsTip}
            >
              <IconPlaceholder
                lucide="SettingsIcon"
                hugeicons="SettingsIcon"
                remixicon="RiSettingsLine"
                className={cn(
                  "size-3.5",
                  hasCustomization ? "text-primary" : "text-muted-foreground"
                )}
              />
            </Button>
          )}
        </div>
      )}
    </div>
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
  customProfiles,
  disabled,
  fabBusy,
  onPatchConfig,
  onApplyPreset,
  onApplyCustomProfile,
  onSaveCustomProfile,
  onUpdateActiveProfile,
  onDeleteCustomProfile,
  onExportCustomProfile,
  onImportCustomProfileJson,
  onToggleStep,
  onPickOutputDir,
  onPlaceFabDrawing,
  onClearFabDrawing
}: ExportConfigPanelProps) {
  const { t } = useTranslation("quick-export");

  const [filmDialogOpen, setFilmDialogOpen] = useState(false);
  const [namingDialogOpen, setNamingDialogOpen] = useState(false);
  const [namingDialogTab, setNamingDialogTab] = useState<"naming" | "format">("naming");
  const [asmDialogOpen, setAsmDialogOpen] = useState(false);
  const [smtDialogOpen, setSmtDialogOpen] = useState(false);
  const [pdfDialogOpen, setPdfDialogOpen] = useState(false);
  const [dxfDialogOpen, setDxfDialogOpen] = useState(false);
  const [fabDialogOpen, setFabDialogOpen] = useState(false);
  const [activePluginFabKey, setActivePluginFabKey] = useState<string | null>(null);

  const { assets: rawFabAssets } = usePluginSlotAssets("fabPreset");
  const pluginFabPresets = useMemo(
    () =>
      rawFabAssets
        .map(adaptFabPresetAsset)
        .filter((item): item is PluginFabPresetModel => item !== null),
    [rawFabAssets]
  );

  const handleApplyPluginFabPreset = (preset: PluginFabPresetModel) => {
    onPatchConfig(preset.buildPatch(config));
    setActivePluginFabKey(preset.assetKey);
    toast.success(`已应用插件制板预设：${preset.name}`, {
      description: preset.summary
    });
  };

  const patchFabDrawing = (patch: Partial<QuickExportFabDrawingOptions>) => {
    onPatchConfig({
      fabDrawing: {
        ...config.fabDrawing,
        ...patch
      }
    });
  };

  const fabOpts = config.fabDrawing;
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

  const handleChangeFabPreset = (preset: QuickExportFabPreset) => {
    onPatchConfig({
      fabPreset: preset,
      activePreset: "custom",
      namingOptions: resolveNamingOptionsForPresetSwitch(
        config.fabPreset,
        preset,
        config.namingOptions
      )
    });
  };

  const allStepsSelected =
    CORE_STEP_KEYS.every((key) => config.steps[key]) &&
    config.includeIbom &&
    config.fabDrawing.enabled;

  const handleToggleSelectAllSteps = () => {
    const next = !allStepsSelected;
    onPatchConfig({
      activePreset: "custom",
      steps: {
        drill: next,
        setGerber: next,
        gerber: next,
        asm: next,
        smt: next,
        pdf: next,
        dxf: next,
        ipc: next
      },
      includeIbom: next,
      fabDrawing: {
        ...config.fabDrawing,
        enabled: next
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

  const formatBadgeText =
    config.gerberFormat === "auto"
      ? context?.designUnits
        ? isImperialDesignUnits(context.designUnits)
          ? "2:5 in"
          : "4:4 mm"
        : "Auto"
      : config.gerberFormat === "mm_4_4"
        ? "4:4 mm"
        : config.gerberFormat === "mm_3_5"
          ? "3:5 mm"
          : config.gerberFormat === "mm_4_5"
            ? "4:5 mm"
            : config.gerberFormat === "inch_2_5"
              ? "2:5 in"
              : config.gerberFormat === "inch_2_4"
                ? "2:4 in"
                : config.gerberFormat === "custom"
                  ? `${config.gerberFormatOptions.customIntPlaces}:${config.gerberFormatOptions.customDecPlaces} ${
                      config.gerberFormatOptions.customUnits === "INCHES" ? "in" : "mm"
                    }`
                  : "5:5";

  const activePdfMirror = config.pdfOptions.useCustomSheets
    ? config.pdfOptions.sheets.some((s) => s.enabled && s.mirror)
    : config.pdfOptions.mirrorBottom;
  const pdfEnabledCustomCount = config.pdfOptions.sheets.filter((s) => s.enabled).length;

  const getStepSettingsMeta = (
    key: keyof QuickExportSteps
  ): {
    badge?: ReactNode;
    hasCustomization?: boolean;
    settingsTip?: string;
    onOpenSettings?: () => void;
  } => {
    switch (key) {
      case "drill": {
        const customDrill =
          config.separatePthNpth ||
          !config.gerberFormatOptions.drillFollowGerberFormat ||
          config.gerberFormatOptions.drillZeroSuppression !== "none";
        return {
          badge: config.separatePthNpth ? (
            <Badge variant="outline" className="h-4 px-1 font-mono text-[9px]">
              PTH/NPTH
            </Badge>
          ) : !config.gerberFormatOptions.drillFollowGerberFormat ? (
            <Badge variant="secondary" className="h-4 px-1 font-mono text-[9px]">
              {config.gerberFormatOptions.drillIntPlaces}:{config.gerberFormatOptions.drillDecPlaces}
            </Badge>
          ) : undefined,
          hasCustomization: customDrill,
          settingsTip: t("stepDialogs.tipDrill"),
          onOpenSettings: () => {
            setNamingDialogTab("format");
            setNamingDialogOpen(true);
          }
        };
      }
      case "setGerber": {
        const hasFilmCustom =
          config.filmMode === "keep_existing" ||
          config.filmLayerOverrides.length > 0 ||
          config.disabledFilms.length > 0 ||
          !config.includeRefDesInSilk ||
          !config.includeViaSoldermask;
        return {
          badge:
            config.filmMode === "keep_existing" ? (
              <Badge variant="secondary" className="h-4 px-1 text-[9px]">
                {t("stepDialogs.badgeKeepExisting")}
              </Badge>
            ) : config.filmLayerOverrides.length > 0 ? (
              <Badge variant="default" className="h-4 px-1 text-[9px]">
                {t("films.customizedBadge")}
              </Badge>
            ) : !config.includeRefDesInSilk ? (
              <Badge
                variant="outline"
                className="h-4 border-amber-500/40 bg-amber-500/10 px-1 text-[9px] text-amber-700 dark:text-amber-300"
              >
                {t("engineering.refDesOffBadge")}
              </Badge>
            ) : (
              <Badge variant="secondary" className="h-4 px-1 font-mono text-[9px]">
                {enabledCamCount}/{camFilms.length}
              </Badge>
            ),
          hasCustomization: hasFilmCustom,
          settingsTip: t("stepDialogs.tipSetGerber"),
          onOpenSettings: () => setFilmDialogOpen(true)
        };
      }
      case "gerber": {
        const hasGerberCustom =
          config.fabPreset === "custom" ||
          config.gerberFormat === "custom" ||
          Boolean(config.namingOptions.boardPrefixOverride.trim()) ||
          config.namingOptions.appendRevisionToFiles ||
          Boolean(config.namingOptions.gerberZipTemplate.trim()) ||
          config.gerberFormatOptions.zeroSuppression !== "leading";
        return {
          badge: (
            <Badge
              variant={hasGerberCustom ? "default" : "secondary"}
              className="h-4 px-1 font-mono text-[9px]"
            >
              {formatBadgeText}
            </Badge>
          ),
          hasCustomization: hasGerberCustom,
          settingsTip: t("stepDialogs.tipGerber"),
          onOpenSettings: () => {
            setNamingDialogTab("naming");
            setNamingDialogOpen(true);
          }
        };
      }
      case "asm": {
        const asmOverridden = config.filmLayerOverrides.some(
          (o) => o.filmName.toUpperCase() === "ADT" || o.filmName.toUpperCase() === "ADB"
        );
        const hasAsmCustom = config.assemblySource !== "assembly" || asmOverridden;
        return {
          badge: asmOverridden ? (
            <Badge variant="default" className="h-4 px-1 text-[9px]">
              {t("films.customizedBadge")}
            </Badge>
          ) : config.assemblySource !== "assembly" ? (
            <Badge variant="secondary" className="h-4 px-1 font-mono text-[9px] uppercase">
              {config.assemblySource === "silkscreen" ? "SILK" : "BOTH"}
            </Badge>
          ) : undefined,
          hasCustomization: hasAsmCustom,
          settingsTip: t("stepDialogs.tipAsm"),
          onOpenSettings: () => setAsmDialogOpen(true)
        };
      }
      case "smt": {
        const hasSmtCustom =
          config.smtFormat === "both" ||
          (config.smtFormat !== "native" &&
            (config.smtUnit !== "mm" || !config.smtExcludeDnp));
        const smtBadgeLabel =
          config.smtFormat === "native"
            ? t("engineering.smtFormatBadges.native")
            : config.smtFormat === "both"
              ? `${t("engineering.smtFormatBadges.both")} · ${config.smtUnit}`
              : `${t("engineering.smtFormatBadges.jlcpcb")} · ${config.smtUnit}`;
        return {
          badge: (
            <Badge
              variant={hasSmtCustom ? "default" : "secondary"}
              className="h-4 px-1 font-mono text-[9px]"
            >
              {smtBadgeLabel}
            </Badge>
          ),
          hasCustomization: hasSmtCustom,
          settingsTip: t("stepDialogs.tipSmt"),
          onOpenSettings: () => setSmtDialogOpen(true)
        };
      }
      case "pdf": {
        const hasPdfCustom =
          !activePdfMirror ||
          !config.pdfOptions.includePackageSilkscreen ||
          config.pdfOptions.useCustomSheets ||
          !config.pdfOptions.mergeIntoSinglePdf ||
          config.pdfOptions.blackAndWhite ||
          config.pdfMode !== "both";
        return {
          badge: config.pdfOptions.useCustomSheets ? (
            <Badge variant="default" className="h-4 px-1 font-mono text-[9px]">
              {pdfEnabledCustomCount}P
            </Badge>
          ) : config.pdfOptions.blackAndWhite ? (
            <Badge variant="default" className="h-4 px-1 text-[9px]">
              B&W
            </Badge>
          ) : activePdfMirror ? (
            <Badge variant="secondary" className="h-4 px-1 text-[9px]">
              {t("pdfCustom.mirrorTag")}
            </Badge>
          ) : undefined,
          hasCustomization: hasPdfCustom,
          settingsTip: t("stepDialogs.tipPdf"),
          onOpenSettings: () => setPdfDialogOpen(true)
        };
      }
      case "dxf": {
        const hasDxfCustom =
          config.dxfOptions.useCustomLayers ||
          config.dxfOptions.mode !== "both" ||
          config.dxfOptions.units !== "MM" ||
          config.dxfOptions.revision !== "14" ||
          !config.dxfOptions.includeDrillHoles;
        return {
          badge:
            config.dxfOptions.mode === "merged" ? (
              <Badge variant="default" className="h-4 px-1 text-[9px]">
                {t("dxfCustom.mergedBadge")}
              </Badge>
            ) : config.dxfOptions.useCustomLayers ? (
              <Badge variant="default" className="h-4 px-1 text-[9px]">
                {t("films.customizedBadge")}
              </Badge>
            ) : (
              <Badge variant="secondary" className="h-4 px-1 font-mono text-[9px]">
                {config.dxfOptions.units}
              </Badge>
            ),
          hasCustomization: hasDxfCustom,
          settingsTip: t("stepDialogs.tipDxf"),
          onOpenSettings: () => setDxfDialogOpen(true)
        };
      }
      case "ipc":
      default:
        return {};
    }
  };

  const resolvedOutputPreview = config.outputDir.trim()
    ? config.outputDir.trim()
    : context?.defaultOutputDir || t("delivery.defaultDirHint");

  return (
    <div className="space-y-3">
      {/* 1. Fab & Delivery Presets + Company Custom Profiles */}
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
                onClick={() => {
                  setActivePluginFabKey(null);
                  onApplyPreset(preset.id);
                }}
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

        {pluginFabPresets.length > 0 ? (
          <div className="space-y-1.5 pt-1">
            <div className="flex items-center justify-between gap-2 text-[11px] font-medium text-muted-foreground">
              <span>插件制板预设</span>
              <Badge variant="secondary">{pluginFabPresets.length}</Badge>
            </div>
            <div className="grid grid-cols-1 gap-1.5">
              {pluginFabPresets.map((preset) => {
                const active =
                  config.activePreset === "custom" &&
                  activePluginFabKey === preset.assetKey;
                return (
                  <button
                    key={preset.assetKey}
                    type="button"
                    disabled={disabled}
                    onClick={() => handleApplyPluginFabPreset(preset)}
                    className={cn(
                      "flex flex-col items-start gap-0.5 border px-2.5 py-2 text-left transition-colors",
                      SHADCN_ITEM_RADIUS,
                      active
                        ? "border-primary bg-primary/8 text-foreground shadow-xs"
                        : "border-border/70 bg-muted/20 text-foreground hover:border-border hover:bg-muted/45",
                      disabled && "cursor-not-allowed opacity-60"
                    )}
                  >
                    <div className="flex w-full items-center justify-between gap-1.5">
                      <span className="truncate text-xs font-medium">
                        {preset.name}
                      </span>
                      <Badge
                        variant={active ? "default" : "secondary"}
                        className="shrink-0 font-mono text-[10px]"
                      >
                        {preset.badge}
                      </Badge>
                    </div>
                    <span className="line-clamp-1 text-[10px] leading-tight text-muted-foreground">
                      {preset.summary}
                    </span>
                  </button>
                );
              })}
            </div>
          </div>
        ) : null}

        <ProfileManagerStrip
          profiles={customProfiles}
          activeProfileId={config.activeCustomProfileId}
          disabled={disabled}
          onApplyProfile={onApplyCustomProfile}
          onSaveNewProfile={onSaveCustomProfile}
          onUpdateActiveProfile={onUpdateActiveProfile}
          onDeleteProfile={onDeleteCustomProfile}
          onExportProfile={onExportCustomProfile}
          onImportProfileJson={onImportCustomProfileJson}
        />
      </section>

      {/* 2. Export Steps Grid — Each Deliverable Carries Its Own Inline Settings Button */}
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
              className="px-2 text-[11px]"
              disabled={disabled}
              onClick={handleFabOnlySteps}
            >
              {t("exportSteps.fabOnly")}
            </Button>
            <Button
              type="button"
              size="xs"
              variant="ghost"
              className="px-2 text-[11px]"
              disabled={disabled}
              onClick={handleToggleSelectAllSteps}
            >
              {allStepsSelected ? t("exportSteps.deselectAll") : t("exportSteps.selectAll")}
            </Button>
          </div>
        </div>

        <div className="grid grid-cols-1 gap-1.5 sm:grid-cols-2">
          {CORE_STEP_KEYS.map((key) => {
            const meta = getStepSettingsMeta(key);
            const desc =
              key === "smt"
                ? config.smtFormat === "native"
                  ? t("exportSteps.smtDescNative")
                  : config.smtFormat === "both"
                    ? t("exportSteps.smtDescBoth")
                    : t("exportSteps.smtDescJlcpcb")
                : t(`exportSteps.${key}Desc`);
            return (
              <DeliverableRowCard
                key={key}
                id={`qe-step-${key}`}
                title={t(`exportSteps.${key}`)}
                desc={desc}
                checked={config.steps[key]}
                disabled={disabled}
                badge={meta.badge}
                hasCustomization={meta.hasCustomization}
                settingsTip={meta.settingsTip}
                onCheckedChange={(v) => onToggleStep(key, v)}
                onOpenSettings={meta.onOpenSettings}
              />
            );
          })}

          {/* Linked PCB Fab Drawing Card (with inline settings button opening FabDrawingDialog) */}
          <DeliverableRowCard
            id="qe-step-fab-drawing"
            title={t("exportSteps.fabDrawing")}
            desc={t("exportSteps.fabDrawingDesc")}
            checked={fabOpts.enabled}
            disabled={disabled}
            badge={
              isHdiContext ? (
                <Badge
                  variant="secondary"
                  className="h-4 px-1 font-mono text-[9px] text-violet-700 dark:text-violet-300"
                >
                  HDI
                </Badge>
              ) : context?.subclasses.hasFabDrawing ? (
                <Badge
                  variant="outline"
                  className="h-4 border-amber-500/35 bg-amber-500/10 px-1 text-[9px] text-amber-700 dark:text-amber-300"
                >
                  {t("fabDrawing.placedBadge")}
                </Badge>
              ) : undefined
            }
            hasCustomization={fabOpts.enabled || Boolean(context?.subclasses.hasFabDrawing)}
            settingsTip={t("stepDialogs.tipFabDrawing")}
            onCheckedChange={(v) => patchFabDrawing({ enabled: v })}
            onOpenSettings={() => setFabDialogOpen(true)}
          />

          {/* Chained iBOM Toggle */}
          <DeliverableRowCard
            id="qe-step-ibom"
            title={t("exportSteps.ibom")}
            desc={t("exportSteps.ibomDesc")}
            checked={config.includeIbom}
            disabled={disabled}
            badge={
              <Badge variant="secondary" className="h-4 px-1 text-[9px]">
                HTML
              </Badge>
            }
            onCheckedChange={(v) =>
              onPatchConfig({ includeIbom: v, activePreset: "custom" })
            }
          />
        </div>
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
          <div className="flex items-stretch gap-1.5">
            <div
              className={cn(
                "flex min-w-0 flex-1 items-center border border-input bg-muted/25 px-2.5 font-mono text-[11px] text-foreground",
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
              onValueChange={(v) => handleChangeFabPreset(v as QuickExportFabPreset)}
            >
              <SelectTrigger id="qe-fab-preset" className={FULL_WIDTH_SELECT_TRIGGER_CLASS}>
                <SelectValue />
              </SelectTrigger>
              <SelectContent position="popper" align="start">
                <SelectGroup>
                  <SelectItem value="allegro_raw">{t("delivery.fabPresets.allegro_raw")}</SelectItem>
                  <SelectItem value="allegro_clean">
                    {t("delivery.fabPresets.allegro_clean")}
                  </SelectItem>
                  <SelectItem value="allegro_short">
                    {t("delivery.fabPresets.allegro_short")}
                  </SelectItem>
                  <SelectSeparator />
                  <SelectItem value="jlcpcb">{t("delivery.fabPresets.jlcpcb")}</SelectItem>
                  <SelectItem value="hqpcb">{t("delivery.fabPresets.hqpcb")}</SelectItem>
                  <SelectItem value="protel">{t("delivery.fabPresets.protel")}</SelectItem>
                  <SelectSeparator />
                  <SelectItem value="custom">{t("delivery.fabPresets.custom")}</SelectItem>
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
              className="w-full font-mono text-xs"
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

      {/* Per-Deliverable Settings Dialogs */}
      <FilmSetupDialog
        open={filmDialogOpen}
        config={config}
        context={context}
        onOpenChange={setFilmDialogOpen}
        onPatchConfig={onPatchConfig}
      />
      <NamingFormatDialog
        open={namingDialogOpen}
        initialTab={namingDialogTab}
        config={config}
        context={context}
        onOpenChange={setNamingDialogOpen}
        onPatchConfig={onPatchConfig}
      />
      <AsmSettingsDialog
        open={asmDialogOpen}
        config={config}
        context={context}
        onOpenChange={setAsmDialogOpen}
        onPatchConfig={onPatchConfig}
      />
      <SmtSettingsDialog
        open={smtDialogOpen}
        config={config}
        onOpenChange={setSmtDialogOpen}
        onPatchConfig={onPatchConfig}
      />
      <PdfCustomizeDialog
        open={pdfDialogOpen}
        config={config}
        context={context}
        onOpenChange={setPdfDialogOpen}
        onPatchConfig={onPatchConfig}
      />
      <DxfCustomizeDialog
        open={dxfDialogOpen}
        config={config}
        context={context}
        onOpenChange={setDxfDialogOpen}
        onPatchConfig={onPatchConfig}
      />
      <FabDrawingDialog
        open={fabDialogOpen}
        config={config}
        context={context}
        disabled={disabled}
        fabBusy={fabBusy}
        onOpenChange={setFabDialogOpen}
        onPatchConfig={onPatchConfig}
        onPlaceFabDrawing={onPlaceFabDrawing}
        onClearFabDrawing={onClearFabDrawing}
      />
    </div>
  );
}
