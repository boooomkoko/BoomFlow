import { useEffect, useMemo, useState } from "react";
import { useTranslation } from "react-i18next";

import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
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
  QuickExportContext,
  QuickExportCustomUnits,
  QuickExportDrillZeroSuppression,
  QuickExportFabPreset,
  QuickExportGerberFormat,
  QuickExportGerberFormatOptions,
  QuickExportNamingOptions,
  QuickExportZeroSuppression
} from "@/features/boomflow/types";
import { cn } from "@/lib/utils";

import {
  getEffectiveNamingOptions,
  NAMING_PRESET_TEMPLATES,
  previewGerberFilename,
  previewGerberZipName,
  type QuickExportUiConfig
} from "./quick-export-presets";

interface NamingFormatDialogProps {
  open: boolean;
  initialTab?: "naming" | "format";
  config: QuickExportUiConfig;
  context: QuickExportContext | null;
  onOpenChange: (open: boolean) => void;
  onPatchConfig: (patch: Partial<QuickExportUiConfig>) => void;
}

const NAMING_FIELDS: Array<{
  key: keyof Pick<
    QuickExportNamingOptions,
    | "topCopper"
    | "innerSignal"
    | "innerPlane"
    | "bottomCopper"
    | "outline"
    | "drillDrawing"
    | "silkTop"
    | "silkBottom"
    | "soldermaskTop"
    | "soldermaskBottom"
    | "pastemaskTop"
    | "pastemaskBottom"
    | "ncDrill"
    | "ncRoute"
    | "otherFilm"
  >;
}> = [
  { key: "topCopper" },
  { key: "bottomCopper" },
  { key: "innerSignal" },
  { key: "innerPlane" },
  { key: "outline" },
  { key: "drillDrawing" },
  { key: "silkTop" },
  { key: "silkBottom" },
  { key: "soldermaskTop" },
  { key: "soldermaskBottom" },
  { key: "pastemaskTop" },
  { key: "pastemaskBottom" },
  { key: "ncDrill" },
  { key: "ncRoute" },
  { key: "otherFilm" }
];

const TEMPLATE_TOKENS = [
  "{board}",
  "{rev}",
  "{layer}",
  "{seq}",
  "{index}",
  "{inner}",
  "{signal}",
  "{plane}",
  "{drill}",
  "{orig}"
];

const FULL_WIDTH_SELECT =
  "w-full min-w-0 text-left text-xs *:data-[slot=select-value]:block! *:data-[slot=select-value]:truncate";

