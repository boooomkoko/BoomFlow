import { useState } from "react";
import { useTranslation } from "react-i18next";

import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from "@/components/ui/collapsible";
import { IconPlaceholder } from "@/components/ui/icons/icon-placeholder";
import { ScrollArea } from "@/components/ui/scroll-area";
import { Separator } from "@/components/ui/separator";
import {
  SHADCN_CONTROL_RADIUS,
  SHADCN_ITEM_RADIUS,
  SHADCN_PANEL_RADIUS
} from "@/features/boomflow/constants";
import type { QuickExportContext } from "@/features/boomflow/types";
import { cn } from "@/lib/utils";

interface PreflightCardProps {
  context: QuickExportContext | null;
  loading: boolean;
  bridgeAvailable: boolean;
  updateShapesBeforeExport: boolean;
  onRefresh: () => void;
  onEnableUpdateShapes: () => void;
  onOpenDesignQa?: () => void;
  onOpenAutoRefdes?: () => void;
}

interface CheckPill {
  id: string;
  level: "ok" | "warn" | "error";
  label: string;
}

export function PreflightCard({
  context,
  loading,
  bridgeAvailable,
  updateShapesBeforeExport,
  onRefresh,
  onEnableUpdateShapes,
  onOpenDesignQa,
  onOpenAutoRefdes
}: PreflightCardProps) {
  const { t } = useTranslation("quick-export");
  const [detailsOpen, setDetailsOpen] = useState(false);

  if (!bridgeAvailable) {
    return (
      <div
        className={cn(
          "flex items-center gap-2.5 border border-amber-500/30 bg-amber-500/5 px-3 py-2.5 text-xs text-amber-700 dark:text-amber-300",
          SHADCN_PANEL_RADIUS
        )}
      >
        <IconPlaceholder
          lucide="AlertTriangle"
          hugeicons="Alert02Icon"
          remixicon="RiAlertLine"
          className="size-4 shrink-0"
        />
        <span className="leading-relaxed">{t("bridgeNotAvailable")}</span>
      </div>
    );
  }

  if (loading && !context) {
    return (
      <div
        className={cn(
          "flex items-center gap-2.5 border border-border/70 bg-card px-3 py-3 text-xs text-muted-foreground",
          SHADCN_PANEL_RADIUS
        )}
      >
        <IconPlaceholder
          lucide="Loader2"
          hugeicons="Loading03Icon"
          remixicon="RiLoader4Line"
          className="size-4 shrink-0 animate-spin"
        />
        <span>{t("loadingContext")}</span>
      </div>
    );
  }

  if (!context) {
    return (
      <div
        className={cn(
          "flex items-center justify-between gap-2 border border-border/70 bg-card px-3 py-3",
          SHADCN_PANEL_RADIUS
        )}
      >
        <div className="min-w-0 space-y-0.5">
          <p className="text-xs font-medium text-foreground">{t("noDesignLoaded")}</p>
          <p className="text-[11px] text-muted-foreground">{t("noDesignLoadedHint")}</p>
        </div>
        <Button size="sm" variant="outline" onClick={onRefresh} disabled={loading}>
          <IconPlaceholder
            lucide="RefreshCw"
            hugeicons="Refresh01Icon"
            remixicon="RiRefreshLine"
            className={cn("size-3.5", loading && "animate-spin")}
          />
          {t("refreshContext")}
        </Button>
      </div>
    );
  }

  const pf = context.preflight;
  const ds = context.drillStats;
  const totalHoles = ds.platedCount + ds.nonPlatedCount;
  const drillSpans = ds.drillSpans ?? [];
  const isHdiBoard = ds.blindBuriedViaCount > 0 || drillSpans.length > 1;

  const checks: CheckPill[] = [
    pf.hasOutline
      ? {
          id: "outline",
          level: "ok",
          label: t("preflight.outlineOk", { subclass: context.outlineDetection.recommended })
        }
      : { id: "outline", level: "error", label: t("preflight.outlineMissing") },
    pf.outOfDateShapes > 0
      ? {
          id: "shapes",
          level: "warn",
          label: t("preflight.shapesOutOfDate", { count: pf.outOfDateShapes })
        }
      : { id: "shapes", level: "ok", label: t("preflight.shapesOk") },
    pf.unroutedConnections > 0
      ? {
          id: "unrouted",
          level: "error",
          label: t("preflight.unroutedWarn", { count: pf.unroutedConnections })
        }
      : { id: "unrouted", level: "ok", label: t("preflight.unroutedOk") },
    pf.drcCount > 0
      ? {
          id: "drc",
          level: "warn",
          label: t("preflight.drcWarn", { count: pf.drcCount })
        }
      : { id: "drc", level: "ok", label: t("preflight.drcOk") }
  ];

  if (pf.unplacedComponents > 0) {
    checks.push({
      id: "unplaced",
      level: "warn",
      label: t("preflight.unplacedWarn", { count: pf.unplacedComponents })
    });
  }
  if (pf.isDirty) {
    checks.push({
      id: "dirty",
      level: "warn",
      label: t("preflight.unsavedWarn")
    });
  }
  if (ds.blindBuriedViaCount > 0) {
    checks.push({
      id: "bbvia",
      level: "warn",
      label: t("preflight.blindBuriedWarn", { count: ds.blindBuriedViaCount })
    });
  }

  const issueCount = checks.filter((c) => c.level !== "ok").length;

  return (
    <div
      className={cn(
        "space-y-2.5 border border-border/75 bg-card p-3 shadow-xs",
        SHADCN_PANEL_RADIUS
      )}
    >
      {/* Top Board Identity Strip */}
      <div className="flex items-start justify-between gap-2">
        <div className="min-w-0 flex-1 space-y-1">
          <div className="flex flex-wrap items-center gap-1.5">
            <span className="truncate text-sm font-semibold tracking-tight text-foreground">
              {context.designName}
            </span>
            <Badge variant="secondary" className="h-5 px-1.5 font-mono text-[10px]">
              {t("board.layers", { count: context.copperLayers.length || 2 })}
            </Badge>
            {isHdiBoard && (
              <Badge
                variant="outline"
                className="h-5 border-violet-500/35 bg-violet-500/10 px-1.5 font-mono text-[10px] text-violet-700 dark:text-violet-300"
              >
                {t("board.hdiBadge", { spans: Math.max(1, drillSpans.length) })}
              </Badge>
            )}
            {context.boardWidthMm > 0 && context.boardHeightMm > 0 && (
              <Badge variant="outline" className="h-5 px-1.5 font-mono text-[10px]">
                {context.boardWidthMm.toFixed(1)} × {context.boardHeightMm.toFixed(1)} mm
              </Badge>
            )}
            {context.boardThicknessMm > 0 && (
              <Badge variant="outline" className="h-5 px-1.5 font-mono text-[10px]">
                {t("board.thickness", { value: context.boardThicknessMm.toFixed(2) })}
              </Badge>
            )}
            {context.allegroVersion && (
              <Badge variant="outline" className="h-5 px-1.5 font-mono text-[10px] text-muted-foreground">
                SPB {context.allegroVersion}
              </Badge>
            )}
          </div>
          <div className="flex flex-wrap items-center gap-x-3 gap-y-0.5 text-[11px] text-muted-foreground">
            <span>
              {t("board.components", {
                total: pf.componentCount,
                smd: pf.smdComponentCount,
                th: pf.thComponentCount
              })}
            </span>
            <span>
              {t("board.holes", {
                total: totalHoles,
                pth: ds.platedCount,
                npth: ds.nonPlatedCount
              })}
            </span>
            {ds.slotCount > 0 && <span>{t("board.slots", { count: ds.slotCount })}</span>}
          </div>
        </div>
        <Button
          type="button"
          size="icon-sm"
          variant="ghost"
          onClick={onRefresh}
          disabled={loading}
          title={t("refreshContext")}
        >
          <IconPlaceholder
            lucide="RefreshCw"
            hugeicons="Refresh01Icon"
            remixicon="RiRefreshLine"
            className={cn("size-3.5", loading && "animate-spin")}
          />
        </Button>
      </div>

      {(onOpenDesignQa || onOpenAutoRefdes) && (
        <div className="flex flex-wrap items-center gap-1.5">
          {onOpenDesignQa && (
            <Button
              type="button"
              size="xs"
              variant="outline"
              className="text-[11px]"
              onClick={onOpenDesignQa}
            >
              <IconPlaceholder
                lucide="FileSearch"
                hugeicons="FileSearchIcon"
                remixicon="RiFileSearchLine"
                className="size-3"
              />
              {t("preflight.openDesignQa")}
            </Button>
          )}
          {onOpenAutoRefdes && (
            <Button
              type="button"
              size="xs"
              variant="outline"
              className="text-[11px]"
              onClick={onOpenAutoRefdes}
            >
              <IconPlaceholder
                lucide="Sparkles"
                hugeicons="SparklesIcon"
                remixicon="RiSparklingLine"
                className="size-3"
              />
              {t("preflight.openAutoRefdes")}
            </Button>
          )}
        </div>
      )}

      <Separator className="bg-border/60" />

      {/* Pre-flight Health Pills */}
      <div className="space-y-1.5">
        <div className="flex items-center justify-between gap-2">
          <div className="flex items-center gap-1.5 text-[11px] font-medium text-foreground">
            <IconPlaceholder
              lucide={issueCount === 0 ? "CheckCircle2" : "AlertTriangle"}
              hugeicons={issueCount === 0 ? "CheckmarkCircle02Icon" : "Alert02Icon"}
              remixicon={issueCount === 0 ? "RiCheckboxCircleLine" : "RiAlertLine"}
              className={cn(
                "size-3.5",
                issueCount === 0
                  ? "text-emerald-600 dark:text-emerald-400"
                  : "text-amber-600 dark:text-amber-400"
              )}
            />
            <span>{t("preflight.title")}</span>
          </div>
          <span
            className={cn(
              "text-[11px]",
              issueCount === 0
                ? "text-emerald-600 dark:text-emerald-400"
                : "text-amber-600 dark:text-amber-400"
            )}
          >
            {issueCount === 0
              ? t("preflight.allClear")
              : t("preflight.hasIssues", { count: issueCount })}
          </span>
        </div>

        <div className="flex flex-wrap gap-1.5">
          {checks.map((pill) => (
            <span
              key={pill.id}
              className={cn(
                "inline-flex items-center gap-1 border px-2 py-0.5 text-[11px] font-medium",
                SHADCN_CONTROL_RADIUS,
                pill.level === "ok" &&
                  "border-emerald-500/25 bg-emerald-500/8 text-emerald-700 dark:text-emerald-300",
                pill.level === "warn" &&
                  "border-amber-500/35 bg-amber-500/10 text-amber-800 dark:text-amber-300",
                pill.level === "error" &&
                  "border-destructive/40 bg-destructive/10 text-destructive"
              )}
            >
              <span
                className={cn(
                  "size-1.5 rounded-full",
                  pill.level === "ok" && "bg-emerald-500",
                  pill.level === "warn" && "bg-amber-500",
                  pill.level === "error" && "bg-destructive"
                )}
              />
              {pill.label}
            </span>
          ))}
        </div>

        {pf.outOfDateShapes > 0 && !updateShapesBeforeExport && (
          <div className="flex flex-wrap items-center gap-1.5 pt-0.5">
            <Button
              type="button"
              size="xs"
              variant="outline"
              className="text-[11px]"
              onClick={onEnableUpdateShapes}
            >
              <IconPlaceholder
                lucide="Sparkles"
                hugeicons="SparklesIcon"
                remixicon="RiSparklingLine"
                className="size-3"
              />
              {t("delivery.updateShapesBeforeExport")}
            </Button>
          </div>
        )}
      </div>

      {/* Collapsible Stackup & Drill Details */}
      <Collapsible open={detailsOpen} onOpenChange={setDetailsOpen}>
        <CollapsibleTrigger
          className={cn(
            "flex w-full items-center justify-between border border-border/60 bg-muted/35 px-2.5 py-1.5 text-[11px] font-medium text-muted-foreground transition-colors hover:bg-muted/60 hover:text-foreground",
            SHADCN_ITEM_RADIUS
          )}
        >
          <span className="flex items-center gap-1.5">
            <IconPlaceholder
              lucide="Layers"
              hugeicons="Layers01Icon"
              remixicon="RiStackLine"
              className="size-3.5"
            />
            {t("board.stackupAndHoles", {
              layers: context.copperLayers.length,
              sizes: ds.uniqueHoleSizes
            })}
          </span>
          <IconPlaceholder
            lucide={detailsOpen ? "ChevronUp" : "ChevronDown"}
            hugeicons={detailsOpen ? "ArrowUp01Icon" : "ArrowDown01Icon"}
            remixicon={detailsOpen ? "RiArrowUpSLine" : "RiArrowDownSLine"}
            className="size-3.5"
          />
        </CollapsibleTrigger>
        <CollapsibleContent className="pt-2">
          <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
            {/* Copper Stackup */}
            <div
              className={cn(
                "flex flex-col border border-border/60 bg-muted/20 p-2",
                SHADCN_ITEM_RADIUS
              )}
            >
              <div className="mb-1.5 shrink-0 text-[11px] font-medium text-foreground">
                {t("board.stackupTitle", { count: context.copperLayers.length })}
              </div>
              {context.copperLayers.length === 0 ? (
                <p className="text-[11px] text-muted-foreground">{t("board.noStackup")}</p>
              ) : (
                <ScrollArea
                  className="min-h-0 flex-1"
                  viewportClassName="max-h-48 [&>div]:!block"
                >
                  <div className="space-y-1 p-0.5 pr-2.5">
                    {context.copperLayers.map((ly) => (
                      <div
                        key={`${ly.index}-${ly.name}`}
                        className="flex items-center justify-between gap-2 text-[11px]"
                      >
                        <span className="truncate font-mono text-foreground">
                          L{ly.index} · {ly.name}
                        </span>
                        <Badge
                          variant={ly.isNegative ? "destructive" : "secondary"}
                          className="h-4 shrink-0 px-1 text-[10px]"
                        >
                          {ly.isNegative ? t("board.negative") : t("board.positive")}
                        </Badge>
                      </div>
                    ))}
                  </div>
                </ScrollArea>
              )}
            </div>

            {/* Hole Summary */}
            <div
              className={cn(
                "flex flex-col border border-border/60 bg-muted/20 p-2",
                SHADCN_ITEM_RADIUS
              )}
            >
              <div className="mb-1.5 shrink-0 text-[11px] font-medium text-foreground">
                {t("board.holesTitle", { sizes: ds.uniqueHoleSizes })}
              </div>
              {ds.holeGroups.length === 0 ? (
                <p className="text-[11px] text-muted-foreground">{t("board.noHoles")}</p>
              ) : (
                <ScrollArea
                  className="min-h-0 flex-1"
                  viewportClassName="max-h-48 [&>div]:!block"
                >
                  <div className="space-y-1 p-0.5 pr-2.5">
                    {ds.holeGroups.map((g, idx) => (
                      <div
                        key={`${g.diameterMm}-${g.plated}-${g.holeType}-${idx}`}
                        className="flex items-center justify-between gap-2 text-[11px]"
                      >
                        <span className="font-mono text-foreground">
                          Ø{g.diameterMm.toFixed(2)} mm
                          {g.holeType !== "CIRCLE" ? ` (${g.holeType})` : ""}
                        </span>
                        <span className="flex shrink-0 items-center gap-1.5 text-muted-foreground">
                          <Badge variant="outline" className="h-4 px-1 text-[10px]">
                            {g.plated ? t("board.plated") : t("board.nonPlated")}
                          </Badge>
                          <span className="font-mono">×{g.count}</span>
                        </span>
                      </div>
                    ))}
                  </div>
                </ScrollArea>
              )}
            </div>

            {/* HDI Drill Spans Breakdown (when multi-span HDI board detected) */}
            {drillSpans.length > 1 && (
              <div
                className={cn(
                  "border border-violet-500/25 bg-violet-500/5 p-2 sm:col-span-2",
                  SHADCN_ITEM_RADIUS
                )}
              >
                <div className="mb-1.5 flex flex-wrap items-center justify-between gap-1.5">
                  <span className="text-[11px] font-medium text-foreground">
                    {t("board.drillSpansTitle", { count: drillSpans.length })}
                  </span>
                  {ds.stackedViaComboCount > 0 && (
                    <Badge
                      variant="outline"
                      className="h-4 border-violet-500/35 px-1.5 text-[10px] text-violet-700 dark:text-violet-300"
                    >
                      {t("board.stackedCombos", { count: ds.stackedViaComboCount })}
                    </Badge>
                  )}
                </div>
                <div className="grid grid-cols-1 gap-1 sm:grid-cols-2">
                  {drillSpans.map((sp) => (
                    <div
                      key={`${sp.startIndex}-${sp.endIndex}`}
                      className="flex items-center justify-between gap-2 text-[11px]"
                    >
                      <span className="truncate font-mono text-foreground">
                        {sp.startIndex}-{sp.endIndex} ({sp.startLayer}→{sp.endLayer})
                      </span>
                      <span className="flex shrink-0 items-center gap-1.5 text-muted-foreground">
                        <Badge variant="secondary" className="h-4 px-1 text-[10px]">
                          {sp.isLaser
                            ? t("board.laserMethod")
                            : sp.isThrough
                              ? t("board.mechThrough")
                              : t("board.mechBuried")}
                        </Badge>
                        <span className="font-mono">×{sp.count}</span>
                      </span>
                    </div>
                  ))}
                </div>
              </div>
            )}
          </div>
        </CollapsibleContent>
      </Collapsible>
    </div>
  );
}
