import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { toast } from "sonner";

import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import {
  Card,
  CardAction,
  CardContent,
  CardDescription,
  CardFooter,
  CardHeader,
  CardTitle
} from "@/components/ui/card";
import {
  DropdownMenu,
  DropdownMenuCheckboxItem,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger
} from "@/components/ui/dropdown-menu";
import { IconPlaceholder } from "@/components/ui/icons/icon-placeholder";
import { Progress } from "@/components/ui/progress";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue
} from "@/components/ui/select";
import { Switch } from "@/components/ui/switch";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { ToggleGroup, ToggleGroupItem } from "@/components/ui/toggle-group";
import { boomflowApi } from "@/features/boomflow/api/boomflow-api";
import { COMPACT_WINDOW_WIDTH, SHADCN_PANEL_RADIUS } from "@/features/boomflow/constants";
import type {
  DesignQaContext,
  DesignQaIssueItem,
  DesignQaReport,
  DesignQaRuleResult,
  DesignQaThresholds,
  DesignQaWaiverEntry
} from "@/features/boomflow/generated";
import { useAppStore } from "@/features/boomflow/store";
import {
  getLogicalWindowWidth,
  loadWideModePref,
  saveWideModePref,
  setWindowExpandedByTool
} from "@/features/boomflow/utils";
import { cn } from "@/lib/utils";

import { QaConfigDrawer } from "./qa-config-drawer";
import { localizeQaError, localizeQaReportForExport } from "./qa-issue-i18n";
import { QaIssueTable } from "./qa-issue-table";
import {
  applyProfileToThresholds,
  DEFAULT_FP_QA_THRESHOLDS,
  detectProfileId,
  FP_QA_RULES,
  loadDesignQaPrefs,
  QA_PRESET_PROFILE_IDS,
  saveDesignQaPrefs,
  type QaCategoryId,
  type QaPresetProfileId
} from "./qa-presets";
import { QaRuleTree } from "./qa-rule-tree";

