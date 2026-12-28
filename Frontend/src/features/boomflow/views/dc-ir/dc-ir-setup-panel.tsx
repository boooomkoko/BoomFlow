import { useMemo, useState } from "react";
import { useTranslation } from "react-i18next";

import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Checkbox } from "@/components/ui/checkbox";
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
  DcIrBoardContext,
  DcIrDemoInfo,
  DcIrMeshQuality,
  DcIrNetGeometry,
  DcIrSolverOptions,
  DcIrTerminalRole,
  DcIrTerminalSpec
} from "@/features/boomflow/generated";
import type { DcIrSourceMode } from "@/features/boomflow/stores/dc-ir-store";
import { cn } from "@/lib/utils";

interface DcIrSetupPanelProps {
  sourceMode: DcIrSourceMode;
  allegroReady: boolean;
  demos: DcIrDemoInfo[];
  selectedDemoId: string;
  boardContext: DcIrBoardContext | null;
  selectedNetName: string;
  geometry: DcIrNetGeometry | null;
  terminals: DcIrTerminalSpec[];
  solverOptions: DcIrSolverOptions;
  loadingBoard: boolean;
  extracting: boolean;
  solving: boolean;
  onSourceModeChange: (mode: DcIrSourceMode) => void;
  onSelectDemo: (id: string) => void;
  onRefreshBoard: () => void;
  onSelectNet: (netName: string) => void;
  onExtractNet: () => void;
  onUpdateTerminal: (refdes: string, patch: Partial<DcIrTerminalSpec>) => void;
  onUpdateOptions: (patch: Partial<DcIrSolverOptions>) => void;
  onRunSolve: () => void;
  onReextractAndSolve: () => void;
}

