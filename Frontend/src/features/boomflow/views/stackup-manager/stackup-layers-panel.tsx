import { memo, useCallback, useMemo } from "react";
import { useTranslation } from "react-i18next";

import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import { IconPlaceholder } from "@/components/ui/icons/icon-placeholder";
import { Input } from "@/components/ui/input";
import { ScrollArea } from "@/components/ui/scroll-area";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue
} from "@/components/ui/select";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import { SHADCN_ITEM_RADIUS } from "@/features/boomflow/constants";
import type {
  StackupBoardContext,
  StackupLayer,
  StackupLayerRole,
  StackupSolveMatrixResult
} from "@/features/boomflow/generated";
import {
  formatDim,
  MIL_PER_MM,
  parseDimToMm,
  type StackupDisplayUnit
} from "@/features/boomflow/stores/stackup-store";
import { cn } from "@/lib/utils";

interface StackupLayersPanelProps {
  layers: StackupLayer[];
  unit: StackupDisplayUnit;
  selectedLayerId: string | null;
  matrixResult: StackupSolveMatrixResult | null;
  boardContext: StackupBoardContext | null;
  onSelectLayer: (id: string | null) => void;
  onUpdateLayer: (id: string, patch: Partial<StackupLayer>) => void;
  onSetLayers: (layers: StackupLayer[]) => void;
}

const COPPER_OZ_PRESETS = [
  { label: "0.5oz", oz: 0.5, mm: 0.0175 },
  { label: "1oz", oz: 1.0, mm: 0.035 },
  { label: "2oz", oz: 2.0, mm: 0.07 }
];

const DIELECTRIC_PRESETS = [
  { label: "1080", mat: "1080", mm: 0.076, dk: 3.91 },
  { label: "3313", mat: "3313", mm: 0.0994, dk: 4.05 },
  { label: "2116", mat: "2116", mm: 0.1188, dk: 4.16 },
  { label: "7628", mat: "7628", mm: 0.2104, dk: 4.4 }
];

function getBarStyle(role: StackupLayerRole): {
  barClass: string;
  barStyle?: React.CSSProperties;
  tagText: string;
} {
  switch (role) {
    case "solder_mask":
      return {
        barClass:
          "border-emerald-600/60 bg-emerald-500/20 text-emerald-950 dark:text-emerald-100",
        tagText: "SM"
      };
    case "signal":
      return {
        barClass:
          "border-amber-700/85 bg-amber-600/85 text-white dark:border-amber-500/85 dark:bg-amber-600/85",
        tagText: "SIG"
      };
    case "plane":
      return {
        barClass:
          "border-sky-700/85 bg-sky-600/80 text-white dark:border-sky-400/85 dark:bg-sky-600/80",
        tagText: "PLN"
      };
    case "prepreg":
      return {
        barClass:
          "border-lime-600/50 bg-lime-500/15 text-foreground dark:border-lime-500/45 dark:bg-lime-500/15",
        barStyle: {
          backgroundImage:
            "repeating-linear-gradient(-45deg, rgba(101, 163, 13, 0.18) 0px, rgba(101, 163, 13, 0.18) 4px, transparent 4px, transparent 10px)"
        },
        tagText: "PP"
      };
    case "core":
      return {
        barClass:
          "border-slate-500/50 bg-slate-500/20 text-foreground dark:border-slate-400/40 dark:bg-slate-400/15",
        tagText: "CORE"
      };
    default:
      return {
        barClass: "border-border bg-muted/60 text-foreground",
        tagText: "DIEL"
      };
  }
}

