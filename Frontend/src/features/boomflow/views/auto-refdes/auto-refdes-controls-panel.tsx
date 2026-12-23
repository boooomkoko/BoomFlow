import { useMemo, useState } from "react";
import { useTranslation } from "react-i18next";

import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from "@/components/ui/collapsible";
import { IconPlaceholder } from "@/components/ui/icons/icon-placeholder";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { ScrollArea } from "@/components/ui/scroll-area";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue
} from "@/components/ui/select";
import { Separator } from "@/components/ui/separator";
import { ToggleGroup, ToggleGroupItem } from "@/components/ui/toggle-group";
import { SHADCN_ITEM_RADIUS } from "@/features/boomflow/constants";
import type {
  AutoRefDesOptions,
  AutoRefDesTextBlockInfo
} from "@/features/boomflow/generated";
import {
  ASSY_FONT_TIER_OPTIONS,
  AUTO_FONT_TIER_OPTIONS,
  CLEARANCE_MIL_PRESETS,
  FONT_SIZE_PRESETS,
  isAssyOnlyFontTier,
  milToUnit,
  SEARCH_DIST_MIL_PRESETS,
  unitToMil,
  type AutoRefDesPresetId,
  type FontDisplayUnit
} from "@/features/boomflow/views/auto-refdes/auto-refdes-presets";
import { cn } from "@/lib/utils";

interface AutoRefDesControlsPanelProps {
  options: AutoRefDesOptions;
  activePreset: AutoRefDesPresetId | "custom";
  textBlocks: AutoRefDesTextBlockInfo[];
  picking: boolean;
  disabled: boolean;
  onChangeOptions: (patch: Partial<AutoRefDesOptions>) => void;
  onApplyPreset: (preset: AutoRefDesPresetId) => void;
  onPickInAllegro: () => void;
  onResetDefaults: () => void;
  onOpenTextBlockManager: () => void;
}

const PRESET_CARDS: Array<{
  id: AutoRefDesPresetId;
  titleKey: string;
  descKey: string;
}> = [
  { id: "smart_silk", titleKey: "presets.smartSilk", descKey: "presets.smartSilkDesc" },
  { id: "dense_som", titleKey: "presets.denseSom", descKey: "presets.denseSomDesc" },
  { id: "assy_center", titleKey: "presets.assyCenter", descKey: "presets.assyCenterDesc" },
  { id: "angle_fix", titleKey: "presets.angleFix", descKey: "presets.angleFixDesc" }
];

