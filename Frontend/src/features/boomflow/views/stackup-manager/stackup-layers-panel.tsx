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

import { StackupNumericInput } from "./stackup-numeric-input";

interface StackupLayersPanelProps {
  layers: StackupLayer[];
  unit: StackupDisplayUnit;
  selectedLayerId: string | null;
  matrixResult: StackupSolveMatrixResult | null;
  boardContext: StackupBoardContext | null;
  onSelectLayer: (id: string | null) => void;
  onUpdateLayer: (id: string, patch: Partial<StackupLayer>) => void;
  onSetLayers: (layers: StackupLayer[]) => void;
  onSaveTemplate?: () => void;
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

function isConductorRole(role: StackupLayerRole): boolean {
  return role === "signal" || role === "plane";
}

function isDielectricRole(role: StackupLayerRole): boolean {
  return role === "prepreg" || role === "core" || role === "dielectric";
}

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
  onSetLayers,
  onSaveTemplate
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

  const {
    rows,
    firstCondId,
    lastCondId,
    condIndices,
    condCount,
    sigCount,
    planeCount,
    isSymmetric,
    duplicateCondNames,
    totalMm,
    copperMm,
    dielMm
  } = useMemo(() => {
    let cuIdx = 0;
    let sigs = 0;
    let planes = 0;
    let total = 0;
    let cuSum = 0;
    let dielSum = 0;
    let firstId: string | null = null;
    let lastId: string | null = null;
    const cIndices: number[] = [];
    const nameCounts = new Map<string, number>();

    const out = layers.map((layer, idx) => {
      const isCond = isConductorRole(layer.role);
      const isMask = layer.role === "solder_mask";
      if (isCond) {
        cuIdx += 1;
        cIndices.push(idx);
        if (layer.role === "signal") sigs += 1;
        else planes += 1;
        if (!firstId) firstId = layer.id;
        lastId = layer.id;
        cuSum += layer.thicknessMm;
        total += layer.thicknessMm;
        const up = layer.name.trim().toUpperCase();
        if (up) nameCounts.set(up, (nameCounts.get(up) ?? 0) + 1);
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

    const dupNames = new Set<string>();
    for (const [k, v] of nameCounts) {
      if (v > 1) dupNames.add(k);
    }

    // Compute structural symmetry directly from live layers (instant feedback)
    const coreLayers = layers.filter((l) => l.role !== "solder_mask");
    let sym = true;
    if (coreLayers.length >= 3) {
      for (let i = 0; i < Math.floor(coreLayers.length / 2); i++) {
        const a = coreLayers[i];
        const b = coreLayers[coreLayers.length - 1 - i];
        if (
          isConductorRole(a.role) !== isConductorRole(b.role) ||
          Math.abs(a.thicknessMm - b.thicknessMm) > 0.015
        ) {
          sym = false;
          break;
        }
      }
    }

    return {
      rows: out,
      firstCondId: firstId,
      lastCondId: lastId,
      condIndices: cIndices,
      condCount: cuIdx,
      sigCount: sigs,
      planeCount: planes,
      isSymmetric: sym,
      duplicateCondNames: dupNames,
      totalMm: total,
      copperMm: cuSum,
      dielMm: dielSum
    };
  }, [layers]);

  const hasTopMask = useMemo(() => {
    const firstCondIdx = condIndices[0] ?? layers.length;
    return layers.slice(0, firstCondIdx).some((l) => l.role === "solder_mask");
  }, [condIndices, layers]);

  const hasBotMask = useMemo(() => {
    const lastCondIdx = condIndices[condIndices.length - 1] ?? -1;
    return layers.slice(lastCondIdx + 1).some((l) => l.role === "solder_mask");
  }, [condIndices, layers]);

  const hasBothMasks = hasTopMask && hasBotMask;

  // Checks if deleting dielectric at `idx` would leave two conductors directly adjacent (short circuit)
  const isSoleDielectric = useCallback(
    (idx: number): boolean => {
      const target = layers[idx];
      if (!target || !isDielectricRole(target.role)) return false;
      const prev = layers[idx - 1];
      const next = layers[idx + 1];
      return Boolean(prev && next && isConductorRole(prev.role) && isConductorRole(next.role));
    },
    [layers]
  );

  // Computes valid move up/down states so no button is ever dead or creates invalid short circuits
  const getMoveCapabilities = useCallback(
    (idx: number): { canUp: boolean; canDown: boolean } => {
      const cur = layers[idx];
      if (!cur || cur.role === "solder_mask") {
        return { canUp: false, canDown: false };
      }
      if (cur.id === firstCondId || cur.id === lastCondId) {
        return { canUp: false, canDown: false };
      }
      if (isConductorRole(cur.role)) {
        // Inner conductor swaps directly with previous / next INNER conductor
        const pos = condIndices.indexOf(idx);
        return {
          canUp: pos > 1,
          canDown: pos >= 1 && pos < condIndices.length - 2
        };
      }
      // Dielectric can only swap with an adjacent dielectric (multi-PP ordering)
      const prev = layers[idx - 1];
      const next = layers[idx + 1];
      return {
        canUp: Boolean(prev && isDielectricRole(prev.role)),
        canDown: Boolean(next && isDielectricRole(next.role))
      };
    },
    [condIndices, firstCondId, lastCondId, layers]
  );

  const handleAddInnerLayer = useCallback(
    (role: "signal" | "plane") => {
      const next = [...layers];
      const lastCondIdx = next.reduce(
        (acc, l, idx) => (isConductorRole(l.role) ? idx : acc),
        -1
      );
      if (lastCondIdx <= 0) return;

      const uid = `${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`;
      const usedNames = new Set(next.map((l) => l.name.trim().toUpperCase()));
      const prefix = role === "plane" ? "GND" : "SIG";
      let seq = 1;
      while (usedNames.has(`${prefix}${seq}`)) {
        seq += 1;
      }
      const newName = `${prefix}${seq}`;

      let ppSeq = 1;
      while (usedNames.has(`PP${ppSeq}`)) {
        ppSeq += 1;
      }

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
        name: `PP${ppSeq}`,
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

  const handleDuplicateDielectric = useCallback(
    (idx: number) => {
      const src = layers[idx];
      if (!src || !isDielectricRole(src.role)) return;
      const uid = `${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 5)}`;
      const copy: StackupLayer = {
        ...src,
        id: `ly_${uid}_pp`,
        name: `${src.name}_2`,
        role: "prepreg"
      };
      const next = [...layers];
      next.splice(idx + 1, 0, copy);
      onSetLayers(next);
      onSelectLayer(copy.id);
    },
    [layers, onSelectLayer, onSetLayers]
  );

  const handleToggleSolderMask = useCallback(() => {
    if (hasBothMasks) {
      onSetLayers(layers.filter((l) => l.role !== "solder_mask"));
      return;
    }
    const existingMask = layers.find((l) => l.role === "solder_mask");
    const dk = existingMask?.dk ?? 3.8;
    const thk = existingMask?.thicknessMm ?? 0.02;
    const next = [...layers];
    if (!hasTopMask) {
      next.unshift({
        id: `sm_top_${Date.now()}`,
        name: "SOLDERMASK_TOP",
        role: "solder_mask",
        material: "SOLDERMASK",
        thicknessMm: thk,
        dk,
        df: 0.025,
        copperOz: null,
        isNegative: false,
        conductivity: 0,
        etchFactor: 90,
        notes: "Green Solder Mask"
      });
    }
    if (!hasBotMask) {
      next.push({
        id: `sm_bot_${Date.now() + 1}`,
        name: "SOLDERMASK_BOTTOM",
        role: "solder_mask",
        material: "SOLDERMASK",
        thicknessMm: thk,
        dk,
        df: 0.025,
        copperOz: null,
        isNegative: false,
        conductivity: 0,
        etchFactor: 90,
        notes: "Green Solder Mask"
      });
    }
    onSetLayers(next);
  }, [hasBothMasks, hasBotMask, hasTopMask, layers, onSetLayers]);

  const handleDeleteLayer = useCallback(
    (idx: number) => {
      const target = layers[idx];
      if (!target) return;
      if (target.id === firstCondId || target.id === lastCondId) {
        return;
      }
      if (isSoleDielectric(idx)) {
        return;
      }
      const next = layers.filter((_, i) => i !== idx);
      // When deleting an inner copper layer, collapse duplicate adjacent dielectric left behind
      const cleaned: StackupLayer[] = [];
      for (const item of next) {
        const prev = cleaned[cleaned.length - 1];
        if (
          isConductorRole(target.role) &&
          prev &&
          isDielectricRole(prev.role) &&
          isDielectricRole(item.role)
        ) {
          continue;
        }
        cleaned.push(item);
      }
      if (selectedLayerId === target.id) {
        onSelectLayer(null);
      }
      onSetLayers(cleaned);
    },
    [firstCondId, isSoleDielectric, lastCondId, layers, onSelectLayer, onSetLayers, selectedLayerId]
  );

  const handleMoveLayer = useCallback(
    (idx: number, dir: -1 | 1) => {
      const cur = layers[idx];
      if (!cur || cur.role === "solder_mask") return;
      if (cur.id === firstCondId || cur.id === lastCondId) return;

      if (isConductorRole(cur.role)) {
        // Swap with adjacent inner conductor to always preserve valid dielectric isolation
        const pos = condIndices.indexOf(idx);
        const targetPos = pos + dir;
        if (targetPos <= 0 || targetPos >= condIndices.length - 1) return;
        const swapIdx = condIndices[targetPos];
        const next = [...layers];
        next[idx] = layers[swapIdx];
        next[swapIdx] = cur;
        onSetLayers(next);
        return;
      }

      const targetIdx = idx + dir;
      const other = layers[targetIdx];
      if (!other || !isDielectricRole(other.role)) return;
      const next = [...layers];
      next[idx] = other;
      next[targetIdx] = cur;
      onSetLayers(next);
    },
    [condIndices, firstCondId, lastCondId, layers, onSetLayers]
  );

  const altUnit: StackupDisplayUnit = unit === "mil" ? "mm" : "mil";
  const effectiveSym = matrixResult ? matrixResult.isSymmetric : isSymmetric;

  return (
    <div className="flex min-h-0 flex-1 flex-col gap-2.5">
      {/* Unified Summary & Actions Bar (uniform sm tier, no Input) */}
      <div className="flex shrink-0 flex-wrap items-center justify-between gap-2">
        <div className="flex flex-wrap items-center gap-1.5">
          <Badge variant="secondary">
            {t("kpi.layers", { count: condCount })}
          </Badge>
          <Badge variant="outline">
            {t("kpi.sigPlane", {
              sig: sigCount,
              plane: planeCount
            })}
          </Badge>
          {condCount >= 2 ? (
            <Badge variant={effectiveSym ? "secondary" : "destructive"}>
              {effectiveSym ? t("kpi.symmetric") : t("kpi.asymmetric")}
            </Badge>
          ) : null}
          {duplicateCondNames.size > 0 ? (
            <Badge variant="destructive">{t("stackup.duplicateNameWarn")}</Badge>
          ) : null}
        </div>

        <div className="flex flex-wrap items-center gap-1.5">
          <Button
            variant="outline"
            size="sm"
            disabled={condCount < 2}
            onClick={() => handleAddInnerLayer("signal")}
          >
            <IconPlaceholder lucide="Plus" hugeicons="PlusSignIcon" remixicon="RiAddLine" />
            {t("stackup.addSignal")}
          </Button>
          <Button
            variant="outline"
            size="sm"
            disabled={condCount < 2}
            onClick={() => handleAddInnerLayer("plane")}
          >
            <IconPlaceholder lucide="Layers" hugeicons="Layers01Icon" remixicon="RiStackLine" />
            {t("stackup.addPlane")}
          </Button>
          <Button
            variant={hasBothMasks ? "secondary" : "outline"}
            size="sm"
            onClick={handleToggleSolderMask}
          >
            {t("stackup.toggleMask")}
          </Button>
          {onSaveTemplate ? (
            <Button
              variant="outline"
              size="sm"
              disabled={condCount < 2}
              onClick={onSaveTemplate}
            >
              <IconPlaceholder
                lucide="BookmarkIcon"
                hugeicons="Bookmark01Icon"
                remixicon="RiBookmarkLine"
              />
              {t("stackup.saveTemplate")}
            </Button>
          ) : null}
        </div>
      </div>

      {/* Borderless Visual Stackup Area (eliminates double border inside Card) */}
      <div className="flex min-h-0 flex-1 flex-col">
        {/* Prominent Total Thickness Dimension Strip */}
        <div
          className={cn(
            "flex shrink-0 flex-wrap items-center justify-between gap-2 bg-muted/35 px-2.5 py-1.5",
            SHADCN_ITEM_RADIUS
          )}
        >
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
          viewportClassName="[&>div]:!block [&>div]:!min-w-0"
        >
          <div className="flex items-stretch gap-2 px-1 py-2">
            {/* Left Vertical Board-Thickness Dimension Bracket (shown for >= 3 layers so label never overlaps caps) */}
            {rows.length >= 3 ? (
              <div
                aria-hidden="true"
                className="hidden w-5 shrink-0 flex-col items-center justify-between py-1 text-primary/80 sm:flex"
              >
                <div className="h-0.5 w-3 shrink-0 bg-primary/70" />
                <div className="w-0.5 flex-1 bg-primary/40" />
                <span className="my-1.5 shrink-0 rotate-180 whitespace-nowrap font-mono text-[10px] leading-none font-semibold text-primary [writing-mode:vertical-rl]">
                  {totalMm.toFixed(2)}mm
                </span>
                <div className="w-0.5 flex-1 bg-primary/40" />
                <div className="h-0.5 w-3 shrink-0 bg-primary/70" />
              </div>
            ) : null}

            {/* Interactive Layer Bars + In-Place Inline Editor */}
            <div className="flex min-w-0 flex-1 flex-col gap-1.5">
              {rows.map(({ layer, heightPx, copperIndex }, idx) => {
                const style = getBarStyle(layer.role);
                const isSelected = layer.id === selectedLayerId;
                const isCond = isConductorRole(layer.role);
                const isMask = layer.role === "solder_mask";
                const isDiel = isDielectricRole(layer.role);
                const isOuter = layer.id === firstCondId || layer.id === lastCondId;
                const soleDiel = isSoleDielectric(idx);
                const { canUp, canDown } = getMoveCapabilities(idx);
                const isDupName =
                  isCond && duplicateCondNames.has(layer.name.trim().toUpperCase());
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
                        "group grid w-full grid-cols-[2rem_minmax(0,1fr)_auto] items-center gap-1.5 text-left transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring sm:grid-cols-[2.25rem_minmax(0,1fr)_auto] sm:gap-2",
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
                        title={layer.name}
                        className={cn(
                          "relative flex min-w-0 items-center justify-between gap-1.5 border px-2 transition-shadow sm:gap-2 sm:px-2.5",
                          SHADCN_ITEM_RADIUS,
                          style.barClass,
                          isSelected && "ring-2 ring-primary/80",
                          isDupName && "ring-2 ring-destructive"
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
                        <div className="flex shrink-0 items-center gap-1">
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
                      <div className="flex w-20 shrink-0 flex-col items-end pr-1 font-mono leading-tight tabular-nums sm:w-32 sm:flex-row sm:items-baseline sm:justify-end sm:gap-1.5">
                        <span className="whitespace-nowrap text-xs font-semibold text-foreground">
                          {primaryDim}
                        </span>
                        <span className="whitespace-nowrap text-[10px] text-muted-foreground sm:text-[11px]">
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
                            disabled={isOuter || isMask}
                            onChange={(e) =>
                              onUpdateLayer(layer.id, { name: e.target.value })
                            }
                            onBlur={(e) => {
                              const cleaned = e.target.value.trim();
                              if (!cleaned) {
                                onUpdateLayer(layer.id, {
                                  name: isCond
                                    ? `L${copperIndex ?? idx + 1}`
                                    : `DIEL_${idx + 1}`
                                });
                              }
                            }}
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
                                material: isConductorRole(nextRole)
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
                            <SelectContent position="popper">
                              {isCond ? (
                                <>
                                  <SelectItem value="signal">
                                    {t("stackup.roles.signal")}
                                  </SelectItem>
                                  <SelectItem value="plane">
                                    {t("stackup.roles.plane")}
                                  </SelectItem>
                                </>
                              ) : isMask ? (
                                <SelectItem value="solder_mask">
                                  {t("stackup.roles.solder_mask")}
                                </SelectItem>
                              ) : (
                                <>
                                  <SelectItem value="prepreg">
                                    {t("stackup.roles.prepreg")}
                                  </SelectItem>
                                  <SelectItem value="core">
                                    {t("stackup.roles.core")}
                                  </SelectItem>
                                  <SelectItem value="dielectric">
                                    {t("stackup.roles.dielectric")}
                                  </SelectItem>
                                </>
                              )}
                            </SelectContent>
                          </Select>

                          <Button
                            variant="ghost"
                            size="icon"
                            disabled={!canUp}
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
                            disabled={!canDown}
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
                            disabled={isOuter || soleDiel}
                            title={
                              isOuter
                                ? t("stackup.outerLocked")
                                : soleDiel
                                  ? t("stackup.soleDielLocked")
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
                            <StackupNumericInput
                              value={formatDim(
                                layer.thicknessMm,
                                unit,
                                unit === "mm" ? 4 : 2
                              )}
                              onCommit={(raw) => {
                                const mm = parseDimToMm(raw, unit);
                                if (mm === null || mm <= 0 || mm > 15) return false;
                                onUpdateLayer(layer.id, {
                                  thicknessMm: mm,
                                  copperOz: isCond
                                    ? Number((mm / 0.035).toFixed(2))
                                    : null
                                });
                                return true;
                              }}
                              className="font-mono text-xs"
                            />
                          </div>
                          <div className="flex flex-col gap-0.5">
                            <span className="text-[10px] text-muted-foreground">
                              {isCond ? "oz" : t("stackup.colDk")}
                            </span>
                            {isCond ? (
                              <StackupNumericInput
                                value={
                                  layer.copperOz !== null
                                    ? String(layer.copperOz)
                                    : ""
                                }
                                onCommit={(raw) => {
                                  const oz = Number.parseFloat(raw.trim());
                                  if (!Number.isFinite(oz) || oz <= 0 || oz > 20) {
                                    return false;
                                  }
                                  onUpdateLayer(layer.id, {
                                    copperOz: oz,
                                    thicknessMm: oz * 0.035
                                  });
                                  return true;
                                }}
                                className="font-mono text-xs"
                              />
                            ) : (
                              <StackupNumericInput
                                value={String(Number(layer.dk.toFixed(3)))}
                                onCommit={(raw) => {
                                  const dk = Number.parseFloat(raw.trim());
                                  if (!Number.isFinite(dk) || dk < 1 || dk > 20) {
                                    return false;
                                  }
                                  onUpdateLayer(layer.id, { dk });
                                  return true;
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
                              <StackupNumericInput
                                value={String(Number(layer.df.toFixed(4)))}
                                onCommit={(raw) => {
                                  const df = Number.parseFloat(raw.trim());
                                  if (!Number.isFinite(df) || df < 0 || df > 0.2) {
                                    return false;
                                  }
                                  onUpdateLayer(layer.id, { df });
                                  return true;
                                }}
                                className="font-mono text-xs"
                              />
                            )}
                          </div>
                        </div>

                        {/* Row 3: Quick Oz / Prepreg Presets + Stack PP + Live Etch Notice (uniform xs button strip) */}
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
                              : isDiel
                                ? (
                                    <>
                                      {DIELECTRIC_PRESETS.map((p) => (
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
                                      ))}
                                      <Button
                                        variant="secondary"
                                        size="xs"
                                        onClick={() => handleDuplicateDielectric(idx)}
                                      >
                                        {t("stackup.duplicateDiel")}
                                      </Button>
                                    </>
                                  )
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
