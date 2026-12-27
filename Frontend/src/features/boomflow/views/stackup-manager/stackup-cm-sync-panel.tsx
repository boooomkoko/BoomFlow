import { memo, useMemo } from "react";
import { useTranslation } from "react-i18next";

import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert";
import { Badge } from "@/components/ui/badge";
import { Checkbox } from "@/components/ui/checkbox";
import { IconPlaceholder } from "@/components/ui/icons/icon-placeholder";
import { ScrollArea } from "@/components/ui/scroll-area";
import { Separator } from "@/components/ui/separator";
import { SHADCN_ITEM_RADIUS } from "@/features/boomflow/constants";
import type {
  ImpedanceRuleConfig,
  SpacingConfig,
  StackupApplyOptions,
  StackupApplyResult,
  StackupBoardContext,
  StackupLayer
} from "@/features/boomflow/generated";
import {
  formatDim,
  parseDimToMm,
  type StackupDisplayUnit
} from "@/features/boomflow/stores/stackup-store";
import { cn } from "@/lib/utils";

import { StackupNumericInput } from "./stackup-numeric-input";

interface StackupCmSyncPanelProps {
  unit: StackupDisplayUnit;
  layers: StackupLayer[];
  rules: ImpedanceRuleConfig[];
  spacing: SpacingConfig;
  applyOptions: StackupApplyOptions;
  boardContext: StackupBoardContext | null;
  lastApplyResult: StackupApplyResult | null;
  onUpdateSpacing: (patch: Partial<SpacingConfig>) => void;
  onUpdateApplyOptions: (patch: Partial<StackupApplyOptions>) => void;
}

