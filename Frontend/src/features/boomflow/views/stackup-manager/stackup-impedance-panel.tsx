import { memo, useCallback, useMemo, useState } from "react";
import { useTranslation } from "react-i18next";

import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import {
  Collapsible,
  CollapsibleContent,
  CollapsibleTrigger
} from "@/components/ui/collapsible";
import { Empty, EmptyDescription, EmptyTitle } from "@/components/ui/empty";
import { IconPlaceholder } from "@/components/ui/icons/icon-placeholder";
import { Input } from "@/components/ui/input";
import { ScrollArea } from "@/components/ui/scroll-area";
import { Switch } from "@/components/ui/switch";
import { ToggleGroup, ToggleGroupItem } from "@/components/ui/toggle-group";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import { SHADCN_ITEM_RADIUS } from "@/features/boomflow/constants";
import type {
  CellManualOverride,
  ImpedanceRuleConfig,
  ImpedanceTargetMode,
  LayerTopologyOverride,
  SolverOptions,
  StackupSolveMatrixResult
} from "@/features/boomflow/generated";
import {
  formatDim,
  MM_PER_MIL,
  parseDimToMm,
  type StackupDisplayUnit
} from "@/features/boomflow/stores/stackup-store";
import { cn } from "@/lib/utils";

import { StackupNumericInput } from "./stackup-numeric-input";
import {
  isBroadsideTopology,
  isCpwTopology
} from "./stackup-structure-diagrams";
import { StackupStructurePicker } from "./stackup-structure-picker";

interface StackupImpedancePanelProps {
  unit: StackupDisplayUnit;
  rules: ImpedanceRuleConfig[];
  solverOptions: SolverOptions;
  overrides: CellManualOverride[];
  matrixResult: StackupSolveMatrixResult | null;
  solving: boolean;
  hideTopActions?: boolean;
  onUpdateRule: (id: string, patch: Partial<ImpedanceRuleConfig>) => void;
  onSetRuleLayerOverride: (
    ruleId: string,
    layerName: string,
    override: LayerTopologyOverride | null
  ) => void;
  onAddRule: (rule: ImpedanceRuleConfig) => void;
  onRemoveRule: (id: string) => void;
  onUpdateSolverOptions: (patch: Partial<SolverOptions>) => void;
  onSetCellOverride: (
    ruleId: string,
    layerName: string,
    widthMm: number | null,
    spacingMm: number | null
  ) => void;
  onClearOverrides: () => void;
  onRecompute: () => void;
}

const QUICK_RULE_TEMPLATES: Array<{
  label: string;
  name: string;
  mode: ImpedanceTargetMode;
  targetOhm: number;
  prefGapMil?: number;
}> = [
  { label: "40Ω SE", name: "40OHM", mode: "single_ended", targetOhm: 40 },
  { label: "50Ω SE", name: "50OHM", mode: "single_ended", targetOhm: 50 },
  { label: "75Ω SE", name: "75OHM", mode: "single_ended", targetOhm: 75 },
  { label: "85Ω Diff", name: "85OHM", mode: "differential", targetOhm: 85, prefGapMil: 5 },
  { label: "90Ω Diff", name: "90OHM", mode: "differential", targetOhm: 90, prefGapMil: 5 },
  { label: "100Ω Diff", name: "100OHM", mode: "differential", targetOhm: 100, prefGapMil: 6 },
  { label: "120Ω Diff", name: "120OHM", mode: "differential", targetOhm: 120, prefGapMil: 8 }
];

const FAB_CAPABILITY_PRESETS = [
  { label: "3/3 mil", mil: 3.0 },
  { label: "3.5/3.5 mil", mil: 3.5 },
  { label: "4/4 mil", mil: 4.0 },
  { label: "5/5 mil", mil: 5.0 }
];

function findRuleLayerOverride(
  rule: ImpedanceRuleConfig,
  layerName: string
): LayerTopologyOverride | null {
  const map = rule.layerOverrides;
  if (!map) return null;
  if (map[layerName]) return map[layerName] ?? null;
  const up = layerName.toUpperCase();
  for (const [k, v] of Object.entries(map)) {
    if (v && k.toUpperCase() === up) return v;
  }
  return null;
}