export function NamingFormatDialog({
  open,
  initialTab = "naming",
  config,
  context,
  onOpenChange,
  onPatchConfig
}: NamingFormatDialogProps) {
  const { t } = useTranslation("quick-export");
  const [activeTab, setActiveTab] = useState<"naming" | "format">(initialTab);

  useEffect(() => {
    if (open) {
      setActiveTab(initialTab);
    }
  }, [open, initialTab]);

  const effectiveNaming = useMemo(
    () => getEffectiveNamingOptions(config.fabPreset, config.namingOptions),
    [config.fabPreset, config.namingOptions]
  );

  const sampleBoard = context?.designName || "MainBoard";
  const sampleCopper = useMemo(
    () =>
      context && context.copperLayers.length > 0
        ? context.copperLayers
        : [
            { index: 1, name: "TOP", isNegative: false, subclassType: "CONDUCTOR" },
            { index: 2, name: "GND02", isNegative: true, subclassType: "PLANE" },
            { index: 3, name: "SIG03", isNegative: false, subclassType: "CONDUCTOR" },
            { index: 4, name: "BOTTOM", isNegative: false, subclassType: "CONDUCTOR" }
          ],
    [context]
  );

  const liveMappingPreview = useMemo(() => {
    const pad2 = (n: number) => String(n).padStart(2, "0");
    let seq = 1;
    const sampleInputs: string[] = [];
    for (const cu of sampleCopper) {
      sampleInputs.push(`${pad2(seq++)}_${cu.name}.art`);
    }
    sampleInputs.push(
      `${pad2(seq++)}_OUTLINE.art`,
      `${pad2(seq++)}_DRILL.art`,
      `${pad2(seq++)}_SILK_TOP.art`,
      `${pad2(seq++)}_SILK_BOTTOM.art`,
      `${pad2(seq++)}_SOLD_TOP.art`,
      `${pad2(seq++)}_SOLD_BOTTOM.art`,
      `${pad2(seq++)}_PAST_TOP.art`,
      `${pad2(seq++)}_PAST_BOTTOM.art`,
      `${sampleBoard}.drl`,
      `${sampleBoard}.rou`
    );
    return sampleInputs.map((orig) => ({
      orig,
      mapped: previewGerberFilename(
        orig,
        sampleBoard,
        config.revision,
        config.fabPreset,
        config.namingOptions,
        sampleCopper
      )
    }));
  }, [config.fabPreset, config.namingOptions, config.revision, sampleBoard, sampleCopper]);

  const zipPreview = useMemo(
    () =>
      previewGerberZipName(sampleBoard, config.revision, config.fabPreset, config.namingOptions),
    [config.fabPreset, config.namingOptions, config.revision, sampleBoard]
  );

  const handleNamingFieldChange = (field: keyof QuickExportNamingOptions, value: string | boolean) => {
    // Editing any individual role template seamlessly switches fabPreset to "custom"
    // seeded from the currently active preset's templates so the user only changes what differs.
    const isGlobalOption =
      field === "boardPrefixOverride" ||
      field === "appendRevisionToFiles" ||
      field === "gerberZipTemplate";
    if (isGlobalOption) {
      onPatchConfig({
        activePreset: "custom",
        namingOptions: {
          ...config.namingOptions,
          [field]: value
        }
      });
      return;
    }
    const baseTemplates =
      config.fabPreset === "custom" ? config.namingOptions : effectiveNaming;
    onPatchConfig({
      activePreset: "custom",
      fabPreset: "custom",
      namingOptions: {
        ...baseTemplates,
        [field]: value
      }
    });
  };

  const handleLoadNamingPreset = (preset: QuickExportFabPreset) => {
    const tpl = NAMING_PRESET_TEMPLATES[preset] ?? NAMING_PRESET_TEMPLATES.jlcpcb;
    onPatchConfig({
      activePreset: "custom",
      fabPreset: preset,
      namingOptions: {
        ...tpl,
        boardPrefixOverride: config.namingOptions.boardPrefixOverride,
        appendRevisionToFiles: config.namingOptions.appendRevisionToFiles,
        gerberZipTemplate: config.namingOptions.gerberZipTemplate
      }
    });
  };

  const patchFormatOpts = (patch: Partial<QuickExportGerberFormatOptions>) => {
    onPatchConfig({
      activePreset: "custom",
      gerberFormatOptions: {
        ...config.gerberFormatOptions,
        ...patch
      }
    });
  };

  const fmtOpts = config.gerberFormatOptions;

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="flex max-h-[86vh] flex-col overflow-hidden sm:max-w-2xl">
        <DialogHeader className="shrink-0">
          <DialogTitle className="flex items-center gap-2 pr-8 text-sm">
            <IconPlaceholder
              lucide="SlidersHorizontal"
              hugeicons="FilterHorizontalIcon"
              remixicon="RiEqualizerLine"
              className="size-4 shrink-0 text-primary"
            />
            <span>{t("namingFormat.dialogTitle")}</span>
          </DialogTitle>
          <DialogDescription className="text-xs">
            {t("namingFormat.dialogDesc")}
          </DialogDescription>
        </DialogHeader>

        <Tabs
          value={activeTab}
          onValueChange={(v) => setActiveTab(v as "naming" | "format")}
          className="flex min-h-0 min-w-0 w-full flex-1 flex-col"
        >
          <TabsList className="grid w-full shrink-0 grid-cols-2">
            <TabsTrigger value="naming">{t("namingFormat.tabNaming")}</TabsTrigger>
            <TabsTrigger value="format">{t("namingFormat.tabFormat")}</TabsTrigger>
          </TabsList>

          {/* TAB 1: Naming Rules & Live Mapping Preview */}
          <TabsContent value="naming" className="mt-3 min-h-0 min-w-0 flex-1">
            <ScrollArea
              className="min-h-0 min-w-0 w-full"
              viewportClassName="max-h-[54vh] [&>div]:!block"
            >
              <div className="space-y-3 p-0.5 pr-2">
                {/* Base Standard Selector */}
                <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
                  <div className="min-w-0 space-y-1">
                    <Label className="text-[11px] text-muted-foreground">
                      {t("namingFormat.namingStandard")}
                    </Label>
                    <Select
                      value={config.fabPreset}
                      onValueChange={(v) => handleLoadNamingPreset(v as QuickExportFabPreset)}
                    >
                      <SelectTrigger className={FULL_WIDTH_SELECT}>
                        <SelectValue />
                      </SelectTrigger>
                      <SelectContent>
                        <SelectGroup>
                          <SelectItem value="jlcpcb">{t("delivery.fabPresets.jlcpcb")}</SelectItem>
                          <SelectItem value="hqpcb">{t("delivery.fabPresets.hqpcb")}</SelectItem>
                          <SelectItem value="protel">{t("delivery.fabPresets.protel")}</SelectItem>
                          <SelectItem value="altium_gp">
                            {t("delivery.fabPresets.altium_gp")}
                          </SelectItem>
                          <SelectItem value="gerber_gbr">
                            {t("delivery.fabPresets.gerber_gbr")}
                          </SelectItem>
                          <SelectItem value="kicad_gbr">
                            {t("delivery.fabPresets.kicad_gbr")}
                          </SelectItem>
                          <SelectItem value="allegro_clean">
                            {t("delivery.fabPresets.allegro_clean")}
                          </SelectItem>
                          <SelectItem value="allegro_raw">
                            {t("delivery.fabPresets.allegro_raw")}
                          </SelectItem>
                          <SelectItem value="custom">{t("delivery.fabPresets.custom")}</SelectItem>
                        </SelectGroup>
                      </SelectContent>
                    </Select>
                  </div>
                  <div className="min-w-0 space-y-1">
                    <Label htmlFor="qe-board-prefix" className="text-[11px] text-muted-foreground">
                      {t("namingFormat.boardPrefixOverride")}
                    </Label>
                    <Input
                      id="qe-board-prefix"
                      value={config.namingOptions.boardPrefixOverride}
                      onChange={(e) =>
                        handleNamingFieldChange("boardPrefixOverride", e.target.value)
                      }
                      placeholder={t("namingFormat.boardPrefixPlaceholder", {
                        board: sampleBoard
                      })}
                      className="w-full font-mono text-xs"
                    />
                  </div>
                </div>

                {/* Global Revision Append + ZIP Template */}
                <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
                  <label
                    htmlFor="qe-append-rev"
                    className={cn(
                      "flex cursor-pointer items-center justify-between gap-2 border border-border/60 bg-muted/20 px-2.5 py-2 text-xs select-none",
                      SHADCN_ITEM_RADIUS
                    )}
                  >
                    <span className="leading-snug">{t("namingFormat.appendRevision")}</span>
                    <Switch
                      id="qe-append-rev"
                      size="sm"
                      checked={config.namingOptions.appendRevisionToFiles}
                      onCheckedChange={(v) =>
                        handleNamingFieldChange("appendRevisionToFiles", v)
                      }
                    />
                  </label>
                  <div className="min-w-0 space-y-1">
                    <Label htmlFor="qe-zip-tpl" className="text-[11px] text-muted-foreground">
                      {t("namingFormat.gerberZipTemplate")}
                    </Label>
                    <Input
                      id="qe-zip-tpl"
                      value={config.namingOptions.gerberZipTemplate}
                      onChange={(e) => handleNamingFieldChange("gerberZipTemplate", e.target.value)}
                      placeholder={zipPreview}
                      className="w-full font-mono text-xs"
                    />
                  </div>
                </div>

                {/* Supported Tokens Legend */}
                <div
                  className={cn(
                    "space-y-1.5 border border-border/60 bg-muted/20 px-2.5 py-2",
                    SHADCN_ITEM_RADIUS
                  )}
                >
                  <div className="text-[11px] font-medium text-muted-foreground">
                    {t("namingFormat.tokensHint")}
                  </div>
                  <div className="flex flex-wrap gap-1">
                    {TEMPLATE_TOKENS.map((tok) => (
                      <Badge
                        key={tok}
                        variant="outline"
                        className="h-5 px-1.5 font-mono text-[10px]"
                        title={t(`namingFormat.tokenDesc.${tok.slice(1, -1)}`)}
                      >
                        {tok}
                      </Badge>
                    ))}
                  </div>
                </div>

                {/* Per-Role Filename Template Grid */}
                <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
                  {NAMING_FIELDS.map(({ key }) => (
                    <div key={key} className="min-w-0 space-y-1">
                      <Label
                        htmlFor={`qe-tpl-${key}`}
                        className="text-[11px] text-muted-foreground"
                      >
                        {t(`namingFormat.roles.${key}`)}
                      </Label>
                      <Input
                        id={`qe-tpl-${key}`}
                        value={effectiveNaming[key]}
                        onChange={(e) => handleNamingFieldChange(key, e.target.value)}
                        className="w-full font-mono text-xs"
                      />
                    </div>
                  ))}
                </div>

                <Separator className="bg-border/60" />

                {/* Live Mapping Preview */}
                <div className="space-y-1.5">
                  <div className="flex min-w-0 flex-wrap items-center justify-between gap-2">
                    <span className="text-xs font-semibold text-foreground">
                      {t("namingFormat.livePreviewTitle")}
                    </span>
                    <Badge
                      variant="secondary"
                      className="h-5 max-w-full truncate px-1.5 font-mono text-[10px]"
                      title={`ZIP: ${zipPreview}`}
                    >
                      ZIP: {zipPreview}
                    </Badge>
                  </div>
                  <div
                    className={cn(
                      "grid grid-cols-1 gap-1 border border-border/60 bg-muted/15 p-2 sm:grid-cols-2",
                      SHADCN_ITEM_RADIUS
                    )}
                  >
                    {liveMappingPreview.map((row) => (
                      <div
                        key={row.orig}
                        className="flex min-w-0 items-center justify-between gap-1.5 font-mono text-[10px]"
                      >
                        <span className="min-w-0 truncate text-muted-foreground">{row.orig}</span>
                        <span className="shrink-0 text-muted-foreground/70">→</span>
                        <span className="min-w-0 truncate font-medium text-foreground">
                          {row.mapped}
                        </span>
                      </div>
                    ))}
                  </div>
                </div>
              </div>
            </ScrollArea>
          </TabsContent>

          {/* TAB 2: Gerber RS-274X & Excellon Drill Precision / Zero Suppression */}
          <TabsContent value="format" className="mt-3 min-h-0 min-w-0 flex-1">
            <ScrollArea
              className="min-h-0 min-w-0 w-full"
              viewportClassName="max-h-[54vh] [&>div]:!block"
            >
              <div className="space-y-3 p-0.5 pr-2">
                <div
                  className={cn(
                    "space-y-2.5 border border-border/70 bg-muted/15 p-3",
                    SHADCN_ITEM_RADIUS
                  )}
                >
                  <div className="text-xs font-semibold text-foreground">
                    {t("namingFormat.gerberSectionTitle")}
                  </div>
                  <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
                    <div className="min-w-0 space-y-1 sm:col-span-2">
                      <Label className="text-[11px] text-muted-foreground">
                        {t("engineering.gerberFormat")}
                      </Label>
                      <Select
                        value={config.gerberFormat}
                        onValueChange={(v) =>
                          onPatchConfig({
                            gerberFormat: v as QuickExportGerberFormat,
                            activePreset: "custom"
                          })
                        }
                      >
                        <SelectTrigger className={FULL_WIDTH_SELECT}>
                          <SelectValue />
                        </SelectTrigger>
                        <SelectContent>
                          <SelectGroup>
                            <SelectItem value="auto">{t("engineering.formats.auto")}</SelectItem>
                            <SelectItem value="mm_4_4">{t("engineering.formats.mm_4_4")}</SelectItem>
                            <SelectItem value="mm_3_5">{t("engineering.formats.mm_3_5")}</SelectItem>
                            <SelectItem value="mm_4_5">{t("engineering.formats.mm_4_5")}</SelectItem>
                            <SelectItem value="inch_2_5">
                              {t("engineering.formats.inch_2_5")}
                            </SelectItem>
                            <SelectItem value="inch_2_4">
                              {t("engineering.formats.inch_2_4")}
                            </SelectItem>
                            <SelectItem value="legacy_5_5">
                              {t("engineering.formats.legacy_5_5")}
                            </SelectItem>
                            <SelectItem value="custom">
                              {t("engineering.formats.custom")}
                            </SelectItem>
                          </SelectGroup>
                        </SelectContent>
                      </Select>
                    </div>

                    {config.gerberFormat === "custom" && (
                      <>
                        <div className="min-w-0 space-y-1">
                          <Label className="text-[11px] text-muted-foreground">
                            {t("namingFormat.units")}
                          </Label>
                          <Select
                            value={fmtOpts.customUnits}
                            onValueChange={(v) =>
                              patchFormatOpts({ customUnits: v as QuickExportCustomUnits })
                            }
                          >
                            <SelectTrigger className={FULL_WIDTH_SELECT}>
                              <SelectValue />
                            </SelectTrigger>
                            <SelectContent>
                              <SelectGroup>
                                <SelectItem value="MILLIMETERS">
                                  {t("namingFormat.unitMm")}
                                </SelectItem>
                                <SelectItem value="INCHES">
                                  {t("namingFormat.unitInch")}
                                </SelectItem>
                              </SelectGroup>
                            </SelectContent>
                          </Select>
                        </div>
                        <div className="grid grid-cols-2 gap-2">
                          <div className="min-w-0 space-y-1">
                            <Label className="text-[11px] text-muted-foreground">
                              {t("namingFormat.intPlaces")}
                            </Label>
                            <Select
                              value={String(fmtOpts.customIntPlaces)}
                              onValueChange={(v) =>
                                patchFormatOpts({ customIntPlaces: Number(v) })
                              }
                            >
                              <SelectTrigger className={FULL_WIDTH_SELECT}>
                                <SelectValue />
                              </SelectTrigger>
                              <SelectContent>
                                <SelectGroup>
                                  {[2, 3, 4, 5].map((n) => (
                                    <SelectItem key={n} value={String(n)}>
                                      {n}
                                    </SelectItem>
                                  ))}
                                </SelectGroup>
                              </SelectContent>
                            </Select>
                          </div>
                          <div className="min-w-0 space-y-1">
                            <Label className="text-[11px] text-muted-foreground">
                              {t("namingFormat.decPlaces")}
                            </Label>
                            <Select
                              value={String(fmtOpts.customDecPlaces)}
                              onValueChange={(v) =>
                                patchFormatOpts({ customDecPlaces: Number(v) })
                              }
                            >
                              <SelectTrigger className={FULL_WIDTH_SELECT}>
                                <SelectValue />
                              </SelectTrigger>
                              <SelectContent>
                                <SelectGroup>
                                  {[2, 3, 4, 5].map((n) => (
                                    <SelectItem key={n} value={String(n)}>
                                      {n}
                                    </SelectItem>
                                  ))}
                                </SelectGroup>
                              </SelectContent>
                            </Select>
                          </div>
                        </div>
                      </>
                    )}

                    <div className="min-w-0 space-y-1">
                      <Label className="text-[11px] text-muted-foreground">
                        {t("namingFormat.zeroSuppression")}
                      </Label>
                      <Select
                        value={fmtOpts.zeroSuppression}
                        onValueChange={(v) =>
                          patchFormatOpts({ zeroSuppression: v as QuickExportZeroSuppression })
                        }
                      >
                        <SelectTrigger className={FULL_WIDTH_SELECT}>
                          <SelectValue />
                        </SelectTrigger>
                        <SelectContent>
                          <SelectGroup>
                            <SelectItem value="leading">
                              {t("namingFormat.zeroModes.leading")}
                            </SelectItem>
                            <SelectItem value="trailing">
                              {t("namingFormat.zeroModes.trailing")}
                            </SelectItem>
                            <SelectItem value="none">
                              {t("namingFormat.zeroModes.none")}
                            </SelectItem>
                          </SelectGroup>
                        </SelectContent>
                      </Select>
                    </div>

                    <label
                      htmlFor="qe-suppress-equal"
                      className="flex cursor-pointer items-center justify-between gap-2 self-end py-2 text-xs select-none"
                    >
                      <span>{t("namingFormat.suppressEqual")}</span>
                      <Switch
                        id="qe-suppress-equal"
                        size="sm"
                        checked={fmtOpts.suppressEqual}
                        onCheckedChange={(v) => patchFormatOpts({ suppressEqual: v })}
                      />
                    </label>
                  </div>
                </div>

                {/* NC Drill Independent Precision & Zero Suppression */}
                <div
                  className={cn(
                    "space-y-2.5 border border-border/70 bg-muted/15 p-3",
                    SHADCN_ITEM_RADIUS
                  )}
                >
                  <div className="text-xs font-semibold text-foreground">
                    {t("namingFormat.drillSectionTitle")}
                  </div>
                  <label
                    htmlFor="qe-drill-follow"
                    className="flex cursor-pointer items-center justify-between gap-2 py-1 text-xs select-none"
                  >
                    <span>{t("namingFormat.drillFollowGerber")}</span>
                    <Switch
                      id="qe-drill-follow"
                      size="sm"
                      checked={fmtOpts.drillFollowGerberFormat}
                      onCheckedChange={(v) => patchFormatOpts({ drillFollowGerberFormat: v })}
                    />
                  </label>

                  {!fmtOpts.drillFollowGerberFormat && (
                    <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
                      <div className="min-w-0 space-y-1">
                        <Label className="text-[11px] text-muted-foreground">
                          {t("namingFormat.drillUnits")}
                        </Label>
                        <Select
                          value={fmtOpts.drillUnits}
                          onValueChange={(v) =>
                            patchFormatOpts({ drillUnits: v as QuickExportCustomUnits })
                          }
                        >
                          <SelectTrigger className={FULL_WIDTH_SELECT}>
                            <SelectValue />
                          </SelectTrigger>
                          <SelectContent>
                            <SelectGroup>
                              <SelectItem value="MILLIMETERS">
                                {t("namingFormat.unitMm")}
                              </SelectItem>
                              <SelectItem value="INCHES">
                                {t("namingFormat.unitInch")}
                              </SelectItem>
                            </SelectGroup>
                          </SelectContent>
                        </Select>
                      </div>
                      <div className="grid grid-cols-2 gap-2">
                        <div className="min-w-0 space-y-1">
                          <Label className="text-[11px] text-muted-foreground">
                            {t("namingFormat.intPlaces")}
                          </Label>
                          <Select
                            value={String(fmtOpts.drillIntPlaces)}
                            onValueChange={(v) => patchFormatOpts({ drillIntPlaces: Number(v) })}
                          >
                            <SelectTrigger className={FULL_WIDTH_SELECT}>
                              <SelectValue />
                            </SelectTrigger>
                            <SelectContent>
                              <SelectGroup>
                                {[2, 3, 4, 5].map((n) => (
                                  <SelectItem key={n} value={String(n)}>
                                    {n}
                                  </SelectItem>
                                ))}
                              </SelectGroup>
                            </SelectContent>
                          </Select>
                        </div>
                        <div className="min-w-0 space-y-1">
                          <Label className="text-[11px] text-muted-foreground">
                            {t("namingFormat.decPlaces")}
                          </Label>
                          <Select
                            value={String(fmtOpts.drillDecPlaces)}
                            onValueChange={(v) => patchFormatOpts({ drillDecPlaces: Number(v) })}
                          >
                            <SelectTrigger className={FULL_WIDTH_SELECT}>
                              <SelectValue />
                            </SelectTrigger>
                            <SelectContent>
                              <SelectGroup>
                                {[2, 3, 4, 5].map((n) => (
                                  <SelectItem key={n} value={String(n)}>
                                    {n}
                                  </SelectItem>
                                ))}
                              </SelectGroup>
                            </SelectContent>
                          </Select>
                        </div>
                      </div>
                    </div>
                  )}

                  <div className="min-w-0 space-y-1">
                    <Label className="text-[11px] text-muted-foreground">
                      {t("namingFormat.drillZeroSuppression")}
                    </Label>
                    <Select
                      value={fmtOpts.drillZeroSuppression}
                      onValueChange={(v) =>
                        patchFormatOpts({
                          drillZeroSuppression: v as QuickExportDrillZeroSuppression
                        })
                      }
                    >
                      <SelectTrigger className={FULL_WIDTH_SELECT}>
                        <SelectValue />
                      </SelectTrigger>
                      <SelectContent>
                        <SelectGroup>
                          <SelectItem value="none">
                            {t("namingFormat.zeroModes.none")}
                          </SelectItem>
                          <SelectItem value="leading">
                            {t("namingFormat.zeroModes.leading")}
                          </SelectItem>
                          <SelectItem value="trailing">
                            {t("namingFormat.zeroModes.trailing")}
                          </SelectItem>
                        </SelectGroup>
                      </SelectContent>
                    </Select>
                  </div>

                  <Separator className="bg-border/60" />

                  <div className="space-y-0.5">
                    <label
                      htmlFor="qe-fmt-sep-pth"
                      className="flex cursor-pointer items-center justify-between gap-2 py-1 text-xs select-none"
                    >
                      <span>{t("engineering.separatePthNpth")}</span>
                      <Switch
                        id="qe-fmt-sep-pth"
                        size="sm"
                        checked={config.separatePthNpth}
                        onCheckedChange={(v) =>
                          onPatchConfig({ separatePthNpth: v, activePreset: "custom" })
                        }
                      />
                    </label>
                    <label
                      htmlFor="qe-fmt-keep-raw"
                      className={cn(
                        "flex cursor-pointer items-center justify-between gap-2 py-1 text-xs select-none",
                        config.fabPreset === "allegro_raw" && "cursor-not-allowed opacity-60"
                      )}
                    >
                      <span>{t("delivery.keepRawArtFiles")}</span>
                      <Switch
                        id="qe-fmt-keep-raw"
                        size="sm"
                        checked={config.keepRawArtFiles}
                        disabled={config.fabPreset === "allegro_raw"}
                        onCheckedChange={(v) =>
                          onPatchConfig({ keepRawArtFiles: v, activePreset: "custom" })
                        }
                      />
                    </label>
                    <label
                      htmlFor="qe-fmt-dbdoctor"
                      className="flex cursor-pointer items-center justify-between gap-2 py-1 text-xs select-none"
                    >
                      <span>{t("delivery.runDbDoctor")}</span>
                      <Switch
                        id="qe-fmt-dbdoctor"
                        size="sm"
                        checked={config.runDbDoctor}
                        onCheckedChange={(v) => onPatchConfig({ runDbDoctor: v })}
                      />
                    </label>
                  </div>
                </div>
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
  );
}
