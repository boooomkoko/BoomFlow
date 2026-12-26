import { memo, useCallback, useEffect, useMemo, useState } from "react";
import { useTranslation } from "react-i18next";

import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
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
  const [topologyOverride, setTopologyOverride] = useState<string>("auto");
  const [targetOhm, setTargetOhm] = useState<string>("100");
  const [widthMm, setWidthMm] = useState<number>(4.5 * MM_PER_MIL);
  const [spacingMm, setSpacingMm] = useState<number>(5.0 * MM_PER_MIL);
  const [cpwGapMm, setCpwGapMm] = useState<number | null>(null);
  const [busy, setBusy] = useState(false);
  const [result, setResult] = useState<ImpedanceSolvedCell | null>(null);

  useEffect(() => {
    if (
      signalLayers.length > 0 &&
      !signalLayers.some((l) => l.name === layerName)
    ) {
      setLayerName(signalLayers[0].name);
    }
  }, [layerName, signalLayers]);

  const handleSolve = useCallback(async () => {
    if (!layerName || layers.length < 2) return;
    setBusy(true);
    try {
      const zNum = Number.parseFloat(targetOhm);
      const res = await boomflowApi.stackupSolveSingle({
        layers,
        layerName,
        mode,
        topologyOverride:
          topologyOverride === "auto"
            ? null
            : (topologyOverride as ImpedanceTopology),
        solveForWidth,
        targetOhm: Number.isFinite(zNum) && zNum > 5 ? zNum : 50,
        widthMm,
        spacingMm,
        coplanarGapMm: cpwGapMm,
        options: solverOptions
      });
      setResult(res);
      if (solveForWidth) {
        setWidthMm(res.widthMm);
        if (mode === "differential") {
          setSpacingMm(res.spacingMm);
        }
      }
    } catch {
      // Errors handled gracefully
    } finally {
      setBusy(false);
    }
  }, [
    cpwGapMm,
    layerName,
    layers,
    mode,
    solveForWidth,
    solverOptions,
    spacingMm,
    targetOhm,
    topologyOverride,
    widthMm
  ]);

  useEffect(() => {
    const timer = window.setTimeout(() => {
      void handleSolve();
    }, 150);
    return () => window.clearTimeout(timer);
  }, [handleSolve]);

  const handleAdopt = useCallback(() => {
    if (!result) return;
    const zRound = Math.round(result.targetOhm);
    const name = `${zRound}OHM${mode === "differential" ? "_DIFF" : ""}`;
    onAdoptRule({
      id: `rule_${Date.now().toString(36)}`,
      name,
      mode,
      targetOhm: result.targetOhm,
      preferredSpacingMm: mode === "differential" ? result.spacingMm : null,
      spacingRatio: null,
      coplanarGapMm: cpwGapMm,
      topologyOverride:
        topologyOverride === "auto"
          ? null
          : (topologyOverride as ImpedanceTopology),
      enabled: true,
      createSpacingCset: true,
      spacingMultiplier: 3.0,
      description: `Adopted from 2D Sandbox (${result.layerName})`
    });
  }, [cpwGapMm, mode, onAdoptRule, result, topologyOverride]);

  const isDiff = mode === "differential";

  return (
    <ScrollArea
      className={cn("min-h-0 flex-1 border border-border", SHADCN_ITEM_RADIUS)}
      viewportClassName="[&>div]:!block"
    >
      <div className="flex flex-col gap-3 p-3">
        {/* Mode & Direction toggles (uniform sm tier, no Input) */}
        <div className="flex flex-wrap items-center justify-between gap-2">
          <ToggleGroup
            type="single"
            size="sm"
            variant="outline"
            value={mode}
            onValueChange={(v) => {
              if (v === "single_ended" || v === "differential") {
                setMode(v);
                setTargetOhm(v === "differential" ? "100" : "50");
              }
            }}
          >
            <ToggleGroupItem value="single_ended">
              {t("impedance.modeSe")}
            </ToggleGroupItem>
            <ToggleGroupItem value="differential">
              {t("impedance.modeDiff")}
            </ToggleGroupItem>
          </ToggleGroup>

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

        {/* Inputs Grid (uniform default tier inside grid cells) */}
        <div className="grid grid-cols-2 gap-2.5 sm:grid-cols-3">
          <div className="flex flex-col gap-1">
            <span className="text-[11px] text-muted-foreground">
              {t("sandbox.layer")}
            </span>
            <Select value={layerName} onValueChange={setLayerName}>
              <SelectTrigger className="font-mono text-xs">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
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
              {t("sandbox.topology")}
            </span>
            <Select value={topologyOverride} onValueChange={setTopologyOverride}>
              <SelectTrigger className="text-xs">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value="auto">{t("sandbox.topoAuto")}</SelectItem>
                <SelectItem value="microstrip">
                  {t("impedance.topologies.microstrip")}
                </SelectItem>
                <SelectItem value="coated_microstrip">
                  {t("impedance.topologies.coated_microstrip")}
                </SelectItem>
                <SelectItem value="stripline">
                  {t("impedance.topologies.stripline")}
                </SelectItem>
                <SelectItem value="asymmetric_stripline">
                  {t("impedance.topologies.asymmetric_stripline")}
                </SelectItem>
                <SelectItem value="coplanar_microstrip">
                  {t("impedance.topologies.coplanar_microstrip")}
                </SelectItem>
                <SelectItem value="coplanar_stripline">
                  {t("impedance.topologies.coplanar_stripline")}
                </SelectItem>
              </SelectContent>
            </Select>
          </div>

          <div className="flex flex-col gap-1">
            <span className="text-[11px] text-muted-foreground">
              {t("sandbox.targetZ")}
            </span>
            <Input
              value={targetOhm}
              onChange={(e) => setTargetOhm(e.target.value)}
              className="font-mono text-xs"
            />
          </div>

          <div className="flex flex-col gap-1">
            <span className="text-[11px] text-muted-foreground">
              {t("sandbox.width")} ({unit})
            </span>
            <Input
              key={`sb-w-${unit}-${widthMm.toFixed(5)}-${solveForWidth}`}
              defaultValue={formatDim(widthMm, unit, unit === "mm" ? 4 : 2)}
              disabled={solveForWidth}
              onBlur={(e) => {
                const mm = parseDimToMm(e.target.value, unit);
                if (mm !== null && mm > 0) setWidthMm(mm);
              }}
              className="font-mono text-xs"
            />
          </div>

          {isDiff ? (
            <div className="flex flex-col gap-1">
              <span className="text-[11px] text-muted-foreground">
                {t("sandbox.spacing")} ({unit})
              </span>
              <Input
                key={`sb-s-${unit}-${spacingMm.toFixed(5)}`}
                defaultValue={formatDim(spacingMm, unit, unit === "mm" ? 4 : 2)}
                onBlur={(e) => {
                  const mm = parseDimToMm(e.target.value, unit);
                  if (mm !== null && mm > 0) setSpacingMm(mm);
                }}
                className="font-mono text-xs"
              />
            </div>
          ) : null}

          <div className="flex flex-col gap-1">
            <span className="text-[11px] text-muted-foreground">
              {t("sandbox.cpwgGap")} ({unit})
            </span>
            <Input
              key={`sb-g-${unit}-${cpwGapMm ?? ""}`}
              defaultValue={
                cpwGapMm !== null ? formatDim(cpwGapMm, unit, 2) : ""
              }
              placeholder="-"
              onBlur={(e) => {
                const raw = e.target.value.trim();
                if (!raw) {
                  setCpwGapMm(null);
                  return;
                }
                const mm = parseDimToMm(raw, unit);
                if (mm !== null && mm > 0) setCpwGapMm(mm);
              }}
              className="font-mono text-xs"
            />
          </div>
        </div>

        {/* Action Strip (uniform sm tier, no Input) */}
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex items-center gap-1.5">
            <Button
              variant="outline"
              size="sm"
              onClick={() => void handleSolve()}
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
          {result ? (
            <Badge variant="outline" className="font-mono">
              {t(`impedance.topologies.${result.topology}`)} ·{" "}
              {[result.refPlane1, result.refPlane2].filter(Boolean).join(" / ")}
            </Badge>
          ) : null}
        </div>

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
              <span className="text-[11px] text-muted-foreground">
                {isDiff ? t("sandbox.metricZdiff") : t("sandbox.metricZ0")}
              </span>
              <span className="font-mono text-lg font-bold text-primary">
                {result.achievedOhm.toFixed(2)} Ω
              </span>
              <span className="font-mono text-[10px] text-muted-foreground">
                W = {formatDim(result.widthMm, unit, unit === "mm" ? 4 : 2)} {unit}
                {isDiff
                  ? ` · S = ${formatDim(result.spacingMm, unit, unit === "mm" ? 4 : 2)} ${unit}`
                  : ""}
              </span>
            </div>

            {isDiff ? (
              <>
                <div
                  className={cn(
                    "flex flex-col gap-0.5 border border-border bg-muted/25 p-2.5",
                    SHADCN_ITEM_RADIUS
                  )}
                >
                  <span className="text-[11px] text-muted-foreground">
                    {t("sandbox.metricZodd")} / {t("sandbox.metricZeven")}
                  </span>
                  <span className="font-mono text-sm font-semibold">
                    {result.zoddOhm.toFixed(1)} / {result.zevenOhm.toFixed(1)} Ω
                  </span>
                  <span className="font-mono text-[10px] text-muted-foreground">
                    {t("sandbox.metricZcomm")}: {result.zcommOhm.toFixed(1)} Ω
                  </span>
                </div>

                <div
                  className={cn(
                    "flex flex-col gap-0.5 border border-border bg-muted/25 p-2.5",
                    SHADCN_ITEM_RADIUS
                  )}
                >
                  <span className="text-[11px] text-muted-foreground">
                    {t("sandbox.metricCoupling")}
                  </span>
                  <span className="font-mono text-sm font-semibold">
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
                "flex flex-col gap-0.5 border border-border bg-muted/25 p-2.5",
                SHADCN_ITEM_RADIUS
              )}
            >
              <span className="text-[11px] text-muted-foreground">
                {t("sandbox.metricErEff")}
              </span>
              <span className="font-mono text-sm font-semibold">
                {result.erEff.toFixed(3)}
              </span>
              <span className="font-mono text-[10px] text-muted-foreground">
                {t("sandbox.metricDelay")}: {result.delayPsPerIn.toFixed(1)} ps/in
              </span>
            </div>

            <div
              className={cn(
                "flex flex-col gap-0.5 border border-border bg-muted/25 p-2.5",
                SHADCN_ITEM_RADIUS
              )}
            >
              <span className="text-[11px] text-muted-foreground">
                {t("sandbox.metricDelay")} (mm)
              </span>
              <span className="font-mono text-sm font-semibold">
                {result.delayPsPerMm.toFixed(2)} ps/mm
              </span>
            </div>

            <div
              className={cn(
                "flex flex-col gap-0.5 border border-border bg-muted/25 p-2.5",
                SHADCN_ITEM_RADIUS
              )}
            >
              <span className="text-[11px] text-muted-foreground">
                {t("sandbox.metricL")} / {t("sandbox.metricC")}
              </span>
              <span className="font-mono text-sm font-semibold">
                {result.lNhPerIn.toFixed(2)} nH/in · {result.cPfPerIn.toFixed(2)} pF/in
              </span>
            </div>
          </div>
        ) : null}
      </div>
    </ScrollArea>
  );
});
