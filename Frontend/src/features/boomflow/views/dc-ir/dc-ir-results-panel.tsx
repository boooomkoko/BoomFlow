import { useState } from "react";
import { useTranslation } from "react-i18next";

import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { IconPlaceholder } from "@/components/ui/icons/icon-placeholder";
import { ScrollArea } from "@/components/ui/scroll-area";
import { Separator } from "@/components/ui/separator";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { SHADCN_ITEM_RADIUS } from "@/features/boomflow/constants";
import type {
  DcIrHotspot,
  DcIrSolveResult,
  DcIrViaResult
} from "@/features/boomflow/generated";
import type { DcIrBaselineSnapshot } from "@/features/boomflow/stores/dc-ir-store";
import { cn } from "@/lib/utils";

interface DcIrResultsPanelProps {
  result: DcIrSolveResult;
  baseline: DcIrBaselineSnapshot | null;
  allegroReady: boolean;
  selectedViaId: string | null;
  selectedHotspotId: string | null;
  onSelectVia: (via: DcIrViaResult) => void;
  onSelectHotspot: (hs: DcIrHotspot) => void;
  onFocusPoint: (xMm: number, yMm: number, layerName: string) => void;
  onLockBaseline: () => void;
  onClearBaseline: () => void;
  onExportReport: () => void;
}

function StatusBadge({ status, t }: { status: string; t: (k: string) => string }) {
  if (status === "fail") {
    return (
      <Badge variant="destructive" className="text-[10px]">
        {t("results.statusFail")}
      </Badge>
    );
  }
  if (status === "warn") {
    return (
      <Badge
        variant="outline"
        className="border-amber-500/40 bg-amber-500/15 text-amber-700 dark:text-amber-300 text-[10px]"
      >
        {t("results.statusWarn")}
      </Badge>
    );
  }
  return (
    <Badge
      variant="outline"
      className="border-emerald-500/40 bg-emerald-500/15 text-emerald-700 dark:text-emerald-300 text-[10px]"
    >
      {t("results.statusPass")}
    </Badge>
  );
}

function DeltaPill({ before, after, unit }: { before: number; after: number; unit: string }) {
  const diff = after - before;
  const pct = Math.abs(before) > 1e-6 ? (diff / before) * 100 : 0;
  const improved = diff < -1e-4;
  const worse = diff > 1e-4;
  return (
    <span
      className={cn(
        "font-mono text-[11px]",
        improved
          ? "text-emerald-600 dark:text-emerald-400"
          : worse
            ? "text-rose-600 dark:text-rose-400"
            : "text-muted-foreground"
      )}
    >
      {before.toFixed(1)} → {after.toFixed(1)} {unit} ({diff >= 0 ? "+" : ""}
      {pct.toFixed(1)}%)
    </span>
  );
}

