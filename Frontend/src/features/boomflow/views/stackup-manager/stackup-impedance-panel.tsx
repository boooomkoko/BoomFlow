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
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue
} from "@/components/ui/select";
import { Switch } from "@/components/ui/switch";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import { SHADCN_ITEM_RADIUS } from "@/features/boomflow/constants";
import type {
  CellManualOverride,
  ImpedanceRuleConfig,
  ImpedanceTargetMode,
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

interface StackupImpedancePanelProps {
  unit: StackupDisplayUnit;
  rules: ImpedanceRuleConfig[];
  solverOptions: SolverOptions;
  overrides: CellManualOverride[];
  matrixResult: StackupSolveMatrixResult | null;
  solving: boolean;
  onUpdateRule: (id: string, patch: Partial<ImpedanceRuleConfig>) => void;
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

export const StackupImpedancePanel = memo(function StackupImpedancePanel({
  unit,
  rules,
  solverOptions,
  overrides,
  matrixResult,
  solving,
  onUpdateRule,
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
        enabled: true,
        createSpacingCset: true,
        spacingMultiplier: 3.0,
        description: ""
      });
    },
    [onAddRule, onUpdateRule, rules]
  );

  const handleAddCustomRule = useCallback(() => {
    onAddRule({
      id: `rule_${Date.now().toString(36)}`,
      name: `IMP_${rules.length + 1}`,
      mode: "differential",
      targetOhm: 100,
      preferredSpacingMm: 5.0 * MM_PER_MIL,
      spacingRatio: null,
      coplanarGapMm: null,
      topologyOverride: null,
      enabled: true,
      createSpacingCset: true,
      spacingMultiplier: 3.0,
      description: ""
    });
  }, [onAddRule, rules.length]);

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
    <div className="flex min-h-0 flex-1 flex-col gap-3">
      {/* Top Action Strip (uniform sm tier, no Input) */}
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

      {/* Collapsible 2D Field Solver & Fab Process Settings */}
      <Collapsible
        open={solverOpen}
        onOpenChange={setSolverOpen}
        className={cn("border border-border bg-muted/20", SHADCN_ITEM_RADIUS)}
      >
        <div className="flex items-center justify-between px-2.5 py-1.5">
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
              <Input
                key={`minW-${unit}-${solverOptions.minTraceWidthMm}`}
                defaultValue={formatDim(solverOptions.minTraceWidthMm, unit, 2)}
                onBlur={(e) => {
                  const mm = parseDimToMm(e.target.value, unit);
                  if (mm !== null && mm > 0) onUpdateSolverOptions({ minTraceWidthMm: mm });
                }}
                className="font-mono text-xs"
              />
            </div>
            <div className="flex flex-col gap-1">
              <span className="text-[11px] text-muted-foreground">
                {t("impedance.minSpace")} ({unit})
              </span>
              <Input
                key={`minS-${unit}-${solverOptions.minTraceSpaceMm}`}
                defaultValue={formatDim(solverOptions.minTraceSpaceMm, unit, 2)}
                onBlur={(e) => {
                  const mm = parseDimToMm(e.target.value, unit);
                  if (mm !== null && mm > 0) onUpdateSolverOptions({ minTraceSpaceMm: mm });
                }}
                className="font-mono text-xs"
              />
            </div>
            <div className="flex flex-col gap-1">
              <span className="text-[11px] text-muted-foreground">
                {t("impedance.gridStep")} (mil)
              </span>
              <Input
                key={`grid-${solverOptions.gridStepMil}`}
                defaultValue={String(solverOptions.gridStepMil)}
                onBlur={(e) => {
                  const v = Number.parseFloat(e.target.value);
                  if (Number.isFinite(v) && v >= 0.01 && v <= 1.0) {
                    onUpdateSolverOptions({ gridStepMil: v });
                  }
                }}
                className="font-mono text-xs"
              />
            </div>
            <div className="flex flex-col gap-1">
              <span className="text-[11px] text-muted-foreground">
                {t("impedance.etchAngle")} (°)
              </span>
              <Input
                key={`etch-${solverOptions.etchAngleDeg}`}
                defaultValue={String(solverOptions.etchAngleDeg)}
                onBlur={(e) => {
                  const v = Number.parseFloat(e.target.value);
                  if (Number.isFinite(v) && v >= 55 && v <= 90) {
                    onUpdateSolverOptions({ etchAngleDeg: v });
                  }
                }}
                className="font-mono text-xs"
              />
            </div>
          </div>

          <div className="mt-2.5 flex flex-wrap items-center justify-between gap-3">
            <label className="flex items-center gap-2 text-xs">
              <Switch
                checked={solverOptions.includeSolderMask}
                onCheckedChange={(checked) =>
                  onUpdateSolverOptions({ includeSolderMask: checked })
                }
              />
              <span>{t("impedance.solderMask")}</span>
            </label>
            <div className="flex items-center gap-2 text-xs">
              <span className="text-muted-foreground">{t("impedance.smDk")}</span>
              <Input
                key={`smdk-${solverOptions.solderMaskDk}`}
                defaultValue={String(solverOptions.solderMaskDk)}
                onBlur={(e) => {
                  const v = Number.parseFloat(e.target.value);
                  if (Number.isFinite(v) && v >= 1 && v <= 10) {
                    onUpdateSolverOptions({ solderMaskDk: v });
                  }
                }}
                className="w-16 font-mono text-xs"
              />
              <span className="text-muted-foreground">{t("impedance.tolerance")} %</span>
              <Input
                key={`tol-${solverOptions.tolerancePct}`}
                defaultValue={String(solverOptions.tolerancePct)}
                onBlur={(e) => {
                  const v = Number.parseFloat(e.target.value);
                  if (Number.isFinite(v) && v >= 1 && v <= 25) {
                    onUpdateSolverOptions({ tolerancePct: v });
                  }
                }}
                className="w-14 font-mono text-xs"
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

      {/* Main ScrollArea: Rule Configs + Per-Layer Solved Matrix */}
      <ScrollArea
        className={cn("min-h-0 flex-1 border border-border", SHADCN_ITEM_RADIUS)}
        viewportClassName="[&>div]:!block"
      >
        <div className="flex flex-col gap-2.5 p-2">
          {rules.length === 0 ? (
            <Empty>
              <EmptyTitle>{t("impedance.noEnabledRules")}</EmptyTitle>
              <EmptyDescription>{t("impedance.description")}</EmptyDescription>
            </Empty>
          ) : (
            rules.map((rule) => {
              const solved = cellsByRule.get(rule.id) ?? [];
              const isDiff = rule.mode === "differential";

              return (
                <div
                  key={rule.id}
                  className={cn(
                    "flex flex-col gap-2 border p-2.5 transition-opacity",
                    SHADCN_ITEM_RADIUS,
                    rule.enabled
                      ? "border-border bg-card"
                      : "border-border/50 bg-muted/20 opacity-65"
                  )}
                >
                  {/* Rule Header Controls (uniform default tier: Checkbox + Input + Select + Input + Icon Button) */}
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
                      className="w-28 font-mono text-xs font-semibold"
                      aria-label={t("impedance.ruleName")}
                    />
                    <Select
                      value={rule.mode}
                      onValueChange={(v) =>
                        onUpdateRule(rule.id, {
                          mode: v as ImpedanceTargetMode,
                          preferredSpacingMm:
                            v === "differential"
                              ? (rule.preferredSpacingMm ?? 5.0 * MM_PER_MIL)
                              : null
                        })
                      }
                    >
                      <SelectTrigger className="w-24 text-xs">
                        <SelectValue />
                      </SelectTrigger>
                      <SelectContent>
                        <SelectItem value="single_ended">
                          {t("impedance.modeSe")}
                        </SelectItem>
                        <SelectItem value="differential">
                          {t("impedance.modeDiff")}
                        </SelectItem>
                      </SelectContent>
                    </Select>

                    <Input
                      key={`${rule.id}-z-${rule.targetOhm}`}
                      defaultValue={String(rule.targetOhm)}
                      onBlur={(e) => {
                        const z = Number.parseFloat(e.target.value);
                        if (Number.isFinite(z) && z >= 15 && z <= 220) {
                          onUpdateRule(rule.id, { targetOhm: z });
                        }
                      }}
                      className="w-20 font-mono text-xs"
                      aria-label={t("impedance.targetZ")}
                    />
                    <span className="text-xs text-muted-foreground">Ω</span>

                    {isDiff ? (
                      <>
                        <span className="ml-1 text-[11px] text-muted-foreground">
                          S ({unit}):
                        </span>
                        <Input
                          key={`${rule.id}-s-${unit}-${rule.preferredSpacingMm ?? ""}`}
                          defaultValue={
                            rule.preferredSpacingMm
                              ? formatDim(rule.preferredSpacingMm, unit, 2)
                              : ""
                          }
                          placeholder="Auto"
                          onBlur={(e) => {
                            const raw = e.target.value.trim();
                            if (!raw) {
                              onUpdateRule(rule.id, { preferredSpacingMm: null });
                              return;
                            }
                            const mm = parseDimToMm(raw, unit);
                            if (mm !== null && mm > 0) {
                              onUpdateRule(rule.id, { preferredSpacingMm: mm });
                            }
                          }}
                          className="w-20 font-mono text-xs"
                        />
                      </>
                    ) : null}

                    <label className="ml-auto flex items-center gap-1.5 text-[11px] text-muted-foreground">
                      <Checkbox
                        checked={rule.createSpacingCset}
                        onCheckedChange={(v) =>
                          onUpdateRule(rule.id, { createSpacingCset: Boolean(v) })
                        }
                      />
                      <span>{t("impedance.autoScs")}</span>
                    </label>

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

                  {/* Per-Layer Solved Rows */}
                  {rule.enabled && solved.length > 0 ? (
                    <div className="flex flex-col gap-1 border-t border-border/60 pt-2">
                      {solved.map((cell) => {
                        const errAbs = Math.abs(cell.errorPct);
                        const errOk = errAbs <= solverOptions.tolerancePct;
                        const refText = [cell.refPlane1, cell.refPlane2]
                          .filter(Boolean)
                          .join(" / ");

                        return (
                          <div
                            key={`${cell.ruleId}-${cell.layerName}`}
                            className={cn(
                              "grid grid-cols-[minmax(88px,1fr)_minmax(76px,0.9fr)_minmax(76px,0.9fr)_minmax(90px,1fr)] items-center gap-2 bg-muted/25 px-2 py-1.5 text-xs",
                              SHADCN_ITEM_RADIUS
                            )}
                          >
                            {/* Layer + Ref + Topology */}
                            <div className="flex min-w-0 flex-col">
                              <div className="flex items-center gap-1">
                                <span className="truncate font-mono font-semibold">
                                  {cell.layerName}
                                </span>
                                {cell.isManualOverride ? (
                                  <Badge variant="outline" className="text-[10px]">
                                    {t("impedance.manualBadge")}
                                  </Badge>
                                ) : null}
                              </div>
                              <span className="truncate text-[10px] text-muted-foreground">
                                {t(`impedance.topologies.${cell.topology}`)} · {refText || "-"}
                              </span>
                            </div>

                            {/* Editable Width W */}
                            <div className="flex flex-col gap-0.5">
                              <span className="text-[10px] text-muted-foreground">
                                W ({unit})
                              </span>
                              <Input
                                key={`w-${cell.ruleId}-${cell.layerName}-${unit}-${cell.widthMm.toFixed(5)}`}
                                defaultValue={formatDim(cell.widthMm, unit, unit === "mm" ? 4 : 2)}
                                onBlur={(e) => {
                                  const mm = parseDimToMm(e.target.value, unit);
                                  if (mm !== null && mm > 0 && Math.abs(mm - cell.widthMm) > 1e-4) {
                                    onSetCellOverride(
                                      cell.ruleId,
                                      cell.layerName,
                                      mm,
                                      isDiff ? cell.spacingMm : null
                                    );
                                  }
                                }}
                                className="font-mono text-xs"
                              />
                            </div>

                            {/* Editable Diff Gap S (or Dash for SE) */}
                            <div className="flex flex-col gap-0.5">
                              <span className="text-[10px] text-muted-foreground">
                                {isDiff ? `S (${unit})` : "Delay"}
                              </span>
                              {isDiff ? (
                                <Input
                                  key={`s-${cell.ruleId}-${cell.layerName}-${unit}-${cell.spacingMm.toFixed(5)}`}
                                  defaultValue={formatDim(
                                    cell.spacingMm,
                                    unit,
                                    unit === "mm" ? 4 : 2
                                  )}
                                  onBlur={(e) => {
                                    const mm = parseDimToMm(e.target.value, unit);
                                    if (
                                      mm !== null &&
                                      mm > 0 &&
                                      Math.abs(mm - cell.spacingMm) > 1e-4
                                    ) {
                                      onSetCellOverride(
                                        cell.ruleId,
                                        cell.layerName,
                                        cell.widthMm,
                                        mm
                                      );
                                    }
                                  }}
                                  className="font-mono text-xs"
                                />
                              ) : (
                                <span className="font-mono text-[11px] text-muted-foreground">
                                  {cell.delayPsPerIn.toFixed(0)} ps/in
                                </span>
                              )}
                            </div>

                            {/* Solved Z + Error % + Warning */}
                            <div className="flex flex-col items-end">
                              <div className="flex items-center gap-1">
                                <span className="font-mono font-semibold">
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
