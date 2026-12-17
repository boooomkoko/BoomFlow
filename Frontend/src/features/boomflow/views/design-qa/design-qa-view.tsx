import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { toast } from "sonner";

import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { IconPlaceholder } from "@/components/ui/icons/icon-placeholder";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { Progress } from "@/components/ui/progress";
import { Switch } from "@/components/ui/switch";
import { boomflowApi } from "@/features/boomflow/api/boomflow-api";
import { SHADCN_PANEL_RADIUS } from "@/features/boomflow/constants";
import type {
  DesignQaContext,
  DesignQaIssueItem,
  DesignQaReport,
  DesignQaRuleResult,
  DesignQaThresholds,
  DesignQaWaiverEntry
} from "@/features/boomflow/generated";
import { useAppStore } from "@/features/boomflow/store";
import { cn } from "@/lib/utils";

import { QaConfigDrawer } from "./qa-config-drawer";
import { localizeQaError, localizeQaReportForExport } from "./qa-issue-i18n";
import { QaIssueTable } from "./qa-issue-table";
import {
  DEFAULT_FP_QA_THRESHOLDS,
  FP_QA_RULES,
  loadDesignQaPrefs,
  saveDesignQaPrefs,
  type QaCategoryId
} from "./qa-presets";
import { QaRuleTree } from "./qa-rule-tree";

function applyWaiversClientSide(
  resultsByRule: Record<string, DesignQaRuleResult>,
  waivers: DesignQaWaiverEntry[]
): Record<string, DesignQaRuleResult> {
  const map = new Map<string, string>();
  for (const w of waivers) {
    map.set(w.issueId, w.reason);
  }
  const next: Record<string, DesignQaRuleResult> = {};
  for (const [ruleId, rule] of Object.entries(resultsByRule)) {
    let waivedCount = 0;
    const items = rule.items.map((it) => {
      const reason = map.get(it.id);
      if (reason !== undefined) {
        waivedCount += 1;
        return { ...it, waived: true, waiverReason: reason };
      }
      return { ...it, waived: false, waiverReason: null };
    });
    const activeCount = Math.max(0, rule.issueCount - waivedCount);
    let status = rule.status;
    if (status !== "error" && status !== "skipped") {
      if (activeCount === 0) {
        status = "pass";
      } else {
        const hasFail = items.some((it) => !it.waived && it.severity === "fail");
        status = hasFail ? "fail" : "warn";
      }
    }
    next[ruleId] = { ...rule, items, waivedCount, activeCount, status };
  }
  return next;
}