export function DcIrResultsPanel({
  result,
  baseline,
  allegroReady,
  selectedViaId,
  selectedHotspotId,
  onSelectVia,
  onSelectHotspot,
  onFocusPoint,
  onLockBaseline,
  onClearBaseline,
  onExportReport
}: DcIrResultsPanelProps) {
  const { t } = useTranslation("dc-ir");
  const [subTab, setSubTab] = useState<"overview" | "vias" | "hotspots" | "terminals">("overview");
  const { summary, verification } = result;

  return (
    <Card size="sm" className="flex min-h-0 flex-1 flex-col">
      <CardHeader className="gap-2">
        <div className="flex items-center justify-between gap-2">
          <CardTitle className="flex items-center gap-1.5 whitespace-nowrap text-sm">
            <IconPlaceholder
              lucide="ShieldCheck"
              hugeicons="Shield01Icon"
              remixicon="RiShieldCheckLine"
              className="size-4 shrink-0 text-primary"
            />
            <span>{t("tabs.results")}</span>
          </CardTitle>
          <StatusBadge status={summary.overallStatus} t={t} />
        </div>
        <div className="flex items-center gap-1.5">
          <Button size="xs" variant="outline" className="flex-1" onClick={onLockBaseline}>
            {t("results.baselineLock")}
          </Button>
          <Button size="xs" variant="outline" className="flex-1" onClick={onExportReport}>
            {t("results.exportReport")}
          </Button>
        </div>
      </CardHeader>

      <CardContent className="flex min-h-0 flex-1 flex-col gap-2.5">
        <Tabs
          value={subTab}
          onValueChange={(v) => setSubTab(v as typeof subTab)}
          className="flex min-h-0 flex-1 flex-col gap-2.5"
        >
          <TabsList className="grid w-full grid-cols-4">
            <TabsTrigger value="overview" className="text-xs">
              {t("results.tabOverview")}
            </TabsTrigger>
            <TabsTrigger value="vias" className="text-xs">
              {t("results.tabVias")} ({result.vias.length})
            </TabsTrigger>
            <TabsTrigger value="hotspots" className="text-xs">
              {t("results.tabHotspots")} ({result.hotspots.length})
            </TabsTrigger>
            <TabsTrigger value="terminals" className="text-xs">
              {t("results.tabTerminals")}
            </TabsTrigger>
          </TabsList>

          {/* 1. Overview & Runtime Physics Self-Verification */}
          <TabsContent value="overview" className="mt-0 flex min-h-0 flex-1 flex-col">
            <ScrollArea className="min-h-0 flex-1" viewportClassName="max-h-full [&>div]:!block">
              <div className="flex flex-col gap-3 p-0.5 pr-2">
                {/* 6 Core KPI Grid */}
                <div className="grid grid-cols-2 gap-2">
                  <div className={cn("border border-border bg-muted/20 p-2.5", SHADCN_ITEM_RADIUS)}>
                    <div className="text-[11px] text-muted-foreground">{t("results.kpiMaxDrop")}</div>
                    <div className="mt-0.5 font-mono text-base font-semibold tabular-nums">
                      {summary.maxIrDropMv.toFixed(2)} mV
                    </div>
                    <div className="font-mono text-[11px] text-muted-foreground">
                      {summary.maxIrDropPct.toFixed(2)}% of {summary.nominalVoltageV.toFixed(2)}V
                    </div>
                  </div>
                  <div className={cn("border border-border bg-muted/20 p-2.5", SHADCN_ITEM_RADIUS)}>
                    <div className="text-[11px] text-muted-foreground">{t("results.kpiMaxJ")}</div>
                    <div className="mt-0.5 font-mono text-base font-semibold tabular-nums">
                      {summary.maxJAPerMm2.toFixed(1)} A/mm²
                    </div>
                    <div className="font-mono text-[11px] text-muted-foreground">
                      I_total {summary.totalSinkCurrentA.toFixed(2)} A
                    </div>
                  </div>
                  <div className={cn("border border-border bg-muted/20 p-2.5", SHADCN_ITEM_RADIUS)}>
                    <div className="text-[11px] text-muted-foreground">{t("results.kpiMaxTemp")}</div>
                    <div className="mt-0.5 font-mono text-base font-semibold tabular-nums">
                      +{summary.maxTempRiseC.toFixed(1)} °C
                    </div>
                    <div className="font-mono text-[11px] text-muted-foreground">
                      Peak {summary.peakBoardTempC.toFixed(1)} °C
                    </div>
                  </div>
                  <div className={cn("border border-border bg-muted/20 p-2.5", SHADCN_ITEM_RADIUS)}>
                    <div className="text-[11px] text-muted-foreground">{t("results.kpiPowerLoss")}</div>
                    <div className="mt-0.5 font-mono text-base font-semibold tabular-nums">
                      {summary.totalPowerLossMw.toFixed(1)} mW
                    </div>
                    <div className="font-mono text-[11px] text-muted-foreground">
                      R_eff {summary.effectivePathResistanceMohm.toFixed(2)} mΩ
                    </div>
                  </div>
                </div>

                {/* Before / After Baseline Diff Card */}
                {baseline && (
                  <div
                    className={cn(
                      "flex flex-col gap-1.5 border border-primary/40 bg-primary/5 p-2.5",
                      SHADCN_ITEM_RADIUS
                    )}
                  >
                    <div className="flex items-center justify-between gap-2">
                      <span className="text-xs font-semibold text-primary">
                        {t("results.baselineTitle")}
                      </span>
                      <Button size="xs" variant="ghost" onClick={onClearBaseline}>
                        {t("results.baselineClear")}
                      </Button>
                    </div>
                    <div className="flex items-center justify-between text-xs">
                      <span className="text-muted-foreground">{t("results.kpiMaxDrop")}</span>
                      <DeltaPill
                        before={baseline.maxIrDropMv}
                        after={summary.maxIrDropMv}
                        unit="mV"
                      />
                    </div>
                    <div className="flex items-center justify-between text-xs">
                      <span className="text-muted-foreground">{t("results.kpiPowerLoss")}</span>
                      <DeltaPill
                        before={baseline.totalPowerLossMw}
                        after={summary.totalPowerLossMw}
                        unit="mW"
                      />
                    </div>
                    <div className="flex items-center justify-between text-xs">
                      <span className="text-muted-foreground">{t("results.kpiOverloadVias")}</span>
                      <span className="font-mono text-[11px]">
                        {baseline.overloadedViaCount} → {summary.overloadedViaCount}
                      </span>
                    </div>
                  </div>
                )}

                {/* Runtime Physics Self-Verification Card */}
                <div className={cn("flex flex-col gap-2 border border-border p-2.5", SHADCN_ITEM_RADIUS)}>
                  <div className="flex items-center justify-between gap-2">
                    <span className="text-xs font-semibold">{t("results.verificationTitle")}</span>
                    <Badge
                      variant="outline"
                      className={cn(
                        "text-[10px]",
                        verification.kclErrorPct < 0.05 && verification.convergenceStatus !== "marginal"
                          ? "border-emerald-500/40 bg-emerald-500/10 text-emerald-700 dark:text-emerald-300"
                          : "border-amber-500/40 bg-amber-500/10 text-amber-700 dark:text-amber-300"
                      )}
                    >
                      {summary.solveMs} ms · {summary.totalDof.toLocaleString()} DOF
                    </Badge>
                  </div>
                  <div className="grid grid-cols-1 gap-1 text-xs">
                    <div className="flex items-center justify-between">
                      <span className="text-muted-foreground">{t("results.kclError")}</span>
                      <span className="font-mono font-medium">
                        {verification.kclErrorPct.toExponential(2)} %
                      </span>
                    </div>
                    <div className="flex items-center justify-between">
                      <span className="text-muted-foreground">{t("results.powerError")}</span>
                      <span className="font-mono font-medium">
                        {verification.powerBalanceErrorPct.toExponential(2)} %
                      </span>
                    </div>
                    <div className="flex items-center justify-between">
                      <span className="text-muted-foreground">{t("results.linearResidual")}</span>
                      <span className="font-mono text-[11px]">
                        {verification.linearResidual.toExponential(1)} ({verification.pcgIterations} it)
                      </span>
                    </div>
                    {verification.convergenceChecked &&
                      verification.meshConvergenceDiffPct !== null &&
                      verification.dropUncertaintyMv !== null && (
                        <div className="flex items-center justify-between">
                          <span className="text-muted-foreground">
                            {t("results.meshUncertainty")}
                          </span>
                          <span className="font-mono font-medium">
                            ±{verification.dropUncertaintyMv.toFixed(2)} mV (
                            {verification.meshConvergenceDiffPct.toFixed(1)}%)
                          </span>
                        </div>
                      )}
                  </div>
                </div>

                {/* Analytical Closed-Form Benchmark Card (when on calibration coupon) */}
                {verification.analyticalDropMv !== null &&
                  verification.analyticalErrorPct !== null && (
                    <div
                      className={cn(
                        "flex flex-col gap-1.5 border border-emerald-500/40 bg-emerald-500/10 p-2.5",
                        SHADCN_ITEM_RADIUS
                      )}
                    >
                      <span className="text-xs font-semibold text-emerald-700 dark:text-emerald-300">
                        {t("results.analyticalTitle")}
                      </span>
                      <div className="flex items-center justify-between text-xs">
                        <span>{t("results.analyticalExpected")}</span>
                        <span className="font-mono font-semibold">
                          {verification.analyticalDropMv.toFixed(3)} mV
                        </span>
                      </div>
                      <div className="flex items-center justify-between text-xs">
                        <span>{t("results.analyticalActual")}</span>
                        <span className="font-mono font-semibold">
                          {summary.maxIrDropMv.toFixed(3)} mV
                        </span>
                      </div>
                      <div className="flex items-center justify-between text-xs">
                        <span>{t("results.analyticalError")}</span>
                        <span className="font-mono font-semibold">
                          {verification.analyticalErrorPct.toFixed(2)} %
                        </span>
                      </div>
                    </div>
                  )}

                {/* Worst-Case Process Corner Card */}
                {verification.cornerWorstDropMv !== null && (
                  <div className={cn("flex flex-col gap-1.5 border border-border bg-muted/15 p-2.5", SHADCN_ITEM_RADIUS)}>
                    <span className="text-xs font-semibold">{t("results.cornerTitle")}</span>
                    <div className="grid grid-cols-3 gap-1.5 pt-0.5 text-center">
                      <div className={cn("border border-border bg-background p-1.5", SHADCN_ITEM_RADIUS)}>
                        <div className="text-[10px] text-muted-foreground">{t("results.cornerDrop")}</div>
                        <div className="font-mono text-xs font-semibold text-amber-600 dark:text-amber-400">
                          {verification.cornerWorstDropMv.toFixed(1)} mV
                        </div>
                      </div>
                      <div className={cn("border border-border bg-background p-1.5", SHADCN_ITEM_RADIUS)}>
                        <div className="text-[10px] text-muted-foreground">{t("results.cornerVia")}</div>
                        <div className="font-mono text-xs font-semibold text-rose-600 dark:text-rose-400">
                          {(verification.cornerWorstViaUtilPct ?? 0).toFixed(0)} %
                        </div>
                      </div>
                      <div className={cn("border border-border bg-background p-1.5", SHADCN_ITEM_RADIUS)}>
                        <div className="text-[10px] text-muted-foreground">{t("results.cornerTemp")}</div>
                        <div className="font-mono text-xs font-semibold">
                          +{(verification.cornerWorstTempRiseC ?? 0).toFixed(1)}°C
                        </div>
                      </div>
                    </div>
                  </div>
                )}

                {/* Warnings & Assumptions */}
                {verification.warnings.length > 0 && (
                  <div className="flex flex-col gap-1">
                    <span className="text-xs font-semibold">{t("results.warningsTitle")}</span>
                    {verification.warnings.map((w, idx) => (
                      <div
                        key={idx}
                        className={cn(
                          "border border-amber-500/25 bg-amber-500/5 px-2.5 py-1.5 text-[11px] text-muted-foreground leading-snug",
                          SHADCN_ITEM_RADIUS
                        )}
                      >
                        {w}
                      </div>
                    ))}
                  </div>
                )}

                <Separator />
                <p className="text-[11px] text-muted-foreground leading-relaxed">
                  {t("results.disclaimer")}
                </p>
              </div>
            </ScrollArea>
          </TabsContent>

          {/* 2. Via Current & IPC-2152 Ranking */}
          <TabsContent value="vias" className="mt-0 flex min-h-0 flex-1 flex-col">
            <ScrollArea className="min-h-0 flex-1" viewportClassName="max-h-full [&>div]:!block">
              <div className="flex flex-col gap-1.5 p-0.5 pr-2">
                {result.vias.length === 0 ? (
                  <div className="py-8 text-center text-xs text-muted-foreground">
                    {t("results.noVias")}
                  </div>
                ) : (
                  result.vias.map((v) => {
                    const active = v.id === selectedViaId;
                    return (
                      <div
                        key={v.id}
                        onClick={() => onSelectVia(v)}
                        className={cn(
                          "flex cursor-pointer flex-col gap-1.5 border p-2.5 transition-colors",
                          SHADCN_ITEM_RADIUS,
                          active
                            ? "border-primary bg-primary/5"
                            : "border-border bg-card hover:bg-muted/40"
                        )}
                      >
                        <div className="flex items-center justify-between gap-2">
                          <div className="flex items-center gap-1.5">
                            <span className="font-mono text-xs font-semibold">{v.id}</span>
                            <span className="font-mono text-[11px] text-muted-foreground">
                              {v.startLayerName}→{v.endLayerName}
                            </span>
                            <span className="font-mono text-[10px] text-muted-foreground">
                              Ø{v.drillMm.toFixed(2)}mm
                            </span>
                          </div>
                          <StatusBadge status={v.status} t={t} />
                        </div>

                        {/* Utilization bar */}
                        <div className="h-1.5 w-full overflow-hidden rounded-full bg-muted">
                          <div
                            className={cn(
                              "h-full transition-all",
                              v.status === "fail"
                                ? "bg-rose-500"
                                : v.status === "warn"
                                  ? "bg-amber-500"
                                  : "bg-emerald-500"
                            )}
                            style={{ width: `${Math.min(100, v.utilizationPct)}%` }}
                          />
                        </div>

                        <div className="flex items-center justify-between gap-2 text-[11px]">
                          <span className="font-mono">
                            {v.currentA.toFixed(2)} A / {v.ipcLimitA.toFixed(2)} A (
                            {v.utilizationPct.toFixed(0)}%)
                          </span>
                          <div className="flex items-center gap-1.5">
                            <span className="font-mono text-muted-foreground">
                              ΔV {v.voltageDropMv.toFixed(2)}mV
                            </span>
                            {allegroReady && !result.isDemo && (
                              <Button
                                size="xs"
                                variant="ghost"
                                onClick={(e) => {
                                  e.stopPropagation();
                                  onFocusPoint(v.xMm, v.yMm, v.startLayerName);
                                }}
                              >
                                {t("results.focusAllegro")}
                              </Button>
                            )}
                          </div>
                        </div>
                      </div>
                    );
                  })
                )}
              </div>
            </ScrollArea>
          </TabsContent>

          {/* 3. Actionable Hotspots & Engineering Advice */}
          <TabsContent value="hotspots" className="mt-0 flex min-h-0 flex-1 flex-col">
            <ScrollArea className="min-h-0 flex-1" viewportClassName="max-h-full [&>div]:!block">
              <div className="flex flex-col gap-2 p-0.5 pr-2">
                {result.hotspots.length === 0 ? (
                  <div className="py-8 text-center text-xs text-muted-foreground">
                    {t("results.noHotspots")}
                  </div>
                ) : (
                  result.hotspots.map((hs) => {
                    const active = hs.id === selectedHotspotId;
                    return (
                      <div
                        key={hs.id}
                        onClick={() => onSelectHotspot(hs)}
                        className={cn(
                          "flex cursor-pointer flex-col gap-1.5 border p-2.5 transition-colors",
                          SHADCN_ITEM_RADIUS,
                          active
                            ? "border-primary bg-primary/5"
                            : "border-border bg-card hover:bg-muted/40"
                        )}
                      >
                        <div className="flex items-center justify-between gap-2">
                          <span className="text-xs font-semibold">{hs.label}</span>
                          <StatusBadge status={hs.severity} t={t} />
                        </div>
                        <div className="flex items-center justify-between text-[11px] font-mono">
                          <span className="font-semibold text-amber-600 dark:text-amber-400">
                            {hs.value.toFixed(2)} {hs.unit}
                          </span>
                          <span className="text-muted-foreground">
                            ({hs.xMm.toFixed(1)}, {hs.yMm.toFixed(1)}) mm
                          </span>
                        </div>
                        <p className="text-[11px] text-muted-foreground leading-snug">
                          {hs.suggestion}
                        </p>
                        {allegroReady && !result.isDemo && (
                          <div className="flex justify-end">
                            <Button
                              size="xs"
                              variant="outline"
                              onClick={(e) => {
                                e.stopPropagation();
                                onFocusPoint(hs.xMm, hs.yMm, hs.layerName);
                              }}
                            >
                              {t("results.focusAllegro")}
                            </Button>
                          </div>
                        )}
                      </div>
                    );
                  })
                )}
              </div>
            </ScrollArea>
          </TabsContent>

          {/* 4. Terminals Voltage Drop Table */}
          <TabsContent value="terminals" className="mt-0 flex min-h-0 flex-1 flex-col">
            <ScrollArea className="min-h-0 flex-1" viewportClassName="max-h-full [&>div]:!block">
              <div className="flex flex-col gap-1.5 p-0.5 pr-2">
                {result.terminals.map((tr) => (
                  <div
                    key={tr.refdes}
                    className={cn(
                      "flex flex-col gap-1 border border-border bg-card p-2.5",
                      SHADCN_ITEM_RADIUS
                    )}
                  >
                    <div className="flex items-center justify-between gap-2">
                      <div className="flex items-center gap-1.5">
                        <span className="font-mono text-xs font-semibold">{tr.refdes}</span>
                        <Badge variant="outline" className="text-[10px]">
                          {tr.role === "vrm" ? t("setup.roleVrm") : t("setup.roleSink")}
                        </Badge>
                        <span className="font-mono text-[10px] text-muted-foreground">
                          {tr.primaryLayerName}
                        </span>
                      </div>
                      <StatusBadge status={tr.status} t={t} />
                    </div>
                    <div className="flex items-center justify-between font-mono text-[11px]">
                      <span>
                        Min {tr.actualMinVoltageV.toFixed(4)} V (ΔV {tr.irDropMv.toFixed(2)} mV /{" "}
                        {tr.irDropPct.toFixed(2)}%)
                      </span>
                      <span className="text-muted-foreground">
                        {tr.currentA >= 0 ? "+" : ""}
                        {tr.currentA.toFixed(2)} A
                      </span>
                    </div>
                  </div>
                ))}
              </div>
            </ScrollArea>
          </TabsContent>
        </Tabs>
      </CardContent>
    </Card>
  );
}
