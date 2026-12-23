import { useMemo, useState } from "react";
import { useTranslation } from "react-i18next";

import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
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
import { SHADCN_ITEM_RADIUS } from "@/features/boomflow/constants";
import type {
  QuickExportContext,
  QuickExportDxfMode,
  QuickExportDxfOptions,
  QuickExportDxfRevision,
  QuickExportDxfUnits,
  QuickExportPdfMode,
  QuickExportPdfOptions,
  QuickExportPdfOrientation,
  QuickExportPdfSheet,
  QuickExportPdfSheetSource
} from "@/features/boomflow/types";
import { cn } from "@/lib/utils";

import { AllegroLayerPickerDialog } from "./allegro-layer-picker-dialog";
import {
  DEFAULT_DXF_BOTTOM_LAYERS,
  DEFAULT_DXF_COMMON_LAYERS,
  DEFAULT_DXF_TOP_LAYERS,
  DXF_LAYER_PRESETS,
  PDF_SHEET_PRESET_TEMPLATES,
  type QuickExportUiConfig
} from "./quick-export-presets";

const FULL_WIDTH_SELECT =
  "w-full min-w-0 text-left text-xs *:data-[slot=select-value]:block! *:data-[slot=select-value]:truncate";

function SwitchRow({
  id,
  label,
  checked,
  disabled = false,
  title,
  onChange
}: {
  id: string;
  label: string;
  checked: boolean;
  disabled?: boolean;
  title?: string;
  onChange: (checked: boolean) => void;
}) {
  return (
    <label
      htmlFor={id}
      title={title}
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
// PDF Customization Dialog (Bottom Mirror + Custom Sheets & Layers + Styling)
// =============================================================================

interface PdfCustomizeDialogProps {
  open: boolean;
  config: QuickExportUiConfig;
  context: QuickExportContext | null;
  onOpenChange: (open: boolean) => void;
  onPatchConfig: (patch: Partial<QuickExportUiConfig>) => void;
}

export function PdfCustomizeDialog({
  open,
  config,
  context,
  onOpenChange,
  onPatchConfig
}: PdfCustomizeDialogProps) {
  const { t } = useTranslation("quick-export");
  const [editingSheetId, setEditingSheetId] = useState<string | null>(null);

  const opts = config.pdfOptions;

  const patchPdf = (patch: Partial<QuickExportPdfOptions>) => {
    onPatchConfig({
      activePreset: "custom",
      pdfOptions: {
        ...opts,
        ...patch
      }
    });
  };

  const updateSheet = (id: string, patch: Partial<QuickExportPdfSheet>) => {
    patchPdf({
      sheets: opts.sheets.map((s) => (s.id === id ? { ...s, ...patch } : s))
    });
  };

  const removeSheet = (id: string) => {
    patchPdf({
      sheets: opts.sheets.filter((s) => s.id !== id)
    });
  };

  const moveSheet = (index: number, delta: -1 | 1) => {
    const nextIdx = index + delta;
    if (nextIdx < 0 || nextIdx >= opts.sheets.length) return;
    const copy = [...opts.sheets];
    const [moved] = copy.splice(index, 1);
    copy.splice(nextIdx, 0, moved);
    patchPdf({ sheets: copy });
  };

  const addTemplateSheet = (tplKey: string) => {
    const found = PDF_SHEET_PRESET_TEMPLATES.find((p) => p.key === tplKey);
    if (!found) return;
    const id = `sheet-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
    patchPdf({
      useCustomSheets: true,
      sheets: [
        ...opts.sheets,
        {
          id,
          ...found.sheet,
          layers: [...found.sheet.layers]
        }
      ]
    });
  };

  const addFilmSheet = () => {
    const firstFilm = context?.existingFilms[0]?.name || "ADT";
    const id = `sheet-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
    patchPdf({
      useCustomSheets: true,
      sheets: [
        ...opts.sheets,
        {
          id,
          name: firstFilm,
          enabled: true,
          mirror: firstFilm.toUpperCase().includes("BOT") || firstFilm.toUpperCase() === "ADB",
          source: "film",
          filmName: firstFilm,
          layers: []
        }
      ]
    });
  };

  const editingSheet = useMemo(
    () => opts.sheets.find((s) => s.id === editingSheetId) ?? null,
    [opts.sheets, editingSheetId]
  );

  const filmChoices = useMemo(() => {
    const set = new Set<string>(["ADT", "ADB", "ALL"]);
    if (context?.existingFilms) {
      for (const f of context.existingFilms) set.add(f.name);
    }
    return Array.from(set);
  }, [context]);

  return (
    <>
      <Dialog open={open} onOpenChange={onOpenChange}>
        <DialogContent className="flex max-h-[86vh] flex-col overflow-hidden sm:max-w-2xl">
          <DialogHeader className="shrink-0">
            <DialogTitle className="flex items-center gap-2 pr-8 text-sm">
              <IconPlaceholder
                lucide="FileText"
                hugeicons="File01Icon"
                remixicon="RiFileTextLine"
                className="size-4 shrink-0 text-primary"
              />
              <span>{t("pdfCustom.dialogTitle")}</span>
            </DialogTitle>
            <DialogDescription className="text-xs">
              {t("pdfCustom.dialogDesc")}
            </DialogDescription>
          </DialogHeader>

          <ScrollArea
            className="min-h-0 min-w-0 w-full flex-1"
            viewportClassName="max-h-[60vh] [&>div]:!block"
          >
            <div className="space-y-3 p-0.5 pr-2">
              {/* Highlighted Mirror & Output Style Controls */}
              <div
                className={cn(
                  "space-y-1.5 border border-primary/30 bg-primary/5 p-3",
                  SHADCN_ITEM_RADIUS
                )}
              >
                <div className="flex items-center gap-1.5 text-xs font-semibold text-foreground">
                  <IconPlaceholder
                    lucide="FlipHorizontal2"
                    hugeicons="FlipHorizontalIcon"
                    remixicon="RiFlipHorizontalLine"
                    className="size-3.5 text-primary"
                  />
                  <span>{t("pdfCustom.mirrorSectionTitle")}</span>
                </div>
                <SwitchRow
                  id="qe-pdf-mirror-bot-dlg"
                  label={t("pdfCustom.mirrorBottom")}
                  checked={opts.mirrorBottom}
                  onChange={(v) => patchPdf({ mirrorBottom: v })}
                />
                <p className="text-[11px] leading-relaxed text-muted-foreground">
                  {t("pdfCustom.mirrorBottomHint")}
                </p>
              </div>

              {/* PDF Render & Page Options */}
              <div
                className={cn(
                  "space-y-2 border border-border/70 bg-muted/15 p-3",
                  SHADCN_ITEM_RADIUS
                )}
              >
                <div className="text-xs font-semibold text-foreground">
                  {t("pdfCustom.styleSectionTitle")}
                </div>
                <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
                  <div className="min-w-0 space-y-1">
                    <Label className="text-[11px] text-muted-foreground">
                      {t("pdfCustom.orientation")}
                    </Label>
                    <Select
                      value={opts.orientation}
                      onValueChange={(v) =>
                        patchPdf({ orientation: v as QuickExportPdfOrientation })
                      }
                    >
                      <SelectTrigger className={FULL_WIDTH_SELECT}>
                        <SelectValue />
                      </SelectTrigger>
                      <SelectContent>
                        <SelectGroup>
                          <SelectItem value="auto">{t("pdfCustom.orientAuto")}</SelectItem>
                          <SelectItem value="landscape">
                            {t("pdfCustom.orientLandscape")}
                          </SelectItem>
                          <SelectItem value="portrait">
                            {t("pdfCustom.orientPortrait")}
                          </SelectItem>
                        </SelectGroup>
                      </SelectContent>
                    </Select>
                  </div>
                  {!opts.useCustomSheets && (
                    <div className="min-w-0 space-y-1">
                      <Label className="text-[11px] text-muted-foreground">
                        {t("engineering.pdfMode")}
                      </Label>
                      <Select
                        value={config.pdfMode}
                        onValueChange={(v) =>
                          onPatchConfig({
                            pdfMode: v as QuickExportPdfMode,
                            activePreset: "custom"
                          })
                        }
                      >
                        <SelectTrigger className={FULL_WIDTH_SELECT}>
                          <SelectValue />
                        </SelectTrigger>
                        <SelectContent>
                          <SelectGroup>
                            <SelectItem value="both">{t("engineering.pdfModes.both")}</SelectItem>
                            <SelectItem value="top">{t("engineering.pdfModes.top")}</SelectItem>
                            <SelectItem value="bottom">
                              {t("engineering.pdfModes.bottom")}
                            </SelectItem>
                            <SelectItem value="all_films">
                              {t("engineering.pdfModes.all_films")}
                            </SelectItem>
                          </SelectGroup>
                        </SelectContent>
                      </Select>
                    </div>
                  )}
                </div>

                <Separator className="bg-border/60" />

                <SwitchRow
                  id="qe-pdf-pkg-silk"
                  label={t("pdfCustom.includePackageSilkscreen")}
                  checked={opts.includePackageSilkscreen}
                  disabled={opts.useCustomSheets}
                  title={opts.useCustomSheets ? t("pdfCustom.pkgSilkCustomSheetsHint") : undefined}
                  onChange={(v) => patchPdf({ includePackageSilkscreen: v })}
                />

                <Separator className="bg-border/60" />

                <div className="grid grid-cols-1 gap-x-4 sm:grid-cols-2">
                  <SwitchRow
                    id="qe-pdf-merge"
                    label={t("pdfCustom.mergeSingle")}
                    checked={opts.mergeIntoSinglePdf}
                    onChange={(v) => patchPdf({ mergeIntoSinglePdf: v })}
                  />
                  <SwitchRow
                    id="qe-pdf-bw"
                    label={t("pdfCustom.blackAndWhite")}
                    checked={opts.blackAndWhite}
                    onChange={(v) => patchPdf({ blackAndWhite: v })}
                  />
                  <SwitchRow
                    id="qe-pdf-filled-pads"
                    label={t("pdfCustom.filledPads")}
                    checked={opts.filledPads}
                    onChange={(v) => patchPdf({ filledPads: v })}
                  />
                  <SwitchRow
                    id="qe-pdf-filled-shapes"
                    label={t("pdfCustom.filledShapes")}
                    checked={opts.filledShapes}
                    onChange={(v) => patchPdf({ filledShapes: v })}
                  />
                  <SwitchRow
                    id="qe-pdf-outlines"
                    label={t("pdfCustom.includeOutlines")}
                    checked={opts.includeOutlines}
                    onChange={(v) => patchPdf({ includeOutlines: v })}
                  />
                  <SwitchRow
                    id="qe-pdf-no-hdr"
                    label={t("pdfCustom.hideHeaderFooter")}
                    checked={opts.hideHeaderFooter}
                    onChange={(v) => patchPdf({ hideHeaderFooter: v })}
                  />
                </div>
              </div>

              {/* Custom PDF Sheets & Per-Sheet Layer Selector */}
              <div
                className={cn(
                  "space-y-2.5 border border-border/70 bg-muted/15 p-3",
                  SHADCN_ITEM_RADIUS
                )}
              >
                <SwitchRow
                  id="qe-pdf-use-custom-sheets"
                  label={t("pdfCustom.useCustomSheets")}
                  checked={opts.useCustomSheets}
                  onChange={(v) => patchPdf({ useCustomSheets: v })}
                />

                {opts.useCustomSheets && (
                  <>
                    <div className="flex flex-wrap gap-1.5">
                      {PDF_SHEET_PRESET_TEMPLATES.map((tpl) => (
                        <Button
                          key={tpl.key}
                          type="button"
                          size="xs"
                          variant="outline"
                          onClick={() => addTemplateSheet(tpl.key)}
                        >
                          <IconPlaceholder
                            lucide="Plus"
                            hugeicons="Add01Icon"
                            remixicon="RiAddLine"
                            className="size-3"
                          />
                          {t(`pdfCustom.templates.${tpl.key}`)}
                        </Button>
                      ))}
                      <Button
                        type="button"
                        size="xs"
                        variant="secondary"
                        onClick={addFilmSheet}
                      >
                        <IconPlaceholder
                          lucide="Layers"
                          hugeicons="Layers01Icon"
                          remixicon="RiStackLine"
                          className="size-3"
                        />
                        {t("pdfCustom.addFromFilm")}
                      </Button>
                    </div>

                    <div className="space-y-2">
                      {opts.sheets.length === 0 ? (
                        <p className="py-4 text-center text-xs text-muted-foreground">
                          {t("pdfCustom.noSheets")}
                        </p>
                      ) : (
                        opts.sheets.map((sheet, idx) => (
                          <div
                            key={sheet.id}
                            className={cn(
                              "space-y-2 border p-2.5 transition-colors",
                              SHADCN_ITEM_RADIUS,
                              sheet.enabled
                                ? "border-border/70 bg-card"
                                : "border-border/40 bg-muted/20 opacity-65"
                            )}
                          >
                            {/* Sheet Header Row (all default height controls since Input is present) */}
                            <div className="flex flex-wrap items-center gap-2">
                              <Checkbox
                                checked={sheet.enabled}
                                onCheckedChange={(v) =>
                                  updateSheet(sheet.id, { enabled: v === true })
                                }
                              />
                              <Input
                                value={sheet.name}
                                onChange={(e) =>
                                  updateSheet(sheet.id, { name: e.target.value })
                                }
                                placeholder="SHEET_NAME"
                                className="min-w-28 flex-1 font-mono text-xs"
                              />
                              <Select
                                value={sheet.source}
                                onValueChange={(v) =>
                                  updateSheet(sheet.id, {
                                    source: v as QuickExportPdfSheetSource
                                  })
                                }
                              >
                                <SelectTrigger className="w-32 text-xs">
                                  <SelectValue />
                                </SelectTrigger>
                                <SelectContent>
                                  <SelectGroup>
                                    <SelectItem value="layers">
                                      {t("pdfCustom.sourceLayers")}
                                    </SelectItem>
                                    <SelectItem value="film">
                                      {t("pdfCustom.sourceFilm")}
                                    </SelectItem>
                                  </SelectGroup>
                                </SelectContent>
                              </Select>
                              <Button
                                type="button"
                                variant={sheet.mirror ? "default" : "outline"}
                                onClick={() =>
                                  updateSheet(sheet.id, { mirror: !sheet.mirror })
                                }
                                title={t("pdfCustom.sheetMirrorTip")}
                              >
                                <IconPlaceholder
                                  lucide="FlipHorizontal2"
                                  hugeicons="FlipHorizontalIcon"
                                  remixicon="RiFlipHorizontalLine"
                                  className="size-3.5"
                                />
                                {t("pdfCustom.mirrorTag")}
                              </Button>
                            </div>

                            {/* Sheet Source Details + Actions (sm tier row, no Input) */}
                            <div className="flex flex-wrap items-center justify-between gap-2">
                              {sheet.source === "film" ? (
                                <div className="min-w-44 flex-1">
                                  <Select
                                    value={sheet.filmName || filmChoices[0]}
                                    onValueChange={(v) =>
                                      updateSheet(sheet.id, { filmName: v })
                                    }
                                  >
                                    <SelectTrigger size="sm" className={FULL_WIDTH_SELECT}>
                                      <SelectValue />
                                    </SelectTrigger>
                                    <SelectContent>
                                      <SelectGroup>
                                        {filmChoices.map((fn) => (
                                          <SelectItem key={fn} value={fn}>
                                            {fn}
                                          </SelectItem>
                                        ))}
                                      </SelectGroup>
                                    </SelectContent>
                                  </Select>
                                </div>
                              ) : (
                                <div className="flex min-w-0 flex-1 items-center gap-2">
                                  <Button
                                    type="button"
                                    size="sm"
                                    variant="secondary"
                                    onClick={() => setEditingSheetId(sheet.id)}
                                  >
                                    <IconPlaceholder
                                      lucide="Layers"
                                      hugeicons="Layers01Icon"
                                      remixicon="RiStackLine"
                                      className="size-3.5"
                                    />
                                    {t("pdfCustom.pickLayers", { count: sheet.layers.length })}
                                  </Button>
                                  <span
                                    className="min-w-0 flex-1 truncate font-mono text-[10px] text-muted-foreground"
                                    title={sheet.layers.join("\n")}
                                  >
                                    {sheet.layers.join(" · ") || t("pdfCustom.emptyLayers")}
                                  </span>
                                </div>
                              )}

                              <div className="flex shrink-0 items-center gap-1">
                                <Button
                                  type="button"
                                  size="icon-sm"
                                  variant="ghost"
                                  disabled={idx === 0}
                                  onClick={() => moveSheet(idx, -1)}
                                  title={t("pdfCustom.moveUp")}
                                >
                                  <IconPlaceholder
                                    lucide="ArrowUp"
                                    hugeicons="ArrowUp01Icon"
                                    remixicon="RiArrowUpSLine"
                                    className="size-3.5"
                                  />
                                </Button>
                                <Button
                                  type="button"
                                  size="icon-sm"
                                  variant="ghost"
                                  disabled={idx === opts.sheets.length - 1}
                                  onClick={() => moveSheet(idx, 1)}
                                  title={t("pdfCustom.moveDown")}
                                >
                                  <IconPlaceholder
                                    lucide="ArrowDown"
                                    hugeicons="ArrowDown01Icon"
                                    remixicon="RiArrowDownSLine"
                                    className="size-3.5"
                                  />
                                </Button>
                                <Button
                                  type="button"
                                  size="icon-sm"
                                  variant="ghost"
                                  onClick={() => removeSheet(sheet.id)}
                                  title={t("common.delete")}
                                >
                                  <IconPlaceholder
                                    lucide="Trash2"
                                    hugeicons="Delete02Icon"
                                    remixicon="RiDeleteBinLine"
                                    className="size-3.5 text-destructive"
                                  />
                                </Button>
                              </div>
                            </div>
                          </div>
                        ))
                      )}
                    </div>
                  </>
                )}
              </div>
            </div>
          </ScrollArea>

          <DialogFooter className="shrink-0">
            <Button type="button" size="sm" onClick={() => onOpenChange(false)}>
              {t("common.done")}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      <AllegroLayerPickerDialog
        open={Boolean(editingSheet)}
        title={t("pdfCustom.layerPickerTitle", { name: editingSheet?.name ?? "" })}
        description={t("pdfCustom.layerPickerDesc")}
        context={context}
        selectedLayers={editingSheet?.layers ?? []}
        onOpenChange={(v) => {
          if (!v) setEditingSheetId(null);
        }}
        onConfirm={(layers) => {
          if (editingSheet) {
            updateSheet(editingSheet.id, { layers });
          }
        }}
      />
    </>
  );
}

// =============================================================================
// DXF Customization Dialog (Mode + Units + R14/R12 + Custom Common/Top/Bottom Layers)
// =============================================================================

interface DxfCustomizeDialogProps {
  open: boolean;
  config: QuickExportUiConfig;
  context: QuickExportContext | null;
  onOpenChange: (open: boolean) => void;
  onPatchConfig: (patch: Partial<QuickExportUiConfig>) => void;
}

type DxfBucket = "commonLayers" | "topLayers" | "bottomLayers";

export function DxfCustomizeDialog({
  open,
  config,
  context,
  onOpenChange,
  onPatchConfig
}: DxfCustomizeDialogProps) {
  const { t } = useTranslation("quick-export");
  const [editingBucket, setEditingBucket] = useState<DxfBucket | null>(null);

  const opts = config.dxfOptions;

  const patchDxf = (patch: Partial<QuickExportDxfOptions>) => {
    onPatchConfig({
      activePreset: "custom",
      dxfOptions: {
        ...opts,
        ...patch
      }
    });
  };

  const applyDxfPreset = (presetKey: keyof typeof DXF_LAYER_PRESETS) => {
    const p = DXF_LAYER_PRESETS[presetKey];
    patchDxf({
      useCustomLayers: true,
      includeDrillHoles: p.includeDrillHoles,
      commonLayers: [...p.common],
      topLayers: [...p.top],
      bottomLayers: [...p.bottom]
    });
  };

  const bucketDefaults: Record<DxfBucket, string[]> = {
    commonLayers: DEFAULT_DXF_COMMON_LAYERS,
    topLayers: DEFAULT_DXF_TOP_LAYERS,
    bottomLayers: DEFAULT_DXF_BOTTOM_LAYERS
  };

  return (
    <>
      <Dialog open={open} onOpenChange={onOpenChange}>
        <DialogContent className="flex max-h-[86vh] flex-col overflow-hidden sm:max-w-2xl">
          <DialogHeader className="shrink-0">
            <DialogTitle className="flex items-center gap-2 pr-8 text-sm">
              <IconPlaceholder
                lucide="DraftingCompass"
                hugeicons="RulerIcon"
                remixicon="RiCompasses2Line"
                className="size-4 shrink-0 text-primary"
              />
              <span>{t("dxfCustom.dialogTitle")}</span>
            </DialogTitle>
            <DialogDescription className="text-xs">
              {t("dxfCustom.dialogDesc")}
            </DialogDescription>
          </DialogHeader>

          <ScrollArea
            className="min-h-0 min-w-0 w-full flex-1"
            viewportClassName="max-h-[60vh] [&>div]:!block"
          >
            <div className="space-y-3 p-0.5 pr-2">
              {/* Format & Mode Options */}
              <div
                className={cn(
                  "space-y-2.5 border border-border/70 bg-muted/15 p-3",
                  SHADCN_ITEM_RADIUS
                )}
              >
                <div className="grid grid-cols-1 gap-2 sm:grid-cols-3">
                  <div className="min-w-0 space-y-1">
                    <Label className="text-[11px] text-muted-foreground">
                      {t("dxfCustom.mode")}
                    </Label>
                    <Select
                      value={opts.mode}
                      onValueChange={(v) => patchDxf({ mode: v as QuickExportDxfMode })}
                    >
                      <SelectTrigger className={FULL_WIDTH_SELECT}>
                        <SelectValue />
                      </SelectTrigger>
                      <SelectContent>
                        <SelectGroup>
                          <SelectItem value="both">{t("dxfCustom.modes.both")}</SelectItem>
                          <SelectItem value="top">{t("dxfCustom.modes.top")}</SelectItem>
                          <SelectItem value="bottom">{t("dxfCustom.modes.bottom")}</SelectItem>
                          <SelectItem value="merged">{t("dxfCustom.modes.merged")}</SelectItem>
                        </SelectGroup>
                      </SelectContent>
                    </Select>
                  </div>
                  <div className="min-w-0 space-y-1">
                    <Label className="text-[11px] text-muted-foreground">
                      {t("dxfCustom.units")}
                    </Label>
                    <Select
                      value={opts.units}
                      onValueChange={(v) => patchDxf({ units: v as QuickExportDxfUnits })}
                    >
                      <SelectTrigger className={FULL_WIDTH_SELECT}>
                        <SelectValue />
                      </SelectTrigger>
                      <SelectContent>
                        <SelectGroup>
                          <SelectItem value="MM">MM (毫米)</SelectItem>
                          <SelectItem value="MILS">MILS (密耳)</SelectItem>
                          <SelectItem value="INCHES">INCHES (英寸)</SelectItem>
                          <SelectItem value="CM">CM (厘米)</SelectItem>
                          <SelectItem value="MICRONS">MICRONS (微米)</SelectItem>
                        </SelectGroup>
                      </SelectContent>
                    </Select>
                  </div>
                  <div className="min-w-0 space-y-1">
                    <Label className="text-[11px] text-muted-foreground">
                      {t("dxfCustom.revision")}
                    </Label>
                    <Select
                      value={opts.revision}
                      onValueChange={(v) => patchDxf({ revision: v as QuickExportDxfRevision })}
                    >
                      <SelectTrigger className={FULL_WIDTH_SELECT}>
                        <SelectValue />
                      </SelectTrigger>
                      <SelectContent>
                        <SelectGroup>
                          <SelectItem value="14">DXF R14 ({t("dxfCustom.recommended")})</SelectItem>
                          <SelectItem value="12">DXF R12 ({t("dxfCustom.legacy")})</SelectItem>
                        </SelectGroup>
                      </SelectContent>
                    </Select>
                  </div>
                </div>

                <Separator className="bg-border/60" />

                <div className="space-y-0.5">
                  <SwitchRow
                    id="qe-dxf-holes"
                    label={t("dxfCustom.includeDrillHoles")}
                    checked={opts.includeDrillHoles}
                    onChange={(v) => patchDxf({ includeDrillHoles: v })}
                  />
                  <SwitchRow
                    id="qe-dxf-fill-shapes"
                    label={t("dxfCustom.fillShapes")}
                    checked={opts.fillShapes}
                    onChange={(v) => patchDxf({ fillShapes: v })}
                  />
                  <SwitchRow
                    id="qe-dxf-fill-pads"
                    label={t("dxfCustom.fillPads")}
                    checked={opts.fillPads}
                    onChange={(v) => patchDxf({ fillPads: v })}
                  />
                </div>
              </div>

              {/* Custom Layer Selection */}
              <div
                className={cn(
                  "space-y-2.5 border border-border/70 bg-muted/15 p-3",
                  SHADCN_ITEM_RADIUS
                )}
              >
                <SwitchRow
                  id="qe-dxf-use-custom"
                  label={t("dxfCustom.useCustomLayers")}
                  checked={opts.useCustomLayers}
                  onChange={(v) => patchDxf({ useCustomLayers: v })}
                />

                {opts.useCustomLayers ? (
                  <>
                    {/* Quick DXF Layer Presets */}
                    <div className="space-y-1">
                      <span className="text-[11px] text-muted-foreground">
                        {t("dxfCustom.quickPresetsTitle")}
                      </span>
                      <div className="flex flex-wrap gap-1.5">
                        {(["standard", "mechanical", "assembly", "copper"] as const).map((k) => (
                          <Button
                            key={k}
                            type="button"
                            size="xs"
                            variant="outline"
                            onClick={() => applyDxfPreset(k)}
                          >
                            {t(`dxfCustom.presets.${k}`)}
                          </Button>
                        ))}
                      </div>
                    </div>

                    {/* 3 Layer Buckets: Common, Top, Bottom */}
                    <div className="space-y-2">
                      {(
                        [
                          {
                            bucket: "commonLayers" as const,
                            visible: true
                          },
                          {
                            bucket: "topLayers" as const,
                            visible: opts.mode !== "bottom"
                          },
                          {
                            bucket: "bottomLayers" as const,
                            visible: opts.mode !== "top"
                          }
                        ] as const
                      )
                        .filter((b) => b.visible)
                        .map(({ bucket }) => {
                          const list = opts[bucket];
                          return (
                            <div
                              key={bucket}
                              className={cn(
                                "space-y-1.5 border border-border/65 bg-card p-2.5",
                                SHADCN_ITEM_RADIUS
                              )}
                            >
                              <div className="flex items-center justify-between gap-2">
                                <div className="min-w-0">
                                  <div className="text-xs font-medium text-foreground">
                                    {t(`dxfCustom.buckets.${bucket}`)}
                                  </div>
                                  <div className="text-[10px] text-muted-foreground">
                                    {t(`dxfCustom.buckets.${bucket}Desc`)}
                                  </div>
                                </div>
                                <Button
                                  type="button"
                                  size="sm"
                                  variant="secondary"
                                  onClick={() => setEditingBucket(bucket)}
                                >
                                  <IconPlaceholder
                                    lucide="Layers"
                                    hugeicons="Layers01Icon"
                                    remixicon="RiStackLine"
                                    className="size-3.5"
                                  />
                                  {t("dxfCustom.pickLayers", { count: list.length })}
                                </Button>
                              </div>
                              <div className="flex flex-wrap gap-1">
                                {list.length === 0 ? (
                                  <span className="text-[10px] text-muted-foreground">
                                    {t("dxfCustom.emptyBucket")}
                                  </span>
                                ) : (
                                  list.map((ly) => (
                                    <Badge
                                      key={ly}
                                      variant="outline"
                                      className="px-1.5 py-0 font-mono text-[10px]"
                                    >
                                      {ly}
                                    </Badge>
                                  ))
                                )}
                              </div>
                            </div>
                          );
                        })}
                    </div>
                  </>
                ) : (
                  <div className="space-y-0.5 border-t border-border/50 pt-2">
                    <SwitchRow
                      id="qe-dxf-legacy-cutout"
                      label={t("engineering.dxfIncludeCutout")}
                      checked={config.dxfIncludeCutout}
                      onChange={(v) => onPatchConfig({ dxfIncludeCutout: v })}
                    />
                    <SwitchRow
                      id="qe-dxf-legacy-pb"
                      label={t("engineering.dxfIncludePlaceBound")}
                      checked={config.dxfIncludePlaceBound}
                      onChange={(v) => onPatchConfig({ dxfIncludePlaceBound: v })}
                    />
                  </div>
                )}
              </div>
            </div>
          </ScrollArea>

          <DialogFooter className="shrink-0">
            <Button type="button" size="sm" onClick={() => onOpenChange(false)}>
              {t("common.done")}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      <AllegroLayerPickerDialog
        open={Boolean(editingBucket)}
        title={editingBucket ? t(`dxfCustom.buckets.${editingBucket}`) : ""}
        description={t("dxfCustom.layerPickerDesc")}
        context={context}
        selectedLayers={editingBucket ? opts[editingBucket] : []}
        defaultLayers={editingBucket ? bucketDefaults[editingBucket] : undefined}
        onOpenChange={(v) => {
          if (!v) setEditingBucket(null);
        }}
        onConfirm={(layers) => {
          if (editingBucket) {
            patchDxf({ [editingBucket]: layers });
          }
        }}
      />
    </>
  );
}