export function DesignQaView() {
  const { t, i18n } = useTranslation("design-qa");
  const bridgeAvailable = useAppStore((s) => s.bridgeAvailable);

  const [prefs, setPrefs] = useState(() => loadDesignQaPrefs());
  const [context, setContext] = useState<DesignQaContext | null>(null);
  const [loadingContext, setLoadingContext] = useState(false);

  const [running, setRunning] = useState(false);
  const [cancelling, setCancelling] = useState(false);
  const [progressCur, setProgressCur] = useState(0);
  const [progressTotal, setProgressTotal] = useState(0);
  const [runningRuleId, setRunningRuleId] = useState<string | null>(null);

  const [resultsByRule, setResultsByRule] = useState<Record<string, DesignQaRuleResult>>({});
  const [lastReport, setLastReport] = useState<DesignQaReport | null>(null);
  const [selectedRuleId, setSelectedRuleId] = useState<string | null>(null);
  const [focusedItemId, setFocusedItemId] = useState<string | null>(null);

  const [hasSavedView, setHasSavedView] = useState(false);
  const [refLinkSide, setRefLinkSide] = useState<string>("OFF");
  const [waivers, setWaivers] = useState<DesignQaWaiverEntry[]>([]);
  const [configOpen, setConfigOpen] = useState(false);
  const [configInitialTab, setConfigInitialTab] = useState("params");
  const [exportMenuOpen, setExportMenuOpen] = useState(false);
  const [actionBusy, setActionBusy] = useState(false);

  const activeRunIdRef = useRef<string | null>(null);
  const focusInFlightRef = useRef(false);
  const pendingFocusRef = useRef<DesignQaIssueItem | null>(null);

  useEffect(() => {
    saveDesignQaPrefs(prefs);
  }, [prefs]);

  const enabledRuleSet = useMemo(() => new Set(prefs.enabledRuleIds), [prefs.enabledRuleIds]);

  const loadBoardContext = useCallback(
    async (silent = false) => {
      if (!bridgeAvailable) {
        setContext(null);
        return;
      }
      setLoadingContext(true);
      try {
        const ctx = await boomflowApi.designQaGetContext();
        setContext(ctx);
        setHasSavedView(ctx.hasSavedView);
        setRefLinkSide(ctx.refLinkSide || "OFF");
        try {
          const wSnap = await boomflowApi.designQaLoadWaivers(ctx.designName);
          setWaivers(wSnap.waivers ?? []);
        } catch {
          setWaivers([]);
        }
      } catch (err) {
        setContext(null);
        if (!silent) {
          toast.error(localizeQaError(err, t));
        }
      } finally {
        setLoadingContext(false);
      }
    },
    [bridgeAvailable, t]
  );

  // Initial load
  useEffect(() => {
    void loadBoardContext(true);
  }, [loadBoardContext]);

  // Listen to live scan progress events
  useEffect(() => {
    let unlisten: (() => void) | null = null;
    try {
      unlisten = boomflowApi.onDesignQaProgress((ev) => {
        if (!ev) return;
        activeRunIdRef.current = ev.runId;
        setProgressCur(ev.currentIndex);
        setProgressTotal(ev.totalRules);
        if (ev.phase === "starting") {
          setRunningRuleId(ev.ruleId);
        } else if (ev.phase === "rule_done" && ev.result) {
          const res = ev.result;
          setResultsByRule((prev) => ({
            ...prev,
            // Preserve existing items if this was a progress-only lightweight summary
            [res.ruleId]:
              res.items.length === 0 && prev[res.ruleId]?.items.length
                ? { ...res, items: prev[res.ruleId].items }
                : res
          }));
        } else if (ev.phase === "finished" || ev.phase === "cancelled") {
          setRunningRuleId(null);
        }
      });
    } catch {
      // Non-Tauri preview
    }
    return () => {
      if (unlisten) unlisten();
    };
  }, []);

  // Listen to Allegro design.changed bridge events
  useEffect(() => {
    let unlisten: (() => void) | null = null;
    try {
      unlisten = boomflowApi.onAllegroBridgeEvent((env) => {
        if (env?.event === "design.changed") {
          setResultsByRule({});
          setLastReport(null);
          setFocusedItemId(null);
          setHasSavedView(false);
          setRefLinkSide("OFF");
          void loadBoardContext(true);
          toast.info(t("toast.designChanged"));
        }
      });
    } catch {
      // Non-Tauri preview
    }
    return () => {
      if (unlisten) unlisten();
    };
  }, [loadBoardContext, t]);

  const handleThresholdsChange = (next: DesignQaThresholds) => {
    setPrefs((p) => ({
      ...p,
      thresholds: next
    }));
  };

  const handleResetDefaults = () => {
    setPrefs((p) => ({
      ...p,
      thresholds: { ...DEFAULT_FP_QA_THRESHOLDS }
    }));
  };

  const handleToggleRule = useCallback((ruleId: string, enabled: boolean) => {
    setPrefs((p) => {
      const next = new Set(p.enabledRuleIds);
      if (enabled) next.add(ruleId);
      else next.delete(ruleId);
      return { ...p, enabledRuleIds: Array.from(next) };
    });
  }, []);

  const handleToggleCategory = useCallback((cat: QaCategoryId, enabled: boolean) => {
    const catIds = FP_QA_RULES.filter((r) => r.category === cat).map((r) => r.id);
    setPrefs((p) => {
      const next = new Set(p.enabledRuleIds);
      for (const id of catIds) {
        if (enabled) next.add(id);
        else next.delete(id);
      }
      return { ...p, enabledRuleIds: Array.from(next) };
    });
  }, []);

  const runScan = useCallback(
    async (ruleIds: string[]) => {
      if (!bridgeAvailable || running || ruleIds.length === 0) return;
      setRunning(true);
      setCancelling(false);
      setProgressCur(0);
      setProgressTotal(ruleIds.length);
      setRunningRuleId(ruleIds[0] ?? null);
      if (ruleIds.length > 1) {
        setResultsByRule({});
      }
      try {
        const report = await boomflowApi.designQaRun({
          ruleIds,
          profileId: "default",
          thresholds: prefs.thresholds,
          designName: context?.designName ?? ""
        });
        setResultsByRule((prev) => {
          const merged = ruleIds.length > 1 ? {} : { ...prev };
          for (const r of report.results) {
            merged[r.ruleId] = r;
          }
          return merged;
        });
        setLastReport((prev) => {
          if (ruleIds.length > 1 || !prev) return report;
          // Merge single-rule rerun into existing report
          const map = new Map(prev.results.map((r) => [r.ruleId, r]));
          for (const r of report.results) {
            map.set(r.ruleId, r);
          }
          const mergedResults = Array.from(map.values());
          return {
            ...prev,
            generatedAtMs: report.generatedAtMs,
            results: mergedResults,
            totalActiveIssues: mergedResults.reduce((s, r) => s + r.activeCount, 0),
            totalWaivedIssues: mergedResults.reduce((s, r) => s + r.waivedCount, 0),
            failRules: mergedResults.filter((r) => r.status === "fail").length,
            warnRules: mergedResults.filter((r) => r.status === "warn").length,
            passRules: mergedResults.filter((r) => r.status === "pass").length,
            errorRules: mergedResults.filter((r) => r.status === "error").length
          };
        });
        if (report.cancelled) {
          toast.info(t("toast.scanCancelled"));
        } else {
          toast.success(
            t("toast.scanComplete", {
              active: report.totalActiveIssues,
              waived: report.totalWaivedIssues,
              ms: report.totalDurationMs
            })
          );
        }
      } catch (err) {
        toast.error(localizeQaError(err, t));
      } finally {
        setRunning(false);
        setCancelling(false);
        setRunningRuleId(null);
      }
    },
    [bridgeAvailable, running, prefs.thresholds, context?.designName, t]
  );

  const handleCancel = async () => {
    setCancelling(true);
    try {
      await boomflowApi.designQaCancel();
    } catch {
      // Ignore
    }
  };

  const handleFocusItem = useCallback(
    async (item: DesignQaIssueItem) => {
      setFocusedItemId(item.id);
      if (!bridgeAvailable) return;
      if (focusInFlightRef.current) {
        pendingFocusRef.current = item;
        return;
      }
      focusInFlightRef.current = true;
      let current: DesignQaIssueItem | null = item;
      try {
        while (current) {
          pendingFocusRef.current = null;
          const res = await boomflowApi.designQaFocusItem({
            issueId: current.id,
            x: current.x,
            y: current.y,
            bbox: current.bbox,
            layer: current.layer,
            refdes: current.refdes,
            net: current.net,
            autoSwitchLayer: prefs.autoSwitchLayer
          });
          setHasSavedView(res.hasSavedView);
          current = pendingFocusRef.current;
        }
      } catch (err) {
        toast.error(localizeQaError(err, t));
      } finally {
        focusInFlightRef.current = false;
        pendingFocusRef.current = null;
      }
    },
    [bridgeAvailable, prefs.autoSwitchLayer, t]
  );

  const handleRestoreView = async () => {
    if (!bridgeAvailable) return;
    setActionBusy(true);
    try {
      const res = await boomflowApi.designQaRestoreView();
      setHasSavedView(res.hasSavedView);
      if (res.restored) toast.success(t("toast.restoredView"));
      else toast.info(t("toast.noSavedView"));
    } catch (err) {
      toast.error(localizeQaError(err, t));
    } finally {
      setActionBusy(false);
    }
  };

  const handleToggleRefDesLinks = async (side: string) => {
    if (!bridgeAvailable) return;
    setActionBusy(true);
    try {
      const res = await boomflowApi.designQaToggleRefDesLinks({ side });
      setRefLinkSide(res.side);
      if (res.side === "OFF") {
        toast.info(t("toast.refLinksOff"));
      } else {
        const sideLabel =
          res.side === "TOP"
            ? t("refLinksTop")
            : res.side === "BOTTOM"
              ? t("refLinksBottom")
              : t("refLinksBoth");
        toast.success(t("toast.refLinksOn", { side: sideLabel, count: res.linkCount }));
      }
    } catch (err) {
      toast.error(localizeQaError(err, t));
    } finally {
      setActionBusy(false);
    }
  };

  const handleClearOverlay = async () => {
    if (!bridgeAvailable) return;
    setActionBusy(true);
    try {
      const res = await boomflowApi.designQaClearOverlay({ restoreView: true });
      setHasSavedView(res.hasSavedView);
      setRefLinkSide("OFF");
      toast.success(t("toast.overlayCleared"));
    } catch (err) {
      toast.error(localizeQaError(err, t));
    } finally {
      setActionBusy(false);
    }
  };

  const persistWaivers = useCallback(
    async (nextWaivers: DesignQaWaiverEntry[]) => {
      setWaivers(nextWaivers);
      setResultsByRule((prev) => applyWaiversClientSide(prev, nextWaivers));
      if (!context?.designName) return;
      try {
        await boomflowApi.designQaSaveWaivers({
          designName: context.designName,
          waivers: nextWaivers
        });
      } catch (err) {
        toast.error(localizeQaError(err, t));
      }
    },
    [context?.designName, t]
  );

  const handleWaiveItem = useCallback(
    (item: DesignQaIssueItem, reason: string) => {
      const filtered = waivers.filter((w) => w.issueId !== item.id);
      const entry: DesignQaWaiverEntry = {
        issueId: item.id,
        ruleId: item.ruleId,
        reason,
        createdAtMs: Date.now()
      };
      void persistWaivers([...filtered, entry]);
    },
    [waivers, persistWaivers]
  );

  const handleUnwaiveItem = useCallback(
    (issueId: string) => {
      void persistWaivers(waivers.filter((w) => w.issueId !== issueId));
    },
    [waivers, persistWaivers]
  );

  const handleFixDangling = useCallback(
    async (itemIds: string[]) => {
      if (!bridgeAvailable || itemIds.length === 0) return;
      setActionBusy(true);
      try {
        const res = await boomflowApi.designQaFixDangling({ itemIds });
        toast.success(t("toast.danglingFixed", { deleted: res.deleted }));
        // Re-run affected dangling rules to reflect live state
        const rerun: string[] = [];
        if (itemIds.some((id) => id.startsWith("design_dangling_cline:"))) {
          rerun.push("design_dangling_cline");
        }
        if (itemIds.some((id) => id.startsWith("design_dangling_via:"))) {
          rerun.push("design_dangling_via");
        }
        await runScan(
          rerun.length > 0 ? rerun : ["design_dangling_cline", "design_dangling_via"]
        );
      } catch (err) {
        toast.error(localizeQaError(err, t));
      } finally {
        setActionBusy(false);
      }
    },
    [bridgeAvailable, runScan, t]
  );

  const handleExportReport = async (format: "html" | "markdown") => {
    setExportMenuOpen(false);
    const orderedResults = FP_QA_RULES.map((r) => resultsByRule[r.id]).filter(
      (r): r is DesignQaRuleResult => Boolean(r)
    );
    if (orderedResults.length === 0) return;
    const baseName = (context?.designName || "board").replace(/\.brd$/i, "");
    const ext = format === "html" ? "html" : "md";
    const outputPath = await boomflowApi.pickDesignQaReportPath(
      `${baseName}_DesignQA_Report.${ext}`,
      format,
      format === "html" ? t("exportFilterHtml") : t("exportFilterMarkdown")
    );
    if (!outputPath) return;

    const currentReport: DesignQaReport = localizeQaReportForExport(
      {
        runId: lastReport?.runId || "export",
        designName: context?.designName || lastReport?.designName || t("unknownDesign"),
        designPath: context?.designPath || lastReport?.designPath || "",
        units: context?.units || lastReport?.units || "mils",
        profileId: "default",
        generatedAtMs: Date.now(),
        totalDurationMs: orderedResults.reduce((s, r) => s + r.durationMs, 0),
        cancelled: false,
        totalActiveIssues: orderedResults.reduce((s, r) => s + r.activeCount, 0),
        totalWaivedIssues: orderedResults.reduce((s, r) => s + r.waivedCount, 0),
        failRules: orderedResults.filter((r) => r.status === "fail").length,
        warnRules: orderedResults.filter((r) => r.status === "warn").length,
        passRules: orderedResults.filter((r) => r.status === "pass").length,
        errorRules: orderedResults.filter((r) => r.status === "error").length,
        results: orderedResults
      },
      t
    );

    const ruleNames: Record<string, string> = {};
    for (const r of FP_QA_RULES) {
      ruleNames[r.id] = t(`rules.${r.id}.name`);
    }

    try {
      const res = await boomflowApi.designQaExportReport({
        format,
        outputPath,
        report: currentReport,
        locale: i18n.language,
        ruleNames
      });
      toast.success(t("toast.exportSuccess", { path: res.outputPath }));
    } catch (err) {
      toast.error(localizeQaError(err, t));
    }
  };

  const allItems = useMemo(() => {
    if (running || selectedRuleId !== null) return [];
    const out: DesignQaIssueItem[] = [];
    for (const rule of FP_QA_RULES) {
      const r = resultsByRule[rule.id];
      if (r && r.items.length > 0) out.push(...r.items);
    }
    return out;
  }, [resultsByRule, running, selectedRuleId]);

  const summary = useMemo(() => {
    const list = Object.values(resultsByRule);
    return {
      active: list.reduce((s, r) => s + r.activeCount, 0),
      waived: list.reduce((s, r) => s + r.waivedCount, 0),
      fail: list.filter((r) => r.status === "fail").length,
      warn: list.filter((r) => r.status === "warn").length,
      pass: list.filter((r) => r.status === "pass").length,
      hasResults: list.length > 0
    };
  }, [resultsByRule]);

  const activeResult = selectedRuleId ? resultsByRule[selectedRuleId] ?? null : null;
  const progressPct =
    progressTotal > 0 ? Math.min(100, Math.round((progressCur / progressTotal) * 100)) : 0;

  return (
    <div className="flex h-full min-h-0 flex-1 flex-col gap-2.5 p-2.5 sm:p-3">
      {/* Top Board Context & Action Bar */}
      <div
        className={cn(
          "space-y-2 border border-border/75 bg-card px-3 py-2.5 shadow-xs",
          SHADCN_PANEL_RADIUS
        )}
      >
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="min-w-0 space-y-0.5">
            <div className="flex flex-wrap items-center gap-1.5">
              <span className="text-sm font-semibold tracking-tight text-foreground">
                {context ? context.designName : t("title")}
              </span>
              {context && (
                <>
                  <Badge variant="secondary" className="h-5 px-1.5 font-mono text-[10px]">
                    {t("header.layers", { count: context.copperLayers.length })}
                  </Badge>
                  <Badge variant="outline" className="h-5 px-1.5 font-mono text-[10px]">
                    {t("header.unitAccuracy", {
                      units: context.units,
                      accuracy: context.accuracy
                    })}
                  </Badge>
                  <Badge variant="outline" className="h-5 px-1.5 font-mono text-[10px]">
                    {t("header.stats", {
                      components: context.stats.components,
                      vias: context.stats.vias,
                      drcs: context.stats.drcs
                    })}
                  </Badge>
                  <Badge
                    variant="outline"
                    className="h-5 px-1.5 font-mono text-[10px] text-muted-foreground"
                  >
                    {t("header.version", { version: context.allegroVersion })}
                  </Badge>
                </>
              )}
            </div>
            {!context && (
              <p className="text-[11px] text-muted-foreground">
                {!bridgeAvailable
                  ? t("bridgeNotAvailable")
                  : loadingContext
                    ? t("loadingContext")
                    : t("noDesignLoadedHint")}
              </p>
            )}
          </div>

          <div className="flex flex-wrap items-center gap-1.5">
            <Button
              size="xs"
              variant="outline"
              onClick={() => {
                setConfigInitialTab("artwork");
                setConfigOpen(true);
              }}
            >
              <IconPlaceholder
                lucide="Layers"
                hugeicons="Layers01Icon"
                remixicon="RiStackLine"
                className="size-3.5"
              />
              {t("artworkBtn")}
            </Button>

            <Button
              size="xs"
              variant="outline"
              onClick={() => {
                setConfigInitialTab("params");
                setConfigOpen(true);
              }}
            >
              <IconPlaceholder
                lucide="SlidersHorizontal"
                hugeicons="SlidersHorizontalIcon"
                remixicon="RiEqualizerLine"
                className="size-3.5"
              />
              {t("settings")}
            </Button>

            <Button
              size="icon-xs"
              variant="ghost"
              disabled={loadingContext || !bridgeAvailable}
              title={t("refresh")}
              onClick={() => void loadBoardContext(false)}
            >
              <IconPlaceholder
                lucide="RefreshCw"
                hugeicons="Refresh01Icon"
                remixicon="RiRefreshLine"
                className={cn("size-3.5", loadingContext && "animate-spin")}
              />
            </Button>
          </div>
        </div>

        {/* Action toolbar */}
        <div className="flex flex-wrap items-center justify-between gap-2 border-t border-border/60 pt-2">
          <div className="flex flex-wrap items-center gap-1.5">
            {running ? (
              <Button
                size="xs"
                variant="destructive"
                disabled={cancelling}
                onClick={() => void handleCancel()}
              >
                <IconPlaceholder
                  lucide="X"
                  hugeicons="Cancel01Icon"
                  remixicon="RiCloseLine"
                  className="size-3.5"
                />
                {cancelling ? t("cancelling") : t("cancel")}
              </Button>
            ) : (
              <Button
                size="xs"
                disabled={!bridgeAvailable || !context || prefs.enabledRuleIds.length === 0}
                onClick={() => void runScan(prefs.enabledRuleIds)}
              >
                <IconPlaceholder
                  lucide="Zap"
                  hugeicons="ZapIcon"
                  remixicon="RiFlashlightLine"
                  className="size-3.5"
                />
                {t("runSelected", { count: prefs.enabledRuleIds.length })}
              </Button>
            )}

            {/* Auto-switch layer toggle */}
            <label className="ml-1 flex cursor-pointer items-center gap-1.5 text-[11px] text-muted-foreground">
              <Switch
                checked={prefs.autoSwitchLayer}
                onCheckedChange={(v) => setPrefs((p) => ({ ...p, autoSwitchLayer: v }))}
              />
              <span>{t("autoSwitchLayer")}</span>
            </label>

            {/* Restore View button */}
            <Button
              size="xs"
              variant={hasSavedView ? "secondary" : "outline"}
              disabled={!bridgeAvailable || actionBusy || !hasSavedView}
              onClick={() => void handleRestoreView()}
            >
              <IconPlaceholder
                lucide="RotateCcw"
                hugeicons="RotateLeft01Icon"
                remixicon="RiAnticlockwiseLine"
                className="size-3.5"
              />
              {t("restoreView")}
            </Button>

            {/* Clear Overlay button */}
            <Button
              size="xs"
              variant="ghost"
              disabled={!bridgeAvailable || actionBusy}
              onClick={() => void handleClearOverlay()}
            >
              <IconPlaceholder
                lucide="Eraser"
                hugeicons="EraserIcon"
                remixicon="RiEraserLine"
                className="size-3.5"
              />
              {t("clearOverlay")}
            </Button>
          </div>

          <div className="flex flex-wrap items-center gap-1.5">
            {/* RefDes Misplacement Links segmented control */}
            <div className="flex items-center gap-1 rounded-md border border-border/70 bg-muted/30 px-1.5 py-0.5 text-[11px]">
              <IconPlaceholder
                lucide="Link2"
                hugeicons="Link01Icon"
                remixicon="RiLinkM"
                className="size-3 text-muted-foreground"
              />
              <span className="mr-0.5 text-muted-foreground">{t("refLinksLabel")}:</span>
              {(["OFF", "TOP", "BOTTOM", "BOTH"] as const).map((side) => (
                <button
                  key={side}
                  type="button"
                  disabled={!bridgeAvailable || !context || actionBusy}
                  onClick={() => void handleToggleRefDesLinks(side)}
                  className={cn(
                    "rounded px-1.5 py-0.5 text-[10px] font-medium transition-colors disabled:opacity-40",
                    refLinkSide === side
                      ? "bg-primary text-primary-foreground"
                      : "text-muted-foreground hover:bg-muted hover:text-foreground"
                  )}
                >
                  {side === "OFF"
                    ? t("refLinksOff")
                    : side === "TOP"
                      ? t("refLinksTop")
                      : side === "BOTTOM"
                        ? t("refLinksBottom")
                        : t("refLinksBoth")}
                </button>
              ))}
            </div>

            {/* Export Report Popover */}
            <Popover open={exportMenuOpen} onOpenChange={setExportMenuOpen}>
              <PopoverTrigger asChild>
                <Button size="xs" variant="outline" disabled={!summary.hasResults || running}>
                  <IconPlaceholder
                    lucide="Download"
                    hugeicons="Download01Icon"
                    remixicon="RiDownload2Line"
                    className="size-3.5"
                  />
                  {t("exportReport")}
                </Button>
              </PopoverTrigger>
              <PopoverContent align="end" className="w-52 space-y-1 p-1.5">
                <Button
                  size="xs"
                  variant="ghost"
                  className="w-full justify-start text-xs"
                  onClick={() => void handleExportReport("html")}
                >
                  <IconPlaceholder
                    lucide="FileCode2"
                    hugeicons="FileScriptIcon"
                    remixicon="RiFileCodeLine"
                    className="size-3.5"
                  />
                  {t("exportHtml")}
                </Button>
                <Button
                  size="xs"
                  variant="ghost"
                  className="w-full justify-start text-xs"
                  onClick={() => void handleExportReport("markdown")}
                >
                  <IconPlaceholder
                    lucide="FileText"
                    hugeicons="File02Icon"
                    remixicon="RiFileTextLine"
                    className="size-3.5"
                  />
                  {t("exportMarkdown")}
                </Button>
              </PopoverContent>
            </Popover>
          </div>
        </div>

        {/* Live progress bar */}
        {running && (
          <div className="space-y-1 pt-0.5">
            <div className="flex items-center justify-between text-[11px] text-muted-foreground">
              <span>
                {t("running", { current: progressCur, total: progressTotal })}{" "}
                {runningRuleId ? `· ${t(`rules.${runningRuleId}.name`)}` : ""}
              </span>
              <span className="font-mono tabular-nums">{progressPct}%</span>
            </div>
            <Progress value={progressPct} className="h-1.5" />
          </div>
        )}

        {/* Compact KPI strip when results exist */}
        {summary.hasResults && !running && (
          <div className="flex flex-wrap items-center gap-2 pt-0.5 text-[11px]">
            <Badge
              variant={summary.active > 0 ? "destructive" : "secondary"}
              className="h-5 font-mono text-[10px]"
            >
              {t("summary.activeIssues")}: {summary.active}
            </Badge>
            <Badge variant="outline" className="h-5 font-mono text-[10px]">
              {t("summary.waivedIssues")}: {summary.waived}
            </Badge>
            <Badge
              variant="outline"
              className="h-5 border-destructive/30 font-mono text-[10px] text-destructive"
            >
              {t("summary.failRules")}: {summary.fail}
            </Badge>
            <Badge
              variant="outline"
              className="h-5 border-amber-500/35 font-mono text-[10px] text-amber-600 dark:text-amber-300"
            >
              {t("summary.warnRules")}: {summary.warn}
            </Badge>
            <Badge
              variant="outline"
              className="h-5 border-emerald-500/35 font-mono text-[10px] text-emerald-600 dark:text-emerald-400"
            >
              {t("summary.passRules")}: {summary.pass}
            </Badge>
          </div>
        )}
      </div>

      {/* Main Split Workbench */}
      <div className="grid min-h-0 flex-1 grid-cols-1 gap-2.5 lg:grid-cols-[270px_minmax(0,1fr)]">
        <QaRuleTree
          enabledRuleIds={enabledRuleSet}
          selectedRuleId={selectedRuleId}
          runningRuleId={runningRuleId}
          running={running}
          resultsByRule={resultsByRule}
          onSelectRule={setSelectedRuleId}
          onToggleRule={handleToggleRule}
          onToggleCategory={handleToggleCategory}
          onRunSingleRule={(ruleId) => void runScan([ruleId])}
        />
        <QaIssueTable
          selectedRuleId={selectedRuleId}
          activeResult={activeResult}
          allItems={allItems}
          focusedItemId={focusedItemId}
          busy={running || actionBusy}
          onFocusItem={(item) => void handleFocusItem(item)}
          onWaiveItem={handleWaiveItem}
          onUnwaiveItem={handleUnwaiveItem}
          onFixDangling={(ids) => void handleFixDangling(ids)}
        />
      </div>

      <QaConfigDrawer
        open={configOpen}
        onOpenChange={setConfigOpen}
        initialTab={configInitialTab}
        context={context}
        thresholds={prefs.thresholds}
        waivers={waivers}
        onChangeThresholds={handleThresholdsChange}
        onResetDefaults={handleResetDefaults}
        onRemoveWaiver={handleUnwaiveItem}
        onClearAllWaivers={() => void persistWaivers([])}
      />
    </div>
  );
}
