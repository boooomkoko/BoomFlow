import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { toast } from "sonner";

import { Accordion, AccordionContent, AccordionItem, AccordionTrigger } from "@/components/ui/accordion";
import { Alert, AlertDescription } from "@/components/ui/alert";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Checkbox } from "@/components/ui/checkbox";
import { IconPlaceholder } from "@/components/ui/icons/icon-placeholder";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { ScrollArea } from "@/components/ui/scroll-area";
import { Select, SelectContent, SelectGroup, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Switch } from "@/components/ui/switch";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { Tabs, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { ToggleGroup, ToggleGroupItem } from "@/components/ui/toggle-group";
import { Tooltip, TooltipContent, TooltipProvider, TooltipTrigger } from "@/components/ui/tooltip";
import { boomflowApi } from "@/features/boomflow/api/boomflow-api";
import { SHADCN_ITEM_RADIUS } from "@/features/boomflow/constants";
import { useCaptureBridgeEvents } from "@/features/boomflow/hooks/use-capture-bridge-events";
import {
  buildDefaultPageNumberMap,
  buildReannotateComputation,
  buildSequentialPageNumberMap,
  DEFAULT_REANNOTATE_PREFS,
  formatRuleExample,
  getActualPages,
  getPrefixSummaries,
  getSchematicRoot,
  getShortPageName,
  isSequentialPageNumberMap,
  type PreviewGroupBy,
  type ReannotateMode,
  type ReannotatePrefs,
  type ReannotatePreviewRow,
  type ReannotateSortOrder,
} from "@/features/boomflow/lib/capture-reannotate";
import { useAppStore } from "@/features/boomflow/store";
import type { BomDataResult, BomItem } from "@/features/boomflow/types";
import { cn } from "@/lib/utils";

const PREFS_STORAGE_KEY = "boomflow:capture-reannotate:prefs:v1";
const DIGIT_OPTIONS = [1, 2, 3, 4] as const;

function loadPrefs(): ReannotatePrefs {
  try {
    const raw = window.localStorage.getItem(PREFS_STORAGE_KEY);
    if (!raw) return DEFAULT_REANNOTATE_PREFS;
    const parsed = JSON.parse(raw) as Partial<ReannotatePrefs>;
    const mode: ReannotateMode = parsed.mode === "sequential" ? "sequential" : "by-page";
    const sortOrder: ReannotateSortOrder =
      parsed.sortOrder === "page-refdes" || parsed.sortOrder === "source" ? parsed.sortOrder : "refdes";
    const groupBy: PreviewGroupBy = parsed.groupBy === "prefix" ? "prefix" : "page";
    const startIndex =
      typeof parsed.startIndex === "number" && Number.isFinite(parsed.startIndex) && parsed.startIndex >= 0
        ? Math.min(99999, Math.floor(parsed.startIndex))
        : DEFAULT_REANNOTATE_PREFS.startIndex;
    const byPageDigits =
      typeof parsed.byPageDigits === "number" && DIGIT_OPTIONS.includes(parsed.byPageDigits as (typeof DIGIT_OPTIONS)[number])
        ? parsed.byPageDigits
        : DEFAULT_REANNOTATE_PREFS.byPageDigits;
    const sequentialDigits =
      typeof parsed.sequentialDigits === "number" &&
      DIGIT_OPTIONS.includes(parsed.sequentialDigits as (typeof DIGIT_OPTIONS)[number])
        ? parsed.sequentialDigits
        : DEFAULT_REANNOTATE_PREFS.sequentialDigits;
    return {
      mode,
      startIndex,
      byPageDigits,
      sequentialDigits,
      sortOrder,
      onlyUnannotated: Boolean(parsed.onlyUnannotated),
      onlyChanged: Boolean(parsed.onlyChanged),
      groupBy,
    };
  } catch {
    return DEFAULT_REANNOTATE_PREFS;
  }
}

function isRuleModified(prefs: ReannotatePrefs): boolean {
  return (
    prefs.mode !== DEFAULT_REANNOTATE_PREFS.mode ||
    prefs.startIndex !== DEFAULT_REANNOTATE_PREFS.startIndex ||
    prefs.byPageDigits !== DEFAULT_REANNOTATE_PREFS.byPageDigits ||
    prefs.sequentialDigits !== DEFAULT_REANNOTATE_PREFS.sequentialDigits ||
    prefs.sortOrder !== DEFAULT_REANNOTATE_PREFS.sortOrder ||
    prefs.onlyUnannotated !== DEFAULT_REANNOTATE_PREFS.onlyUnannotated
  );
}

function countChangedParts(rows: ReannotatePreviewRow[]): number {
  const keys = new Set<string>();
  for (const row of rows) {
    if (row.eligible && row.changed) {
      keys.add(row.groupKey);
    }
  }
  return keys.size;
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => window.setTimeout(resolve, ms));
}

function chunkItems<T>(items: T[], chunkSize: number): T[][] {
  const chunks: T[][] = [];
  for (let index = 0; index < items.length; index += chunkSize) {
    chunks.push(items.slice(index, index + chunkSize));
  }
  return chunks;
}

interface PageGroup {
  pageName: string;
  pageNumber: number;
  pageOrder: number;
  rows: ReannotatePreviewRow[];
  visibleRows: ReannotatePreviewRow[];
  changedPartCount: number;
  hasConflict: boolean;
  hasValue: boolean;
}