const WIDE_WINDOW_WIDTH = 1040;
const SPLIT_BREAKPOINT_PX = 768;
const WIDE_PREF_TOOL_ID = "design-qa";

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
  const [actionBusy, setActionBusy] = useState(false);

  // Responsive layout mode: >= 768px side-by-side split; < 768px full-height native Tabs
  const [isSplitLayout, setIsSplitLayout] = useState(() =>
    typeof window !== "undefined" ? getLogicalWindowWidth() >= SPLIT_BREAKPOINT_PX : true
  );
  const [windowTransition, setWindowTransition] = useState<"expanding" | "collapsing" | null>(null);
  const [justRevealed, setJustRevealed] = useState(false);
  const [narrowTab, setNarrowTab] = useState<"rules" | "issues">("rules");
  const [collapsedCategories, setCollapsedCategories] = useState<Record<string, boolean>>({});

  const activeRunIdRef = useRef<string | null>(null);
  const focusInFlightRef = useRef(false);
  const pendingFocusRef = useRef<DesignQaIssueItem | null>(null);
  const resizingWindowRef = useRef(false);
  const windowTransitionSeqRef = useRef(0);
  const revealTimerRef = useRef<number | null>(null);
  const ruleTreeScrollTopRef = useRef(0);

  const getRuleTreeScrollTop = useCallback(() => ruleTreeScrollTopRef.current, []);
  const saveRuleTreeScrollTop = useCallback((top: number) => {
    ruleTreeScrollTopRef.current = top;
  }, []);
  const handleToggleCategoryCollapsed = useCallback((cat: QaCategoryId, collapsed: boolean) => {
    setCollapsedCategories((prev) => ({ ...prev, [cat]: collapsed }));
  }, []);
  const handleRuleSummaryCollapsedChange = useCallback((collapsed: boolean) => {
    setPrefs((p) => ({ ...p, ruleSummaryCollapsed: collapsed }));
  }, []);

  useEffect(() => {
    const onResize = () => {
      if (resizingWindowRef.current) return;
      setIsSplitLayout(getLogicalWindowWidth() >= SPLIT_BREAKPOINT_PX);
    };
    window.addEventListener("resize", onResize);
    return () => window.removeEventListener("resize", onResize);
  }, []);

  const runWindowWidthTransition = useCallback(
    async (nextWide: boolean, persistPref: boolean) => {
      const seq = ++windowTransitionSeqRef.current;
      const backgroundHex = document.documentElement.classList.contains("dark")
        ? "#0a0a0a"
        : "#ffffff";
      if (revealTimerRef.current !== null) {
        window.clearTimeout(revealTimerRef.current);
        revealTimerRef.current = null;
      }
      setJustRevealed(false);
      if (persistPref) saveWideModePref(WIDE_PREF_TOOL_ID, nextWide);
      setWindowExpandedByTool(nextWide);
      resizingWindowRef.current = true;
      setWindowTransition(nextWide ? "expanding" : "collapsing");

      await new Promise<void>((resolve) =>
        window.requestAnimationFrame(() => window.requestAnimationFrame(() => resolve()))
      );
      if (windowTransitionSeqRef.current !== seq) return;

      try {
        await boomflowApi.setWindowSize({
          width: nextWide ? WIDE_WINDOW_WIDTH : COMPACT_WINDOW_WIDTH,
          animate: true,
          durationMs: nextWide ? 185 : 165,
          backgroundHex
        });
      } catch {
        // Ignore in browser preview
      }
      if (windowTransitionSeqRef.current !== seq) return;
      resizingWindowRef.current = false;
      setIsSplitLayout(
        nextWide ? bridgeAvailable || getLogicalWindowWidth() >= SPLIT_BREAKPOINT_PX : false
      );
      setWindowTransition(null);
      setJustRevealed(true);
      revealTimerRef.current = window.setTimeout(() => {
        revealTimerRef.current = null;
        setJustRevealed(false);
      }, 180);
    },
    [bridgeAvailable]
  );

  useEffect(() => {
    if (loadWideModePref(WIDE_PREF_TOOL_ID) && getLogicalWindowWidth() < SPLIT_BREAKPOINT_PX) {
      void runWindowWidthTransition(true, false);
    } else if (getLogicalWindowWidth() >= SPLIT_BREAKPOINT_PX) {
      setWindowExpandedByTool(true);
      setIsSplitLayout(true);
    }
    return () => {
      windowTransitionSeqRef.current += 1;
      if (revealTimerRef.current !== null) {
        window.clearTimeout(revealTimerRef.current);
        revealTimerRef.current = null;
      }
    };
  }, [runWindowWidthTransition]);

  const handleToggleWide = useCallback(async () => {
    const effectiveWide =
      windowTransition === "expanding"
        ? true
        : windowTransition === "collapsing"
          ? false
          : isSplitLayout;
    await runWindowWidthTransition(!effectiveWide, true);
  }, [isSplitLayout, runWindowWidthTransition, windowTransition]);

  const isWindowResizing = windowTransition !== null;
  const showCollapseLabel =
    windowTransition === "expanding"
      ? true
      : windowTransition === "collapsing"
        ? false
        : isSplitLayout;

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

  const handleSelectProfile = (nextProfile: QaPresetProfileId) => {
    setPrefs((p) => ({
      ...p,
      profileId: nextProfile,
      thresholds: applyProfileToThresholds(p.thresholds, nextProfile)
    }));
  };

  const handleThresholdsChange = (next: DesignQaThresholds) => {
    setPrefs((p) => ({
      ...p,
      profileId: detectProfileId(next),
      thresholds: next
    }));
  };

  const handleResetDefaults = () => {
    setPrefs((p) => {
      const targetProfile: QaPresetProfileId =
        p.profileId === "prototype" || p.profileId === "hdi" ? p.profileId : "production";
      return {
        ...p,
        profileId: targetProfile,
        thresholds: applyProfileToThresholds(DEFAULT_FP_QA_THRESHOLDS, targetProfile)
      };
    });
  };

  const handleSelectRule = useCallback(
    (ruleId: string | null) => {
      setSelectedRuleId(ruleId);
      if (!isSplitLayout) {
        setNarrowTab("issues");
      }
    },
    [isSplitLayout]
  );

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

  const handleToggleAllRules = useCallback((enabled: boolean) => {
    setPrefs((p) => ({
      ...p,
      enabledRuleIds: enabled ? FP_QA_RULES.map((r) => r.id) : []
    }));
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
          profileId: prefs.profileId,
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
    [bridgeAvailable, running, prefs.profileId, prefs.thresholds, context?.designName, t]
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
            autoSwitchLayer: prefs.autoSwitchLayer,
            spotlightDim: prefs.spotlightDim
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
    [bridgeAvailable, prefs.autoSwitchLayer, prefs.spotlightDim, t]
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
        profileId: prefs.profileId,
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

  const openConfig = (tab: "params" | "artwork") => {
    setConfigInitialTab(tab);
    setConfigOpen(true);
  };

  const boardMetaLine = context
    ? [
        t("header.layers", { count: context.copperLayers.length }),
        t("header.unitAccuracy", { units: context.units, accuracy: context.accuracy }),
        t("header.stats", {
          components: context.stats.components,
          vias: context.stats.vias,
          drcs: context.stats.drcs
        }),
        t("header.version", { version: context.allegroVersion })
      ].join(" · ")
    : !bridgeAvailable
      ? t("bridgeNotAvailable")
      : loadingContext
        ? t("loadingContext")
        : t("noDesignLoadedHint");

  return (
    <div className="flex h-full min-h-0 w-full min-w-0 flex-1 flex-col gap-3">
      {/* Top Board Context & Action Card (Pure Native shadcn CardHeader/Content/Footer) */}
      <Card size="sm" className="shrink-0">
        <CardHeader className="grid-cols-[minmax(0,1fr)_auto]">
          <CardTitle
            className="min-w-0 truncate"
            title={context ? context.designName : t("title")}
          >
            {context ? context.designName : t("title")}
          </CardTitle>
          <CardDescription
            className={cn("min-w-0 truncate text-xs", context && "font-mono")}
            title={boardMetaLine}
          >
            {boardMetaLine}
          </CardDescription>
          <CardAction className="flex items-center gap-1.5">
            {isSplitLayout && (
              <Button size="sm" variant="outline" onClick={() => openConfig("artwork")}>
                <IconPlaceholder
                  lucide="Layers"
                  hugeicons="Layers01Icon"
                  remixicon="RiStackLine"
                />
                {t("artworkBtn")}
              </Button>
            )}

            <Button
              size={isSplitLayout ? "sm" : "icon-sm"}
              variant="outline"
              title={t("settings")}
              onClick={() => openConfig("params")}
            >
              <IconPlaceholder
                lucide="SlidersHorizontal"
                hugeicons="SlidersHorizontalIcon"
                remixicon="RiEqualizerLine"
              />
              {isSplitLayout && t("settings")}
            </Button>

            {bridgeAvailable && (
              <Button
                type="button"
                size={isSplitLayout ? "sm" : "icon-sm"}
                variant="outline"
                title={showCollapseLabel ? t("collapseWidthTitle") : t("expandWidthTitle")}
                onClick={() => void handleToggleWide()}
              >
                <IconPlaceholder
                  lucide={showCollapseLabel ? "Minimize2" : "Maximize2"}
                  hugeicons={showCollapseLabel ? "ArrowShrink02Icon" : "ArrowExpand02Icon"}
                  remixicon={showCollapseLabel ? "RiContractLeftRightLine" : "RiExpandLeftRightLine"}
                />
                {isSplitLayout && (showCollapseLabel ? t("collapseWidth") : t("expandWidth"))}
              </Button>
            )}

            <Button
              size="icon-sm"
              variant="ghost"
              disabled={loadingContext || !bridgeAvailable}
              title={t("refresh")}
              onClick={() => void loadBoardContext(false)}
            >
              <IconPlaceholder
                lucide="RefreshCw"
                hugeicons="Refresh01Icon"
                remixicon="RiRefreshLine"
                className={cn(loadingContext && "animate-spin")}
              />
            </Button>
          </CardAction>
        </CardHeader>

        {/* Action Bar (Pure Native shadcn `sm` tier — zero custom height overrides) */}
        <CardContent className="space-y-2.5">
          <div className="flex min-w-0 items-center justify-between gap-2">
            <div className="flex min-w-0 items-center gap-1.5">
              {running ? (
                <Button
                  size="sm"
                  variant="destructive"
                  disabled={cancelling}
                  onClick={() => void handleCancel()}
                >
                  <IconPlaceholder
                    lucide="X"
                    hugeicons="Cancel01Icon"
                    remixicon="RiCloseLine"
                  />
                  {cancelling ? t("cancelling") : t("cancel")}
                </Button>
              ) : (
                <Button
                  size="sm"
                  disabled={!bridgeAvailable || !context || prefs.enabledRuleIds.length === 0}
                  onClick={() => void runScan(prefs.enabledRuleIds)}
                >
                  <IconPlaceholder
                    lucide="Zap"
                    hugeicons="ZapIcon"
                    remixicon="RiFlashlightLine"
                  />
                  {t("runSelected", { count: prefs.enabledRuleIds.length })}
                </Button>
              )}

              {/* Split (>= 768px): Native shadcn ToggleGroup for Profile */}
              {isSplitLayout ? (
                <div className="flex items-center gap-1.5">
                  <ToggleGroup
                    type="single"
                    variant="outline"
                    size="sm"
                    spacing={0}
                    disabled={running}
                    value={prefs.profileId === "custom" ? "" : prefs.profileId}
                    onValueChange={(val) => {
                      if (val === "prototype" || val === "production" || val === "hdi") {
                        handleSelectProfile(val);
                      }
                    }}
                  >
                    {QA_PRESET_PROFILE_IDS.map((pid) => (
                      <ToggleGroupItem
                        key={pid}
                        value={pid}
                        title={t(`profiles.${pid}.desc`)}
                        className="data-[state=on]:bg-primary data-[state=on]:text-primary-foreground"
                      >
                        {t(`profiles.${pid}.short`)}
                      </ToggleGroupItem>
                    ))}
                  </ToggleGroup>
                  {prefs.profileId === "custom" && (
                    <Badge variant="secondary">{t("profiles.custom.short")}</Badge>
                  )}
                </div>
              ) : (
                /* Narrow (< 768px): Native shadcn Select for Profile */
                <Select
                  disabled={running}
                  value={prefs.profileId}
                  onValueChange={(val) => {
                    if (val === "prototype" || val === "production" || val === "hdi") {
                      handleSelectProfile(val);
                    }
                  }}
                >
                  <SelectTrigger size="sm" className="w-auto">
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent align="start">
                    {QA_PRESET_PROFILE_IDS.map((pid) => (
                      <SelectItem key={pid} value={pid}>
                        {t(`profiles.${pid}.name`)}
                      </SelectItem>
                    ))}
                    {prefs.profileId === "custom" && (
                      <SelectItem value="custom" disabled>
                        {t("profiles.custom.name")}
                      </SelectItem>
                    )}
                  </SelectContent>
                </Select>
              )}

              {/* Wide desktop (>= 1280px): Inline focus switches */}
              <div className="ml-1 hidden items-center gap-3 xl:flex">
                <label className="flex cursor-pointer items-center gap-1.5 text-xs text-muted-foreground">
                  <Switch
                    checked={prefs.autoSwitchLayer}
                    onCheckedChange={(v) => setPrefs((p) => ({ ...p, autoSwitchLayer: v }))}
                  />
                  <span>{t("autoSwitchLayer")}</span>
                </label>

                <label
                  className="flex cursor-pointer items-center gap-1.5 text-xs text-muted-foreground"
                  title={t("spotlightDimHint")}
                >
                  <Switch
                    checked={prefs.spotlightDim}
                    onCheckedChange={(v) => setPrefs((p) => ({ ...p, spotlightDim: v }))}
                  />
                  <span>{t("spotlightDim")}</span>
                </label>
              </div>
            </div>

            <div className="flex shrink-0 items-center gap-1.5">
              {/* Restore View */}
              <Button
                size={isSplitLayout ? "sm" : "icon-sm"}
                variant={hasSavedView ? "secondary" : "outline"}
                disabled={!bridgeAvailable || actionBusy || !hasSavedView}
                title={t("restoreView")}
                onClick={() => void handleRestoreView()}
              >
                <IconPlaceholder
                  lucide="RotateCcw"
                  hugeicons="RotateLeft01Icon"
                  remixicon="RiAnticlockwiseLine"
                />
                {isSplitLayout && t("restoreView")}
              </Button>

              {/* View Options & RefDes Links Native DropdownMenu */}
              <DropdownMenu>
                <DropdownMenuTrigger asChild>
                  <Button
                    size={isSplitLayout ? "sm" : "icon-sm"}
                    variant={refLinkSide !== "OFF" ? "secondary" : "outline"}
                    disabled={actionBusy}
                    title={t("viewOptionsMenu")}
                  >
                    <IconPlaceholder
                      lucide="Eye"
                      hugeicons="ViewIcon"
                      remixicon="RiEyeLine"
                    />
                    {isSplitLayout && t("viewOptionsMenu")}
                  </Button>
                </DropdownMenuTrigger>
                <DropdownMenuContent align="end" className="w-56">
                  <DropdownMenuLabel>{t("viewFocusGroup")}</DropdownMenuLabel>
                  <DropdownMenuCheckboxItem
                    checked={prefs.autoSwitchLayer}
                    onCheckedChange={(v) =>
                      setPrefs((p) => ({ ...p, autoSwitchLayer: v === true }))
                    }
                  >
                    {t("autoSwitchLayer")}
                  </DropdownMenuCheckboxItem>
                  <DropdownMenuCheckboxItem
                    checked={prefs.spotlightDim}
                    onCheckedChange={(v) => setPrefs((p) => ({ ...p, spotlightDim: v === true }))}
                  >
                    {t("spotlightDim")}
                  </DropdownMenuCheckboxItem>

                  <DropdownMenuSeparator />
                  <DropdownMenuLabel>{t("refLinksLabel")}</DropdownMenuLabel>
                  <DropdownMenuRadioGroup
                    value={refLinkSide}
                    onValueChange={(side) => {
                      if (bridgeAvailable && context && !actionBusy) {
                        void handleToggleRefDesLinks(side);
                      }
                    }}
                  >
                    {(["OFF", "TOP", "BOTTOM", "BOTH"] as const).map((side) => (
                      <DropdownMenuRadioItem
                        key={side}
                        value={side}
                        disabled={!bridgeAvailable || !context || actionBusy}
                      >
                        {side === "OFF"
                          ? t("refLinksOff")
                          : side === "TOP"
                            ? t("refLinksTop")
                            : side === "BOTTOM"
                              ? t("refLinksBottom")
                              : t("refLinksBoth")}
                      </DropdownMenuRadioItem>
                    ))}
                  </DropdownMenuRadioGroup>

                  <DropdownMenuSeparator />
                  <DropdownMenuItem
                    disabled={!bridgeAvailable || actionBusy}
                    onClick={() => void handleClearOverlay()}
                  >
                    <IconPlaceholder
                      lucide="Eraser"
                      hugeicons="EraserIcon"
                      remixicon="RiEraserLine"
                    />
                    {t("clearOverlay")}
                  </DropdownMenuItem>
                  <DropdownMenuItem onClick={() => openConfig("artwork")}>
                    <IconPlaceholder
                      lucide="Layers"
                      hugeicons="Layers01Icon"
                      remixicon="RiStackLine"
                    />
                    {t("artworkBtn")}
                  </DropdownMenuItem>
                </DropdownMenuContent>
              </DropdownMenu>

              {/* Export Report Native DropdownMenu */}
              <DropdownMenu>
                <DropdownMenuTrigger asChild>
                  <Button
                    size={isSplitLayout ? "sm" : "icon-sm"}
                    variant="outline"
                    disabled={!summary.hasResults || running}
                    title={t("exportReport")}
                  >
                    <IconPlaceholder
                      lucide="Download"
                      hugeicons="Download01Icon"
                      remixicon="RiDownload2Line"
                    />
                    {isSplitLayout && t("exportReport")}
                  </Button>
                </DropdownMenuTrigger>
                <DropdownMenuContent align="end" className="w-52">
                  <DropdownMenuItem onClick={() => void handleExportReport("html")}>
                    <IconPlaceholder
                      lucide="FileCode2"
                      hugeicons="FileScriptIcon"
                      remixicon="RiFileCodeLine"
                    />
                    {t("exportHtml")}
                  </DropdownMenuItem>
                  <DropdownMenuItem onClick={() => void handleExportReport("markdown")}>
                    <IconPlaceholder
                      lucide="FileText"
                      hugeicons="File02Icon"
                      remixicon="RiFileTextLine"
                    />
                    {t("exportMarkdown")}
                  </DropdownMenuItem>
                </DropdownMenuContent>
              </DropdownMenu>
            </div>
          </div>

          {/* Live progress bar */}
          {running && (
            <div className="space-y-1.5">
              <div className="flex items-center justify-between gap-2 text-xs text-muted-foreground">
                <span className="truncate">
                  {t("running", { current: progressCur, total: progressTotal })}
                  {runningRuleId ? ` · ${t(`rules.${runningRuleId}.name`)}` : ""}
                </span>
                <span className="shrink-0 font-mono tabular-nums">{progressPct}%</span>
              </div>
              <Progress value={progressPct} />
            </div>
          )}
        </CardContent>

        {/* Native shadcn CardFooter KPI strip */}
        {summary.hasResults && !running && (
          <CardFooter className="flex-wrap gap-1.5">
            <Badge
              variant={summary.active > 0 ? "destructive" : "secondary"}
              className="font-mono tabular-nums"
            >
              {t("summary.activeIssues")}: {summary.active}
            </Badge>
            <Badge variant="outline" className="font-mono tabular-nums">
              {t("summary.waivedIssues")}: {summary.waived}
            </Badge>
            <Badge
              variant="outline"
              className="border-destructive/30 font-mono tabular-nums text-destructive"
            >
              {t("summary.failRules")}: {summary.fail}
            </Badge>
            <Badge
              variant="outline"
              className="border-amber-500/35 font-mono tabular-nums text-amber-600 dark:text-amber-300"
            >
              {t("summary.warnRules")}: {summary.warn}
            </Badge>
            <Badge
              variant="outline"
              className="border-emerald-500/35 font-mono tabular-nums text-emerald-600 dark:text-emerald-400"
            >
              {t("summary.passRules")}: {summary.pass}
            </Badge>
          </CardFooter>
        )}
      </Card>

      {/* Main Workbench: >= 768px side-by-side split | < 768px full-height native shadcn Tabs */}
      <div className="relative flex min-h-0 flex-1 flex-col">
        {isWindowResizing && (
          <div
            aria-hidden="true"
            style={{ contain: "strict" }}
            className={cn(
              "absolute inset-0 z-20 flex gap-3 border border-border bg-card p-3",
              SHADCN_PANEL_RADIUS
            )}
          >
            {windowTransition === "expanding" ? (
              <>
                <div className={cn("w-60 shrink-0 animate-pulse bg-muted/60", SHADCN_PANEL_RADIUS)} />
                <div className={cn("flex min-w-0 flex-1 items-center justify-center bg-muted/35", SHADCN_PANEL_RADIUS)}>
                  <span className="text-xs text-muted-foreground">{t("expandingWorkbench")}</span>
                </div>
              </>
            ) : (
              <div className={cn("flex flex-1 items-center justify-center bg-muted/40", SHADCN_PANEL_RADIUS)}>
                <span className="text-xs text-muted-foreground">{t("collapsingWorkbench")}</span>
              </div>
            )}
          </div>
        )}

        <div
          style={isWindowResizing ? { contentVisibility: "hidden", contain: "strict" } : undefined}
          className={cn(
            "flex min-h-0 flex-1 flex-col",
            isWindowResizing && "pointer-events-none select-none",
            justRevealed && "animate-in fade-in duration-150"
          )}
        >
          {isSplitLayout ? (
            <div className="grid min-h-0 flex-1 grid-cols-[248px_minmax(0,1fr)] gap-3 xl:grid-cols-[276px_minmax(0,1fr)]">
              <QaRuleTree
                enabledRuleIds={enabledRuleSet}
                selectedRuleId={selectedRuleId}
                runningRuleId={runningRuleId}
                running={running}
                resultsByRule={resultsByRule}
                active={!isWindowResizing}
                collapsedCategories={collapsedCategories}
                onToggleCategoryCollapsed={handleToggleCategoryCollapsed}
                getSavedScrollTop={getRuleTreeScrollTop}
                onSaveScrollTop={saveRuleTreeScrollTop}
                onSelectRule={handleSelectRule}
                onToggleRule={handleToggleRule}
                onToggleCategory={handleToggleCategory}
                onToggleAll={handleToggleAllRules}
                onRunSingleRule={(ruleId) => void runScan([ruleId])}
              />
              <QaIssueTable
                selectedRuleId={selectedRuleId}
                activeResult={activeResult}
                allItems={allItems}
                focusedItemId={focusedItemId}
                busy={running || actionBusy}
                active={!isWindowResizing}
                ruleSummaryCollapsed={prefs.ruleSummaryCollapsed}
                onRuleSummaryCollapsedChange={handleRuleSummaryCollapsedChange}
                onFocusItem={(item) => void handleFocusItem(item)}
                onWaiveItem={handleWaiveItem}
                onUnwaiveItem={handleUnwaiveItem}
                onFixDangling={(ids) => void handleFixDangling(ids)}
              />
            </div>
          ) : (
            <Tabs
              value={narrowTab}
              onValueChange={(v) => setNarrowTab(v === "issues" ? "issues" : "rules")}
              className="flex min-h-0 flex-1 flex-col gap-3"
            >
              <TabsList className="grid w-full shrink-0 grid-cols-2">
                <TabsTrigger value="rules">
                  <span>{t("tabs.rules")}</span>
                  <Badge variant="secondary" className="font-mono tabular-nums">
                    {prefs.enabledRuleIds.length}
                  </Badge>
                </TabsTrigger>
                <TabsTrigger value="issues">
                  <span>{t("tabs.issues")}</span>
                  <Badge
                    variant={summary.active > 0 ? "destructive" : "secondary"}
                    className="font-mono tabular-nums"
                  >
                    {selectedRuleId && activeResult ? activeResult.activeCount : summary.active}
                  </Badge>
                </TabsTrigger>
              </TabsList>

              <TabsContent
                value="rules"
                forceMount
                className={cn(
                  "min-h-0 flex-1",
                  narrowTab === "rules" ? "flex flex-col" : "hidden"
                )}
              >
                <QaRuleTree
                  enabledRuleIds={enabledRuleSet}
                  selectedRuleId={selectedRuleId}
                  runningRuleId={runningRuleId}
                  running={running}
                  resultsByRule={resultsByRule}
                  active={!isWindowResizing && narrowTab === "rules"}
                  collapsedCategories={collapsedCategories}
                  onToggleCategoryCollapsed={handleToggleCategoryCollapsed}
                  getSavedScrollTop={getRuleTreeScrollTop}
                  onSaveScrollTop={saveRuleTreeScrollTop}
                  onSelectRule={handleSelectRule}
                  onToggleRule={handleToggleRule}
                  onToggleCategory={handleToggleCategory}
                  onToggleAll={handleToggleAllRules}
                  onRunSingleRule={(ruleId) => void runScan([ruleId])}
                />
              </TabsContent>

              <TabsContent
                value="issues"
                forceMount
                className={cn(
                  "min-h-0 flex-1",
                  narrowTab === "issues" ? "flex flex-col" : "hidden"
                )}
              >
                <QaIssueTable
                  selectedRuleId={selectedRuleId}
                  activeResult={activeResult}
                  allItems={allItems}
                  focusedItemId={focusedItemId}
                  busy={running || actionBusy}
                  active={!isWindowResizing && narrowTab === "issues"}
                  ruleSummaryCollapsed={prefs.ruleSummaryCollapsed}
                  onRuleSummaryCollapsedChange={handleRuleSummaryCollapsedChange}
                  onBackToRules={() => setNarrowTab("rules")}
                  onFocusItem={(item) => void handleFocusItem(item)}
                  onWaiveItem={handleWaiveItem}
                  onUnwaiveItem={handleUnwaiveItem}
                  onFixDangling={(ids) => void handleFixDangling(ids)}
                />
              </TabsContent>
            </Tabs>
          )}
        </div>
      </div>

      <QaConfigDrawer
        open={configOpen}
        onOpenChange={setConfigOpen}
        initialTab={configInitialTab}
        context={context}
        profileId={prefs.profileId}
        thresholds={prefs.thresholds}
        waivers={waivers}
        onSelectProfile={handleSelectProfile}
        onChangeThresholds={handleThresholdsChange}
        onResetDefaults={handleResetDefaults}
        onRemoveWaiver={handleUnwaiveItem}
        onClearAllWaivers={() => void persistWaivers([])}
      />
    </div>
  );
}