export function DcIrSetupPanel({
  sourceMode,
  allegroReady,
  demos,
  selectedDemoId,
  boardContext,
  selectedNetName,
  geometry,
  terminals,
  solverOptions,
  loadingBoard,
  extracting,
  solving,
  onSourceModeChange,
  onSelectDemo,
  onRefreshBoard,
  onSelectNet,
  onExtractNet,
  onUpdateTerminal,
  onUpdateOptions,
  onRunSolve,
  onReextractAndSolve
}: DcIrSetupPanelProps) {
  const { t } = useTranslation("dc-ir");
  const [showPassive, setShowPassive] = useState(false);
  const [passiveQuery, setPassiveQuery] = useState("");

  const compMetaMap = useMemo(
    () => new Map((geometry?.components ?? []).map((c) => [c.refdes, c])),
    [geometry?.components]
  );

  const activeTerminals = useMemo(
    () => terminals.filter((term) => term.role !== "passive"),
    [terminals]
  );
  const passiveTerminals = useMemo(
    () => terminals.filter((term) => term.role === "passive"),
    [terminals]
  );
  const filteredPassiveTerminals = useMemo(() => {
    const q = passiveQuery.trim().toUpperCase();
    const list = q
      ? passiveTerminals.filter((term) => {
          const meta = compMetaMap.get(term.refdes);
          return (
            term.refdes.toUpperCase().includes(q) ||
            (meta?.compValue ?? "").toUpperCase().includes(q) ||
            (meta?.packageName ?? "").toUpperCase().includes(q)
          );
        })
      : passiveTerminals;
    return list.slice(0, 60);
  }, [compMetaMap, passiveQuery, passiveTerminals]);

  const renderTerminalCard = (term: DcIrTerminalSpec) => {
    const meta = compMetaMap.get(term.refdes);
    return (
      <div
        key={term.refdes}
        className={cn(
          "flex flex-col gap-2 border border-border bg-muted/20 p-2",
          SHADCN_ITEM_RADIUS
        )}
      >
        <div className="flex items-center justify-between gap-1.5">
          <div className="flex min-w-0 items-center gap-1.5">
            <span className="font-mono text-xs font-semibold">{term.refdes}</span>
            {meta && (
              <span className="truncate text-[11px] text-muted-foreground">
                {meta.compValue || meta.packageName}
              </span>
            )}
          </div>
          <div className="flex shrink-0 items-center gap-1">
            {meta?.isSeriesSuspect && (
              <Badge variant="destructive" className="text-[10px]">
                {t("setup.seriesWarning")}
              </Badge>
            )}
            {meta && (
              <Badge variant="outline" className="text-[10px] font-mono">
                {t("setup.pinsUnit", { count: meta.pinCount })}
              </Badge>
            )}
          </div>
        </div>

        <div className="flex items-center gap-1.5">
          <Select
            value={term.role}
            onValueChange={(v) =>
              onUpdateTerminal(term.refdes, {
                role: v as DcIrTerminalRole,
                currentA: v === "sink" && term.currentA <= 0 ? 1.5 : term.currentA
              })
            }
          >
            <SelectTrigger className="w-[108px] shrink-0">
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              <SelectItem value="vrm">{t("setup.roleVrm")}</SelectItem>
              <SelectItem value="sink">{t("setup.roleSink")}</SelectItem>
              <SelectItem value="passive">{t("setup.rolePassive")}</SelectItem>
            </SelectContent>
          </Select>

          {term.role === "vrm" && (
            <div className="flex flex-1 items-center gap-1.5">
              <Input
                type="number"
                step="0.1"
                min="0.1"
                max="100"
                value={term.voltageV}
                onChange={(e) =>
                  onUpdateTerminal(term.refdes, {
                    voltageV: Math.max(0.1, Number(e.target.value) || 0)
                  })
                }
                className="font-mono text-xs"
              />
              <span className="shrink-0 text-xs text-muted-foreground">V</span>
            </div>
          )}

          {term.role === "sink" && (
            <div className="flex flex-1 items-center gap-1.5">
              <Input
                type="number"
                step="0.5"
                min="0.05"
                max="200"
                value={term.currentA}
                onChange={(e) =>
                  onUpdateTerminal(term.refdes, {
                    currentA: Math.max(0, Number(e.target.value) || 0)
                  })
                }
                className="font-mono text-xs"
              />
              <span className="shrink-0 text-xs text-muted-foreground">A</span>
            </div>
          )}
        </div>
      </div>
    );
  };

  return (
    <Card size="sm" className="flex min-h-0 flex-1 flex-col">
      <CardHeader className="gap-2">
        <CardTitle className="flex items-center gap-1.5 whitespace-nowrap text-sm">
          <IconPlaceholder
            lucide="SlidersHorizontal"
            hugeicons="SlidersHorizontalIcon"
            remixicon="RiEqualizerLine"
            className="size-4 shrink-0 text-primary"
          />
          <span>{t("tabs.setup")}</span>
        </CardTitle>
        <ToggleGroup
          type="single"
          size="sm"
          variant="outline"
          className="w-full"
          value={sourceMode}
          onValueChange={(v) => {
            if (v === "allegro" || v === "demo") onSourceModeChange(v);
          }}
        >
          <ToggleGroupItem value="allegro" className="flex-1">
            {t("source.modeAllegro")}
          </ToggleGroupItem>
          <ToggleGroupItem value="demo" className="flex-1">
            {t("source.modeDemo")}
          </ToggleGroupItem>
        </ToggleGroup>
        <CardDescription className="text-xs">{t("source.connectTip")}</CardDescription>
      </CardHeader>

      <CardContent className="flex min-h-0 flex-1 flex-col gap-3">
        <ScrollArea className="min-h-0 flex-1" viewportClassName="max-h-full [&>div]:!block">
          <div className="flex flex-col gap-3 p-0.5 pr-2">
            {/* 1. Data Source Selector */}
            {sourceMode === "demo" ? (
              <div className="flex flex-col gap-2">
                <Label className="text-xs text-muted-foreground">{t("source.selectDemo")}</Label>
                <div className="flex flex-col gap-1.5">
                  {demos.map((d) => {
                    const active = d.id === selectedDemoId;
                    return (
                      <button
                        key={d.id}
                        type="button"
                        onClick={() => onSelectDemo(d.id)}
                        className={cn(
                          "flex flex-col gap-1 border p-2.5 text-left transition-colors",
                          SHADCN_ITEM_RADIUS,
                          active
                            ? "border-primary bg-primary/5"
                            : "border-border bg-card hover:bg-muted/50"
                        )}
                      >
                        <div className="flex items-center justify-between gap-1.5">
                          <span className="text-xs font-medium leading-tight">{d.name}</span>
                          {d.isBenchmark ? (
                            <Badge variant="secondary" className="shrink-0 text-[10px]">
                              {t("source.benchmarkTag")}
                            </Badge>
                          ) : (
                            <Badge variant="outline" className="shrink-0 font-mono text-[10px]">
                              {d.layerCount}L
                            </Badge>
                          )}
                        </div>
                        <span className="text-[11px] text-muted-foreground leading-snug">
                          {d.subtitle}
                        </span>
                      </button>
                    );
                  })}
                </div>
              </div>
            ) : (
              <div className="flex flex-col gap-2">
                {!allegroReady && (
                  <div
                    className={cn(
                      "border border-amber-500/30 bg-amber-500/10 px-2.5 py-2 text-xs text-amber-700 dark:text-amber-300",
                      SHADCN_ITEM_RADIUS
                    )}
                  >
                    {t("source.noAllegro")}
                  </div>
                )}
                <div className="flex items-center gap-1.5">
                  <Button
                    size="sm"
                    variant="outline"
                    className="flex-1"
                    disabled={!allegroReady || loadingBoard}
                    onClick={onRefreshBoard}
                  >
                    <IconPlaceholder
                      lucide="RefreshCw"
                      hugeicons="RefreshIcon"
                      remixicon="RiRefreshLine"
                      className={cn("size-3.5", loadingBoard && "animate-spin")}
                    />
                    <span>{t("source.refreshBoard")}</span>
                  </Button>
                  <Button
                    size="sm"
                    disabled={!allegroReady || !selectedNetName || extracting}
                    onClick={onExtractNet}
                  >
                    <IconPlaceholder
                      lucide="Download"
                      hugeicons="Download01Icon"
                      remixicon="RiDownloadLine"
                      className="size-3.5"
                    />
                    <span>{t("source.extractNet")}</span>
                  </Button>
                </div>

                {boardContext && (
                  <div className="flex flex-col gap-1.5">
                    <Label className="text-xs text-muted-foreground">
                      {t("source.selectNet")} ({boardContext.nets.length})
                    </Label>
                    <Select value={selectedNetName} onValueChange={onSelectNet}>
                      <SelectTrigger size="sm" className="w-full">
                        <SelectValue placeholder={t("source.selectNetPlaceholder")} />
                      </SelectTrigger>
                      <SelectContent>
                        {boardContext.nets.map((n) => (
                          <SelectItem key={n.name} value={n.name}>
                            <span className="font-mono text-xs">{n.name}</span>
                            <span className="ml-2 text-[10px] text-muted-foreground">
                              {n.shapeCount}P · {n.viaCount}V · {n.pinCount}Pin
                            </span>
                            {n.unconnectedCount > 0 && (
                              <span className="ml-1.5 font-mono text-[10px] text-amber-600 dark:text-amber-400">
                                ({n.unconnectedCount} {t("source.unroutedTag")})
                              </span>
                            )}
                          </SelectItem>
                        ))}
                      </SelectContent>
                    </Select>
                  </div>
                )}
              </div>
            )}

            <Separator />

            {/* 2. VRM & Sink Terminals */}
            <div className="flex flex-col gap-2">
              <div className="flex flex-col gap-0.5">
                <span className="text-xs font-semibold">{t("setup.terminalsTitle")}</span>
                <span className="text-[11px] text-muted-foreground">
                  {t("setup.terminalsDesc")}
                </span>
              </div>

              {terminals.length === 0 ? (
                <div className="text-xs text-muted-foreground py-2">—</div>
              ) : (
                <div className="flex flex-col gap-1.5">
                  {activeTerminals.map(renderTerminalCard)}

                  {passiveTerminals.length > 0 && (
                    <div className="flex flex-col gap-1.5 pt-1">
                      <Button
                        size="xs"
                        variant="ghost"
                        className="w-full justify-between text-muted-foreground"
                        onClick={() => setShowPassive((v) => !v)}
                      >
                        <span>
                          {showPassive
                            ? t("setup.hidePassive", { count: passiveTerminals.length })
                            : t("setup.showPassive", { count: passiveTerminals.length })}
                        </span>
                        <IconPlaceholder
                          lucide={showPassive ? "ChevronUp" : "ChevronDown"}
                          hugeicons={showPassive ? "ArrowUp01Icon" : "ArrowDown01Icon"}
                          remixicon={showPassive ? "RiArrowUpSLine" : "RiArrowDownSLine"}
                          className="size-3.5"
                        />
                      </Button>

                      {showPassive && (
                        <div className="flex flex-col gap-1.5">
                          {passiveTerminals.length > 8 && (
                            <Input
                              value={passiveQuery}
                              onChange={(e) => setPassiveQuery(e.target.value)}
                              placeholder={t("setup.searchPassivePlaceholder")}
                              className="text-xs"
                            />
                          )}
                          {filteredPassiveTerminals.map(renderTerminalCard)}
                        </div>
                      )}
                    </div>
                  )}
                </div>
              )}
            </div>

            <Separator />

            {/* 3. Solver & Physical Parameters */}
            <div className="flex flex-col gap-2.5">
              <span className="text-xs font-semibold">{t("setup.solverTitle")}</span>

              <div className="flex flex-col gap-1">
                <Label className="text-xs text-muted-foreground">{t("setup.meshQuality")}</Label>
                <ToggleGroup
                  type="single"
                  size="sm"
                  variant="outline"
                  className="w-full"
                  value={solverOptions.meshQuality}
                  onValueChange={(v) => {
                    if (v === "fast" || v === "standard" || v === "fine") {
                      onUpdateOptions({ meshQuality: v as DcIrMeshQuality });
                    }
                  }}
                >
                  <ToggleGroupItem value="fast" className="flex-1">
                    {t("setup.meshFast")}
                  </ToggleGroupItem>
                  <ToggleGroupItem value="standard" className="flex-1">
                    {t("setup.meshStandard")}
                  </ToggleGroupItem>
                  <ToggleGroupItem value="fine" className="flex-1">
                    {t("setup.meshFine")}
                  </ToggleGroupItem>
                </ToggleGroup>
              </div>

              <div className="grid grid-cols-2 gap-2">
                <div className="flex flex-col gap-1">
                  <Label className="text-[11px] text-muted-foreground">
                    {t("setup.viaPlating")}
                  </Label>
                  <Input
                    type="number"
                    min="8"
                    max="60"
                    step="1"
                    value={solverOptions.viaPlatingUm}
                    onChange={(e) =>
                      onUpdateOptions({
                        viaPlatingUm: Math.max(5, Number(e.target.value) || 20)
                      })
                    }
                    className="font-mono text-xs"
                  />
                </div>
                <div className="flex flex-col gap-1">
                  <Label className="text-[11px] text-muted-foreground">
                    {t("setup.ambientTemp")}
                  </Label>
                  <Input
                    type="number"
                    min="-40"
                    max="125"
                    step="5"
                    value={solverOptions.ambientTempC}
                    onChange={(e) =>
                      onUpdateOptions({
                        ambientTempC: Number(e.target.value) || 25
                      })
                    }
                    className="font-mono text-xs"
                  />
                </div>
                <div className="flex flex-col gap-1">
                  <Label className="text-[11px] text-muted-foreground">
                    {t("setup.dropLimit")}
                  </Label>
                  <Input
                    type="number"
                    min="0.5"
                    max="20"
                    step="0.5"
                    value={solverOptions.maxDropPctLimit}
                    onChange={(e) =>
                      onUpdateOptions({
                        maxDropPctLimit: Math.max(0.5, Number(e.target.value) || 3)
                      })
                    }
                    className="font-mono text-xs"
                  />
                </div>
                <div className="flex flex-col gap-1">
                  <Label className="text-[11px] text-muted-foreground">
                    {t("setup.viaTempLimit")}
                  </Label>
                  <Input
                    type="number"
                    min="5"
                    max="60"
                    step="5"
                    value={solverOptions.viaTempRiseLimitC}
                    onChange={(e) =>
                      onUpdateOptions({
                        viaTempRiseLimitC: Math.max(5, Number(e.target.value) || 20)
                      })
                    }
                    className="font-mono text-xs"
                  />
                </div>
                <div className="col-span-2 flex flex-col gap-1">
                  <Label className="text-[11px] text-muted-foreground">
                    {t("setup.jLimit")}
                  </Label>
                  <Input
                    type="number"
                    min="5"
                    max="200"
                    step="5"
                    value={solverOptions.maxJAPerMm2Limit}
                    onChange={(e) =>
                      onUpdateOptions({
                        maxJAPerMm2Limit: Math.max(5, Number(e.target.value) || 35)
                      })
                    }
                    className="font-mono text-xs"
                  />
                </div>
              </div>

              <div className="flex flex-col gap-2 pt-1">
                <label className="flex items-start gap-2 text-xs cursor-pointer">
                  <Checkbox
                    checked={solverOptions.thermalCoupling}
                    onCheckedChange={(v) => onUpdateOptions({ thermalCoupling: Boolean(v) })}
                  />
                  <span className="leading-snug">{t("setup.thermalCoupling")}</span>
                </label>
                <label className="flex items-start gap-2 text-xs cursor-pointer">
                  <Checkbox
                    checked={solverOptions.runConvergenceCheck}
                    onCheckedChange={(v) => onUpdateOptions({ runConvergenceCheck: Boolean(v) })}
                  />
                  <span className="leading-snug">{t("setup.convergenceCheck")}</span>
                </label>
                <label className="flex items-start gap-2 text-xs cursor-pointer">
                  <Checkbox
                    checked={solverOptions.runCornerAnalysis}
                    onCheckedChange={(v) => onUpdateOptions({ runCornerAnalysis: Boolean(v) })}
                  />
                  <span className="leading-snug">{t("setup.cornerAnalysis")}</span>
                </label>
                <label className="flex items-start gap-2 text-xs cursor-pointer">
                  <Checkbox
                    checked={solverOptions.solidFilledVias}
                    onCheckedChange={(v) => onUpdateOptions({ solidFilledVias: Boolean(v) })}
                  />
                  <span className="leading-snug">{t("setup.solidFilledVias")}</span>
                </label>
              </div>
            </div>
          </div>
        </ScrollArea>

        {/* Bottom Action Dock */}
        <div className="flex flex-col gap-1.5 border-t border-border pt-2.5">
          <Button
            className="w-full"
            disabled={
              solving ||
              extracting ||
              (sourceMode === "allegro" ? !allegroReady || !selectedNetName : !geometry)
            }
            onClick={onRunSolve}
          >
            <IconPlaceholder
              lucide="Zap"
              hugeicons="FlashIcon"
              remixicon="RiFlashlightLine"
              className={cn("size-4", solving && "animate-pulse")}
            />
            <span>
              {extracting
                ? t("source.extracting")
                : solving
                  ? t("setup.solving")
                  : sourceMode === "allegro" &&
                      selectedNetName &&
                      (geometry?.isDemo || geometry?.netName !== selectedNetName)
                    ? t("setup.extractAndSolveNet", { net: selectedNetName })
                    : t("setup.runSolve")}
            </span>
          </Button>
          {sourceMode === "allegro" && allegroReady && selectedNetName && (
            <Button
              size="sm"
              variant="outline"
              className="w-full"
              disabled={solving || extracting}
              onClick={onReextractAndSolve}
            >
              <IconPlaceholder
                lucide="RefreshCw"
                hugeicons="RefreshIcon"
                remixicon="RiRefreshLine"
                className="size-3.5"
              />
              <span>{t("setup.reextractAndSolve")}</span>
            </Button>
          )}
        </div>
      </CardContent>
    </Card>
  );
}