export function AutoRefDesControlsPanel({
  options,
  activePreset,
  textBlocks,
  picking,
  disabled,
  onChangeOptions,
  onApplyPreset,
  onPickInAllegro,
  onResetDefaults,
  onOpenTextBlockManager
}: AutoRefDesControlsPanelProps) {
  const { t } = useTranslation("auto-refdes");
  const [advancedOpen, setAdvancedOpen] = useState(true);
  const [fontUnit, setFontUnit] = useState<FontDisplayUnit>("mil");

  const isAssy = options.targetLayer.startsWith("assy_");
  const tierOptions = isAssy ? ASSY_FONT_TIER_OPTIONS : AUTO_FONT_TIER_OPTIONS;

  const fontMode =
    options.fontMode === "auto" ||
    options.fontMode === "block" ||
    options.fontMode === "custom"
      ? options.fontMode
      : "keep";

  const matchedCustomBlock = useMemo(() => {
    if (fontMode !== "custom") return null;
    return (
      textBlocks.find(
        (tb) =>
          Math.abs(tb.widthMil - options.customWidthMil) <= 0.15 &&
          Math.abs(tb.heightMil - options.customHeightMil) <= 0.15 &&
          Math.abs(tb.charSpaceMil - options.customCharSpaceMil) <= 0.15 &&
          Math.abs(tb.photoWidthMil - options.customPhotoWidthMil) <= 0.15
      ) ?? null
    );
  }, [
    fontMode,
    textBlocks,
    options.customWidthMil,
    options.customHeightMil,
    options.customCharSpaceMil,
    options.customPhotoWidthMil
  ]);

  const parseNum = (raw: string, fallback: number, min: number, max: number) => {
    const n = Number(raw);
    if (!Number.isFinite(n)) return fallback;
    return Math.max(min, Math.min(max, n));
  };

  const parseFontDim = (raw: string, fallbackMil: number, minMil: number, maxMil: number) => {
    const n = Number(raw);
    if (!Number.isFinite(n)) return fallbackMil;
    const mil = unitToMil(n, fontUnit);
    return Math.max(minMil, Math.min(maxMil, mil));
  };

  const handleFontModeChange = (nextMode: string) => {
    if (
      nextMode !== "auto" &&
      nextMode !== "keep" &&
      nextMode !== "block" &&
      nextMode !== "custom"
    ) {
      return;
    }
    if (nextMode === "auto") {
      onChangeOptions({
        fontMode: "auto",
        modifySelectedBlock: false
      });
    } else if (nextMode === "block") {
      const targetId =
        options.textBlockId ??
        textBlocks.find((tb) => Math.abs(tb.heightMil - 25) <= 6)?.id ??
        textBlocks[0]?.id ??
        null;
      const tb = textBlocks.find((x) => x.id === targetId);
      onChangeOptions({
        fontMode: "block",
        textBlockId: targetId,
        ...(tb && options.modifySelectedBlock
          ? {
              customWidthMil: tb.widthMil,
              customHeightMil: tb.heightMil,
              customPhotoWidthMil: tb.photoWidthMil,
              customCharSpaceMil: tb.charSpaceMil,
              customLineSpaceMil:
                tb.lineSpaceMil > 0 ? tb.lineSpaceMil : Math.round(tb.heightMil * 1.25)
            }
          : {})
      });
    } else if (nextMode === "custom") {
      onChangeOptions({
        fontMode: "custom",
        modifySelectedBlock: false
      });
    } else {
      onChangeOptions({
        fontMode: "keep",
        modifySelectedBlock: false
      });
    }
  };

  const handleSelectExistingBlock = (tbIdStr: string) => {
    const tbId = Number(tbIdStr);
    const tb = textBlocks.find((x) => x.id === tbId);
    onChangeOptions({
      fontMode: "block",
      textBlockId: tbId,
      ...(tb && options.modifySelectedBlock
        ? {
            customWidthMil: tb.widthMil,
            customHeightMil: tb.heightMil,
            customPhotoWidthMil: tb.photoWidthMil,
            customCharSpaceMil: tb.charSpaceMil,
            customLineSpaceMil:
              tb.lineSpaceMil > 0 ? tb.lineSpaceMil : Math.round(tb.heightMil * 1.25)
          }
        : {})
    });
  };

  const handleToggleModifySelectedBlock = (checked: boolean) => {
    const tb = textBlocks.find((x) => x.id === options.textBlockId);
    if (checked && tb) {
      onChangeOptions({
        modifySelectedBlock: true,
        customWidthMil: tb.widthMil,
        customHeightMil: tb.heightMil,
        customPhotoWidthMil: tb.photoWidthMil,
        customCharSpaceMil: tb.charSpaceMil,
        customLineSpaceMil:
          tb.lineSpaceMil > 0 ? tb.lineSpaceMil : Math.round(tb.heightMil * 1.25)
      });
    } else {
      onChangeOptions({ modifySelectedBlock: checked });
    }
  };

  const showDimEditor =
    fontMode === "custom" || (fontMode === "block" && options.modifySelectedBlock);
  const dimStep = fontUnit === "mm" ? 0.05 : 0.5;

  return (
    <ScrollArea className="min-h-0 flex-1" viewportClassName="[&>div]:!block">
      <div className="space-y-3.5 p-1">
        {/* 1. Quick Mode Presets */}
        <div className="space-y-1.5">
          <div className="flex items-center justify-between gap-2">
            <Label className="text-xs font-medium text-muted-foreground">{t("presets.label")}</Label>
            <Button type="button" variant="ghost" size="xs" onClick={onResetDefaults}>
              {t("actions.resetDefaults")}
            </Button>
          </div>
          <div className="grid grid-cols-2 gap-1.5">
            {PRESET_CARDS.map((p) => {
              const active = activePreset === p.id;
              return (
                <button
                  key={p.id}
                  type="button"
                  onClick={() => onApplyPreset(p.id)}
                  className={cn(
                    "flex flex-col items-start gap-0.5 border px-2.5 py-2 text-left transition-colors",
                    SHADCN_ITEM_RADIUS,
                    active
                      ? "border-primary bg-primary/10 text-foreground"
                      : "border-border bg-muted/20 hover:bg-muted/45"
                  )}
                >
                  <span className="text-xs font-medium">{t(p.titleKey)}</span>
                  <span className="line-clamp-2 text-[11px] leading-tight text-muted-foreground">
                    {t(p.descKey)}
                  </span>
                </button>
              );
            })}
          </div>
        </div>

        <Separator />

        {/* 2. Target Layer */}
        <div className="space-y-1.5">
          <Label className="text-xs font-medium">{t("controls.targetLayer")}</Label>
          <Select
            value={options.targetLayer}
            onValueChange={(v) => {
              const nextIsAssy = v.startsWith("assy_");
              if (nextIsAssy) {
                const patch: Partial<AutoRefDesOptions> = {
                  targetLayer: v,
                  omitUnplacedSilk: false
                };
                if (!isAssy && !isAssyOnlyFontTier(options.autoFontMinTier)) {
                  patch.autoFontMinTier = "assy_nano";
                }
                if (!isAssy && !isAssyOnlyFontTier(options.autoFontMaxTier)) {
                  patch.autoFontMaxTier = "assy_4xl";
                }
                onChangeOptions(patch);
              } else {
                const patch: Partial<AutoRefDesOptions> = { targetLayer: v };
                if (isAssyOnlyFontTier(options.autoFontMinTier)) {
                  patch.autoFontMinTier = "micro";
                }
                if (isAssyOnlyFontTier(options.autoFontMaxTier)) {
                  patch.autoFontMaxTier = "xl";
                }
                onChangeOptions(patch);
              }
            }}
          >
            <SelectTrigger className="w-full">
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              <SelectItem value="silk_top">{t("controls.layers.silk_top")}</SelectItem>
              <SelectItem value="silk_bottom">{t("controls.layers.silk_bottom")}</SelectItem>
              <SelectItem value="silk_both">{t("controls.layers.silk_both")}</SelectItem>
              <SelectItem value="assy_top">{t("controls.layers.assy_top")}</SelectItem>
              <SelectItem value="assy_bottom">{t("controls.layers.assy_bottom")}</SelectItem>
              <SelectItem value="assy_both">{t("controls.layers.assy_both")}</SelectItem>
            </SelectContent>
          </Select>
        </div>

        {/* 3. Scope (All vs Pick in Allegro) */}
        <div className="space-y-1.5">
          <div className="flex items-center justify-between gap-2">
            <Label className="text-xs font-medium">{t("controls.scope")}</Label>
            {options.selectedRefdes.length > 0 && (
              <Badge variant="secondary" className="font-mono text-[11px]">
                {t("controls.pickedCount", { count: options.selectedRefdes.length })}
              </Badge>
            )}
          </div>
          <div className="flex flex-wrap items-center gap-1.5">
            <Button
              type="button"
              size="sm"
              variant={options.scopeMode === "all" ? "secondary" : "outline"}
              onClick={() => onChangeOptions({ scopeMode: "all" })}
            >
              {t("controls.scopeAll")}
            </Button>
            <Button
              type="button"
              size="sm"
              variant={options.scopeMode === "selected" ? "secondary" : "outline"}
              disabled={disabled || picking}
              onClick={onPickInAllegro}
            >
              <IconPlaceholder
                lucide={picking ? "Loader2" : "MousePointerClick"}
                hugeicons={picking ? "Loading03Icon" : "Cursor01Icon"}
                remixicon={picking ? "RiLoader4Line" : "RiCursorLine"}
                className={cn("size-3.5", picking && "animate-spin")}
              />
              <span>{picking ? t("actions.picking") : t("actions.pickInAllegro")}</span>
            </Button>
            {options.selectedRefdes.length > 0 && (
              <Button
                type="button"
                size="sm"
                variant="ghost"
                onClick={() => onChangeOptions({ scopeMode: "all", selectedRefdes: [] })}
              >
                {t("actions.clearPick")}
              </Button>
            )}
          </div>
        </div>

        <Separator />

        {/* 4. Font & TextBlock Modification (First-Class Section) */}
        <div className="space-y-2">
          <div className="flex items-center justify-between gap-2">
            <Label className="flex items-center gap-1.5 text-xs font-medium">
              <IconPlaceholder
                lucide="Type"
                hugeicons="TextFontIcon"
                remixicon="RiFontSize2"
                className="size-3.5 text-primary"
              />
              <span>{t("font.sectionTitle")}</span>
            </Label>
            <Button
              type="button"
              size="xs"
              variant="outline"
              disabled={disabled}
              onClick={onOpenTextBlockManager}
            >
              {t("font.manageBlocks")}
            </Button>
          </div>

          <ToggleGroup
            type="single"
            size="sm"
            variant="outline"
            value={fontMode}
            onValueChange={handleFontModeChange}
            className="w-full"
          >
            <ToggleGroupItem value="auto" className="flex-1">
              {t("font.modeAuto")}
            </ToggleGroupItem>
            <ToggleGroupItem value="keep" className="flex-1">
              {t("font.modeKeep")}
            </ToggleGroupItem>
            <ToggleGroupItem value="block" className="flex-1">
              {t("font.modeBlock")}
            </ToggleGroupItem>
            <ToggleGroupItem value="custom" className="flex-1">
              {t("font.modeCustom")}
            </ToggleGroupItem>
          </ToggleGroup>

          {/* Smart Auto Font Tier Range */}
          {fontMode === "auto" && (
            <div className="space-y-2">
              <div className="grid grid-cols-2 gap-2">
                <div className="space-y-1">
                  <Label className="text-[11px] text-muted-foreground">
                    {t("font.autoMinTier")}
                  </Label>
                  <Select
                    value={options.autoFontMinTier}
                    onValueChange={(v) => onChangeOptions({ autoFontMinTier: v })}
                  >
                    <SelectTrigger className="w-full">
                      <SelectValue />
                    </SelectTrigger>
                    <SelectContent>
                      {tierOptions.map((tier) => (
                        <SelectItem key={tier.id} value={tier.id}>
                          {t(tier.labelKey)} ({tier.dims})
                        </SelectItem>
                      ))}
                    </SelectContent>
                  </Select>
                </div>

                <div className="space-y-1">
                  <Label className="text-[11px] text-muted-foreground">
                    {t("font.autoMaxTier")}
                  </Label>
                  <Select
                    value={options.autoFontMaxTier}
                    onValueChange={(v) => onChangeOptions({ autoFontMaxTier: v })}
                  >
                    <SelectTrigger className="w-full">
                      <SelectValue />
                    </SelectTrigger>
                    <SelectContent>
                      {tierOptions.map((tier) => (
                        <SelectItem key={tier.id} value={tier.id}>
                          {t(tier.labelKey)} ({tier.dims})
                        </SelectItem>
                      ))}
                    </SelectContent>
                  </Select>
                </div>
              </div>

              <p className="text-[11px] leading-relaxed text-muted-foreground">
                {isAssy ? t("font.autoSmartAssyHint") : t("font.autoSmartHint")}
              </p>
            </div>
          )}

          {/* Assembly Outline Containment Check & Auto-Shrink */}
          {isAssy && (
            <label className="flex items-start gap-2 pt-0.5 text-xs">
              <Checkbox
                className="mt-0.5"
                checked={options.assyFitInsideBody}
                onCheckedChange={(v) => onChangeOptions({ assyFitInsideBody: Boolean(v) })}
              />
              <span className="leading-snug">{t("font.assyFitInsideBody")}</span>
            </label>
          )}

          {/* Existing TextBlock Picker */}
          {fontMode === "block" && (
            <div className="space-y-2">
              <Select
                value={options.textBlockId !== null ? String(options.textBlockId) : ""}
                onValueChange={handleSelectExistingBlock}
              >
                <SelectTrigger className="w-full">
                  <SelectValue placeholder={t("font.selectBlockPlaceholder")} />
                </SelectTrigger>
                <SelectContent>
                  {textBlocks.map((tb) => (
                    <SelectItem key={tb.id} value={String(tb.id)}>
                      #{tb.id} · {tb.widthMil}×{tb.heightMil} / {tb.photoWidthMil} mil
                      {tb.refdesCount > 0 ? ` (${tb.refdesCount})` : ""}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>

              {options.textBlockId !== null && (
                <label className="flex items-center gap-2 text-xs">
                  <Checkbox
                    checked={options.modifySelectedBlock}
                    onCheckedChange={(v) => handleToggleModifySelectedBlock(Boolean(v))}
                  />
                  <span>{t("font.modifySelectedBlock", { id: options.textBlockId })}</span>
                </label>
              )}
            </div>
          )}

          {/* Custom / Overwrite Dimension Editor */}
          {showDimEditor && (
            <div className="space-y-2">
              <div className="flex flex-wrap items-center justify-between gap-1.5">
                <div className="flex flex-wrap items-center gap-1">
                  {FONT_SIZE_PRESETS.map((p) => {
                    const isMatch =
                      Math.abs(options.customWidthMil - p.widthMil) < 0.1 &&
                      Math.abs(options.customHeightMil - p.heightMil) < 0.1 &&
                      Math.abs(options.customPhotoWidthMil - p.photoWidthMil) < 0.1;
                    return (
                      <Button
                        key={p.id}
                        type="button"
                        size="xs"
                        variant={isMatch ? "secondary" : "outline"}
                        onClick={() =>
                          onChangeOptions({
                            customWidthMil: p.widthMil,
                            customHeightMil: p.heightMil,
                            customPhotoWidthMil: p.photoWidthMil,
                            customCharSpaceMil: p.charSpaceMil,
                            customLineSpaceMil: p.lineSpaceMil
                          })
                        }
                      >
                        {t(p.labelKey)} {p.shortDims}
                      </Button>
                    );
                  })}
                </div>
                <div className="flex items-center gap-1">
                  <Button
                    type="button"
                    size="xs"
                    variant={fontUnit === "mil" ? "secondary" : "ghost"}
                    onClick={() => setFontUnit("mil")}
                  >
                    mil
                  </Button>
                  <Button
                    type="button"
                    size="xs"
                    variant={fontUnit === "mm" ? "secondary" : "ghost"}
                    onClick={() => setFontUnit("mm")}
                  >
                    mm
                  </Button>
                </div>
              </div>

              <div className="grid grid-cols-2 gap-2">
                <div className="space-y-1">
                  <Label className="text-[11px] text-muted-foreground">
                    {t("font.width")} ({fontUnit})
                  </Label>
                  <Input
                    type="number"
                    step={dimStep}
                    value={milToUnit(options.customWidthMil, fontUnit)}
                    onChange={(e) =>
                      onChangeOptions({
                        customWidthMil: parseFontDim(e.target.value, options.customWidthMil, 1, 200)
                      })
                    }
                  />
                </div>
                <div className="space-y-1">
                  <Label className="text-[11px] text-muted-foreground">
                    {t("font.height")} ({fontUnit})
                  </Label>
                  <Input
                    type="number"
                    step={dimStep}
                    value={milToUnit(options.customHeightMil, fontUnit)}
                    onChange={(e) => {
                      const nextH = parseFontDim(e.target.value, options.customHeightMil, 1.5, 300);
                      onChangeOptions({
                        customHeightMil: nextH,
                        customLineSpaceMil: Math.max(2, Math.round(nextH * 1.25 * 10) / 10)
                      });
                    }}
                  />
                </div>
                <div className="space-y-1">
                  <Label className="text-[11px] text-muted-foreground">
                    {t("font.photoWidth")} ({fontUnit})
                  </Label>
                  <Input
                    type="number"
                    step={dimStep}
                    value={milToUnit(options.customPhotoWidthMil, fontUnit)}
                    onChange={(e) =>
                      onChangeOptions({
                        customPhotoWidthMil: parseFontDim(
                          e.target.value,
                          options.customPhotoWidthMil,
                          0,
                          50
                        )
                      })
                    }
                  />
                </div>
                <div className="space-y-1">
                  <Label className="text-[11px] text-muted-foreground">
                    {t("font.charSpace")} ({fontUnit})
                  </Label>
                  <Input
                    type="number"
                    step={dimStep}
                    value={milToUnit(options.customCharSpaceMil, fontUnit)}
                    onChange={(e) =>
                      onChangeOptions({
                        customCharSpaceMil: parseFontDim(
                          e.target.value,
                          options.customCharSpaceMil,
                          0,
                          100
                        )
                      })
                    }
                  />
                </div>
              </div>

              {fontMode === "custom" && (
                <p className="text-[11px] leading-relaxed text-muted-foreground">
                  {matchedCustomBlock
                    ? t("font.autoMatchedHint", { id: matchedCustomBlock.id })
                    : t("font.autoCreateHint")}
                </p>
              )}
            </div>
          )}
        </div>

        <Separator />

        {/* 5. Preferred Position */}
        <div className="space-y-1.5">
          <Label className="text-xs font-medium">{t("controls.preferredPosition")}</Label>
          <Select
            value={options.preferredPosition}
            disabled={options.angleOnlyMode}
            onValueChange={(v) => onChangeOptions({ preferredPosition: v })}
          >
            <SelectTrigger className="w-full">
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              <SelectItem value="auto">{t("controls.positions.auto")}</SelectItem>
              <SelectItem value="top">{t("controls.positions.top")}</SelectItem>
              <SelectItem value="bottom">{t("controls.positions.bottom")}</SelectItem>
              <SelectItem value="left">{t("controls.positions.left")}</SelectItem>
              <SelectItem value="right">{t("controls.positions.right")}</SelectItem>
              <SelectItem value="center">{t("controls.positions.center")}</SelectItem>
            </SelectContent>
          </Select>
        </div>

        {/* 6. Clearance & Search Radius */}
        {!options.angleOnlyMode && options.preferredPosition !== "center" && (
          <div className="space-y-2.5">
            <div className="grid grid-cols-2 gap-2.5">
              <div className="space-y-1">
                <Label className="text-xs font-medium">{t("controls.minClearance")}</Label>
                <Input
                  type="number"
                  step="0.5"
                  min="1"
                  max="50"
                  value={options.minClearanceMil}
                  onChange={(e) =>
                    onChangeOptions({
                      minClearanceMil: parseNum(e.target.value, 5.0, 1.0, 50.0)
                    })
                  }
                />
                <div className="flex flex-wrap gap-1">
                  {CLEARANCE_MIL_PRESETS.map((val) => (
                    <Button
                      key={val}
                      type="button"
                      size="xs"
                      variant={
                        Math.abs(options.minClearanceMil - val) < 0.05 ? "secondary" : "outline"
                      }
                      onClick={() =>
                        onChangeOptions({ minClearanceMil: val, textToTextClearanceMil: val })
                      }
                    >
                      {val}
                    </Button>
                  ))}
                </div>
              </div>

              <div className="space-y-1">
                <Label className="text-xs font-medium">{t("controls.maxSearchDist")}</Label>
                <Input
                  type="number"
                  step="10"
                  min="20"
                  max="400"
                  value={options.maxSearchDistMil}
                  onChange={(e) =>
                    onChangeOptions({
                      maxSearchDistMil: parseNum(e.target.value, 120.0, 20.0, 400.0)
                    })
                  }
                />
                <div className="flex flex-wrap gap-1">
                  {SEARCH_DIST_MIL_PRESETS.map((val) => (
                    <Button
                      key={val}
                      type="button"
                      size="xs"
                      variant={
                        Math.abs(options.maxSearchDistMil - val) < 0.5 ? "secondary" : "outline"
                      }
                      onClick={() => onChangeOptions({ maxSearchDistMil: val })}
                    >
                      {val}
                    </Button>
                  ))}
                </div>
              </div>
            </div>

            {/* Unplaceable Dense-Area Policy (Silkscreen only) */}
            {options.targetLayer.startsWith("silk_") && (
              <div className="space-y-1.5">
                <Label className="text-xs font-medium">{t("controls.unplacedPolicy")}</Label>
                <ToggleGroup
                  type="single"
                  size="sm"
                  variant="outline"
                  value={
                    options.omitUnplacedSilk
                      ? "omit"
                      : options.fallbackToCenter
                        ? "center"
                        : "keep"
                  }
                  onValueChange={(v) => {
                    if (v === "omit") {
                      onChangeOptions({ omitUnplacedSilk: true, fallbackToCenter: false });
                    } else if (v === "center") {
                      onChangeOptions({ omitUnplacedSilk: false, fallbackToCenter: true });
                    } else if (v === "keep") {
                      onChangeOptions({ omitUnplacedSilk: false, fallbackToCenter: false });
                    }
                  }}
                  className="w-full"
                >
                  <ToggleGroupItem value="omit" className="flex-1">
                    {t("controls.unplacedOmit")}
                  </ToggleGroupItem>
                  <ToggleGroupItem value="keep" className="flex-1">
                    {t("controls.unplacedKeep")}
                  </ToggleGroupItem>
                  <ToggleGroupItem value="center" className="flex-1">
                    {t("controls.unplacedCenter")}
                  </ToggleGroupItem>
                </ToggleGroup>
                <p className="text-[11px] leading-relaxed text-muted-foreground">
                  {options.omitUnplacedSilk
                    ? t("controls.unplacedOmitHint")
                    : options.fallbackToCenter
                      ? t("controls.unplacedCenterHint")
                      : t("controls.unplacedKeepHint")}
                </p>
              </div>
            )}
          </div>
        )}

        <Separator />

        {/* 7. Advanced Avoidance & Readability Rules */}
        <Collapsible open={advancedOpen} onOpenChange={setAdvancedOpen}>
          <CollapsibleTrigger asChild>
            <Button
              type="button"
              variant="ghost"
              size="sm"
              className="w-full justify-between px-1"
            >
              <span className="flex items-center gap-1.5 text-xs font-medium">
                <IconPlaceholder
                  lucide="SlidersHorizontal"
                  hugeicons="SlidersHorizontalIcon"
                  remixicon="RiEqualizerLine"
                  className="size-3.5"
                />
                {t("controls.advancedTitle")}
              </span>
              <IconPlaceholder
                lucide={advancedOpen ? "ChevronUp" : "ChevronDown"}
                hugeicons={advancedOpen ? "ArrowUp01Icon" : "ArrowDown01Icon"}
                remixicon={advancedOpen ? "RiArrowUpSLine" : "RiArrowDownSLine"}
                className="size-3.5"
              />
            </Button>
          </CollapsibleTrigger>
          <CollapsibleContent className="space-y-2 pt-2">
            <label className="flex items-center gap-2 text-xs">
              <Checkbox
                checked={options.rotateByAspect}
                onCheckedChange={(v) => onChangeOptions({ rotateByAspect: Boolean(v) })}
              />
              <span>{t("controls.rotateByAspect")}</span>
            </label>

            <label className="flex items-center gap-2 text-xs">
              <Checkbox
                checked={options.allowTextOnTentedVia}
                disabled={options.allowTextOnAllVias}
                onCheckedChange={(v) => onChangeOptions({ allowTextOnTentedVia: Boolean(v) })}
              />
              <span>{t("controls.allowTentedVia")}</span>
            </label>

            <label className="flex items-center gap-2 text-xs">
              <Checkbox
                checked={options.allowTextOnAllVias}
                onCheckedChange={(v) => onChangeOptions({ allowTextOnAllVias: Boolean(v) })}
              />
              <span>{t("controls.allowAllVias")}</span>
            </label>

            <label className="flex items-center gap-2 text-xs">
              <Checkbox
                checked={options.avoidComponentBody}
                onCheckedChange={(v) => onChangeOptions({ avoidComponentBody: Boolean(v) })}
              />
              <span>{t("controls.avoidBody")}</span>
            </label>

            <label className="flex items-center gap-2 text-xs">
              <Checkbox
                checked={options.allowInsideLargeBody}
                onCheckedChange={(v) => onChangeOptions({ allowInsideLargeBody: Boolean(v) })}
              />
              <span>{t("controls.allowInsideLargeBody")}</span>
            </label>

            <label className="flex items-center gap-2 text-xs">
              <Checkbox
                checked={options.avoidPackageSilk}
                onCheckedChange={(v) => onChangeOptions({ avoidPackageSilk: Boolean(v) })}
              />
              <span>{t("controls.avoidPackageSilk")}</span>
            </label>

            <label className="flex items-center gap-2 text-xs">
              <Checkbox
                checked={options.preventCrossing}
                onCheckedChange={(v) => onChangeOptions({ preventCrossing: Boolean(v) })}
              />
              <span>{t("controls.preventCrossing")}</span>
            </label>

            <label className="flex items-center gap-2 text-xs">
              <Checkbox
                checked={options.enforceNearestParent}
                onCheckedChange={(v) => onChangeOptions({ enforceNearestParent: Boolean(v) })}
              />
              <span>{t("controls.enforceNearestParent")}</span>
            </label>

            <label className="flex items-center gap-2 text-xs">
              <Checkbox
                checked={options.alignNeighborRows}
                onCheckedChange={(v) => onChangeOptions({ alignNeighborRows: Boolean(v) })}
              />
              <span>{t("controls.alignNeighborRows")}</span>
            </label>

            <label className="flex items-center gap-2 text-xs">
              <Checkbox
                checked={options.skipFixed}
                onCheckedChange={(v) => onChangeOptions({ skipFixed: Boolean(v) })}
              />
              <span>{t("controls.skipFixed")}</span>
            </label>

            <label className="flex items-center gap-2 text-xs">
              <Checkbox
                checked={options.restoreMissing}
                onCheckedChange={(v) => onChangeOptions({ restoreMissing: Boolean(v) })}
              />
              <span>{t("controls.restoreMissing")}</span>
            </label>

            <div className="space-y-1 pt-1">
              <Label className="text-xs font-medium">{t("controls.bottomVertAngle")}</Label>
              <Select
                value={String(options.bottomVerticalAngle)}
                onValueChange={(v) => onChangeOptions({ bottomVerticalAngle: Number(v) })}
              >
                <SelectTrigger className="w-full">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value="270">{t("controls.angle270")}</SelectItem>
                  <SelectItem value="90">{t("controls.angle90")}</SelectItem>
                </SelectContent>
              </Select>
            </div>

            <div className="space-y-1 pt-1">
              <Label className="text-xs font-medium">{t("controls.ignorePattern")}</Label>
              <Input
                value={options.ignoreRefdesPattern}
                onChange={(e) => onChangeOptions({ ignoreRefdesPattern: e.target.value })}
                placeholder={t("controls.ignorePatternPlaceholder")}
              />
            </div>
          </CollapsibleContent>
        </Collapsible>
      </div>
    </ScrollArea>
  );
}
