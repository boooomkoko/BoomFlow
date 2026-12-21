import { useMemo, useState } from "react";
import { useTranslation } from "react-i18next";

import { Alert, AlertDescription } from "@/components/ui/alert";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from "@/components/ui/collapsible";
import { Empty, EmptyDescription, EmptyHeader } from "@/components/ui/empty";
import { Field, FieldDescription, FieldGroup, FieldLabel } from "@/components/ui/field";
import { IconPlaceholder } from "@/components/ui/icons/icon-placeholder";
import { Input } from "@/components/ui/input";
import { Item, ItemActions, ItemContent, ItemDescription, ItemGroup, ItemTitle } from "@/components/ui/item";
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
import type {
  RouteCopyAlignTransform,
  RouteCopyBoardSummary,
  RouteCopyCommitOptions,
  RouteCopyLayerMappingRule,
  RouteCopyNetMappingRule,
  RouteCopyViaMappingRule,
  RouteCopyWidthBucketRule
} from "@/features/boomflow/generated";
import { cn } from "@/lib/utils";

const SKIP_SENTINEL = "__SKIP__";
const DUMMY_SENTINEL = "__DUMMY__";

function fmtWidth(mm: number, unit: "mm" | "mil"): string {
  if (unit === "mil") {
    return `${(mm / 0.0254).toFixed(2)} mil`;
  }
  return `${mm.toFixed(3)} mm`;
}

function parseNum(v: string, fallback: number): number {
  const n = Number(v);
  return Number.isFinite(n) ? n : fallback;
}

// =============================================================================
// Tab 1: Extract & Align + Commit Options
// =============================================================================

export interface ExtractAlignPanelProps {
  sourceBoard: RouteCopyBoardSummary | null;
  targetBoard: RouteCopyBoardSummary | null;
  extractMode: "selection" | "nets" | "component";
  onExtractModeChange: (mode: "selection" | "nets" | "component") => void;
  filterCsv: string;
  onFilterCsvChange: (val: string) => void;
  includeGndVias: boolean;
  onIncludeGndViasChange: (val: boolean) => void;
  gndRadiusMm: number;
  onGndRadiusMmChange: (val: number) => void;
  skipFillets: boolean;
  onSkipFilletsChange: (val: boolean) => void;
  extracting: boolean;
  hasExtracted: boolean;
  transform: RouteCopyAlignTransform;
  onTransformChange: (patch: Partial<RouteCopyAlignTransform>, recomputeLayers?: boolean) => void;
  onResetAlign: () => void;
  options: RouteCopyCommitOptions;
  onOptionsChange: (patch: Partial<RouteCopyCommitOptions>) => void;
}

