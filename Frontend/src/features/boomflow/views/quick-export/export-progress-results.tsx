import { useMemo, useState } from "react";
import { useTranslation } from "react-i18next";

import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle
} from "@/components/ui/dialog";
import { IconPlaceholder } from "@/components/ui/icons/icon-placeholder";
import { Progress } from "@/components/ui/progress";
import { ScrollArea } from "@/components/ui/scroll-area";
import { Separator } from "@/components/ui/separator";
import { boomflowApi } from "@/features/boomflow/api/boomflow-api";
import {
  SHADCN_CONTROL_RADIUS,
  SHADCN_ITEM_RADIUS,
  SHADCN_PANEL_RADIUS
} from "@/features/boomflow/constants";
import type {
  QuickExportDiagnostic,
  QuickExportFileItem,
  QuickExportLogResult,
  QuickExportProgressEvent,
  QuickExportRunResult,
  QuickExportStepStatus
} from "@/features/boomflow/types";
import { cn } from "@/lib/utils";
import { toast } from "sonner";

import { formatElapsedSec, formatFileSize } from "./quick-export-presets";

type FileCategoryFilter = "all" | "cam" | "smt" | "asm" | "mech" | "zip";

interface ExportProgressResultsProps {
  running: boolean;
  progress: QuickExportProgressEvent | null;
  result: QuickExportRunResult | null;
  extraFiles: QuickExportFileItem[];
  extraSteps: QuickExportStepStatus[];
  extraDiagnostics: QuickExportDiagnostic[];
  onRevealPath: (path: string) => void;
}

function matchesCategoryFilter(file: QuickExportFileItem, filter: FileCategoryFilter): boolean {
  if (filter === "all") return true;
  if (filter === "cam") return file.category === "cam" || file.category === "drill";
  if (filter === "smt") return file.category === "smt";
  if (filter === "asm") {
    return file.category === "asm" || file.category === "pdf" || file.category === "ibom";
  }
  if (filter === "mech") return file.category === "dxf" || file.category === "ipc";
  if (filter === "zip") return file.category === "zip" || file.category === "doc";
  return true;
}

function StepStatusIcon({ status }: { status: QuickExportStepStatus["status"] }) {
  switch (status) {
    case "running":
      return (
        <IconPlaceholder
          lucide="Loader2"
          hugeicons="Loading03Icon"
          remixicon="RiLoader4Line"
          className="size-3.5 shrink-0 animate-spin text-primary"
        />
      );
    case "done":
      return (
        <IconPlaceholder
          lucide="CheckCircle2"
          hugeicons="CheckmarkCircle02Icon"
          remixicon="RiCheckboxCircleLine"
          className="size-3.5 shrink-0 text-emerald-600 dark:text-emerald-400"
        />
      );
    case "warning":
      return (
        <IconPlaceholder
          lucide="AlertTriangle"
          hugeicons="Alert02Icon"
          remixicon="RiAlertLine"
          className="size-3.5 shrink-0 text-amber-600 dark:text-amber-400"
        />
      );
    case "error":
      return (
        <IconPlaceholder
          lucide="AlertCircle"
          hugeicons="AlertCircleIcon"
          remixicon="RiErrorWarningLine"
          className="size-3.5 shrink-0 text-destructive"
        />
      );
    case "skipped":
      return (
        <IconPlaceholder
          lucide="Minus"
          hugeicons="MinusSignIcon"
          remixicon="RiSubtractLine"
          className="size-3.5 shrink-0 text-muted-foreground/60"
        />
      );
    default:
      return (
        <IconPlaceholder
          lucide="Circle"
          hugeicons="CircleIcon"
          remixicon="RiCheckboxBlankCircleLine"
          className="size-3.5 shrink-0 text-muted-foreground/50"
        />
      );
  }
}