interface PrefixGroup {
  prefix: string;
  rows: ReannotatePreviewRow[];
  visibleRows: ReannotatePreviewRow[];
  partCount: number;
  changedPartCount: number;
  hasConflict: boolean;
}

export function CaptureReannotateView() {
  const { t } = useTranslation("capture-reannotate");
  const busy = useAppStore((s) => s.busy);
  const captureBridgeStatus = useAppStore((s) => s.captureBridgeStatus);

  const [prefs, setPrefs] = useState<ReannotatePrefs>(loadPrefs);
  const [loading, setLoading] = useState(false);
  const [applying, setApplying] = useState(false);
  const [applyProgress, setApplyProgress] = useState<{ done: number; total: number } | null>(null);
  const [bomData, setBomData] = useState<BomDataResult | null>(null);
  const [pageNumberMap, setPageNumberMap] = useState<Record<string, number>>({});
  const [selectedPages, setSelectedPages] = useState<Set<string>>(new Set());
  const [selectedPrefixes, setSelectedPrefixes] = useState<Set<string>>(new Set());
  const loadedDesignRef = useRef<string>("");
  const customPageNumbersRef = useRef<Set<string>>(new Set());
  const loadSeqRef = useRef(0);
  const applyingRef = useRef(false);
  applyingRef.current = applying;

  useEffect(() => {
    try {
      window.localStorage.setItem(PREFS_STORAGE_KEY, JSON.stringify(prefs));
    } catch {
      // Ignore storage quota errors
    }
  }, [prefs]);

  const updatePref = useCallback(<K extends keyof ReannotatePrefs>(key: K, value: ReannotatePrefs[K]) => {
    setPrefs((prev) => ({ ...prev, [key]: value }));
  }, []);

  const isInteractionLocked = busy || loading || applying;
  const bridgeReady = Boolean(captureBridgeStatus?.bridgeReady);
  const bridgeChecked = captureBridgeStatus !== null;
  const modified = isRuleModified(prefs);

  const pageList = useMemo(() => {
    if (!bomData?.items.length) return [];
    return getActualPages(bomData.items);
  }, [bomData]);

  const schematicRoot = useMemo(() => getSchematicRoot(pageList), [pageList]);

  const prefixSummaries = useMemo(() => {
    if (!bomData?.items.length) return [];
    return getPrefixSummaries(bomData.items, prefs.mode);
  }, [bomData, prefs.mode]);

  const totalPartsCount = useMemo(
    () => prefixSummaries.reduce((sum, item) => sum + item.count, 0),
    [prefixSummaries]
  );

  const totalUnannotatedCount = useMemo(
    () => prefixSummaries.reduce((sum, item) => sum + item.unannotatedCount, 0),
    [prefixSummaries]
  );

  const computation = useMemo(() => {
    if (!bomData?.items.length) {
      return {
        rows: [],
        applyItems: [],
        duplicatePageNumbers: [],
        conflictRefdes: [],
        skippedReservedCount: 0,
      };
    }
    return buildReannotateComputation(bomData, pageNumberMap, selectedPages, selectedPrefixes, prefs);
  }, [bomData, pageNumberMap, selectedPages, selectedPrefixes, prefs]);

  const duplicatePageSet = useMemo(() => {
    const set = new Set<string>();
    for (const dup of computation.duplicatePageNumbers) {
      for (const page of dup.pages) {
        set.add(page);
      }
    }
    return set;
  }, [computation.duplicatePageNumbers]);

  const groupedByPage = useMemo<PageGroup[]>(() => {
    if (!pageList.length) return [];
    const rowsByPage = new Map<string, ReannotatePreviewRow[]>();
    for (const page of pageList) {
      rowsByPage.set(page, []);
    }
    for (const row of computation.rows) {
      const list = rowsByPage.get(row.schematicPage);
      if (list) list.push(row);
    }

    const groups: PageGroup[] = pageList.map((pageName, pageOrder) => {
      const rows = rowsByPage.get(pageName) ?? [];
      const visibleRows = prefs.onlyChanged ? rows.filter((row) => row.changed || row.conflict) : rows;
      return {
        pageName,
        pageNumber: pageNumberMap[pageName] ?? pageOrder + 1,
        pageOrder,
        rows,
        visibleRows,
        changedPartCount: countChangedParts(rows),
        hasConflict: rows.some((row) => row.conflict) || duplicatePageSet.has(pageName),
        hasValue: rows.some((row) => row.value.trim().length > 0),
      };
    });

    if (prefs.mode === "by-page") {
      groups.sort((a, b) => a.pageNumber - b.pageNumber || a.pageOrder - b.pageOrder);
    }
    return groups;
  }, [computation.rows, duplicatePageSet, pageList, pageNumberMap, prefs.mode, prefs.onlyChanged]);

  const groupedByPrefix = useMemo<PrefixGroup[]>(() => {
    if (!computation.rows.length) return [];
    const rowsByPrefix = new Map<string, ReannotatePreviewRow[]>();
    for (const row of computation.rows) {
      const list = rowsByPrefix.get(row.prefix) ?? [];
      list.push(row);
      rowsByPrefix.set(row.prefix, list);
    }

    const countMap = new Map(prefixSummaries.map((item) => [item.prefix, item.count]));
    const groups: PrefixGroup[] = [];
    for (const [prefix, rows] of rowsByPrefix) {
      if (!selectedPrefixes.has(prefix)) continue;
      const visibleRows = prefs.onlyChanged ? rows.filter((row) => row.changed || row.conflict) : rows;
      if (prefs.onlyChanged && visibleRows.length === 0) continue;
      groups.push({
        prefix,
        rows,
        visibleRows,
        partCount: countMap.get(prefix) ?? rows.length,
        changedPartCount: countChangedParts(rows),
        hasConflict: rows.some((row) => row.conflict),
      });
    }
    groups.sort((a, b) => a.prefix.localeCompare(b.prefix));
    return groups;
  }, [computation.rows, prefixSummaries, prefs.onlyChanged, selectedPrefixes]);

  const samplePageNumber = useMemo(() => {
    const firstSelected =
      groupedByPage.find((group) => selectedPages.has(group.pageName)) ?? groupedByPage[0];
    return firstSelected ? firstSelected.pageNumber : 1;
  }, [groupedByPage, selectedPages]);

  const ruleExample = useMemo(
    () => formatRuleExample(prefs, samplePageNumber),
    [prefs, samplePageNumber]
  );

  const displayedPageNames = useMemo(
    () => groupedByPage.map((group) => group.pageName),
    [groupedByPage]
  );

  const pagesAreSequential = useMemo(
    () => isSequentialPageNumberMap(displayedPageNames, pageNumberMap),
    [displayedPageNames, pageNumberMap]
  );

  const hasConflicts =
    computation.duplicatePageNumbers.length > 0 || computation.conflictRefdes.length > 0;
  const activeDigits = prefs.mode === "by-page" ? prefs.byPageDigits : prefs.sequentialDigits;
  const visibleSortValue: ReannotateSortOrder =
    prefs.mode === "by-page" && prefs.sortOrder === "page-refdes" ? "refdes" : prefs.sortOrder;

  const handleLoad = useCallback(
    async (options?: {
      preserveState?: boolean;
      silent?: boolean;
      notifyDesignChanged?: boolean;
    }) => {
      const preserveState = Boolean(options?.preserveState);
      const silent = Boolean(options?.silent);
      const notifyDesignChanged = Boolean(options?.notifyDesignChanged);
      const seq = ++loadSeqRef.current;
      setLoading(true);
      try {
        const designPath = captureBridgeStatus?.selectedDesign ?? "";
        // Load via Capture-side cursor so OrCAD advances page-by-page without rescanning earlier sheets.
        const CHUNK_SIZE = 50;
        const MAX_CHUNKS = 1000;
        const allItems: BomItem[] = [];
        let designName = "";
        let lastMessage: string | undefined;
        let pageIndex = 0;
        let partIndex = 0;

        for (let chunk = 0; chunk < MAX_CHUNKS; chunk++) {
          if (loadSeqRef.current !== seq) return;
          const result = await boomflowApi.getCaptureBomData({
            designPath,
            paginationMode: "cursor",
            useActiveDesign: true,
            lightweight: true,
            pageIndex,
            partIndex,
            limit: CHUNK_SIZE,
          });
          if (loadSeqRef.current !== seq) return;
          if (result?.designName) designName = String(result.designName);
          if (typeof result?.message === "string") lastMessage = result.message;
          const slice = Array.isArray(result?.items) ? (result.items as BomItem[]) : [];
          allItems.push(...slice);

          if (!result?.hasMore) break;
          const nextPageIndex = Number(result?.nextPageIndex);
          const nextPartIndex = Number(result?.nextPartIndex);
          if (!Number.isFinite(nextPageIndex) || !Number.isFinite(nextPartIndex)) break;
          if (nextPageIndex < pageIndex || (nextPageIndex === pageIndex && nextPartIndex <= partIndex)) break;
          pageIndex = nextPageIndex;
          partIndex = nextPartIndex;
          await delay(75);
        }

        if (loadSeqRef.current !== seq) return;
        const normalized: BomDataResult = {
          designName,
          totalParts: allItems.length,
          items: allItems,
          message: lastMessage,
        };
        setBomData(normalized);

        const prevLoadedDesign = loadedDesignRef.current;
        const isSameDesign = prevLoadedDesign !== "" && prevLoadedDesign === designName;
        const shouldPreserveState = preserveState && isSameDesign;
        loadedDesignRef.current = designName;

        if (notifyDesignChanged && prevLoadedDesign !== "" && designName && !isSameDesign) {
          toast.info(t("toastDesignChanged"));
        }

        if (normalized.items.length) {
          const pages = getActualPages(normalized.items);
          const defaultNumbers = buildDefaultPageNumberMap(pages);
          const allPrefixes = getPrefixSummaries(normalized.items, "by-page").map((item) => item.prefix);

          if (shouldPreserveState) {
            const pageSet = new Set(pages);
            for (const key of Array.from(customPageNumbersRef.current)) {
              if (!pageSet.has(key)) customPageNumbersRef.current.delete(key);
            }
            setSelectedPages((prev) => {
              const kept = pages.filter((page) => prev.has(page));
              return new Set(kept.length > 0 ? kept : pages);
            });
            setSelectedPrefixes((prev) => {
              const kept = allPrefixes.filter((prefix) => prev.has(prefix));
              return new Set(kept.length > 0 ? kept : allPrefixes);
            });
            setPageNumberMap((prev) => {
              const merged: Record<string, number> = {};
              for (const page of pages) {
                merged[page] =
                  customPageNumbersRef.current.has(page) && typeof prev[page] === "number"
                    ? prev[page]
                    : defaultNumbers[page];
              }
              return merged;
            });
          } else {
            customPageNumbersRef.current.clear();
            setSelectedPages(new Set(pages));
            setSelectedPrefixes(new Set(allPrefixes));
            setPageNumberMap(defaultNumbers);
          }
        } else {
          customPageNumbersRef.current.clear();
          setSelectedPages(new Set());
          setSelectedPrefixes(new Set());
          setPageNumberMap({});
          if (!preserveState && !silent) {
            toast.warning(t("toastNoComponents"));
          }
        }
      } catch (err) {
        if (loadSeqRef.current !== seq) return;
        if (!silent) {
          toast.error(t("toastLoadFailed"), {
            description: err instanceof Error ? err.message : undefined,
          });
        }
      } finally {
        if (loadSeqRef.current === seq) {
          setLoading(false);
        }
      }
    },
    [captureBridgeStatus?.selectedDesign, t]
  );

  // Auto-load schematic immediately on open, Capture bridge connect, or footer design switch
  useEffect(() => {
    if (!bridgeReady || applyingRef.current) return;
    void handleLoad({ silent: true });
    return () => {
      loadSeqRef.current += 1;
    };
  }, [bridgeReady, handleLoad]);

  // Proactive Capture event push (zero polling): auto-reload on design switch or schematic structure change
  useCaptureBridgeEvents({
    enabled: bridgeReady,
    events: ["capture.design.changed", "capture.schematic.modified"],
    coalesceMs: 180,
    onEvent: (envelope) => {
      if (applyingRef.current || busy) return;
      if (envelope.event === "capture.design.changed") {
        void handleLoad({ preserveState: false, silent: true, notifyDesignChanged: true });
      } else if (envelope.event === "capture.schematic.modified") {
        void handleLoad({ preserveState: true, silent: true });
      }
    }
  });

  const handleApply = useCallback(async () => {
    const itemsToApply = computation.applyItems;
    if (!itemsToApply.length) {
      toast.info(t("toastNoChangesNeeded"));
      return;
    }
    if (hasConflicts) {
      toast.error(t("toastResolveConflicts"));
      return;
    }

    setApplying(true);
    setApplyProgress({ done: 0, total: itemsToApply.length });
    let successCount = 0;
    let failedCount = 0;

    try {
      const failures: { refdes: string; error: string }[] = [];
      let processed = 0;

      for (const batch of chunkItems(itemsToApply, 10)) {
        const result = await boomflowApi.captureReannotate({ items: batch });
        successCount += result?.successCount ?? 0;
        failedCount += result?.failedCount ?? 0;
        failures.push(...(result?.failures || []));
        processed += batch.length;
        setApplyProgress({ done: processed, total: itemsToApply.length });
        await delay(100);
      }

      if (failedCount > 0) {
        const failureDetails = failures
          .slice(0, 5)
          .map((f) => `${f.refdes}: ${f.error}`)
          .join("; ");
        toast.error(t("toastFailedCount", { count: failedCount }), { description: failureDetails });
      }

      if (successCount > 0) {
        toast.success(t("toastReannotationApplied", { updated: successCount, failed: failedCount }));
      }
    } catch (err) {
      toast.error(t("toastReannotationFailed"), {
        description: err instanceof Error ? err.message : undefined,
      });
    } finally {
      setApplying(false);
      setApplyProgress(null);
    }

    if (successCount > 0) {
      await handleLoad({ preserveState: true });
    }
  }, [computation.applyItems, handleLoad, hasConflicts, t]);

  const handleResetDefaults = useCallback(() => {
    setPrefs((prev) => ({
      ...DEFAULT_REANNOTATE_PREFS,
      onlyChanged: prev.onlyChanged,
      groupBy: prev.groupBy,
    }));
    customPageNumbersRef.current.clear();
    if (pageList.length) {
      setPageNumberMap(buildDefaultPageNumberMap(pageList));
    }
    toast.success(t("toastDefaultsReset"));
  }, [pageList, t]);

  const toggleAllPrefixes = useCallback(() => {
    if (selectedPrefixes.size === prefixSummaries.length) {
      setSelectedPrefixes(new Set());
    } else {
      setSelectedPrefixes(new Set(prefixSummaries.map((item) => item.prefix)));
    }
  }, [prefixSummaries, selectedPrefixes.size]);

  const togglePrefix = useCallback((prefix: string) => {
    setSelectedPrefixes((prev) => {
      const next = new Set(prev);
      if (next.has(prefix)) {
        next.delete(prefix);
      } else {
        next.add(prefix);
      }
      return next;
    });
  }, []);

  const toggleAllPages = useCallback(() => {
    if (selectedPages.size === pageList.length) {
      setSelectedPages(new Set());
    } else {
      setSelectedPages(new Set(pageList));
    }
  }, [pageList, selectedPages.size]);

  const handleTogglePageNumberStyle = useCallback(() => {
    if (!pageList.length) return;
    if (pagesAreSequential) {
      customPageNumbersRef.current.clear();
      setPageNumberMap(buildDefaultPageNumberMap(pageList));
    } else {
      customPageNumbersRef.current = new Set(displayedPageNames);
      setPageNumberMap(buildSequentialPageNumberMap(displayedPageNames));
    }
  }, [displayedPageNames, pageList, pagesAreSequential]);

  const isLoaded = bomData !== null;
  const applyCount = computation.applyItems.length;
  const conflictPreview = computation.conflictRefdes.slice(0, 6).join(", ");
  const extraConflictCount = Math.max(0, computation.conflictRefdes.length - 6);

  return (
    <div className="space-y-4">
      <Card>
        <CardHeader className="space-y-1">
          <div className="flex items-center justify-between gap-2">
            <CardTitle>{t("title")}</CardTitle>
            {modified ? (
              <Button
                type="button"
                variant="ghost"
                size="sm"
                onClick={handleResetDefaults}
                disabled={isInteractionLocked}
                className="px-2 text-xs text-muted-foreground"
              >
                <IconPlaceholder
                  lucide="RotateCcw"
                  hugeicons="RefreshIcon"
                  remixicon="RiRestartLine"
                  className="mr-1 size-3.5"
                />
                {t("resetDefaults")}
              </Button>
            ) : null}
          </div>
          <CardDescription>
            {prefs.mode === "by-page" ? t("descriptionByPage") : t("descriptionSequential")}
          </CardDescription>
        </CardHeader>

        <CardContent className="space-y-4">
          {bridgeChecked && !bridgeReady ? (
            <Alert variant="destructive">
              <AlertDescription>{t("bridgeNotConnected")}</AlertDescription>
            </Alert>
          ) : null}

          {/* Numbering Mode Switch */}
          <Tabs
            value={prefs.mode}
            onValueChange={(value) => {
              if (value === "by-page" || value === "sequential") {
                updatePref("mode", value);
              }
            }}
          >
            <TabsList className="grid w-full grid-cols-2">
              <TabsTrigger value="by-page" disabled={isInteractionLocked}>
                {t("modeByPage")}
              </TabsTrigger>
              <TabsTrigger value="sequential" disabled={isInteractionLocked}>
                {t("modeSequential")}
              </TabsTrigger>
            </TabsList>
          </Tabs>

          {/* Compact Rule Settings */}
          <div className={cn("divide-y border", SHADCN_ITEM_RADIUS)}>
            <div className="flex items-center justify-between gap-2 bg-muted/20 px-3 py-2">
              <span className="text-xs text-muted-foreground">{t("ruleExample")}</span>
              <span className="truncate font-mono text-xs font-medium text-foreground tabular-nums">
                {ruleExample}
              </span>
            </div>

            <div className="grid grid-cols-2 gap-3 p-3">
              <div className="space-y-1.5">
                <Label htmlFor="reannotate-start-index" className="text-xs">
                  {t("startIndex")}
                </Label>
                <Input
                  id="reannotate-start-index"
                  type="number"
                  min={0}
                  max={99999}
                  value={prefs.startIndex}
                  onChange={(e) => {
                    const raw = e.target.value;
                    if (raw === "") {
                      updatePref("startIndex", 0);
                      return;
                    }
                    const val = Number(raw);
                    if (!Number.isFinite(val) || val < 0) return;
                    updatePref("startIndex", Math.min(99999, Math.floor(val)));
                  }}
                  disabled={isInteractionLocked}
                  className="font-mono text-xs tabular-nums"
                />
              </div>

              <div className="space-y-1.5">
                <Label htmlFor="reannotate-digits" className="text-xs">
                  {t("seqDigits")}
                </Label>
                <Select
                  value={String(activeDigits)}
                  onValueChange={(value) => {
                    const parsed = Number(value);
                    if (!DIGIT_OPTIONS.includes(parsed as (typeof DIGIT_OPTIONS)[number])) return;
                    updatePref(prefs.mode === "by-page" ? "byPageDigits" : "sequentialDigits", parsed);
                  }}
                  disabled={isInteractionLocked}
                >
                  <SelectTrigger id="reannotate-digits" className="w-full text-xs">
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    <SelectGroup>
                      <SelectItem value="1">{t("digitsNone")}</SelectItem>
                      <SelectItem value="2">{t("digitsCount", { count: 2 })}</SelectItem>
                      <SelectItem value="3">{t("digitsCount", { count: 3 })}</SelectItem>
                      <SelectItem value="4">{t("digitsCount", { count: 4 })}</SelectItem>
                    </SelectGroup>
                  </SelectContent>
                </Select>
              </div>
            </div>

            <div className="flex items-center justify-between gap-3 p-3">
              <Label htmlFor="reannotate-sort-order" className="shrink-0 text-xs">
                {t("sortOrder")}
              </Label>
              <Select
                value={visibleSortValue}
                onValueChange={(value) => {
                  if (value === "refdes" || value === "page-refdes" || value === "source") {
                    updatePref("sortOrder", value);
                  }
                }}
                disabled={isInteractionLocked}
              >
                <SelectTrigger id="reannotate-sort-order" className="w-44 text-xs">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  <SelectGroup>
                    <SelectItem value="refdes">
                      {prefs.mode === "sequential" ? t("sortRefdesGlobal") : t("sortRefdesAsc")}
                    </SelectItem>
                    {prefs.mode === "sequential" ? (
                      <SelectItem value="page-refdes">{t("sortPageRefdes")}</SelectItem>
                    ) : null}
                    <SelectItem value="source">{t("sortSourceOrder")}</SelectItem>
                  </SelectGroup>
                </SelectContent>
              </Select>
            </div>

            <div className="flex items-center justify-between gap-3 p-3">
              <div className="min-w-0 space-y-0.5">
                <div className="flex items-center gap-1.5">
                  <Label htmlFor="reannotate-only-unannotated" className="cursor-pointer text-xs">
                    {t("onlyUnannotated")}
                  </Label>
                  {isLoaded && totalUnannotatedCount > 0 ? (
                    <Badge variant="secondary" className="h-4 px-1 font-mono text-[10px] tabular-nums">
                      {totalUnannotatedCount}
                    </Badge>
                  ) : null}
                </div>
                <p className="text-xs text-muted-foreground">{t("onlyUnannotatedHint")}</p>
              </div>
              <Switch
                id="reannotate-only-unannotated"
                checked={prefs.onlyUnannotated}
                onCheckedChange={(checked) => updatePref("onlyUnannotated", checked)}
                disabled={isInteractionLocked}
              />
            </div>
          </div>

          {/* Primary & Secondary Actions */}
          {!isLoaded ? (
            <Button
              type="button"
              className="w-full"
              onClick={() => void handleLoad()}
              disabled={isInteractionLocked || !bridgeReady}
            >
              <IconPlaceholder
                lucide="RefreshCw"
                hugeicons="Refresh01Icon"
                remixicon="RiRefreshLine"
                className={cn("size-4", loading && "animate-spin")}
              />
              <span>{loading ? t("loading") : t("loadSchematicData")}</span>
            </Button>
          ) : (
            <div className="flex items-center gap-2">
              <Button
                type="button"
                variant="outline"
                className="shrink-0 gap-1.5"
                onClick={() => void handleLoad({ preserveState: true })}
                disabled={isInteractionLocked || !bridgeReady}
              >
                <IconPlaceholder
                  lucide="RefreshCw"
                  hugeicons="Refresh01Icon"
                  remixicon="RiRefreshLine"
                  className={cn("size-4", loading && "animate-spin")}
                />
                <span>{loading ? t("loading") : t("reloadData")}</span>
              </Button>
              <Button
                type="button"
                className="flex-1"
                onClick={() => void handleApply()}
                disabled={isInteractionLocked || !bridgeReady || applyCount === 0 || hasConflicts}
              >
                <IconPlaceholder
                  lucide="Check"
                  hugeicons="Tick01Icon"
                  remixicon="RiCheckLine"
                  className="size-4"
                />
                <span className="tabular-nums">
                  {applying && applyProgress
                    ? t("applyingProgress", { done: applyProgress.done, total: applyProgress.total })
                    : applyCount > 0
                      ? t("applyReannotationCount", { count: applyCount })
                      : t("applyReannotation")}
                </span>
              </Button>
            </div>
          )}

          {/* Conflict Warnings */}
          {computation.duplicatePageNumbers.length > 0 ? (
            <Alert variant="destructive">
              <AlertDescription className="text-xs">
                {t("duplicatePageWarning", {
                  numbers: computation.duplicatePageNumbers.map((d) => d.pageNumber).join(", "),
                })}
              </AlertDescription>
            </Alert>
          ) : null}

          {computation.conflictRefdes.length > 0 ? (
            <Alert variant="destructive">
              <AlertDescription className="text-xs">
                {extraConflictCount > 0
                  ? t("conflictRefdesWarningMore", { list: conflictPreview, more: extraConflictCount })
                  : t("conflictRefdesWarning", { list: conflictPreview })}
              </AlertDescription>
            </Alert>
          ) : null}

          {/* Prefix Filter */}
          {prefixSummaries.length > 0 ? (
            <div className={cn("space-y-2 border bg-muted/20 p-2.5", SHADCN_ITEM_RADIUS)}>
              <div className="flex items-center justify-between gap-2">
                <span className="text-xs font-medium text-muted-foreground tabular-nums">
                  {t("prefixFilter", { selected: selectedPrefixes.size, total: prefixSummaries.length })}
                </span>
                <Button
                  type="button"
                  variant="ghost"
                  size="xs"
                  className="px-1.5 text-xs text-muted-foreground hover:text-foreground"
                  onClick={toggleAllPrefixes}
                  disabled={isInteractionLocked}
                >
                  {selectedPrefixes.size === prefixSummaries.length ? t("clearSelection") : t("selectAll")}
                </Button>
              </div>
              <div className="flex flex-wrap gap-1.5">
                {prefixSummaries.map((item) => {
                  const active = selectedPrefixes.has(item.prefix);
                  return (
                    <button
                      key={item.prefix}
                      type="button"
                      disabled={isInteractionLocked}
                      onClick={() => togglePrefix(item.prefix)}
                      className={cn(
                        "inline-flex items-center gap-1 border px-2 py-0.5 text-xs transition-colors disabled:pointer-events-none disabled:opacity-50",
                        SHADCN_ITEM_RADIUS,
                        active
                          ? "border-foreground/25 bg-background font-medium text-foreground"
                          : "border-transparent bg-muted/60 text-muted-foreground hover:bg-muted"
                      )}
                    >
                      <span className="font-mono">{item.prefix}</span>
                      <span className="font-mono text-[10px] text-muted-foreground tabular-nums">
                        {item.count}
                      </span>
                    </button>
                  );
                })}
              </div>
            </div>
          ) : null}

          {/* Preview Section */}
          {pageList.length > 0 ? (
            <div className="space-y-2.5">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="flex min-w-0 flex-wrap items-center gap-1.5">
                  {prefs.groupBy === "page" ? (
                    <>
                      <Button
                        type="button"
                        variant="outline"
                        size="sm"
                        className="shrink-0 px-2 text-xs"
                        onClick={toggleAllPages}
                        disabled={isInteractionLocked}
                      >
                        {selectedPages.size === pageList.length ? t("deselectAll") : t("selectAll")}
                      </Button>
                      {prefs.mode === "by-page" ? (
                        <TooltipProvider delayDuration={300}>
                          <Tooltip>
                            <TooltipTrigger asChild>
                              <Button
                                type="button"
                                variant="ghost"
                                size="sm"
                                className="shrink-0 px-2 text-xs text-muted-foreground tabular-nums hover:text-foreground"
                                onClick={handleTogglePageNumberStyle}
                                disabled={isInteractionLocked}
                              >
                                {pagesAreSequential
                                  ? t("pageNumFromName")
                                  : t("pageNumSequential", { count: pageList.length })}
                              </Button>
                            </TooltipTrigger>
                            <TooltipContent side="top">
                              {pagesAreSequential
                                ? t("pageNumFromNameTooltip")
                                : t("pageNumSequentialTooltip", { count: pageList.length })}
                            </TooltipContent>
                          </Tooltip>
                        </TooltipProvider>
                      ) : null}
                    </>
                  ) : (
                    <span className="truncate text-xs text-muted-foreground tabular-nums">
                      {t("selectedPagesSummary", { selected: selectedPages.size, total: pageList.length })}
                    </span>
                  )}
                </div>

                <div className="flex shrink-0 items-center gap-1.5">
                  <Button
                    type="button"
                    variant={prefs.onlyChanged ? "secondary" : "outline"}
                    size="sm"
                    className="gap-1 px-2 text-xs"
                    onClick={() => updatePref("onlyChanged", !prefs.onlyChanged)}
                    disabled={isInteractionLocked}
                  >
                    <IconPlaceholder
                      lucide="ListFilter"
                      hugeicons="FilterHorizontalIcon"
                      remixicon="RiFilter3Line"
                      className="size-3.5"
                    />
                    <span>{t("onlyChanged")}</span>
                  </Button>
                  <ToggleGroup
                    type="single"
                    variant="outline"
                    size="sm"
                    value={prefs.groupBy}
                    onValueChange={(value) => {
                      if (value === "page" || value === "prefix") {
                        updatePref("groupBy", value);
                      }
                    }}
                    className="shrink-0"
                  >
                    <ToggleGroupItem value="page" className="text-xs" disabled={isInteractionLocked}>
                      {t("groupByPage")}
                    </ToggleGroupItem>
                    <ToggleGroupItem value="prefix" className="text-xs" disabled={isInteractionLocked}>
                      {t("groupByPrefix")}
                    </ToggleGroupItem>
                  </ToggleGroup>
                </div>
              </div>

              <div className="flex flex-wrap items-center justify-between gap-x-2 gap-y-0.5 text-xs text-muted-foreground">
                <span className="min-w-0 truncate">
                  {schematicRoot || bomData?.designName || ""}
                </span>
                <span className="shrink-0 tabular-nums">
                  {t("summaryStats", {
                    pages: pageList.length,
                    parts: totalPartsCount,
                    changes: applyCount,
                  })}
                </span>
              </div>

              {computation.skippedReservedCount > 0 ? (
                <p className="text-xs text-muted-foreground">
                  {t("skippedReservedHint", { count: computation.skippedReservedCount })}
                </p>
              ) : null}

              {prefs.groupBy === "page" ? (
                <Accordion type="multiple" className="w-full">
                  {groupedByPage.map((group) => {
                    const isSelected = selectedPages.has(group.pageName);
                    const isDuplicatePage = duplicatePageSet.has(group.pageName);
                    return (
                      <AccordionItem key={group.pageName} value={group.pageName}>
                        <div className="flex items-center gap-2">
                          <Checkbox
                            checked={isSelected}
                            onCheckedChange={(checked) => {
                              setSelectedPages((prev) => {
                                const next = new Set(prev);
                                if (checked) {
                                  next.add(group.pageName);
                                } else {
                                  next.delete(group.pageName);
                                }
                                return next;
                              });
                            }}
                            disabled={isInteractionLocked}
                            className="shrink-0"
                          />
                          <div className="min-w-0 flex-1">
                            <AccordionTrigger
                              className={cn(
                                "w-full items-center py-2.5 hover:no-underline",
                                !isSelected && "opacity-55"
                              )}
                            >
                              <div className="flex min-w-0 flex-1 items-center justify-between gap-2 pr-1 text-left">
                                <span className="truncate text-sm">
                                  {getShortPageName(group.pageName, schematicRoot)}
                                </span>
                                {group.hasConflict ? (
                                  <Badge variant="destructive" className="shrink-0 text-[10px]">
                                    {t("conflictBadge")}
                                  </Badge>
                                ) : group.changedPartCount > 0 ? (
                                  <Badge variant="secondary" className="shrink-0 text-[10px] tabular-nums">
                                    {t("changeCount", { count: group.changedPartCount })}
                                  </Badge>
                                ) : null}
                              </div>
                            </AccordionTrigger>
                          </div>
                          {prefs.mode === "by-page" ? (
                            <Input
                              type="number"
                              min={0}
                              max={99999}
                              aria-label={getShortPageName(group.pageName, schematicRoot)}
                              className={cn(
                                "w-14 shrink-0 px-1.5 text-center font-mono text-xs tabular-nums",
                                isDuplicatePage && "border-destructive text-destructive"
                              )}
                              value={pageNumberMap[group.pageName] ?? group.pageNumber}
                              onChange={(e) => {
                                const raw = e.target.value;
                                if (raw === "") {
                                  customPageNumbersRef.current.add(group.pageName);
                                  setPageNumberMap((prev) => ({ ...prev, [group.pageName]: 0 }));
                                  return;
                                }
                                const val = Number(raw);
                                if (!Number.isFinite(val) || val < 0) return;
                                customPageNumbersRef.current.add(group.pageName);
                                setPageNumberMap((prev) => ({
                                  ...prev,
                                  [group.pageName]: Math.min(99999, Math.floor(val)),
                                }));
                              }}
                              disabled={isInteractionLocked}
                            />
                          ) : null}
                        </div>
                        <AccordionContent>
                          {group.visibleRows.length === 0 ? (
                            <p className="py-2 text-xs text-muted-foreground">
                              {prefs.onlyChanged ? t("noChangesInGroup") : t("noAnnotatableComponents")}
                            </p>
                          ) : (
                            <ScrollArea viewportClassName="max-h-72 [&>div]:!block">
                              <Table>
                                <TableHeader>
                                  <TableRow>
                                    <TableHead className="whitespace-nowrap">{t("colOld")}</TableHead>
                                    <TableHead className="whitespace-nowrap">{t("colNew")}</TableHead>
                                    {group.hasValue ? <TableHead>{t("colValue")}</TableHead> : null}
                                  </TableRow>
                                </TableHeader>
                                <TableBody>
                                  {group.visibleRows.map((row, idx) => (
                                    <TableRow
                                      key={`${row.groupKey}-${row.refdes}-${idx}`}
                                      className={!row.changed && !row.conflict ? "text-muted-foreground" : ""}
                                    >
                                      <TableCell className="font-mono whitespace-nowrap tabular-nums">
                                        {row.refdes}
                                      </TableCell>
                                      <TableCell className="font-mono whitespace-nowrap tabular-nums">
                                        <span
                                          className={cn(
                                            row.conflict
                                              ? "font-semibold text-destructive"
                                              : row.changed
                                                ? "font-semibold text-foreground"
                                                : undefined
                                          )}
                                        >
                                          {row.displayNewRefdes}
                                        </span>
                                      </TableCell>
                                      {group.hasValue ? (
                                        <TableCell className="max-w-[160px] truncate">
                                          {row.value || "-"}
                                        </TableCell>
                                      ) : null}
                                    </TableRow>
                                  ))}
                                </TableBody>
                              </Table>
                            </ScrollArea>
                          )}
                        </AccordionContent>
                      </AccordionItem>
                    );
                  })}
                </Accordion>
              ) : groupedByPrefix.length === 0 ? (
                <p className="py-3 text-center text-xs text-muted-foreground">
                  {selectedPrefixes.size === 0 ? t("noPrefixesSelected") : t("noChangesInGroup")}
                </p>
              ) : (
                <Accordion type="multiple" className="w-full">
                  {groupedByPrefix.map((group) => (
                    <AccordionItem key={group.prefix} value={group.prefix}>
                      <AccordionTrigger className="items-center py-2.5 hover:no-underline">
                        <div className="flex min-w-0 flex-1 items-center justify-between gap-2 pr-1">
                          <div className="flex items-center gap-2">
                            <Badge variant="outline" className="font-mono text-xs">
                              {group.prefix}
                            </Badge>
                            <span className="text-xs text-muted-foreground tabular-nums">
                              {t("partCount", { count: group.partCount })}
                            </span>
                          </div>
                          {group.hasConflict ? (
                            <Badge variant="destructive" className="shrink-0 text-[10px]">
                              {t("conflictBadge")}
                            </Badge>
                          ) : group.changedPartCount > 0 ? (
                            <Badge variant="secondary" className="shrink-0 text-[10px] tabular-nums">
                              {t("changeCount", { count: group.changedPartCount })}
                            </Badge>
                          ) : null}
                        </div>
                      </AccordionTrigger>
                      <AccordionContent>
                        <ScrollArea viewportClassName="max-h-72 [&>div]:!block">
                          <Table>
                            <TableHeader>
                              <TableRow>
                                <TableHead className="whitespace-nowrap">{t("colOld")}</TableHead>
                                <TableHead className="whitespace-nowrap">{t("colNew")}</TableHead>
                                <TableHead>{t("colPage")}</TableHead>
                              </TableRow>
                            </TableHeader>
                            <TableBody>
                              {group.visibleRows.map((row, idx) => (
                                <TableRow
                                  key={`${row.groupKey}-${row.refdes}-${idx}`}
                                  className={!row.changed && !row.conflict ? "text-muted-foreground" : ""}
                                >
                                  <TableCell className="font-mono whitespace-nowrap tabular-nums">
                                    {row.refdes}
                                  </TableCell>
                                  <TableCell className="font-mono whitespace-nowrap tabular-nums">
                                    <span
                                      className={cn(
                                        row.conflict
                                          ? "font-semibold text-destructive"
                                          : row.changed
                                            ? "font-semibold text-foreground"
                                            : undefined
                                      )}
                                    >
                                      {row.displayNewRefdes}
                                    </span>
                                  </TableCell>
                                  <TableCell className="max-w-[140px] truncate text-xs text-muted-foreground">
                                    {getShortPageName(row.schematicPage, schematicRoot)}
                                  </TableCell>
                                </TableRow>
                              ))}
                            </TableBody>
                          </Table>
                        </ScrollArea>
                      </AccordionContent>
                    </AccordionItem>
                  ))}
                </Accordion>
              )}
            </div>
          ) : isLoaded ? (
            <p className="text-sm text-muted-foreground">{t("noAnnotatableComponents")}</p>
          ) : null}
        </CardContent>
      </Card>
    </div>
  );
}
