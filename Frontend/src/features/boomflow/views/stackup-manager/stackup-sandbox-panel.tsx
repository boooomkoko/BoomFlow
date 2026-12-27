import { memo, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";

import { Alert, AlertDescription } from "@/components/ui/alert";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { IconPlaceholder } from "@/components/ui/icons/icon-placeholder";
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
import { boomflowApi } from "@/features/boomflow/api/boomflow-api";
import { SHADCN_ITEM_RADIUS } from "@/features/boomflow/constants";
import type {
  ImpedanceRuleConfig,
  ImpedanceSolvedCell,
  ImpedanceTargetMode,
  ImpedanceTopology,
  SolverOptions,
  StackupLayer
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
  findSi9000Model,
  isBroadsideTopology,
  isCpwTopology,
  StructureDiagramSvg
} from "./stackup-structure-diagrams";
import { StackupStructurePicker } from "./stackup-structure-picker";

interface StackupSandboxPanelProps {
  unit: StackupDisplayUnit;
  layers: StackupLayer[];
  solverOptions: SolverOptions;
  onAdoptRule: (rule: ImpedanceRuleConfig) => void;
}

export const StackupSandboxPanel = memo(function StackupSandboxPanel({
  unit,
  layers,
  solverOptions,
  onAdoptRule
}: StackupSandboxPanelProps) {
  const { t } = useTranslation("stackup-manager");

  const signalLayers = useMemo(
    () => layers.filter((l) => l.role === "signal"),
    [layers]
  );

  const [layerName, setLayerName] = useState<string>(
    () => signalLayers[0]?.name ?? "TOP"
  );
  const [mode, setMode] = useState<ImpedanceTargetMode>("differential");
  const [solveForWidth, setSolveForWidth] = useState<boolean>(true);
  const [topologyOverride, setTopologyOverride] =
    useState<ImpedanceTopology | null>(null);
  const [targetOhm, setTargetOhm] = useState<number>(100);
  const [widthMm, setWidthMm] = useState<number>(4.5 * MM_PER_MIL);
  const [spacingMm, setSpacingMm] = useState<number>(5.0 * MM_PER_MIL);
  const [cpwGapMm, setCpwGapMm] = useState<number | null>(null);
  const [busy, setBusy] = useState(false);
  const [result, setResult] = useState<ImpedanceSolvedCell | null>(null);

  const solveSeqRef = useRef(0);
  const latestWidthRef = useRef(widthMm);
  latestWidthRef.current = widthMm;

  useEffect(() => {
    if (
      signalLayers.length > 0 &&
      !signalLayers.some((l) => l.name === layerName)
    ) {
      setLayerName(signalLayers[0].name);
    }
  }, [layerName, signalLayers]);

  // Execute BEM solve without creating a feedback loop when reverse mode updates widthMm
  const runSolve = useCallback(
    async (explicitWidthMm?: number) => {
      if (!layerName || layers.length < 2) return;
      const seq = ++solveSeqRef.current;
      setBusy(true);
      try {
        const effMode: ImpedanceTargetMode = isBroadsideTopology(topologyOverride)
          ? "differential"
          : mode;
        const res = await boomflowApi.stackupSolveSingle({
          layers,
          layerName,
          mode: effMode,
          topologyOverride,
          solveForWidth,
          targetOhm: Number.isFinite(targetOhm) && targetOhm > 5 ? targetOhm : 50,
          widthMm: explicitWidthMm ?? latestWidthRef.current,
          spacingMm,
          coplanarGapMm: cpwGapMm,
          options: solverOptions
        });
        if (solveSeqRef.current !== seq) return;
        setResult(res);
        if (solveForWidth) {
          latestWidthRef.current = res.widthMm;
          setWidthMm(res.widthMm);
        }
      } catch {
        // Errors handled gracefully
      } finally {
        if (solveSeqRef.current === seq) {
          setBusy(false);
        }
      }
    },
    [
      cpwGapMm,
      layerName,
      layers,
      mode,
      solveForWidth,
      solverOptions,
      spacingMm,
      targetOhm,
      topologyOverride
    ]
  );

  // Trigger solve automatically on parameter changes (widthMm only triggers in forward mode!)
  const forwardWidthTrigger = solveForWidth ? 0 : widthMm;
  useEffect(() => {
    const timer = window.setTimeout(() => {
      void runSolve(solveForWidth ? undefined : forwardWidthTrigger);
    }, 140);
    return () => window.clearTimeout(timer);
  }, [forwardWidthTrigger, runSolve, solveForWidth]);

  const handleStructureSelect = useCallback(
    ({
      mode: nextMode,
      topologyOverride: nextTopo
    }: {
      mode: ImpedanceTargetMode;
      topologyOverride: ImpedanceTopology | null;
    }) => {
      const nextIsDiff =
        nextMode === "differential" || isBroadsideTopology(nextTopo);
      const prevWasCpw = isCpwTopology(topologyOverride);
      const nextIsCpw = isCpwTopology(nextTopo);
      setMode(nextIsDiff ? "differential" : "single_ended");
      setTopologyOverride(nextTopo);
      if (nextIsDiff !== (mode === "differential")) {
        setTargetOhm(nextIsDiff ? 100 : 50);
      }
      if (nextIsCpw && cpwGapMm === null) {
        setCpwGapMm(6.0 * MM_PER_MIL);
      } else if (prevWasCpw && !nextIsCpw) {
        setCpwGapMm(null);
      }
    },
    [cpwGapMm, mode, topologyOverride]
  );

  const handleAdopt = useCallback(() => {
    if (!result) return;
    const effectiveTarget = solveForWidth
      ? result.targetOhm
      : Math.max(15, Math.min(220, Math.round(result.achievedOhm * 2) / 2));
    const zLabel = Number.isInteger(effectiveTarget)
      ? String(effectiveTarget)
      : effectiveTarget.toFixed(1).replace(".", "_");
    const isDiffResult =
      result.mode === "differential" || isBroadsideTopology(result.topology);
    const name = `${zLabel}OHM${isDiffResult ? "_DIFF" : ""}`;
    const effCpwGap = result.coplanarGapMm ?? cpwGapMm;
    const layerOverrides: ImpedanceRuleConfig["layerOverrides"] =
      topologyOverride || (effCpwGap !== null && effCpwGap > 0)
        ? {
            [result.layerName]: {
              topology: result.topology,
              coplanarGapMm: isCpwTopology(result.topology) ? effCpwGap : null
            }
          }
        : {};
    onAdoptRule({
      id: `rule_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 5)}`,
      name,
      mode: isDiffResult ? "differential" : "single_ended",
      targetOhm: effectiveTarget,
      preferredSpacingMm: isDiffResult ? result.spacingMm : null,
      spacingRatio: null,
      coplanarGapMm: null,
      topologyOverride: null,
      layerOverrides,
      enabled: true,
      createSpacingCset: true,
      spacingMultiplier: 3.0,
      description: `Adopted from 2D Sandbox (${result.layerName})`
    });
  }, [cpwGapMm, onAdoptRule, result, solveForWidth, topologyOverride]);

  const isBroadside = isBroadsideTopology(topologyOverride);
  const isDiff = isBroadside || mode === "differential";
  const displayTopo: ImpedanceTopology =
    topologyOverride ?? result?.topology ?? "coated_microstrip";
  const activeSpec = findSi9000Model(displayTopo, isDiff ? "differential" : "single_ended");
  const errOk = result
    ? Math.abs(result.errorPct) <= solverOptions.tolerancePct
    : true;

  return (
    <ScrollArea
      className="min-h-0 flex-1"
      viewportClassName="[&>div]:!block [&>div]:!min-w-0"
    >
      <div className="flex min-w-0 flex-col gap-3 p-1">
        {/* Top Row: Si9000 Structure Picker + Direction Toggle */}
        <div className="flex flex-wrap items-center justify-between gap-2">
          <StackupStructurePicker
            mode={mode}
            topologyOverride={topologyOverride}
            previewTopology={result?.topology}
            size="sm"
            className="min-w-[180px] max-w-full flex-1 sm:max-w-[260px]"
            onSelect={handleStructureSelect}
          />

          <ToggleGroup
            type="single"
            size="sm"
            variant="outline"
            value={solveForWidth ? "reverse" : "forward"}
            onValueChange={(v) => {
              if (v === "reverse") setSolveForWidth(true);
              if (v === "forward") setSolveForWidth(false);
            }}
          >
            <ToggleGroupItem value="reverse">
              {t("sandbox.dirReverse")}
            </ToggleGroupItem>
            <ToggleGroupItem value="forward">
              {t("sandbox.dirForward")}
            </ToggleGroupItem>
          </ToggleGroup>
        </div>

        {/* Polar Si9000 Live Cross-Section Schematic Banner */}
        <div
          className={cn(
            "flex flex-col items-center justify-between gap-2 bg-muted/35 px-3 py-2 sm:flex-row",
            SHADCN_ITEM_RADIUS
          )}
        >
          <StructureDiagramSvg
            topology={displayTopo}
            mode={isDiff ? "differential" : "single_ended"}
            size="large"
            className="h-24 w-56 shrink-0"
            annotations={
              result
                ? {
                    w: `${formatDim(result.widthMm, unit, unit === "mm" ? 3 : 2)}`,
                    s: isDiff
                      ? `${formatDim(result.spacingMm, unit, unit === "mm" ? 3 : 2)}`
                      : undefined,
                    g: result.coplanarGapMm
                      ? `${formatDim(result.coplanarGapMm, unit, 2)}`
                      : undefined,
                    er: result.erEff.toFixed(2)
                  }
                : undefined
            }
          />
          <div className="flex min-w-0 flex-1 flex-col items-center gap-1 text-center sm:items-start sm:text-left">
            <div className="flex flex-wrap items-center justify-center gap-1.5 sm:justify-start">
              <span className="text-xs font-semibold text-foreground">
                {activeSpec
                  ? t(`si9000.models.${activeSpec.i18nKey}`)
                  : t(`impedance.topologies.${displayTopo}`)}
              </span>
              <Badge variant={isDiff ? "secondary" : "outline"}>
                {isDiff ? "Diff" : "SE"}
              </Badge>
            </div>
            {activeSpec ? (
              <span className="font-mono text-[11px] text-muted-foreground">
                Polar Si9000 · {activeSpec.polarName}
              </span>
            ) : null}
            {result ? (
              <span className="max-w-full truncate font-mono text-[11px] text-muted-foreground">
                {result.layerName}
                {result.refPlane1 || result.refPlane2
                  ? ` · Ref: ${[result.refPlane1, result.refPlane2].filter(Boolean).join(" / ")}`
                  : ""}
              </span>
            ) : null}
          </div>
        </div>

        {/* Inputs Grid (uniform default tier, full-width controls inside every cell) */}
        <div className="grid grid-cols-2 gap-2.5 sm:grid-cols-3">
          <div className="flex flex-col gap-1">
            <span className="text-[11px] text-muted-foreground">
              {t("sandbox.layer")}
            </span>
            <Select value={layerName} onValueChange={setLayerName}>
              <SelectTrigger className="w-full font-mono text-xs">
                <SelectValue />
              </SelectTrigger>
              <SelectContent position="popper">
                {signalLayers.map((l) => (
                  <SelectItem key={l.id} value={l.name}>
                    {l.name}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          </div>

          <div className="flex flex-col gap-1">
            <span className="text-[11px] text-muted-foreground">
              {t("sandbox.targetZ")}
            </span>
            <StackupNumericInput
              value={String(targetOhm)}
              disabled={!solveForWidth}
              onCommit={(raw) => {
                const z = Number.parseFloat(raw.trim());
                if (!Number.isFinite(z) || z < 10 || z > 250) return false;
                setTargetOhm(z);
                return true;
              }}
              className="font-mono text-xs"
            />
          </div>

          <div className="flex flex-col gap-1">
            <span className="text-[11px] text-muted-foreground">
              {t("sandbox.width")} ({unit})
            </span>
            <StackupNumericInput
              value={formatDim(widthMm, unit, unit === "mm" ? 4 : 2)}
              disabled={solveForWidth}
              onCommit={(raw) => {
                const mm = parseDimToMm(raw, unit);
                if (mm === null || mm <= 0 || mm > 10) return false;
                setWidthMm(mm);
                return true;
              }}
              className="font-mono text-xs"
            />
          </div>

          {isDiff ? (
            <div className="flex flex-col gap-1">
              <span className="text-[11px] text-muted-foreground">
                {isBroadside ? t("sandbox.broadsideGap") : t("sandbox.spacing")} ({unit})
              </span>
              <StackupNumericInput
                value={formatDim(spacingMm, unit, unit === "mm" ? 4 : 2)}
                onCommit={(raw) => {
                  const mm = parseDimToMm(raw, unit);
                  if (mm === null || mm <= 0 || mm > 10) return false;
                  setSpacingMm(mm);
                  return true;
                }}
                className="font-mono text-xs"
              />
            </div>
          ) : null}

          {!isBroadside ? (
            <div className="flex flex-col gap-1">
              <span className="truncate text-[11px] text-muted-foreground">
                {t("sandbox.cpwgGap")} ({unit})
              </span>
              <StackupNumericInput
                value={cpwGapMm !== null ? formatDim(cpwGapMm, unit, unit === "mm" ? 3 : 2) : ""}
                placeholder="-"
                onCommit={(raw) => {
                  const cleaned = raw.trim();
                  if (!cleaned) {
                    setCpwGapMm(null);
                    return true;
                  }
                  const mm = parseDimToMm(cleaned, unit);
                  if (mm === null || mm <= 0 || mm > 10) return false;
                  setCpwGapMm(mm);
                  return true;
                }}
                className="font-mono text-xs"
              />
            </div>
          ) : null}
        </div>

        {/* Action Strip (uniform sm tier, no Input) */}
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex items-center gap-1.5">
            <Button
              variant="outline"
              size="sm"
              onClick={() => void runSolve()}
              disabled={busy}
            >
              <IconPlaceholder
                lucide="Calculator"
                hugeicons="Calculator01Icon"
                remixicon="RiCalculatorLine"
              />
              {t("sandbox.compute")}
            </Button>
            <Button
              variant="secondary"
              size="sm"
              onClick={handleAdopt}
              disabled={!result}
            >
              <IconPlaceholder
                lucide="Plus"
                hugeicons="PlusSignIcon"
                remixicon="RiAddLine"
              />
              {t("sandbox.adoptRule")}
            </Button>
          </div>
        </div>

        {/* Solver Clamping / Tolerance Warning */}
        {result?.warning ? (
          <Alert>
            <IconPlaceholder
              lucide="AlertTriangle"
              hugeicons="Alert02Icon"
              remixicon="RiAlertLine"
              className="text-amber-600 dark:text-amber-400"
            />
            <AlertDescription className="text-xs text-amber-700 dark:text-amber-300">
              {result.warning}
            </AlertDescription>
          </Alert>
        ) : null}

        <Separator />

        {/* Live EM Result Cards */}
        {result ? (
          <div className="grid grid-cols-2 gap-2 sm:grid-cols-3">
            <div
              className={cn(
                "flex flex-col gap-0.5 border border-primary/40 bg-primary/5 p-2.5",
                SHADCN_ITEM_RADIUS
              )}
            >
              <div className="flex items-center justify-between gap-1">
                <span className="text-[11px] text-muted-foreground">
                  {isDiff ? t("sandbox.metricZdiff") : t("sandbox.metricZ0")}
                </span>
                {solveForWidth ? (
                  <Badge variant={errOk ? "secondary" : "destructive"}>
                    {result.errorPct >= 0 ? "+" : ""}
                    {result.errorPct.toFixed(1)}%
                  </Badge>
                ) : null}
              </div>
              <span className="whitespace-nowrap font-mono text-lg font-bold text-primary tabular-nums">
                {result.achievedOhm.toFixed(2)} Ω
              </span>
              <span className="font-mono text-[10px] text-muted-foreground">
                W = {formatDim(result.widthMm, unit, unit === "mm" ? 4 : 2)} {unit}
                {isDiff
                  ? ` · ${isBroadside ? "Sv" : "S"} = ${formatDim(result.spacingMm, unit, unit === "mm" ? 4 : 2)} ${unit}`
                  : ""}
                {result.coplanarGapMm
                  ? ` · G = ${formatDim(result.coplanarGapMm, unit, 2)} ${unit}`
                  : ""}
              </span>
            </div>

            {isDiff ? (
              <>
                <div
                  className={cn(
                    "flex flex-col gap-0.5 bg-muted/35 p-2.5",
                    SHADCN_ITEM_RADIUS
                  )}
                >
                  <span className="truncate text-[11px] text-muted-foreground">
                    {t("sandbox.metricZodd")} / {t("sandbox.metricZeven")}
                  </span>
                  <span className="whitespace-nowrap font-mono text-sm font-semibold tabular-nums">
                    {result.zoddOhm.toFixed(1)} / {result.zevenOhm.toFixed(1)} Ω
                  </span>
                  <span className="font-mono text-[10px] text-muted-foreground">
                    {t("sandbox.metricZcomm")}: {result.zcommOhm.toFixed(1)} Ω
                  </span>
                </div>

                <div
                  className={cn(
                    "flex flex-col gap-0.5 bg-muted/35 p-2.5",
                    SHADCN_ITEM_RADIUS
                  )}
                >
                  <span className="text-[11px] text-muted-foreground">
                    {t("sandbox.metricCoupling")}
                  </span>
                  <span className="font-mono text-sm font-semibold tabular-nums">
                    {result.couplingPct.toFixed(2)} %
                  </span>
                  <span className="font-mono text-[10px] text-muted-foreground">
                    Z0 ≈ {result.z0Ohm.toFixed(1)} Ω
                  </span>
                </div>
              </>
            ) : null}

            <div
              className={cn(
                "flex flex-col gap-0.5 bg-muted/35 p-2.5",
                SHADCN_ITEM_RADIUS
              )}
            >
              <span className="text-[11px] text-muted-foreground">
                {t("sandbox.metricErEff")}
              </span>
              <span className="font-mono text-sm font-semibold tabular-nums">
                {result.erEff.toFixed(3)}
              </span>
              <span className="font-mono text-[10px] text-muted-foreground">
                {t("sandbox.metricDelay")}: {result.delayPsPerIn.toFixed(1)} ps/in
              </span>
            </div>

            <div
              className={cn(
                "flex flex-col gap-0.5 bg-muted/35 p-2.5",
                SHADCN_ITEM_RADIUS
              )}
            >
              <span className="text-[11px] text-muted-foreground">
                {t("sandbox.metricDelay")} (mm)
              </span>
              <span className="font-mono text-sm font-semibold tabular-nums">
                {result.delayPsPerMm.toFixed(2)} ps/mm
              </span>
            </div>

            <div
              className={cn(
                "flex flex-col gap-0.5 bg-muted/35 p-2.5",
                SHADCN_ITEM_RADIUS
              )}
            >
              <span className="text-[11px] text-muted-foreground">
                {t("sandbox.metricL")} / {t("sandbox.metricC")}
              </span>
              <span className="font-mono text-sm font-semibold tabular-nums">
                {result.lNhPerIn.toFixed(2)} nH/in · {result.cPfPerIn.toFixed(2)} pF/in
              </span>
            </div>
          </div>
        ) : null}
      </div>
    </ScrollArea>
  );
});