export function ExportProgressResults({
  running,
  progress,
  result,
  extraFiles,
  extraSteps,
  extraDiagnostics,
  onRevealPath
}: ExportProgressResultsProps) {
  const { t } = useTranslation("quick-export");
  const [categoryFilter, setCategoryFilter] = useState<FileCategoryFilter>("all");
  const [logDialogOpen, setLogDialogOpen] = useState(false);
  const [logLoading, setLogLoading] = useState(false);
  const [logData, setLogData] = useState<QuickExportLogResult | null>(null);

  const mergedSteps = useMemo(() => {
    const base = running && progress?.stepStates.length
      ? progress.stepStates
      : result?.steps ?? progress?.stepStates ?? [];
    if (extraSteps.length === 0) return base;
    const map = new Map(base.map((s) => [s.key, s]));
    for (const s of extraSteps) {
      map.set(s.key, s);
    }
    return Array.from(map.values());
  }, [running, progress, result, extraSteps]);

  const mergedFiles = useMemo(() => {
    const base = result?.files ?? [];
    if (extraFiles.length === 0) return base;
    const seen = new Set(base.map((f) => f.fullPath.toLowerCase()));
    return [...base, ...extraFiles.filter((f) => !seen.has(f.fullPath.toLowerCase()))];
  }, [result, extraFiles]);

  const mergedDiagnostics = useMemo(
    () => [...(result?.diagnostics ?? []), ...extraDiagnostics],
    [result, extraDiagnostics]
  );

  const filteredFiles = useMemo(
    () => mergedFiles.filter((f) => matchesCategoryFilter(f, categoryFilter)),
    [mergedFiles, categoryFilter]
  );

  const handleOpenLog = async (logPath: string) => {
    setLogDialogOpen(true);
    setLogLoading(true);
    setLogData(null);
    try {
      const data = await boomflowApi.quickExportReadLog({ path: logPath });
      setLogData(data);
    } catch (err) {
      toast.error(t("results.viewLog"), {
        description: err instanceof Error ? err.message : String(err)
      });
      setLogDialogOpen(false);
    } finally {
      setLogLoading(false);
    }
  };

  const percent = running
    ? Math.max(2, Math.min(99, progress?.percent ?? 5))
    : result
      ? 100
      : 0;

  const warningCount =
    (result?.stats.warningCount ?? 0) +
    extraDiagnostics.filter((d) => d.severity === "warning").length;
  const errorCount =
    (result?.stats.errorCount ?? 0) +
    extraDiagnostics.filter((d) => d.severity === "error").length;

  const isIdle = !running && !result && mergedSteps.length === 0;

  return (
    <div className="space-y-3">
      {/* 1. Live Pipeline Card */}
      <section
        className={cn(
          "space-y-2.5 border border-border/75 bg-card p-3 shadow-xs",
          SHADCN_PANEL_RADIUS
        )}
      >
        <div className="flex items-center justify-between gap-2">
          <div className="flex items-center gap-1.5 text-xs font-semibold text-foreground">
            <IconPlaceholder
              lucide="Terminal"
              hugeicons="ComputerTerminal01Icon"
              remixicon="RiTerminalBoxLine"
              className="size-3.5 text-primary"
            />
            <span>{t("pipeline.title")}</span>
          </div>
          {running && progress && (
            <Badge variant="secondary" className="h-5 px-1.5 font-mono text-[10px]">
              {percent}%
            </Badge>
          )}
          {!running && result && (
            <Badge
              variant={
                !result.ok || errorCount > 0
                  ? "destructive"
                  : warningCount > 0
                    ? "outline"
                    : "secondary"
              }
              className={cn(
                "h-5 px-1.5 font-mono text-[10px]",
                result.ok &&
                  errorCount === 0 &&
                  warningCount === 0 &&
                  "border-emerald-500/30 bg-emerald-500/10 text-emerald-700 dark:text-emerald-300",
                result.ok &&
                  errorCount === 0 &&
                  warningCount > 0 &&
                  "border-amber-500/40 bg-amber-500/10 text-amber-800 dark:text-amber-300"
              )}
            >
              {t("pipeline.elapsed", { sec: formatElapsedSec(result.stats.elapsedMs) })}
            </Badge>
          )}
        </div>

        {isIdle ? (
          <div
            className={cn(
              "flex flex-col items-center justify-center gap-1.5 border border-dashed border-border/70 bg-muted/15 px-4 py-7 text-center",
              SHADCN_ITEM_RADIUS
            )}
          >
            <IconPlaceholder
              lucide="FileDown"
              hugeicons="FileExportIcon"
              remixicon="RiFileDownloadLine"
              className="size-7 text-muted-foreground/60"
            />
            <p className="text-xs font-medium text-foreground">{t("pipeline.idleTitle")}</p>
            <p className="max-w-xs text-[11px] leading-relaxed text-muted-foreground">
              {t("pipeline.idleHint")}
            </p>
          </div>
        ) : (
          <>
            {/* Progress Bar + Active Headline */}
            <div className="space-y-1.5">
              <div className="flex items-center justify-between gap-2 text-[11px]">
                <span className="truncate font-medium text-foreground">
                  {running
                    ? t("pipeline.running", {
                        step:
                          t(`pipeline.stepLabels.${progress?.currentStepKey ?? ""}`, {
                            defaultValue: progress?.currentStepLabel || ""
                          }) || "..."
                      })
                    : !result?.ok || errorCount > 0
                      ? t("pipeline.completedError")
                      : warningCount > 0
                        ? t("pipeline.completedWarn", { count: warningCount })
                        : t("pipeline.completedOk")}
                </span>
                {progress && running && (
                  <span className="shrink-0 font-mono text-[10px] text-muted-foreground">
                    {progress.completedSteps}/{progress.totalSteps}
                  </span>
                )}
              </div>
              <Progress value={percent} className="h-1.5" />
            </div>

            {/* Step-by-Step Timeline */}
            <div className="space-y-1">
              {mergedSteps
                .filter((s) => s.status !== "skipped")
                .map((step) => (
                  <div
                    key={step.key}
                    className={cn(
                      "flex items-center justify-between gap-2 border px-2.5 py-1.5 text-xs transition-colors",
                      SHADCN_ITEM_RADIUS,
                      step.status === "running" && "border-primary/45 bg-primary/6",
                      step.status === "done" && "border-border/50 bg-muted/15",
                      step.status === "warning" && "border-amber-500/35 bg-amber-500/8",
                      step.status === "error" && "border-destructive/40 bg-destructive/8",
                      step.status === "pending" && "border-border/40 bg-transparent opacity-65"
                    )}
                  >
                    <div className="flex min-w-0 items-center gap-2">
                      <StepStatusIcon status={step.status} />
                      <div className="min-w-0">
                        <div className="truncate text-[11px] font-medium text-foreground">
                          {t(`pipeline.stepLabels.${step.key}`, { defaultValue: step.key })}
                        </div>
                        {step.message && (
                          <div className="truncate text-[10px] text-muted-foreground" title={step.message}>
                            {step.message}
                          </div>
                        )}
                      </div>
                    </div>
                    <div className="flex shrink-0 items-center gap-1.5">
                      {step.warningCount > 0 && (
                        <Badge
                          variant="outline"
                          className="h-4 border-amber-500/40 px-1.5 text-[10px] text-amber-700 dark:text-amber-300"
                          title={t("pipeline.warningBadge", { count: step.warningCount })}
                        >
                          {t("pipeline.warningBadge", { count: step.warningCount })}
                        </Badge>
                      )}
                      {step.errorCount > 0 && (
                        <Badge
                          variant="destructive"
                          className="h-4 px-1.5 text-[10px]"
                          title={t("pipeline.errorBadge", { count: step.errorCount })}
                        >
                          {t("pipeline.errorBadge", { count: step.errorCount })}
                        </Badge>
                      )}
                      {step.elapsedMs > 0 && (
                        <span className="font-mono text-[10px] text-muted-foreground">
                          {formatElapsedSec(step.elapsedMs)}s
                        </span>
                      )}
                    </div>
                  </div>
                ))}
            </div>
          </>
        )}
      </section>

      {/* 2. Verification Summary & Quick Delivery Actions */}
      {result && (
        <section
          className={cn(
            "space-y-2.5 border border-border/75 bg-card p-3 shadow-xs",
            SHADCN_PANEL_RADIUS
          )}
        >
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex items-center gap-1.5 text-xs font-semibold text-foreground">
              <IconPlaceholder
                lucide="CheckCircle2"
                hugeicons="CheckmarkCircle02Icon"
                remixicon="RiCheckboxCircleLine"
                className="size-3.5 text-emerald-600 dark:text-emerald-400"
              />
              <span>{t("results.summaryTitle")}</span>
            </div>
            <div className="flex flex-wrap items-center gap-1">
              <Badge variant="secondary" className="h-5 px-1.5 font-mono text-[10px]">
                {t("results.filesCount", { count: mergedFiles.length })}
              </Badge>
              {result.stats.gerberCount > 0 && (
                <Badge variant="outline" className="h-5 px-1.5 font-mono text-[10px]">
                  {t("results.gerberCount", { count: result.stats.gerberCount })}
                </Badge>
              )}
              {result.stats.drillCount > 0 && (
                <Badge variant="outline" className="h-5 px-1.5 font-mono text-[10px]">
                  {t("results.drillCount", { count: result.stats.drillCount })}
                </Badge>
              )}
              <Badge variant="outline" className="h-5 px-1.5 font-mono text-[10px]">
                {formatFileSize(
                  mergedFiles.reduce((acc, f) => acc + f.sizeBytes, 0)
                )}
              </Badge>
            </div>
          </div>

          {/* Quick Action Buttons */}
          <div className="flex flex-wrap gap-1.5">
            <Button
              type="button"
              size="sm"
              variant="default"
              onClick={() => onRevealPath(result.outputRoot)}
            >
              <IconPlaceholder
                lucide="FolderOpen"
                hugeicons="FolderOpenIcon"
                remixicon="RiFolderOpenLine"
                className="size-3.5"
              />
              {t("results.openOutputDir")}
            </Button>

            {result.gerberZipPath && (
              <Button
                type="button"
                size="sm"
                variant="secondary"
                onClick={() => onRevealPath(result.gerberZipPath!)}
              >
                <IconPlaceholder
                  lucide="Package"
                  hugeicons="PackageIcon"
                  remixicon="RiArchiveLine"
                  className="size-3.5"
                />
                {t("results.revealGerberZip")}
              </Button>
            )}

            {result.fullArchiveZipPath && (
              <Button
                type="button"
                size="sm"
                variant="outline"
                onClick={() => onRevealPath(result.fullArchiveZipPath!)}
              >
                <IconPlaceholder
                  lucide="Download"
                  hugeicons="Download01Icon"
                  remixicon="RiDownload2Line"
                  className="size-3.5"
                />
                {t("results.revealFullZip")}
              </Button>
            )}

            {result.fabDrawingPdfPath && (
              <Button
                type="button"
                size="sm"
                variant="secondary"
                onClick={() => onRevealPath(result.fabDrawingPdfPath!)}
              >
                <IconPlaceholder
                  lucide="DraftingCompass"
                  hugeicons="RulerIcon"
                  remixicon="RiCompasses2Line"
                  className="size-3.5"
                />
                {t("results.openFabPdf")}
              </Button>
            )}

            {result.readmePath && (
              <Button
                type="button"
                size="sm"
                variant="outline"
                onClick={() => onRevealPath(result.readmePath!)}
              >
                <IconPlaceholder
                  lucide="FileText"
                  hugeicons="File01Icon"
                  remixicon="RiFileTextLine"
                  className="size-3.5"
                />
                {t("results.openReadme")}
              </Button>
            )}
          </div>

          {/* Diagnostics & Log Alerts */}
          {mergedDiagnostics.length > 0 && (
            <>
              <Separator className="bg-border/60" />
              <div className="space-y-1.5">
                <div className="text-[11px] font-medium text-foreground">
                  {t("results.diagnosticsTitle", { count: mergedDiagnostics.length })}
                </div>
                <div className="max-h-40 space-y-1 overflow-y-auto pr-1">
                  {mergedDiagnostics.map((diag, idx) => (
                    <div
                      key={`${diag.source}-${idx}`}
                      className={cn(
                        "flex items-start justify-between gap-2 border px-2.5 py-1.5 text-[11px]",
                        SHADCN_ITEM_RADIUS,
                        diag.severity === "error" &&
                          "border-destructive/40 bg-destructive/10 text-destructive",
                        diag.severity === "warning" &&
                          "border-amber-500/35 bg-amber-500/8 text-amber-800 dark:text-amber-300",
                        diag.severity === "info" &&
                          "border-border/60 bg-muted/25 text-muted-foreground"
                      )}
                    >
                      <div className="min-w-0 space-y-0.5">
                        <div className="flex items-center gap-1.5">
                          <Badge variant="outline" className="h-4 px-1 font-mono text-[9px]">
                            {diag.source}
                          </Badge>
                        </div>
                        <p className="break-words leading-snug">{diag.message}</p>
                      </div>
                      {diag.logPath && (
                        <Button
                          type="button"
                          size="xs"
                          variant="ghost"
                          className="h-6 shrink-0 px-1.5 text-[10px]"
                          onClick={() => void handleOpenLog(diag.logPath!)}
                        >
                          <IconPlaceholder
                            lucide="FileSearch"
                            hugeicons="FileSearchIcon"
                            remixicon="RiFileSearchLine"
                            className="size-3"
                          />
                          {t("results.viewLog")}
                        </Button>
                      )}
                    </div>
                  ))}
                </div>
              </div>
            </>
          )}

          {/* Categorized Output File Manifest */}
          {mergedFiles.length > 0 && (
            <>
              <Separator className="bg-border/60" />
              <div className="space-y-2">
                <div className="flex flex-wrap gap-1">
                  {(["all", "cam", "smt", "asm", "mech", "zip"] as FileCategoryFilter[]).map(
                    (cat) => {
                      const count = mergedFiles.filter((f) =>
                        matchesCategoryFilter(f, cat)
                      ).length;
                      if (cat !== "all" && count === 0) return null;
                      return (
                        <button
                          key={cat}
                          type="button"
                          onClick={() => setCategoryFilter(cat)}
                          className={cn(
                            "border px-2 py-0.5 text-[11px] font-medium transition-colors",
                            SHADCN_CONTROL_RADIUS,
                            categoryFilter === cat
                              ? "border-primary bg-primary text-primary-foreground"
                              : "border-border/60 bg-muted/25 text-muted-foreground hover:text-foreground"
                          )}
                        >
                          {t(`results.categories.${cat}`)} ({count})
                        </button>
                      );
                    }
                  )}
                </div>

                <div className="max-h-64 space-y-1 overflow-y-auto pr-1">
                  {filteredFiles.map((file) => (
                    <div
                      key={file.fullPath}
                      className={cn(
                        "flex items-center justify-between gap-2 border px-2.5 py-1.5 text-xs transition-colors hover:bg-muted/30",
                        SHADCN_ITEM_RADIUS,
                        file.isEmptyWarning
                          ? "border-destructive/45 bg-destructive/8"
                          : "border-border/55 bg-muted/10"
                      )}
                    >
                      <div className="min-w-0 flex-1">
                        <div className="flex flex-wrap items-center gap-1.5">
                          <span className="truncate font-mono text-[11px] font-medium text-foreground">
                            {file.name}
                          </span>
                          {file.layerRole && (
                            <Badge variant="secondary" className="h-4 px-1 text-[9px]">
                              {file.layerRole}
                            </Badge>
                          )}
                          {file.isEmptyWarning && (
                            <Badge variant="destructive" className="h-4 px-1 text-[9px]">
                              {t("results.emptyFileBadge")}
                            </Badge>
                          )}
                        </div>
                        <p className="truncate font-mono text-[10px] text-muted-foreground">
                          {file.relativePath}
                        </p>
                      </div>
                      <div className="flex shrink-0 items-center gap-1.5">
                        <span className="font-mono text-[10px] text-muted-foreground">
                          {formatFileSize(file.sizeBytes)}
                        </span>
                        <Button
                          type="button"
                          size="icon-xs"
                          variant="ghost"
                          title={t("results.revealFile")}
                          onClick={() => onRevealPath(file.fullPath)}
                        >
                          <IconPlaceholder
                            lucide="ExternalLink"
                            hugeicons="LinkSquare02Icon"
                            remixicon="RiExternalLinkLine"
                            className="size-3"
                          />
                        </Button>
                      </div>
                    </div>
                  ))}
                </div>
              </div>
            </>
          )}
        </section>
      )}

      {/* Raw Allegro Log Viewer Modal */}
      <Dialog open={logDialogOpen} onOpenChange={setLogDialogOpen}>
        <DialogContent className="max-w-2xl">
          <DialogHeader>
            <DialogTitle>{t("results.logModalTitle")}</DialogTitle>
            <DialogDescription className="truncate font-mono text-xs">
              {logData?.path || ""}
            </DialogDescription>
          </DialogHeader>
          {logLoading ? (
            <div className="flex items-center justify-center py-8 text-xs text-muted-foreground">
              <IconPlaceholder
                lucide="Loader2"
                hugeicons="Loading03Icon"
                remixicon="RiLoader4Line"
                className="mr-2 size-4 animate-spin"
              />
              Loading...
            </div>
          ) : (
            <div className="space-y-2">
              {logData?.truncated && (
                <p className="text-[11px] text-amber-600 dark:text-amber-400">
                  {t("results.logTruncated")}
                </p>
              )}
              <ScrollArea className="h-80 rounded-md border border-border bg-muted/30 p-3">
                <pre className="whitespace-pre-wrap break-all font-mono text-[11px] leading-relaxed text-foreground">
                  {logData?.content || ""}
                </pre>
              </ScrollArea>
            </div>
          )}
        </DialogContent>
      </Dialog>
    </div>
  );
}