export function ExtractAlignPanel({
  sourceBoard,
  targetBoard,
  extractMode,
  onExtractModeChange,
  filterCsv,
  onFilterCsvChange,
  includeGndVias,
  onIncludeGndViasChange,
  gndRadiusMm,
  onGndRadiusMmChange,
  skipFillets,
  onSkipFilletsChange,
  extracting,
  hasExtracted,
  transform,
  onTransformChange,
  onResetAlign,
  options,
  onOptionsChange
}: ExtractAlignPanelProps) {
  const { t } = useTranslation("route-copy");
  const [nudgeStepMm, setNudgeStepMm] = useState(0.5);
  const [commitOptsOpen, setCommitOptsOpen] = useState(false);

  const srcCompObj = useMemo(
    () => sourceBoard?.components.find((c) => c.refdes === transform.sourceRefdes) ?? null,
    [sourceBoard, transform.sourceRefdes]
  );
  const dstCompObj = useMemo(
    () => targetBoard?.components.find((c) => c.refdes === transform.targetRefdes) ?? null,
    [targetBoard, transform.targetRefdes]
  );

  return (
    <ScrollArea className="min-h-0 flex-1" viewportClassName="[&>div]:!block">
      <div className="flex flex-col gap-3 p-1">
        {/* Extraction Scope & Filters */}
        <FieldGroup className="gap-2">
          <span className="text-xs font-medium text-foreground">{t("extract.sectionTitle")}</span>

          <ToggleGroup
            type="single"
            size="sm"
            variant="outline"
            value={extractMode}
            onValueChange={(v) => {
              if (v === "selection" || v === "nets" || v === "component") {
                onExtractModeChange(v);
              }
            }}
            className="w-full"
          >
            <ToggleGroupItem value="selection" className="flex-1">
              {t("extract.modeSelection")}
            </ToggleGroupItem>
            <ToggleGroupItem value="nets" className="flex-1">
              {t("extract.modeNets")}
            </ToggleGroupItem>
            <ToggleGroupItem value="component" className="flex-1">
              {t("extract.modeComponent")}
            </ToggleGroupItem>
          </ToggleGroup>

          {extractMode === "selection" && (
            <Alert>
              <AlertDescription className="text-xs">
                {extracting ? t("extract.pickingHint") : t("extract.pickHint")}
              </AlertDescription>
            </Alert>
          )}

          {extractMode === "nets" && (
            <Input
              value={filterCsv}
              onChange={(e) => onFilterCsvChange(e.target.value)}
              placeholder={t("extract.netFilterPlaceholder")}
            />
          )}

          {extractMode === "component" && (
            <Select
              value={filterCsv || undefined}
              onValueChange={(v) => onFilterCsvChange(v)}
            >
              <SelectTrigger className="w-full">
                <SelectValue placeholder={t("extract.compFilterPlaceholder")} />
              </SelectTrigger>
              <SelectContent>
                {(sourceBoard?.components ?? []).slice(0, 120).map((c) => (
                  <SelectItem key={c.refdes} value={c.refdes}>
                    {c.refdes} · {c.package} ({c.pinCount}p)
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          )}

          <div className="flex flex-col gap-2">
            <div className="flex items-center justify-between gap-2">
              <label className="flex items-center gap-2 text-xs">
                <Checkbox
                  checked={includeGndVias}
                  onCheckedChange={(v) => onIncludeGndViasChange(Boolean(v))}
                />
                <span>{t("extract.includeGndVias")}</span>
              </label>
              {includeGndVias && (
                <div className="flex items-center gap-1.5">
                  <span className="shrink-0 text-xs text-muted-foreground">
                    {t("extract.gndRadius")}
                  </span>
                  <Input
                    type="number"
                    step={0.1}
                    min={0.1}
                    max={10}
                    className="w-18 font-mono"
                    value={gndRadiusMm}
                    onChange={(e) =>
                      onGndRadiusMmChange(Math.max(0.1, parseNum(e.target.value, 0.8)))
                    }
                  />
                  <span className="text-xs text-muted-foreground">mm</span>
                </div>
              )}
            </div>
            <label className="flex items-center gap-2 text-xs">
              <Checkbox
                checked={skipFillets}
                onCheckedChange={(v) => onSkipFilletsChange(Boolean(v))}
              />
              <span>{t("extract.skipFillets")}</span>
            </label>
          </div>
        </FieldGroup>

        <Separator />

        {/* Alignment & Transform */}
        <FieldGroup className="gap-2">
          <div className="flex items-center justify-between gap-2">
            <span className="text-xs font-medium text-foreground">{t("align.sectionTitle")}</span>
            <Button
              size="sm"
              variant="ghost"
              disabled={!hasExtracted}
              onClick={onResetAlign}
            >
              {t("actions.resetAlign")}
            </Button>
          </div>

          <ToggleGroup
            type="single"
            size="sm"
            variant="outline"
            value={transform.mode}
            onValueChange={(v) => {
              if (v === "free" || v === "component" || v === "dual_pin" || v === "absolute") {
                onTransformChange({ mode: v, offsetXMm: 0, offsetYMm: 0 });
              }
            }}
            className="w-full"
          >
            <ToggleGroupItem value="free" className="flex-1">
              {t("align.modeFree")}
            </ToggleGroupItem>
            <ToggleGroupItem value="component" className="flex-1">
              {t("align.modeComponent")}
            </ToggleGroupItem>
            <ToggleGroupItem value="dual_pin" className="flex-1">
              {t("align.modeDualPin")}
            </ToggleGroupItem>
            <ToggleGroupItem value="absolute" className="flex-1">
              {t("align.modeAbsolute")}
            </ToggleGroupItem>
          </ToggleGroup>

          {transform.mode === "free" && (
            <FieldDescription className="text-xs">{t("align.freeHint")}</FieldDescription>
          )}

          {(transform.mode === "component" || transform.mode === "dual_pin") && (
            <div className="grid grid-cols-2 gap-2">
              <Field>
                <FieldLabel className="text-xs">{t("align.sourceComp")}</FieldLabel>
                <Select
                  value={transform.sourceRefdes || undefined}
                  onValueChange={(v) => onTransformChange({ sourceRefdes: v, offsetXMm: 0, offsetYMm: 0 })}
                >
                  <SelectTrigger className="w-full">
                    <SelectValue placeholder={t("align.selectComp")} />
                  </SelectTrigger>
                  <SelectContent>
                    {(sourceBoard?.components ?? []).slice(0, 120).map((c) => (
                      <SelectItem key={c.refdes} value={c.refdes}>
                        {c.refdes} ({c.pinCount}p)
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
              </Field>
              <Field>
                <FieldLabel className="text-xs">{t("align.targetComp")}</FieldLabel>
                <Select
                  value={transform.targetRefdes || undefined}
                  onValueChange={(v) => onTransformChange({ targetRefdes: v, offsetXMm: 0, offsetYMm: 0 })}
                >
                  <SelectTrigger className="w-full">
                    <SelectValue placeholder={t("align.selectComp")} />
                  </SelectTrigger>
                  <SelectContent>
                    {(targetBoard?.components ?? []).slice(0, 120).map((c) => (
                      <SelectItem key={c.refdes} value={c.refdes}>
                        {c.refdes} ({c.pinCount}p)
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
              </Field>
            </div>
          )}

          {transform.mode === "dual_pin" && (
            <div className="grid grid-cols-2 gap-2">
              <Field>
                <FieldLabel className="text-xs">{t("align.pin1")} (Src / Dst)</FieldLabel>
                <div className="grid grid-cols-2 gap-1.5">
                  <Input
                    value={transform.sourcePin1}
                    onChange={(e) => onTransformChange({ sourcePin1: e.target.value })}
                    placeholder={srcCompObj?.samplePins[0] ?? "A1"}
                  />
                  <Input
                    value={transform.targetPin1}
                    onChange={(e) => onTransformChange({ targetPin1: e.target.value })}
                    placeholder={dstCompObj?.samplePins[0] ?? "A1"}
                  />
                </div>
              </Field>
              <Field>
                <FieldLabel className="text-xs">{t("align.pin2")} (Src / Dst)</FieldLabel>
                <div className="grid grid-cols-2 gap-1.5">
                  <Input
                    value={transform.sourcePin2}
                    onChange={(e) => onTransformChange({ sourcePin2: e.target.value })}
                    placeholder={srcCompObj?.samplePins[srcCompObj.samplePins.length - 1] ?? "B2"}
                  />
                  <Input
                    value={transform.targetPin2}
                    onChange={(e) => onTransformChange({ targetPin2: e.target.value })}
                    placeholder={dstCompObj?.samplePins[dstCompObj.samplePins.length - 1] ?? "B2"}
                  />
                </div>
              </Field>
            </div>
          )}

          {/* Offset X / Y & Rotation */}
          <div className="grid grid-cols-3 gap-2">
            <Field>
              <FieldLabel className="text-xs">{t("align.offsetX")}</FieldLabel>
              <Input
                type="number"
                step={0.1}
                disabled={!hasExtracted}
                value={Number(transform.offsetXMm.toFixed(3))}
                onChange={(e) =>
                  onTransformChange({ offsetXMm: parseNum(e.target.value, transform.offsetXMm) })
                }
              />
            </Field>
            <Field>
              <FieldLabel className="text-xs">{t("align.offsetY")}</FieldLabel>
              <Input
                type="number"
                step={0.1}
                disabled={!hasExtracted}
                value={Number(transform.offsetYMm.toFixed(3))}
                onChange={(e) =>
                  onTransformChange({ offsetYMm: parseNum(e.target.value, transform.offsetYMm) })
                }
              />
            </Field>
            <Field>
              <FieldLabel className="text-xs">{t("align.rotation")}</FieldLabel>
              <Input
                type="number"
                step={90}
                disabled={!hasExtracted}
                value={transform.rotationDeg}
                onChange={(e) =>
                  onTransformChange({ rotationDeg: parseNum(e.target.value, transform.rotationDeg) })
                }
              />
            </Field>
          </div>

          {/* Quick Rotation & Mirror Grid (clean 2x3 sm tier) */}
          <div className="grid grid-cols-3 gap-1.5">
            <Button
              size="sm"
              variant="outline"
              disabled={!hasExtracted}
              onClick={() =>
                onTransformChange({ rotationDeg: (transform.rotationDeg + 270) % 360 })
              }
            >
              -90°
            </Button>
            <Button
              size="sm"
              variant="outline"
              disabled={!hasExtracted}
              onClick={() =>
                onTransformChange({ rotationDeg: (transform.rotationDeg + 90) % 360 })
              }
            >
              +90°
            </Button>
            <Button
              size="sm"
              variant="outline"
              disabled={!hasExtracted}
              onClick={() =>
                onTransformChange({ rotationDeg: (transform.rotationDeg + 180) % 360 })
              }
            >
              180°
            </Button>
            <Button
              size="sm"
              variant={transform.mirrorX ? "secondary" : "outline"}
              disabled={!hasExtracted}
              onClick={() => onTransformChange({ mirrorX: !transform.mirrorX })}
            >
              {t("align.mirrorX")}
            </Button>
            <Button
              size="sm"
              variant={transform.mirrorY ? "secondary" : "outline"}
              disabled={!hasExtracted}
              onClick={() => onTransformChange({ mirrorY: !transform.mirrorY })}
            >
              {t("align.mirrorY")}
            </Button>
            <Button
              size="sm"
              variant={transform.flipBoardSide ? "secondary" : "outline"}
              disabled={!hasExtracted}
              onClick={() =>
                onTransformChange({ flipBoardSide: !transform.flipBoardSide }, true)
              }
            >
              {t("align.flipSide")}
            </Button>
          </div>

          {/* Fine Nudge Controls */}
          <div className="flex items-center justify-between gap-2">
            <div className="flex items-center gap-1.5">
              <span className="shrink-0 text-xs text-muted-foreground">
                {t("align.nudgeStep")}
              </span>
              <Input
                type="number"
                step={0.05}
                min={0.01}
                className="w-18 font-mono"
                value={nudgeStepMm}
                onChange={(e) => setNudgeStepMm(Math.max(0.01, parseNum(e.target.value, 0.5)))}
              />
            </div>
            <div className="flex items-center gap-1">
              <Button
                variant="outline"
                size="icon"
                disabled={!hasExtracted}
                onClick={() =>
                  onTransformChange({ offsetXMm: transform.offsetXMm - nudgeStepMm })
                }
              >
                ←
              </Button>
              <Button
                variant="outline"
                size="icon"
                disabled={!hasExtracted}
                onClick={() =>
                  onTransformChange({ offsetYMm: transform.offsetYMm + nudgeStepMm })
                }
              >
                ↑
              </Button>
              <Button
                variant="outline"
                size="icon"
                disabled={!hasExtracted}
                onClick={() =>
                  onTransformChange({ offsetYMm: transform.offsetYMm - nudgeStepMm })
                }
              >
                ↓
              </Button>
              <Button
                variant="outline"
                size="icon"
                disabled={!hasExtracted}
                onClick={() =>
                  onTransformChange({ offsetXMm: transform.offsetXMm + nudgeStepMm })
                }
              >
                →
              </Button>
            </div>
          </div>
        </FieldGroup>

        <Separator />

        {/* 3. Collapsible Commit & Safety Options */}
        <Collapsible open={commitOptsOpen} onOpenChange={setCommitOptsOpen}>
          <CollapsibleTrigger asChild>
            <Button size="sm" variant="ghost" className="w-full justify-between px-1">
              <span className="text-xs font-medium">{t("commitOptions.sectionTitle")}</span>
              <IconPlaceholder
                lucide={commitOptsOpen ? "ChevronUp" : "ChevronDown"}
                hugeicons={commitOptsOpen ? "ArrowUp01Icon" : "ArrowDown01Icon"}
                remixicon={commitOptsOpen ? "RiArrowUpSLine" : "RiArrowDownSLine"}
                className="size-3.5"
              />
            </Button>
          </CollapsibleTrigger>
          <CollapsibleContent className="pt-2">
            <FieldGroup className="gap-2.5">
              <label className="flex items-center gap-2 text-xs">
                <Checkbox
                  checked={options.snapEnabled}
                  onCheckedChange={(v) => onOptionsChange({ snapEnabled: Boolean(v) })}
                />
                <span>{t("commitOptions.snapEnabled")}</span>
              </label>
              {options.snapEnabled && (
                <div className="flex items-center gap-2 pl-6">
                  <span className="shrink-0 text-xs text-muted-foreground">
                    {t("commitOptions.snapTol")}
                  </span>
                  <Input
                    type="number"
                    step={0.01}
                    min={0.01}
                    max={0.5}
                    value={options.snapToleranceMm}
                    onChange={(e) =>
                      onOptionsChange({
                        snapToleranceMm: Math.max(0.01, parseNum(e.target.value, 0.06))
                      })
                    }
                  />
                </div>
              )}
              <label className="flex items-center gap-2 text-xs">
                <Checkbox
                  checked={options.protectDiffCoupling}
                  onCheckedChange={(v) => onOptionsChange({ protectDiffCoupling: Boolean(v) })}
                />
                <span>{t("commitOptions.protectDiff")}</span>
              </label>

              <Field>
                <FieldLabel className="text-xs">{t("commitOptions.overwriteMode")}</FieldLabel>
                <Select
                  value={options.overwriteMode}
                  onValueChange={(v) => onOptionsChange({ overwriteMode: v })}
                >
                  <SelectTrigger className="w-full">
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    <SelectItem value="append">{t("commitOptions.overwriteAppend")}</SelectItem>
                    <SelectItem value="clear_region">
                      {t("commitOptions.overwriteRegion")}
                    </SelectItem>
                    <SelectItem value="clear_net">{t("commitOptions.overwriteNet")}</SelectItem>
                  </SelectContent>
                </Select>
              </Field>

              <label className="flex items-center gap-2 text-xs">
                <Checkbox
                  checked={options.keepFixed}
                  onCheckedChange={(v) => onOptionsChange({ keepFixed: Boolean(v) })}
                />
                <span>{t("commitOptions.keepFixed")}</span>
              </label>
              <label className="flex items-center gap-2 text-xs">
                <Checkbox
                  checked={options.selectCreated}
                  onCheckedChange={(v) => onOptionsChange({ selectCreated: Boolean(v) })}
                />
                <span>{t("commitOptions.selectCreated")}</span>
              </label>
            </FieldGroup>
          </CollapsibleContent>
        </Collapsible>
      </div>
    </ScrollArea>
  );
}

// =============================================================================
// Tab 2: Heterogeneous Stackup & Impedance Width Overrides
// =============================================================================

export interface LayersWidthsPanelProps {
  targetBoard: RouteCopyBoardSummary | null;
  layerMappings: RouteCopyLayerMappingRule[];
  widthOverrides: RouteCopyWidthBucketRule[];
  unit: "mm" | "mil";
  onLayerChange: (sourceLayer: string, targetLayer: string | null) => void;
  onAutoRemapLayers: () => void;
  onWidthChange: (sourceLayer: string, sourceWidthMm: number, targetWidthMm: number | null) => void;
}

export function LayersWidthsPanel({
  targetBoard,
  layerMappings,
  widthOverrides,
  unit,
  onLayerChange,
  onAutoRemapLayers,
  onWidthChange
}: LayersWidthsPanelProps) {
  const { t } = useTranslation("route-copy");
  const dstLayers = targetBoard?.stackup ?? [];

  if (layerMappings.length === 0) {
    return (
      <div className="flex flex-1 items-center justify-center p-4">
        <Empty>
          <EmptyHeader>
            <EmptyDescription>{t("canvas.emptyTitle")}</EmptyDescription>
          </EmptyHeader>
        </Empty>
      </div>
    );
  }

  return (
    <ScrollArea className="min-h-0 flex-1" viewportClassName="[&>div]:!block">
      <div className="flex flex-col gap-3 p-1">
        <div className="flex items-center justify-between gap-2">
          <span className="text-xs font-medium">{t("layers.sectionTitle")}</span>
          <Button size="sm" variant="outline" onClick={onAutoRemapLayers}>
            {t("layers.autoFlipReset")}
          </Button>
        </div>

        <ItemGroup className="gap-1.5">
          {layerMappings.map((rule) => (
            <Item key={rule.sourceLayer} variant="outline" size="sm">
              <ItemContent>
                <ItemTitle className="font-mono text-xs">
                  {rule.sourceLayer}
                  <Badge variant="secondary" className="font-mono">
                    {t("layers.segsCount", { count: rule.sourceSegCount })}
                  </Badge>
                </ItemTitle>
                {rule.isPlaneWarning && (
                  <ItemDescription className="text-xs text-destructive">
                    {t("layers.planeWarn")}
                  </ItemDescription>
                )}
              </ItemContent>
              <ItemActions>
                <Select
                  value={rule.targetLayer ?? SKIP_SENTINEL}
                  onValueChange={(v) =>
                    onLayerChange(rule.sourceLayer, v === SKIP_SENTINEL ? null : v)
                  }
                >
                  <SelectTrigger size="sm" className="w-36">
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    <SelectItem value={SKIP_SENTINEL}>{t("layers.skipLayer")}</SelectItem>
                    {dstLayers.map((l) => (
                      <SelectItem key={l.name} value={l.name}>
                        L{l.index + 1} · {l.name}
                        {l.isPlane ? " (Plane)" : ""}
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
              </ItemActions>
            </Item>
          ))}
        </ItemGroup>

        <Separator />

        <div className="flex flex-col gap-1">
          <span className="text-xs font-medium">{t("layers.widthTitle")}</span>
          <span className="text-xs text-muted-foreground">{t("layers.widthHint")}</span>
        </div>

        <ItemGroup className="gap-1.5">
          {widthOverrides.map((b) => {
            const key = `${b.sourceLayer}_${b.sourceWidthMm.toFixed(4)}`;
            const displayVal =
              b.targetWidthMm == null
                ? ""
                : unit === "mil"
                  ? (b.targetWidthMm / 0.0254).toFixed(2)
                  : b.targetWidthMm.toFixed(3);
            return (
              <Item key={key} variant="muted" size="sm">
                <ItemContent>
                  <ItemTitle className="font-mono text-xs">
                    <span>{b.sourceLayer}</span>
                    <span>·</span>
                    <span>{fmtWidth(b.sourceWidthMm, unit)}</span>
                    <Badge variant="outline">{t("layers.segsCount", { count: b.segCount })}</Badge>
                    {b.hasDiffPair && <Badge variant="secondary">{t("layers.diffTag")}</Badge>}
                  </ItemTitle>
                  {b.diffPairWarning && (
                    <ItemDescription className="text-xs text-amber-600 dark:text-amber-400">
                      {b.diffPairWarning}
                    </ItemDescription>
                  )}
                </ItemContent>
                <ItemActions className="flex items-center gap-1.5">
                  <Input
                    type="number"
                    step={unit === "mil" ? 0.1 : 0.005}
                    min={0.01}
                    className="w-24 font-mono"
                    placeholder={t("layers.keepOriginal")}
                    value={displayVal}
                    onChange={(e) => {
                      const raw = e.target.value.trim();
                      if (!raw) {
                        onWidthChange(b.sourceLayer, b.sourceWidthMm, null);
                        return;
                      }
                      const num = Number(raw);
                      if (Number.isFinite(num) && num > 0) {
                        const mm = unit === "mil" ? num * 0.0254 : num;
                        onWidthChange(b.sourceLayer, b.sourceWidthMm, mm);
                      }
                    }}
                  />
                  <span className="w-6 text-xs text-muted-foreground">{unit}</span>
                </ItemActions>
              </Item>
            );
          })}
        </ItemGroup>
      </div>
    </ScrollArea>
  );
}

// =============================================================================
// Tab 3: Via Padstack Mapping
// =============================================================================

export interface ViasPanelProps {
  targetBoard: RouteCopyBoardSummary | null;
  viaMappings: RouteCopyViaMappingRule[];
  unit: "mm" | "mil";
  onViaChange: (sourcePadstack: string, targetPadstack: string | null) => void;
}

export function ViasPanel({ targetBoard, viaMappings, unit, onViaChange }: ViasPanelProps) {
  const { t } = useTranslation("route-copy");
  const dstPads = targetBoard?.padstacks ?? [];

  if (viaMappings.length === 0) {
    return (
      <div className="flex flex-1 items-center justify-center p-4">
        <Empty>
          <EmptyHeader>
            <EmptyDescription>{t("vias.empty")}</EmptyDescription>
          </EmptyHeader>
        </Empty>
      </div>
    );
  }

  return (
    <ScrollArea className="min-h-0 flex-1" viewportClassName="[&>div]:!block">
      <div className="flex flex-col gap-2 p-1">
        <span className="text-xs font-medium">{t("vias.sectionTitle")}</span>
        <ItemGroup className="gap-1.5">
          {viaMappings.map((v) => {
            const badgeVariant: "default" | "secondary" | "destructive" | "outline" =
              v.status === "exact"
                ? "secondary"
                : v.status === "matched"
                  ? "outline"
                  : v.status === "skip"
                    ? "outline"
                    : "destructive";
            const statusLabel =
              v.status === "exact"
                ? t("vias.statusExact")
                : v.status === "matched"
                  ? t("vias.statusMatched")
                  : v.status === "bbvia_warning"
                    ? t("vias.statusBbvia")
                    : v.status === "skip"
                      ? t("vias.statusSkip")
                      : t("vias.statusMissing");
            return (
              <Item key={v.sourcePadstack} variant="outline" size="sm">
                <ItemContent>
                  <ItemTitle className="font-mono text-xs">
                    <span>{v.sourcePadstack}</span>
                    <Badge variant={badgeVariant}>{statusLabel}</Badge>
                    <Badge variant="outline">×{v.usedCount}</Badge>
                  </ItemTitle>
                  <ItemDescription className="font-mono text-xs">
                    {v.sourceIsThrough ? t("vias.through") : `${t("vias.bbvia")} (${v.sourceSpan})`}{" "}
                    · D {fmtWidth(v.sourceDrillMm, unit)} / P {fmtWidth(v.sourcePadMm, unit)}
                  </ItemDescription>
                  {v.warning && (
                    <ItemDescription className="text-xs text-destructive">
                      {v.warning}
                    </ItemDescription>
                  )}
                </ItemContent>
                <ItemActions>
                  <Select
                    value={v.targetPadstack ?? SKIP_SENTINEL}
                    onValueChange={(val) =>
                      onViaChange(v.sourcePadstack, val === SKIP_SENTINEL ? null : val)
                    }
                  >
                    <SelectTrigger size="sm" className="w-40">
                      <SelectValue />
                    </SelectTrigger>
                    <SelectContent>
                      <SelectItem value={SKIP_SENTINEL}>{t("vias.skipVia")}</SelectItem>
                      {dstPads.map((dp) => (
                        <SelectItem key={dp.name} value={dp.name}>
                          {dp.name} (D {dp.drillMm.toFixed(2)})
                        </SelectItem>
                      ))}
                    </SelectContent>
                  </Select>
                </ItemActions>
              </Item>
            );
          })}
        </ItemGroup>
      </div>
    </ScrollArea>
  );
}

// =============================================================================
// Tab 4: Heterogeneous Net Remapping (5-Level Inference + Regex + Diff Pairs)
// =============================================================================

export interface NetsPanelProps {
  targetBoard: RouteCopyBoardSummary | null;
  netMappings: RouteCopyNetMappingRule[];
  selectedNet: string | null;
  onSelectNet: (net: string | null) => void;
  onNetChange: (sourceNet: string, action: "map" | "dummy" | "skip", targetNet: string | null) => void;
  onReInferNets: () => void;
  onApplyRegex: (find: string, replace: string) => void;
}

export function NetsPanel({
  targetBoard,
  netMappings,
  selectedNet,
  onSelectNet,
  onNetChange,
  onReInferNets,
  onApplyRegex
}: NetsPanelProps) {
  const { t } = useTranslation("route-copy");
  const [search, setSearch] = useState("");
  const [filter, setFilter] = useState<"all" | "mapped" | "attention" | "diff">("all");
  const [regexOpen, setRegexOpen] = useState(false);
  const [regexFind, setRegexFind] = useState("");
  const [regexReplace, setRegexReplace] = useState("");

  const dstNets = targetBoard?.nets ?? [];

  const filtered = useMemo(() => {
    const q = search.trim().toLowerCase();
    return netMappings.filter((n) => {
      if (filter === "mapped" && n.action !== "map") return false;
      if (filter === "attention" && n.action === "map" && n.confidence >= 0.9) return false;
      if (filter === "diff" && !n.diffPairName && !n.diffPartner) return false;
      if (!q) return true;
      return (
        n.sourceNet.toLowerCase().includes(q) ||
        (n.targetNet ?? "").toLowerCase().includes(q) ||
        (n.diffPairName ?? "").toLowerCase().includes(q)
      );
    });
  }, [filter, netMappings, search]);

  const matchSourceLabel = (src: string) => {
    switch (src) {
      case "anchor_pin":
        return t("nets.srcAnchor");
      case "landing_pad":
        return t("nets.srcLanding");
      case "diff_partner":
        return t("nets.srcDiff");
      case "bus_fuzzy":
        return t("nets.srcFuzzy");
      case "exact":
        return t("nets.srcExact");
      case "regex":
        return t("nets.srcRegex");
      case "manual":
        return t("nets.srcManual");
      default:
        return t("nets.srcUnmatched");
    }
  };

  return (
    <div className="flex min-h-0 flex-1 flex-col gap-2">
      {/* Search + Re-infer Row (default tier because it contains Input) */}
      <div className="flex items-center gap-1.5 px-1 pt-1">
        <Input
          value={search}
          onChange={(e) => setSearch(e.target.value)}
          placeholder={t("nets.searchPlaceholder")}
          className="flex-1"
        />
        <Button variant="outline" onClick={onReInferNets}>
          {t("actions.reInferNets")}
        </Button>
      </div>

      {/* Filter Strip (sm tier, no inputs) */}
      <div className="flex flex-wrap items-center justify-between gap-1.5 px-1">
        <ToggleGroup
          type="single"
          size="sm"
          variant="outline"
          value={filter}
          onValueChange={(v) => {
            if (v === "all" || v === "mapped" || v === "attention" || v === "diff") setFilter(v);
          }}
        >
          <ToggleGroupItem value="all">{t("nets.filterAll")}</ToggleGroupItem>
          <ToggleGroupItem value="mapped">{t("nets.filterMapped")}</ToggleGroupItem>
          <ToggleGroupItem value="attention">{t("nets.filterAttention")}</ToggleGroupItem>
          <ToggleGroupItem value="diff">{t("nets.filterDiff")}</ToggleGroupItem>
        </ToggleGroup>

        <Button
          size="sm"
          variant={regexOpen ? "secondary" : "ghost"}
          onClick={() => setRegexOpen((v) => !v)}
        >
          Regex
        </Button>
      </div>

      {regexOpen && (
        <div className="flex items-center gap-1.5 px-1">
          <Input
            value={regexFind}
            onChange={(e) => setRegexFind(e.target.value)}
            placeholder={t("nets.regexFind")}
            className="flex-1 font-mono"
          />
          <Input
            value={regexReplace}
            onChange={(e) => setRegexReplace(e.target.value)}
            placeholder={t("nets.regexReplace")}
            className="flex-1 font-mono"
          />
          <Button
            variant="secondary"
            disabled={!regexFind.trim()}
            onClick={() => onApplyRegex(regexFind, regexReplace)}
          >
            {t("actions.applyRegex")}
          </Button>
        </div>
      )}

      {/* Net Mapping List */}
      <ScrollArea className="min-h-0 flex-1" viewportClassName="[&>div]:!block">
        <div className="p-1">
          {filtered.length === 0 ? (
            <Empty>
              <EmptyHeader>
                <EmptyDescription>{t("nets.empty")}</EmptyDescription>
              </EmptyHeader>
            </Empty>
          ) : (
            <ItemGroup className="gap-1.5">
              {filtered.map((n) => {
                const isSelected = selectedNet === n.sourceNet;
                const selectVal =
                  n.action === "skip"
                    ? SKIP_SENTINEL
                    : n.action === "dummy" || !n.targetNet
                      ? DUMMY_SENTINEL
                      : n.targetNet;
                const badgeVariant: "default" | "secondary" | "outline" | "destructive" =
                  n.action === "skip"
                    ? "outline"
                    : n.action === "dummy"
                      ? "destructive"
                      : n.confidence >= 0.9
                        ? "secondary"
                        : "outline";
                return (
                  <Item
                    key={n.sourceNet || "__EMPTY__"}
                    variant={isSelected ? "muted" : "outline"}
                    size="sm"
                    className={cn(isSelected && "ring-1 ring-primary")}
                    onClick={() => onSelectNet(isSelected ? null : n.sourceNet)}
                  >
                    <ItemContent>
                      <ItemTitle className="flex flex-wrap items-center gap-1 font-mono text-xs">
                        <span className="truncate">{n.sourceNet || "(Dummy)"}</span>
                        <Badge variant={badgeVariant}>{matchSourceLabel(n.matchSource)}</Badge>
                        {n.diffPairName && <Badge variant="outline">DP</Badge>}
                      </ItemTitle>
                      <ItemDescription className="font-mono text-[11px]">
                        {n.clineCount} clines · {n.viaCount} vias
                        {n.diffPartner ? ` · ↔ ${n.diffPartner}` : ""}
                      </ItemDescription>
                    </ItemContent>
                    <ItemActions onClick={(e) => e.stopPropagation()}>
                      <Select
                        value={selectVal}
                        onValueChange={(val) => {
                          if (val === SKIP_SENTINEL) {
                            onNetChange(n.sourceNet, "skip", null);
                          } else if (val === DUMMY_SENTINEL) {
                            onNetChange(n.sourceNet, "dummy", null);
                          } else {
                            onNetChange(n.sourceNet, "map", val);
                          }
                        }}
                      >
                        <SelectTrigger size="sm" className="w-40 font-mono">
                          <SelectValue placeholder={t("nets.selectTargetNet")} />
                        </SelectTrigger>
                        <SelectContent>
                          <SelectItem value={DUMMY_SENTINEL}>{t("nets.actionDummy")}</SelectItem>
                          <SelectItem value={SKIP_SENTINEL}>{t("nets.actionSkip")}</SelectItem>
                          {dstNets.slice(0, 400).map((dn) => (
                            <SelectItem key={dn} value={dn}>
                              {dn}
                            </SelectItem>
                          ))}
                        </SelectContent>
                      </Select>
                    </ItemActions>
                  </Item>
                );
              })}
            </ItemGroup>
          )}
        </div>
      </ScrollArea>
    </div>
  );
}