export const StackupCmSyncPanel = memo(function StackupCmSyncPanel({
  unit,
  layers,
  rules,
  spacing,
  applyOptions,
  boardContext,
  lastApplyResult,
  onUpdateSpacing,
  onUpdateApplyOptions
}: StackupCmSyncPanelProps) {
  const { t } = useTranslation("stackup-manager");

  const existingPcsMap = useMemo(() => {
    const map = new Map<string, { locked: boolean }>();
    for (const c of boardContext?.physicalCsets ?? []) {
      map.set(c.name.toUpperCase(), { locked: c.isLocked });
    }
    return map;
  }, [boardContext]);

  const existingScsSet = useMemo(() => {
    return new Set((boardContext?.spacingCsets ?? []).map((s) => s.toUpperCase()));
  }, [boardContext]);

  const enabledRules = useMemo(() => rules.filter((r) => r.enabled), [rules]);

  const targetCopperCount = useMemo(
    () => layers.filter((l) => l.role === "signal" || l.role === "plane").length,
    [layers]
  );
  const liveCopperCount = useMemo(
    () =>
      (boardContext?.layers ?? []).filter(
        (l) => l.role === "signal" || l.role === "plane"
      ).length,
    [boardContext]
  );

  const spacingFields: Array<{
    key: keyof SpacingConfig;
    label: string;
    value: number;
  }> = [
    { key: "lineLineMm", label: t("cmSync.spLineLine"), value: spacing.lineLineMm },
    { key: "lineShapeMm", label: t("cmSync.spLineShape"), value: spacing.lineShapeMm },
    { key: "lineViaMm", label: t("cmSync.spLineVia"), value: spacing.lineViaMm },
    { key: "lineSmdMm", label: t("cmSync.spLineSmd"), value: spacing.lineSmdMm },
    { key: "lineThruMm", label: t("cmSync.spLineThru"), value: spacing.lineThruMm },
    { key: "shapeShapeMm", label: t("cmSync.spShapeShape"), value: spacing.shapeShapeMm },
    { key: "viaViaMm", label: t("cmSync.spViaVia"), value: spacing.viaViaMm },
    { key: "viaShapeMm", label: t("cmSync.spViaShape"), value: spacing.viaShapeMm },
    { key: "holeLineMm", label: t("cmSync.spHoleLine"), value: spacing.holeLineMm },
    { key: "holeShapeMm", label: t("cmSync.spHoleShape"), value: spacing.holeShapeMm }
  ];

  return (
    <ScrollArea
      className="min-h-0 flex-1"
      viewportClassName="[&>div]:!block [&>div]:!min-w-0"
    >
      <div className="flex min-w-0 flex-col gap-3 p-1">
        {/* Live Allegro Board Connection Info */}
        {boardContext ? (
          <Alert className="min-w-0">
            <IconPlaceholder
              lucide="CheckCircle2"
              hugeicons="CheckmarkCircle02Icon"
              remixicon="RiCheckboxCircleLine"
            />
            <AlertTitle
              className="min-w-0 truncate font-mono text-xs"
              title={boardContext.designName}
            >
              {boardContext.designName}
            </AlertTitle>
            <AlertDescription className="min-w-0 [overflow-wrap:anywhere]">
              {t("cmSync.boardInfo", {
                name: boardContext.designName,
                units: boardContext.units,
                accuracy: boardContext.accuracy,
                layers: liveCopperCount
              })}
            </AlertDescription>
          </Alert>
        ) : (
          <Alert className="min-w-0">
            <IconPlaceholder
              lucide="Info"
              hugeicons="InformationCircleIcon"
              remixicon="RiInformationLine"
            />
            <AlertDescription className="min-w-0 [overflow-wrap:anywhere]">
              {t("cmSync.notConnected")}
            </AlertDescription>
          </Alert>
        )}

        {/* Last Apply Result Banner */}
        {lastApplyResult ? (
          <Alert
            variant={lastApplyResult.ok ? "default" : "destructive"}
            className="min-w-0"
          >
            <IconPlaceholder
              lucide={lastApplyResult.ok ? "Sparkles" : "AlertTriangle"}
              hugeicons={lastApplyResult.ok ? "SparklesIcon" : "Alert02Icon"}
              remixicon={lastApplyResult.ok ? "RiSparklingLine" : "RiAlertLine"}
            />
            <AlertTitle className="min-w-0 truncate">
              {t("cmSync.lastApplyResult")}
            </AlertTitle>
            <AlertDescription className="flex min-w-0 flex-col gap-1 [overflow-wrap:anywhere]">
              <span className="font-mono text-xs">{lastApplyResult.summary}</span>
              {lastApplyResult.warnings.map((w, idx) => (
                <span key={idx} className="text-xs text-amber-600 dark:text-amber-400">
                  • {w}
                </span>
              ))}
            </AlertDescription>
          </Alert>
        ) : null}

        {/* Execution Scope Switches (flat clean surfaces, no nested outer ScrollArea border) */}
        <div className="flex flex-col gap-2">
          <h4 className="text-xs font-semibold text-foreground">
            {t("cmSync.scopeTitle")}
          </h4>

          {/* Scope 1: Allegro Cross-Section */}
          <div
            className={cn(
              "flex flex-col gap-1.5 bg-muted/30 p-2.5",
              SHADCN_ITEM_RADIUS
            )}
          >
            <label className="flex cursor-pointer items-start gap-2.5">
              <Checkbox
                checked={applyOptions.applyStackup}
                onCheckedChange={(v) =>
                  onUpdateApplyOptions({ applyStackup: Boolean(v) })
                }
                className="mt-0.5"
              />
              <div className="flex flex-col gap-0.5">
                <span className="text-xs font-medium">{t("cmSync.applyStackup")}</span>
                <span className="text-[11px] text-muted-foreground">
                  {t("cmSync.applyStackupDesc")}
                </span>
              </div>
            </label>
            {applyOptions.applyStackup ? (
              <label className="ml-6 flex cursor-pointer items-center gap-2 text-[11px] text-foreground">
                <Checkbox
                  checked={applyOptions.includeSolderMask}
                  onCheckedChange={(v) =>
                    onUpdateApplyOptions({ includeSolderMask: Boolean(v) })
                  }
                />
                <span>{t("cmSync.includeMask")}</span>
              </label>
            ) : null}
          </div>

          {/* Scope 2: Physical CSets */}
          <div
            className={cn(
              "flex flex-col gap-2 bg-muted/30 p-2.5",
              SHADCN_ITEM_RADIUS
            )}
          >
            <label className="flex cursor-pointer items-start gap-2.5">
              <Checkbox
                checked={applyOptions.applyPhysicalCsets}
                onCheckedChange={(v) =>
                  onUpdateApplyOptions({ applyPhysicalCsets: Boolean(v) })
                }
                className="mt-0.5"
              />
              <div className="flex flex-1 flex-col gap-0.5">
                <span className="text-xs font-medium">{t("cmSync.applyPhysical")}</span>
                <span className="text-[11px] text-muted-foreground">
                  {t("cmSync.applyPhysicalDesc")}
                </span>
              </div>
            </label>
            {applyOptions.applyPhysicalCsets ? (
              <div className="ml-6 flex flex-col gap-2">
                <label className="flex cursor-pointer items-center gap-2 text-[11px]">
                  <Checkbox
                    checked={applyOptions.updateDefaultPhysical}
                    onCheckedChange={(v) =>
                      onUpdateApplyOptions({ updateDefaultPhysical: Boolean(v) })
                    }
                  />
                  <span>{t("cmSync.updateDefaultPcs")}</span>
                </label>
                <div className="grid grid-cols-2 gap-2">
                  <div className="flex flex-col gap-0.5">
                    <span className="text-[10px] text-muted-foreground">
                      {t("cmSync.neckRatio")}
                    </span>
                    <StackupNumericInput
                      value={String(applyOptions.neckWidthRatio)}
                      onCommit={(raw) => {
                        const v = Number.parseFloat(raw.trim());
                        if (!Number.isFinite(v) || v < 0.5 || v > 1.0) return false;
                        onUpdateApplyOptions({ neckWidthRatio: v });
                        return true;
                      }}
                      className="font-mono text-xs"
                    />
                  </div>
                  <div className="flex flex-col gap-0.5">
                    <span className="text-[10px] text-muted-foreground">
                      {t("cmSync.dpTol")} (mil)
                    </span>
                    <StackupNumericInput
                      value={String(applyOptions.dpGapToleranceMil)}
                      onCommit={(raw) => {
                        const v = Number.parseFloat(raw.trim());
                        if (!Number.isFinite(v) || v < 0 || v > 5.0) return false;
                        onUpdateApplyOptions({ dpGapToleranceMil: v });
                        return true;
                      }}
                      className="font-mono text-xs"
                    />
                  </div>
                </div>
              </div>
            ) : null}
          </div>

          {/* Scope 3: Spacing CSets */}
          <label
            className={cn(
              "flex cursor-pointer items-start gap-2.5 bg-muted/30 p-2.5",
              SHADCN_ITEM_RADIUS
            )}
          >
            <Checkbox
              checked={applyOptions.applySpacingCsets}
              onCheckedChange={(v) =>
                onUpdateApplyOptions({ applySpacingCsets: Boolean(v) })
              }
              className="mt-0.5"
            />
            <div className="flex flex-1 flex-col gap-0.5">
              <span className="text-xs font-medium">{t("cmSync.applySpacing")}</span>
              <span className="text-[11px] text-muted-foreground">
                {t("cmSync.applySpacingDesc")}
              </span>
            </div>
          </label>

          <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
            <label
              className={cn(
                "flex cursor-pointer items-start gap-2 bg-muted/30 p-2.5",
                SHADCN_ITEM_RADIUS
              )}
            >
              <Checkbox
                checked={applyOptions.createNetClasses}
                onCheckedChange={(v) =>
                  onUpdateApplyOptions({ createNetClasses: Boolean(v) })
                }
                className="mt-0.5"
              />
              <div className="flex flex-col gap-0.5">
                <span className="text-xs font-medium">{t("cmSync.createNetClasses")}</span>
                <span className="text-[10px] text-muted-foreground">
                  {t("cmSync.createNetClassesDesc")}
                </span>
              </div>
            </label>

            <div
              className={cn(
                "flex flex-col gap-2 bg-muted/30 p-2.5",
                SHADCN_ITEM_RADIUS
              )}
            >
              <label className="flex cursor-pointer items-start gap-2">
                <Checkbox
                  checked={applyOptions.applyElectricalCsets}
                  onCheckedChange={(v) =>
                    onUpdateApplyOptions({ applyElectricalCsets: Boolean(v) })
                  }
                  className="mt-0.5"
                />
                <span className="text-xs">{t("cmSync.applyElectrical")}</span>
              </label>
              <label className="flex cursor-pointer items-start gap-2">
                <Checkbox
                  checked={applyOptions.unlockLockedCsets}
                  onCheckedChange={(v) =>
                    onUpdateApplyOptions({ unlockLockedCsets: Boolean(v) })
                  }
                  className="mt-0.5"
                />
                <span className="text-xs">{t("cmSync.unlockLocked")}</span>
              </label>
            </div>
          </div>
        </div>

        {/* DEFAULT Spacing CSet Matrix */}
        {applyOptions.applySpacingCsets ? (
          <>
            <Separator />
            <div className="flex flex-col gap-2">
              <div className="flex items-center justify-between">
                <h4 className="text-xs font-semibold">
                  {t("cmSync.defaultSpacingTitle")} ({unit})
                </h4>
                <label className="flex cursor-pointer items-center gap-1.5 text-xs text-muted-foreground">
                  <Checkbox
                    checked={spacing.updateDefaultSpacing}
                    onCheckedChange={(v) =>
                      onUpdateSpacing({ updateDefaultSpacing: Boolean(v) })
                    }
                  />
                  <span>DEFAULT</span>
                </label>
              </div>
              {spacing.updateDefaultSpacing ? (
                <div className="grid grid-cols-2 gap-2 sm:grid-cols-5">
                  {spacingFields.map((f) => (
                    <div key={f.key} className="flex flex-col gap-0.5">
                      <span className="truncate text-[10px] text-muted-foreground">
                        {f.label}
                      </span>
                      <StackupNumericInput
                        value={formatDim(f.value, unit, unit === "mm" ? 3 : 2)}
                        onCommit={(raw) => {
                          const mm = parseDimToMm(raw, unit);
                          if (mm === null || mm <= 0 || mm > 5) return false;
                          onUpdateSpacing({ [f.key]: mm } as Partial<SpacingConfig>);
                          return true;
                        }}
                        className="font-mono text-xs"
                      />
                    </div>
                  ))}
                </div>
              ) : null}
            </div>
          </>
        ) : null}

        {/* Live Board Diff Preview */}
        <Separator />
        <div className="flex flex-col gap-2">
          <h4 className="text-xs font-semibold">{t("cmSync.diffPreviewTitle")}</h4>

          <div className="flex flex-wrap items-center gap-1.5">
            {applyOptions.applyStackup ? (
              <Badge variant="secondary" className="font-mono">
                Cross-Section: {boardContext ? `${liveCopperCount}L → ` : ""}
                {targetCopperCount}L
              </Badge>
            ) : null}
            {enabledRules.map((r) => {
              const up = r.name.trim().toUpperCase();
              const pcsInfo = existingPcsMap.get(up);
              const scsExists = existingScsSet.has(up);
              return (
                <div
                  key={r.id}
                  className={cn(
                    "inline-flex max-w-full flex-wrap items-center gap-1 border border-border bg-muted/30 px-2 py-0.5 text-[11px]",
                    SHADCN_ITEM_RADIUS
                  )}
                >
                  <span className="max-w-full truncate font-mono font-semibold" title={up}>
                    {up}
                  </span>
                  <Badge variant={pcsInfo ? "secondary" : "default"}>
                    PCS:{pcsInfo ? t("cmSync.badgeUpdate") : t("cmSync.badgeNew")}
                  </Badge>
                  {pcsInfo?.locked ? (
                    <Badge variant="destructive">{t("cmSync.badgeLocked")}</Badge>
                  ) : null}
                  {applyOptions.applySpacingCsets && r.createSpacingCset ? (
                    <Badge variant="outline">
                      SCS:{scsExists ? t("cmSync.badgeUpdate") : t("cmSync.badgeNew")}
                    </Badge>
                  ) : null}
                </div>
              );
            })}
          </div>
        </div>
      </div>
    </ScrollArea>
  );
});