export const StackupImpedancePanel = memo(function StackupImpedancePanel({
  unit,
  rules,
  solverOptions,
  overrides,
  matrixResult,
  solving,
  hideTopActions = false,
  onUpdateRule,
  onSetRuleLayerOverride,
  onAddRule,
  onRemoveRule,
  onUpdateSolverOptions,
  onSetCellOverride,
  onClearOverrides,
  onRecompute
}: StackupImpedancePanelProps) {
  const { t } = useTranslation("stackup-manager");
  const [solverOpen, setSolverOpen] = useState(false);

  const handleQuickAdd = useCallback(
    (tpl: (typeof QUICK_RULE_TEMPLATES)[number]) => {
      const existing = rules.find(
        (r) => r.name.toUpperCase() === tpl.name.toUpperCase()
      );
      if (existing) {
        onUpdateRule(existing.id, { enabled: true });
        return;
      }
      onAddRule({
        id: `rule_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 5)}`,
        name: tpl.name,
        mode: tpl.mode,
        targetOhm: tpl.targetOhm,
        preferredSpacingMm: tpl.prefGapMil ? tpl.prefGapMil * MM_PER_MIL : null,
        spacingRatio: null,
        coplanarGapMm: null,
        topologyOverride: null,
        layerOverrides: {},
        enabled: true,
        createSpacingCset: true,
        spacingMultiplier: 3.0,
        description: ""
      });
    },
    [onAddRule, onUpdateRule, rules]
  );

  const handleAddCustomRule = useCallback(() => {
    const used = new Set(rules.map((r) => r.name.trim().toUpperCase()));
    let seq = rules.length + 1;
    while (used.has(`IMP_${seq}`)) {
      seq += 1;
    }
    onAddRule({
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
  }, [onAddRule, rules]);

  const cellsByRule = useMemo(() => {
    const map = new Map<string, NonNullable<StackupSolveMatrixResult["cells"]>>();
    for (const cell of matrixResult?.cells ?? []) {
      const list = map.get(cell.ruleId) ?? [];
      list.push(cell);
      map.set(cell.ruleId, list);
    }
    return map;
  }, [matrixResult]);

  return (
    <div className="flex min-h-0 flex-1 flex-col gap-2">
      {/* Top Action Strip (shown in narrow mode; in wide split mode these live in CardAction next to TabsList) */}
      {!hideTopActions ? (
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex flex-wrap items-center gap-1.5">
            <Button variant="outline" size="sm" onClick={handleAddCustomRule}>
              <IconPlaceholder lucide="Plus" hugeicons="PlusSignIcon" remixicon="RiAddLine" />
              {t("impedance.addRule")}
            </Button>
            <Button
              variant="outline"
              size="sm"
              onClick={onRecompute}
              disabled={solving}
            >
              <IconPlaceholder
                lucide="RefreshCw"
                hugeicons="RefreshIcon"
                remixicon="RiRefreshLine"
                className={cn(solving && "animate-spin")}
              />
              {t("impedance.recompute")}
            </Button>
            {overrides.length > 0 ? (
              <Button variant="ghost" size="sm" onClick={onClearOverrides}>
                {t("impedance.clearOverrides")} ({overrides.length})
              </Button>
            ) : null}
          </div>
          {matrixResult ? (
            <Badge variant="outline" className="font-mono">
              {t("kpi.solveTime", { ms: matrixResult.elapsedMs })}
            </Badge>
          ) : null}
        </div>
      ) : null}

      {/* Collapsible 2D Field Solver & Fab Process Settings (clean muted strip, no extra box border) */}
      <Collapsible
        open={solverOpen}
        onOpenChange={setSolverOpen}
        className={cn("bg-muted/35", SHADCN_ITEM_RADIUS)}
      >
        <div className="flex flex-wrap items-center justify-between gap-1.5 px-2 py-1">
          <CollapsibleTrigger asChild>
            <Button variant="ghost" size="sm">
              <IconPlaceholder
                lucide={solverOpen ? "ChevronDown" : "ChevronRight"}
                hugeicons={solverOpen ? "ArrowDown01Icon" : "ArrowRight01Icon"}
                remixicon={solverOpen ? "RiArrowDownSLine" : "RiArrowRightSLine"}
              />
              {t("impedance.solverSettings")}
            </Button>
          </CollapsibleTrigger>
          <div className="flex flex-wrap items-center gap-1">
            {FAB_CAPABILITY_PRESETS.map((cap) => {
              const active =
                Math.abs(solverOptions.minTraceWidthMm - cap.mil * MM_PER_MIL) < 0.002;
              return (
                <Button
                  key={cap.label}
                  variant={active ? "secondary" : "ghost"}
                  size="sm"
                  onClick={() =>
                    onUpdateSolverOptions({
                      minTraceWidthMm: cap.mil * MM_PER_MIL,
                      minTraceSpaceMm: cap.mil * MM_PER_MIL
                    })
                  }
                >
                  {cap.label}
                </Button>
              );
            })}
          </div>
        </div>
        <CollapsibleContent className="border-t border-border/60 p-2.5">
          <div className="grid grid-cols-2 gap-2 sm:grid-cols-4">
            <div className="flex flex-col gap-1">
              <span className="text-[11px] text-muted-foreground">
                {t("impedance.minTrace")} ({unit})
              </span>
              <StackupNumericInput
                value={formatDim(solverOptions.minTraceWidthMm, unit, unit === "mm" ? 4 : 2)}
                onCommit={(raw) => {
                  const mm = parseDimToMm(raw, unit);
                  if (mm === null || mm < 0.025 || mm > 2.0) return false;
                  onUpdateSolverOptions({ minTraceWidthMm: mm });
                  return true;
                }}
                className="font-mono text-xs"
              />
            </div>
            <div className="flex flex-col gap-1">
              <span className="text-[11px] text-muted-foreground">
                {t("impedance.minSpace")} ({unit})
              </span>
              <StackupNumericInput
                value={formatDim(solverOptions.minTraceSpaceMm, unit, unit === "mm" ? 4 : 2)}
                onCommit={(raw) => {
                  const mm = parseDimToMm(raw, unit);
                  if (mm === null || mm < 0.025 || mm > 2.0) return false;
                  onUpdateSolverOptions({ minTraceSpaceMm: mm });
                  return true;
                }}
                className="font-mono text-xs"
              />
            </div>
            <div className="flex flex-col gap-1">
              <span className="text-[11px] text-muted-foreground">
                {t("impedance.gridStep")} (mil)
              </span>
              <StackupNumericInput
                value={String(solverOptions.gridStepMil)}
                onCommit={(raw) => {
                  const v = Number.parseFloat(raw.trim());
                  if (!Number.isFinite(v) || v < 0.01 || v > 1.0) return false;
                  onUpdateSolverOptions({ gridStepMil: v });
                  return true;
                }}
                className="font-mono text-xs"
              />
            </div>
            <div className="flex flex-col gap-1">
              <span className="text-[11px] text-muted-foreground">
                {t("impedance.etchAngle")} (°)
              </span>
              <StackupNumericInput
                value={String(solverOptions.etchAngleDeg)}
                onCommit={(raw) => {
                  const v = Number.parseFloat(raw.trim());
                  if (!Number.isFinite(v) || v < 55 || v > 90) return false;
                  onUpdateSolverOptions({ etchAngleDeg: v });
                  return true;
                }}
                className="font-mono text-xs"
              />
            </div>
          </div>

          <div className="mt-2.5 flex flex-wrap items-center justify-between gap-2.5">
            <label className="flex items-center gap-2 text-xs">
              <Switch
                checked={solverOptions.includeSolderMask}
                onCheckedChange={(checked) =>
                  onUpdateSolverOptions({ includeSolderMask: checked })
                }
              />
              <span>{t("impedance.solderMask")}</span>
            </label>
            <div className="flex flex-wrap items-center gap-2 text-xs">
              <span className="text-muted-foreground">{t("impedance.smDk")}</span>
              <StackupNumericInput
                value={String(Number(solverOptions.solderMaskDk.toFixed(3)))}
                onCommit={(raw) => {
                  const v = Number.parseFloat(raw.trim());
                  if (!Number.isFinite(v) || v < 1 || v > 10) return false;
                  onUpdateSolverOptions({ solderMaskDk: v });
                  return true;
                }}
                className="w-16 font-mono text-xs"
              />
              <span className="text-muted-foreground">{t("impedance.tolerance")}</span>
              <StackupNumericInput
                value={String(solverOptions.tolerancePct)}
                onCommit={(raw) => {
                  const v = Number.parseFloat(raw.trim());
                  if (!Number.isFinite(v) || v < 1 || v > 25) return false;
                  onUpdateSolverOptions({ tolerancePct: v });
                  return true;
                }}
                suffix="%"
                groupClassName="w-18"
                className="font-mono text-xs"
              />
            </div>
          </div>
        </CollapsibleContent>
      </Collapsible>

      {/* Quick Rule Chips (uniform xs button strip) */}
      <div className="flex flex-wrap items-center gap-1">
        <span className="mr-1 text-[11px] text-muted-foreground">
          {t("impedance.quickAdd")}:
        </span>
        {QUICK_RULE_TEMPLATES.map((tpl) => {
          const existsActive = rules.some(
            (r) => r.enabled && r.name.toUpperCase() === tpl.name.toUpperCase()
          );
          return (
            <Button
              key={tpl.name}
              variant={existsActive ? "secondary" : "outline"}
              size="xs"
              onClick={() => handleQuickAdd(tpl)}
            >
              {tpl.label}
            </Button>
          );
        })}
      </div>

      {/* Main ScrollArea: Clean divide-y Rule List (zero nested box borders) */}
      <ScrollArea
        className="min-h-0 flex-1 border-t border-border/60"
        viewportClassName="[&>div]:!block [&>div]:!min-w-0"
      >
        <div className="flex min-w-0 flex-col divide-y divide-border/70 px-1 py-1">
          {rules.length === 0 ? (
            <Empty>
              <EmptyTitle>{t("impedance.noEnabledRules")}</EmptyTitle>
              <EmptyDescription>{t("impedance.description")}</EmptyDescription>
            </Empty>
          ) : (
            rules.map((rule) => {
              const solved = cellsByRule.get(rule.id) ?? [];
              const isRuleDiff = rule.mode === "differential";

              return (
                <div
                  key={rule.id}
                  className={cn(
                    "flex min-w-0 flex-col gap-2 py-2.5 transition-opacity first:pt-1.5 last:pb-1",
                    !rule.enabled && "opacity-55"
                  )}
                >
                  {/* Rule Header Controls (uniform default tier: SE/Diff toggle at rule level; Si9000 model chosen per layer!) */}
                  <div className="flex flex-wrap items-center gap-1.5">
                    <Checkbox
                      checked={rule.enabled}
                      onCheckedChange={(v) =>
                        onUpdateRule(rule.id, { enabled: Boolean(v) })
                      }
                    />
                    <Input
                      value={rule.name}
                      onChange={(e) => onUpdateRule(rule.id, { name: e.target.value })}
                      className="w-[76px] font-mono text-xs font-semibold sm:w-[82px]"
                      aria-label={t("impedance.ruleName")}
                    />
                    <ToggleGroup
                      type="single"
                      variant="outline"
                      size="default"
                      value={rule.mode}
                      onValueChange={(v) => {
                        if (v !== "single_ended" && v !== "differential") return;
                        onUpdateRule(rule.id, {
                          mode: v,
                          preferredSpacingMm:
                            v === "differential"
                              ? (rule.preferredSpacingMm ?? 5.0 * MM_PER_MIL)
                              : null
                        });
                      }}
                    >
                      <ToggleGroupItem value="single_ended">
                        {t("impedance.modeSe")}
                      </ToggleGroupItem>
                      <ToggleGroupItem value="differential">
                        {t("impedance.modeDiff")}
                      </ToggleGroupItem>
                    </ToggleGroup>

                    <StackupNumericInput
                      value={String(rule.targetOhm)}
                      onCommit={(raw) => {
                        const z = Number.parseFloat(raw.trim());
                        if (!Number.isFinite(z) || z < 15 || z > 220) return false;
                        onUpdateRule(rule.id, { targetOhm: z });
                        return true;
                      }}
                      suffix="Ω"
                      groupClassName="w-[74px]"
                      className="font-mono text-xs"
                      aria-label={t("impedance.targetZ")}
                    />

                    {isRuleDiff ? (
                      <Tooltip>
                        <TooltipTrigger asChild>
                          <div className="shrink-0">
                            <StackupNumericInput
                              value={
                                rule.preferredSpacingMm
                                  ? formatDim(
                                      rule.preferredSpacingMm,
                                      unit,
                                      unit === "mm" ? 4 : 2
                                    )
                                  : ""
                              }
                              placeholder="Auto"
                              onCommit={(raw) => {
                                const cleaned = raw.trim();
                                if (!cleaned) {
                                  onUpdateRule(rule.id, { preferredSpacingMm: null });
                                  return true;
                                }
                                const mm = parseDimToMm(cleaned, unit);
                                if (mm === null || mm <= 0 || mm > 5.0) return false;
                                onUpdateRule(rule.id, { preferredSpacingMm: mm });
                                return true;
                              }}
                              prefix="S"
                              suffix={unit}
                              groupClassName="w-[96px]"
                              className="font-mono text-xs"
                              aria-label={`${t("impedance.prefGap")} (${unit})`}
                            />
                          </div>
                        </TooltipTrigger>
                        <TooltipContent>
                          {t("impedance.prefGap")} ({unit})
                        </TooltipContent>
                      </Tooltip>
                    ) : null}

                    <div className="ml-auto flex shrink-0 items-center gap-1.5">
                      <Tooltip>
                        <TooltipTrigger asChild>
                          <label className="flex items-center gap-1 whitespace-nowrap text-[11px] text-muted-foreground">
                            <Checkbox
                              checked={rule.createSpacingCset}
                              onCheckedChange={(v) =>
                                onUpdateRule(rule.id, { createSpacingCset: Boolean(v) })
                              }
                            />
                            <span>{t("impedance.autoScsShort")}</span>
                          </label>
                        </TooltipTrigger>
                        <TooltipContent>{t("impedance.autoScs")}</TooltipContent>
                      </Tooltip>

                      <Button
                        variant="ghost"
                        size="icon"
                        onClick={() => onRemoveRule(rule.id)}
                      >
                        <IconPlaceholder
                          lucide="Trash2"
                          hugeicons="Delete02Icon"
                          remixicon="RiDeleteBinLine"
                        />
                      </Button>
                    </div>
                  </div>

                  {/* Per-Layer Solved Rows with independent per-layer Polar Si9000 structure selector */}
                  {rule.enabled && solved.length > 0 ? (
                    <div className="flex flex-col gap-1.5 pt-0.5">
                      {solved.map((cell, cellIdx) => {
                        const errAbs = Math.abs(cell.errorPct);
                        const errOk = errAbs <= solverOptions.tolerancePct;
                        const refText = [cell.refPlane1, cell.refPlane2]
                          .filter(Boolean)
                          .join(" / ");
                        const layerOv = findRuleLayerOverride(rule, cell.layerName);
                        const cellTopoOverride = layerOv?.topology ?? null;
                        const cellIsBroadside = isBroadsideTopology(cell.topology);
                        const cellIsDiff = cellIsBroadside || rule.mode === "differential";
                        const cellIsCpw = isCpwTopology(cell.topology);
                        const hasThreeInputs = cellIsDiff && cellIsCpw;

                        const solvedZBlock = (
                          <>
                            <div className="flex items-center gap-1">
                              <span className="whitespace-nowrap font-mono font-semibold tabular-nums">
                                {cell.achievedOhm.toFixed(1)} Ω
                              </span>
                              <Badge variant={errOk ? "secondary" : "destructive"}>
                                {cell.errorPct >= 0 ? "+" : ""}
                                {cell.errorPct.toFixed(1)}%
                              </Badge>
                            </div>
                            <div className="flex items-center gap-1 text-[10px] text-muted-foreground">
                              <span className="font-mono">
                                Er {cell.erEff.toFixed(2)}
                                {!cellIsDiff && cellIsCpw
                                  ? ` · ${cell.delayPsPerIn.toFixed(0)} ps/in`
                                  : ""}
                              </span>
                              {cell.warning ? (
                                <Tooltip>
                                  <TooltipTrigger asChild>
                                    <span className="inline-flex text-amber-600 dark:text-amber-400">
                                      <IconPlaceholder
                                        lucide="AlertTriangle"
                                        hugeicons="Alert02Icon"
                                        remixicon="RiAlertLine"
                                        className="size-3.5"
                                      />
                                    </span>
                                  </TooltipTrigger>
                                  <TooltipContent className="max-w-xs">
                                    {cell.warning}
                                  </TooltipContent>
                                </Tooltip>
                              ) : null}
                            </div>
                          </>
                        );

                        return (
                          <div
                            key={`${cell.ruleId}-${cell.layerName}-${cellIdx}`}
                            className={cn(
                              "flex flex-col gap-2 bg-muted/25 px-2.5 py-2 text-xs sm:py-1.5",
                              hasThreeInputs
                                ? "xl:grid xl:grid-cols-[minmax(0,1.45fr)_minmax(62px,0.7fr)_minmax(62px,0.7fr)_minmax(62px,0.7fr)_minmax(96px,0.9fr)] xl:items-center xl:gap-2"
                                : "sm:grid sm:grid-cols-[minmax(0,1.45fr)_minmax(66px,0.75fr)_minmax(66px,0.75fr)_minmax(96px,0.95fr)] sm:items-center sm:gap-2",
                              SHADCN_ITEM_RADIUS
                            )}
                          >
                            {/* Layer Name + Ref Plane + Per-Layer Si9000 Structure Picker */}
                            <div
                              className={cn(
                                "flex min-w-0 items-start justify-between gap-2",
                                hasThreeInputs ? "xl:block" : "sm:block"
                              )}
                            >
                              <div className="flex min-w-0 flex-col gap-1">
                                <div className="flex min-w-0 items-center gap-1.5">
                                  <span className="truncate font-mono font-semibold">
                                    {cell.layerName}
                                  </span>
                                  <span className="truncate text-[10px] text-muted-foreground">
                                    {refText || t("impedance.noRefPlane")}
                                  </span>
                                  {cell.isManualOverride ? (
                                    <Tooltip>
                                      <TooltipTrigger asChild>
                                        <Button
                                          variant="outline"
                                          size="xs"
                                          onClick={() =>
                                            onSetCellOverride(
                                              cell.ruleId,
                                              cell.layerName,
                                              null,
                                              null
                                            )
                                          }
                                        >
                                          {t("impedance.manualBadge")} ×
                                        </Button>
                                      </TooltipTrigger>
                                      <TooltipContent>
                                        {t("impedance.resetCell")}
                                      </TooltipContent>
                                    </Tooltip>
                                  ) : null}
                                </div>

                                <div className="flex min-w-0 items-center">
                                  <StackupStructurePicker
                                    size="xs"
                                    mode={rule.mode}
                                    topologyOverride={cellTopoOverride}
                                    previewTopology={cell.topology}
                                    detectedTopology={cell.detectedTopology}
                                    layerClass={cell.layerClass}
                                    layerName={cell.layerName}
                                    className="max-w-full"
                                    onSelect={({ topologyOverride: nextTopo }) => {
                                      if (!nextTopo) {
                                        onSetRuleLayerOverride(
                                          rule.id,
                                          cell.layerName,
                                          null
                                        );
                                        return;
                                      }
                                      const nextIsCpw = isCpwTopology(nextTopo);
                                      onSetRuleLayerOverride(rule.id, cell.layerName, {
                                        topology: nextTopo,
                                        coplanarGapMm: nextIsCpw
                                          ? (layerOv?.coplanarGapMm ??
                                            cell.coplanarGapMm ??
                                            6.0 * MM_PER_MIL)
                                          : null
                                      });
                                    }}
                                  />
                                </div>
                              </div>

                              {/* Inline Solved Z when stacked (narrow, or Diff+CPWG below xl) */}
                              <div
                                className={cn(
                                  "flex shrink-0 flex-col items-end",
                                  hasThreeInputs ? "xl:hidden" : "sm:hidden"
                                )}
                              >
                                {solvedZBlock}
                              </div>
                            </div>

                            {/* Editable Width W + Diff Gap S / Coplanar Gap G / Delay */}
                            <div
                              className={cn(
                                "grid gap-2",
                                hasThreeInputs
                                  ? "grid-cols-3 xl:contents"
                                  : "grid-cols-2 sm:contents"
                              )}
                            >
                              <div className="flex flex-col gap-0.5">
                                <span className="text-[10px] text-muted-foreground">
                                  W ({unit})
                                </span>
                                <StackupNumericInput
                                  value={formatDim(cell.widthMm, unit, unit === "mm" ? 4 : 2)}
                                  onCommit={(raw) => {
                                    const mm = parseDimToMm(raw, unit);
                                    if (mm === null || mm <= 0 || mm > 10) return false;
                                    if (Math.abs(mm - cell.widthMm) > 1e-4) {
                                      onSetCellOverride(
                                        cell.ruleId,
                                        cell.layerName,
                                        mm,
                                        cellIsDiff ? cell.spacingMm : null
                                      );
                                    }
                                    return true;
                                  }}
                                  className="font-mono text-xs"
                                />
                              </div>

                              {cellIsDiff ? (
                                <div className="flex flex-col gap-0.5">
                                  <span className="text-[10px] text-muted-foreground">
                                    {cellIsBroadside ? `Sv (${unit})` : `S (${unit})`}
                                  </span>
                                  <StackupNumericInput
                                    value={formatDim(
                                      cell.spacingMm,
                                      unit,
                                      unit === "mm" ? 4 : 2
                                    )}
                                    onCommit={(raw) => {
                                      const mm = parseDimToMm(raw, unit);
                                      if (mm === null || mm <= 0 || mm > 10) return false;
                                      if (Math.abs(mm - cell.spacingMm) > 1e-4) {
                                        onSetCellOverride(
                                          cell.ruleId,
                                          cell.layerName,
                                          cell.widthMm,
                                          mm
                                        );
                                      }
                                      return true;
                                    }}
                                    className="font-mono text-xs"
                                  />
                                </div>
                              ) : null}

                              {cellIsCpw ? (
                                <div className="flex flex-col gap-0.5">
                                  <span className="text-[10px] text-muted-foreground">
                                    G ({unit})
                                  </span>
                                  <StackupNumericInput
                                    value={formatDim(
                                      layerOv?.coplanarGapMm ??
                                        cell.coplanarGapMm ??
                                        6.0 * MM_PER_MIL,
                                      unit,
                                      unit === "mm" ? 4 : 2
                                    )}
                                    onCommit={(raw) => {
                                      const mm = parseDimToMm(raw, unit);
                                      if (mm === null || mm <= 0 || mm > 10) return false;
                                      onSetRuleLayerOverride(rule.id, cell.layerName, {
                                        topology: cell.topology,
                                        coplanarGapMm: mm
                                      });
                                      return true;
                                    }}
                                    className="font-mono text-xs"
                                  />
                                </div>
                              ) : null}

                              {!cellIsDiff && !cellIsCpw ? (
                                <div className="flex flex-col gap-0.5">
                                  <span className="text-[10px] text-muted-foreground">
                                    Delay
                                  </span>
                                  <span className="flex flex-1 items-center font-mono text-[11px] text-muted-foreground">
                                    {cell.delayPsPerIn.toFixed(0)} ps/in
                                  </span>
                                </div>
                              ) : null}
                            </div>

                            {/* Desktop Solved Z + Error % + Warning */}
                            <div
                              className={cn(
                                "hidden flex-col items-end",
                                hasThreeInputs ? "xl:flex" : "sm:flex"
                              )}
                            >
                              {solvedZBlock}
                            </div>
                          </div>
                        );
                      })}
                    </div>
                  ) : null}
                </div>
              );
            })
          )}
        </div>
      </ScrollArea>
    </div>
  );
});