export const StackupLayersPanel = memo(function StackupLayersPanel({
  layers,
  unit,
  selectedLayerId,
  matrixResult,
  boardContext,
  onSelectLayer,
  onUpdateLayer,
  onSetLayers
}: StackupLayersPanelProps) {
  const { t } = useTranslation("stackup-manager");

  // Map live Allegro etch object counts by uppercase layer name
  const liveEtchMap = useMemo(() => {
    const map = new Map<string, number>();
    if (boardContext) {
      for (const bl of boardContext.layers) {
        if (bl.name && bl.etchObjectCount > 0) {
          map.set(bl.name.toUpperCase(), bl.etchObjectCount);
        }
      }
    }
    return map;
  }, [boardContext]);

  const { rows, firstCondId, lastCondId, condCount, totalMm, copperMm, dielMm } = useMemo(() => {
    let cuIdx = 0;
    let total = 0;
    let cuSum = 0;
    let dielSum = 0;
    let firstId: string | null = null;
    let lastId: string | null = null;

    const out = layers.map((layer) => {
      const isCond = layer.role === "signal" || layer.role === "plane";
      const isMask = layer.role === "solder_mask";
      if (isCond) {
        cuIdx += 1;
        if (!firstId) firstId = layer.id;
        lastId = layer.id;
        cuSum += layer.thicknessMm;
        total += layer.thicknessMm;
      } else if (!isMask) {
        dielSum += layer.thicknessMm;
        total += layer.thicknessMm;
      }

      let heightPx = 28;
      if (isMask) {
        heightPx = 24;
      } else if (isCond) {
        heightPx = Math.round(Math.max(28, Math.min(38, 25 + layer.thicknessMm * 180)));
      } else {
        heightPx = Math.round(
          Math.max(28, Math.min(58, 24 + Math.sqrt(Math.max(layer.thicknessMm, 0.01)) * 34))
        );
      }

      return {
        layer,
        heightPx,
        copperIndex: isCond ? cuIdx : null
      };
    });

    return {
      rows: out,
      firstCondId: firstId,
      lastCondId: lastId,
      condCount: cuIdx,
      totalMm: total,
      copperMm: cuSum,
      dielMm: dielSum
    };
  }, [layers]);

  const hasSolderMask = useMemo(
    () => layers.some((l) => l.role === "solder_mask"),
    [layers]
  );

  const handleAddInnerLayer = useCallback(
    (role: "signal" | "plane") => {
      const next = [...layers];
      const lastCondIdx = next.reduce(
        (acc, l, idx) => (l.role === "signal" || l.role === "plane" ? idx : acc),
        -1
      );
      if (lastCondIdx <= 0) return;

      const uid = `${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`;
      const existingCondCount = next.filter(
        (l) => l.role === "signal" || l.role === "plane"
      ).length;
      const newName =
        role === "plane" ? `GND_${existingCondCount}` : `SIG_${existingCondCount}`;

      const newCond: StackupLayer = {
        id: `ly_${uid}_c`,
        name: newName,
        role,
        material: "COPPER",
        thicknessMm: 0.0175,
        dk: 4.2,
        df: 0.02,
        copperOz: 0.5,
        isNegative: false,
        conductivity: 595900,
        etchFactor: role === "signal" ? 80 : 90,
        notes: "0.5 oz"
      };
      const newDiel: StackupLayer = {
        id: `ly_${uid}_d`,
        name: `PP_${existingCondCount}`,
        role: "prepreg",
        material: "3313",
        thicknessMm: 0.0994,
        dk: 4.05,
        df: 0.02,
        copperOz: null,
        isNegative: false,
        conductivity: 0,
        etchFactor: 90,
        notes: "3313"
      };

      next.splice(lastCondIdx, 0, newCond, newDiel);
      onSetLayers(next);
      onSelectLayer(newCond.id);
    },
    [layers, onSelectLayer, onSetLayers]
  );

  const handleToggleSolderMask = useCallback(() => {
    if (hasSolderMask) {
      onSetLayers(layers.filter((l) => l.role !== "solder_mask"));
      return;
    }
    const smTop: StackupLayer = {
      id: `sm_top_${Date.now()}`,
      name: "SOLDERMASK_TOP",
      role: "solder_mask",
      material: "SOLDERMASK",
      thicknessMm: 0.02,
      dk: 3.8,
      df: 0.025,
      copperOz: null,
      isNegative: false,
      conductivity: 0,
      etchFactor: 90,
      notes: "Green Solder Mask"
    };
    const smBot: StackupLayer = {
      id: `sm_bot_${Date.now()}`,
      name: "SOLDERMASK_BOTTOM",
      role: "solder_mask",
      material: "SOLDERMASK",
      thicknessMm: 0.02,
      dk: 3.8,
      df: 0.025,
      copperOz: null,
      isNegative: false,
      conductivity: 0,
      etchFactor: 90,
      notes: "Green Solder Mask"
    };
    onSetLayers([smTop, ...layers, smBot]);
  }, [hasSolderMask, layers, onSetLayers]);

  const handleDeleteLayer = useCallback(
    (idx: number) => {
      const target = layers[idx];
      if (!target) return;
      if (target.id === firstCondId || target.id === lastCondId) {
        return;
      }
      const next = layers.filter((_, i) => i !== idx);
      const cleaned: StackupLayer[] = [];
      for (const item of next) {
        const prev = cleaned[cleaned.length - 1];
        const prevDiel =
          prev &&
          (prev.role === "prepreg" || prev.role === "core" || prev.role === "dielectric");
        const curDiel =
          item.role === "prepreg" || item.role === "core" || item.role === "dielectric";
        if (prevDiel && curDiel && (target.role === "signal" || target.role === "plane")) {
          continue;
        }
        cleaned.push(item);
      }
      if (selectedLayerId === target.id) {
        onSelectLayer(null);
      }
      onSetLayers(cleaned);
    },
    [firstCondId, lastCondId, layers, onSelectLayer, onSetLayers, selectedLayerId]
  );

  const handleMoveLayer = useCallback(
    (idx: number, dir: -1 | 1) => {
      const targetIdx = idx + dir;
      if (targetIdx < 0 || targetIdx >= layers.length) return;
      const cur = layers[idx];
      const other = layers[targetIdx];
      if (!cur || !other) return;
      if (
        cur.id === firstCondId ||
        cur.id === lastCondId ||
        other.id === firstCondId ||
        other.id === lastCondId
      ) {
        return;
      }
      const next = [...layers];
      next[idx] = other;
      next[targetIdx] = cur;
      onSetLayers(next);
    },
    [firstCondId, lastCondId, layers, onSetLayers]
  );

  const altUnit: StackupDisplayUnit = unit === "mil" ? "mm" : "mil";

  return (
    <div className="flex min-h-0 flex-1 flex-col gap-2.5">
      {/* Unified Summary & Actions Bar (uniform sm tier, no Input) */}
      <div className="flex shrink-0 flex-wrap items-center justify-between gap-2">
        <div className="flex flex-wrap items-center gap-1.5">
          <Badge variant="secondary">
            {t("kpi.layers", { count: matrixResult?.copperLayerCount ?? condCount })}
          </Badge>
          <Badge variant="outline">
            {t("kpi.sigPlane", {
              sig: matrixResult?.signalLayerCount ?? 0,
              plane: matrixResult?.planeLayerCount ?? 0
            })}
          </Badge>
          {matrixResult ? (
            <Badge variant={matrixResult.isSymmetric ? "secondary" : "destructive"}>
              {matrixResult.isSymmetric ? t("kpi.symmetric") : t("kpi.asymmetric")}
            </Badge>
          ) : null}
        </div>

        <div className="flex flex-wrap items-center gap-1.5">
          <Button
            variant="outline"
            size="sm"
            onClick={() => handleAddInnerLayer("signal")}
          >
            <IconPlaceholder lucide="Plus" hugeicons="PlusSignIcon" remixicon="RiAddLine" />
            {t("stackup.addSignal")}
          </Button>
          <Button
            variant="outline"
            size="sm"
            onClick={() => handleAddInnerLayer("plane")}
          >
            <IconPlaceholder lucide="Layers" hugeicons="Layers01Icon" remixicon="RiStackLine" />
            {t("stackup.addPlane")}
          </Button>
          <Button
            variant={hasSolderMask ? "secondary" : "outline"}
            size="sm"
            onClick={handleToggleSolderMask}
          >
            {t("stackup.toggleMask")}
          </Button>
        </div>
      </div>

      {/* Unified Direct-Edit Visual Stackup Container (full height, click any layer bar to edit in-place!) */}
      <div
        className={cn(
          "flex min-h-0 flex-1 flex-col border border-border bg-muted/20",
          SHADCN_ITEM_RADIUS
        )}
      >
        {/* Prominent Total Thickness Dimension Header */}
        <div className="flex shrink-0 flex-wrap items-center justify-between gap-2 border-b border-border/70 px-2.5 py-1.5">
          <div className="flex flex-wrap items-center gap-2">
            <div className="flex items-center gap-1.5">
              <IconPlaceholder
                lucide="Ruler"
                hugeicons="RulerIcon"
                remixicon="RiRulerLine"
                className="size-3.5 text-primary"
              />
              <span className="text-xs font-semibold text-foreground">
                {t("stackup.totalThickness")}:
              </span>
              <span className="font-mono text-xs font-bold text-primary">
                {totalMm.toFixed(3)} mm
              </span>
              <span className="font-mono text-xs text-muted-foreground">
                ({(totalMm * MIL_PER_MM).toFixed(1)} mil)
              </span>
            </div>
            <Badge variant="outline" className="font-mono text-[11px]">
              {t("stackup.copperTotal")} {formatDim(copperMm, unit, unit === "mm" ? 3 : 1)} {unit} ·{" "}
              {t("stackup.dielTotal")} {formatDim(dielMm, unit, unit === "mm" ? 3 : 1)} {unit}
            </Badge>
          </div>
        </div>

        {/* Full-Height Interactive Stackup Cross-Section with In-Place Accordion Editing */}
        <ScrollArea
          className="min-h-0 flex-1"
          viewportClassName="[&>div]:!block"
        >
          <div className="flex items-stretch gap-2 p-2.5">
            {/* Left Vertical Board-Thickness Dimension Bracket */}
            <div
              aria-hidden="true"
              className="hidden w-5 shrink-0 flex-col items-center justify-between py-1 text-primary/80 sm:flex"
            >
              <div className="h-0.5 w-3 bg-primary/70" />
              <div className="w-0.5 flex-1 bg-primary/40" />
              <span className="my-1 -rotate-90 whitespace-nowrap font-mono text-[10px] font-semibold text-primary">
                {totalMm.toFixed(2)}mm
              </span>
              <div className="w-0.5 flex-1 bg-primary/40" />
              <div className="h-0.5 w-3 bg-primary/70" />
            </div>

            {/* Interactive Layer Bars + In-Place Inline Editor */}
            <div className="flex min-w-0 flex-1 flex-col gap-1.5">
              {rows.map(({ layer, heightPx, copperIndex }, idx) => {
                const style = getBarStyle(layer.role);
                const isSelected = layer.id === selectedLayerId;
                const isCond = layer.role === "signal" || layer.role === "plane";
                const isMask = layer.role === "solder_mask";
                const isOuter = layer.id === firstCondId || layer.id === lastCondId;
                const liveEtchCount = isCond
                  ? liveEtchMap.get(layer.name.toUpperCase()) ?? 0
                  : 0;
                const primaryDim = `${formatDim(layer.thicknessMm, unit, unit === "mm" ? 3 : 2)} ${unit}`;
                const secondaryDim = `${formatDim(layer.thicknessMm, altUnit, altUnit === "mm" ? 3 : 2)} ${altUnit}`;

                return (
                  <div
                    key={layer.id}
                    className={cn(
                      "flex flex-col transition-colors",
                      SHADCN_ITEM_RADIUS,
                      isSelected && "border border-primary/50 bg-card shadow-xs"
                    )}
                  >
                    {/* Clickable Visual Cross-Section Bar */}
                    <button
                      type="button"
                      onClick={() => onSelectLayer(isSelected ? null : layer.id)}
                      className={cn(
                        "group grid w-full grid-cols-[2.25rem_minmax(0,1fr)_auto] items-center gap-2 text-left transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring",
                        SHADCN_ITEM_RADIUS,
                        isSelected && "p-1"
                      )}
                    >
                      {/* Layer Index Tag */}
                      <span
                        className={cn(
                          "text-center font-mono text-[11px] font-semibold",
                          copperIndex !== null
                            ? "text-foreground"
                            : "text-muted-foreground"
                        )}
                      >
                        {copperIndex !== null ? `L${copperIndex}` : style.tagText}
                      </span>

                      {/* Proportional Physical Layer Bar */}
                      <div
                        style={{ height: `${heightPx}px`, ...style.barStyle }}
                        className={cn(
                          "relative flex min-w-0 items-center justify-between gap-2 border px-2.5 transition-shadow",
                          SHADCN_ITEM_RADIUS,
                          style.barClass,
                          isSelected && "ring-2 ring-primary/80"
                        )}
                      >
                        <div className="flex min-w-0 items-center gap-1.5">
                          <span className="truncate text-xs font-semibold">
                            {isCond
                              ? `${layer.name} (${layer.role === "plane" ? "PLANE" : "SIG"})`
                              : isMask
                                ? layer.name
                                : `${layer.material || layer.name}`}
                          </span>
                          {liveEtchCount > 0 ? (
                            <Tooltip>
                              <TooltipTrigger asChild>
                                <span
                                  className="inline-flex shrink-0 items-center text-white/95"
                                  onClick={(e) => e.stopPropagation()}
                                >
                                  <IconPlaceholder
                                    lucide="AlertTriangle"
                                    hugeicons="Alert02Icon"
                                    remixicon="RiAlertLine"
                                    className="size-3.5"
                                  />
                                </span>
                              </TooltipTrigger>
                              <TooltipContent>
                                {t("stackup.etchWarning", { count: liveEtchCount })}
                              </TooltipContent>
                            </Tooltip>
                          ) : null}
                        </div>

                        {/* Inline oz / Dk + expand chevron */}
                        <div className="flex shrink-0 items-center gap-1.5">
                          <span
                            className={cn(
                              "font-mono text-[11px] font-medium",
                              isCond ? "text-white/90" : "text-muted-foreground"
                            )}
                          >
                            {isCond
                              ? layer.copperOz
                                ? `${layer.copperOz} oz`
                                : ""
                              : `Dk ${layer.dk.toFixed(2)}`}
                          </span>
                          <IconPlaceholder
                            lucide={isSelected ? "ChevronUp" : "ChevronDown"}
                            hugeicons={isSelected ? "ArrowUp01Icon" : "ArrowDown01Icon"}
                            remixicon={isSelected ? "RiArrowUpSLine" : "RiArrowDownSLine"}
                            className={cn(
                              "size-3.5 transition-opacity",
                              isCond
                                ? "text-white/80"
                                : "text-muted-foreground opacity-60 group-hover:opacity-100"
                            )}
                          />
                        </div>
                      </div>

                      {/* Crisp Dual-Unit Thickness Readout */}
                      <div className="flex shrink-0 flex-col items-end pr-1 font-mono leading-tight sm:w-36 sm:flex-row sm:items-baseline sm:justify-end sm:gap-1.5">
                        <span className="text-xs font-semibold text-foreground">
                          {primaryDim}
                        </span>
                        <span className="text-[10px] text-muted-foreground sm:text-[11px]">
                          {secondaryDim}
                        </span>
                      </div>
                    </button>

                    {/* In-Place Inline Editor (expands directly under the clicked layer bar!) */}
                    {isSelected ? (
                      <div className="flex flex-col gap-2 border-t border-border/60 p-2.5">
                        {/* Row 1: Name + Role + Reorder/Delete (uniform default tier) */}
                        <div className="flex items-center gap-1.5">
                          <Input
                            value={layer.name}
                            disabled={isOuter}
                            onChange={(e) =>
                              onUpdateLayer(layer.id, { name: e.target.value })
                            }
                            aria-label={t("stackup.colName")}
                            className="min-w-0 flex-1 font-mono text-xs"
                          />

                          <Select
                            value={layer.role}
                            disabled={isOuter || isMask}
                            onValueChange={(val) => {
                              const nextRole = val as StackupLayerRole;
                              onUpdateLayer(layer.id, {
                                role: nextRole,
                                material:
                                  nextRole === "signal" || nextRole === "plane"
                                    ? "COPPER"
                                    : layer.material === "COPPER"
                                      ? "FR-4"
                                      : layer.material
                              });
                            }}
                          >
                            <SelectTrigger className="w-28 shrink-0 text-xs">
                              <SelectValue />
                            </SelectTrigger>
                            <SelectContent>
                              <SelectItem value="signal">
                                {t("stackup.roles.signal")}
                              </SelectItem>
                              <SelectItem value="plane">
                                {t("stackup.roles.plane")}
                              </SelectItem>
                              <SelectItem value="prepreg">
                                {t("stackup.roles.prepreg")}
                              </SelectItem>
                              <SelectItem value="core">
                                {t("stackup.roles.core")}
                              </SelectItem>
                              <SelectItem value="dielectric">
                                {t("stackup.roles.dielectric")}
                              </SelectItem>
                              <SelectItem value="solder_mask">
                                {t("stackup.roles.solder_mask")}
                              </SelectItem>
                            </SelectContent>
                          </Select>

                          <Button
                            variant="ghost"
                            size="icon"
                            disabled={isOuter || idx === 0}
                            title={t("stackup.moveUp")}
                            onClick={() => handleMoveLayer(idx, -1)}
                          >
                            <IconPlaceholder
                              lucide="ArrowUp"
                              hugeicons="ArrowUp01Icon"
                              remixicon="RiArrowUpLine"
                            />
                          </Button>
                          <Button
                            variant="ghost"
                            size="icon"
                            disabled={isOuter || idx === layers.length - 1}
                            title={t("stackup.moveDown")}
                            onClick={() => handleMoveLayer(idx, 1)}
                          >
                            <IconPlaceholder
                              lucide="ArrowDown"
                              hugeicons="ArrowDown01Icon"
                              remixicon="RiArrowDownLine"
                            />
                          </Button>
                          <Button
                            variant="ghost"
                            size="icon"
                            disabled={isOuter}
                            title={
                              isOuter
                                ? t("stackup.outerLocked")
                                : t("stackup.deleteLayer")
                            }
                            onClick={() => handleDeleteLayer(idx)}
                          >
                            <IconPlaceholder
                              lucide="Trash2"
                              hugeicons="Delete02Icon"
                              remixicon="RiDeleteBinLine"
                            />
                          </Button>
                        </div>

                        {/* Row 2: Material / Thickness / oz or Dk / Df or Neg */}
                        <div className="grid grid-cols-2 gap-1.5 sm:grid-cols-4">
                          <div className="flex flex-col gap-0.5">
                            <span className="text-[10px] text-muted-foreground">
                              {t("stackup.colMaterial")}
                            </span>
                            <Input
                              value={layer.material}
                              onChange={(e) =>
                                onUpdateLayer(layer.id, { material: e.target.value })
                              }
                              className="font-mono text-xs"
                            />
                          </div>
                          <div className="flex flex-col gap-0.5">
                            <span className="text-[10px] text-muted-foreground">
                              {t("stackup.colThickness")} ({unit})
                            </span>
                            <Input
                              key={`${layer.id}-${unit}-${layer.thicknessMm.toFixed(5)}`}
                              defaultValue={formatDim(
                                layer.thicknessMm,
                                unit,
                                unit === "mm" ? 4 : 2
                              )}
                              onBlur={(e) => {
                                const mm = parseDimToMm(e.target.value, unit);
                                if (mm !== null && mm > 0) {
                                  onUpdateLayer(layer.id, {
                                    thicknessMm: mm,
                                    copperOz: isCond
                                      ? Number((mm / 0.035).toFixed(2))
                                      : null
                                  });
                                }
                              }}
                              className="font-mono text-xs"
                            />
                          </div>
                          <div className="flex flex-col gap-0.5">
                            <span className="text-[10px] text-muted-foreground">
                              {isCond ? "oz" : t("stackup.colDk")}
                            </span>
                            {isCond ? (
                              <Input
                                key={`${layer.id}-oz-${layer.copperOz ?? ""}`}
                                defaultValue={
                                  layer.copperOz !== null
                                    ? String(layer.copperOz)
                                    : ""
                                }
                                onBlur={(e) => {
                                  const oz = Number.parseFloat(e.target.value);
                                  if (Number.isFinite(oz) && oz > 0) {
                                    onUpdateLayer(layer.id, {
                                      copperOz: oz,
                                      thicknessMm: oz * 0.035
                                    });
                                  }
                                }}
                                className="font-mono text-xs"
                              />
                            ) : (
                              <Input
                                key={`${layer.id}-dk-${layer.dk}`}
                                defaultValue={String(Number(layer.dk.toFixed(3)))}
                                onBlur={(e) => {
                                  const dk = Number.parseFloat(e.target.value);
                                  if (Number.isFinite(dk) && dk >= 1 && dk <= 20) {
                                    onUpdateLayer(layer.id, { dk });
                                  }
                                }}
                                className="font-mono text-xs"
                              />
                            )}
                          </div>
                          <div className="flex flex-col gap-0.5">
                            <span className="text-[10px] text-muted-foreground">
                              {layer.role === "plane"
                                ? t("stackup.colNeg")
                                : t("stackup.colDf")}
                            </span>
                            {layer.role === "plane" ? (
                              <label className="flex flex-1 items-center gap-1.5 text-xs text-muted-foreground">
                                <Checkbox
                                  checked={layer.isNegative}
                                  onCheckedChange={(v) =>
                                    onUpdateLayer(layer.id, {
                                      isNegative: Boolean(v)
                                    })
                                  }
                                />
                                <span>NEG</span>
                              </label>
                            ) : (
                              <Input
                                key={`${layer.id}-df-${layer.df}`}
                                defaultValue={String(Number(layer.df.toFixed(4)))}
                                onBlur={(e) => {
                                  const df = Number.parseFloat(e.target.value);
                                  if (Number.isFinite(df) && df >= 0 && df <= 0.2) {
                                    onUpdateLayer(layer.id, { df });
                                  }
                                }}
                                className="font-mono text-xs"
                              />
                            )}
                          </div>
                        </div>

                        {/* Row 3: Quick Oz / Prepreg Presets + Live Etch Notice (uniform xs button strip) */}
                        <div className="flex flex-wrap items-center justify-between gap-2">
                          <div className="flex flex-wrap items-center gap-1">
                            {isCond
                              ? COPPER_OZ_PRESETS.map((p) => (
                                  <Button
                                    key={p.label}
                                    variant="outline"
                                    size="xs"
                                    onClick={() =>
                                      onUpdateLayer(layer.id, {
                                        copperOz: p.oz,
                                        thicknessMm: p.mm
                                      })
                                    }
                                  >
                                    {p.label}
                                  </Button>
                                ))
                              : !isMask
                                ? DIELECTRIC_PRESETS.map((p) => (
                                    <Button
                                      key={p.label}
                                      variant="outline"
                                      size="xs"
                                      onClick={() =>
                                        onUpdateLayer(layer.id, {
                                          material: p.mat,
                                          thicknessMm: p.mm,
                                          dk: p.dk
                                        })
                                      }
                                    >
                                      {p.label}
                                    </Button>
                                  ))
                                : null}
                          </div>

                          {liveEtchCount > 0 ? (
                            <span className="inline-flex items-center gap-1 text-[11px] text-amber-600 dark:text-amber-400">
                              <IconPlaceholder
                                lucide="AlertTriangle"
                                hugeicons="Alert02Icon"
                                remixicon="RiAlertLine"
                                className="size-3.5 shrink-0"
                              />
                              {t("stackup.etchWarning", { count: liveEtchCount })}
                            </span>
                          ) : null}
                        </div>
                      </div>
                    ) : null}
                  </div>
                );
              })}
            </div>
          </div>
        </ScrollArea>
      </div>
    </div>
  );
});
