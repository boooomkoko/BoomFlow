import {
  memo,
  useCallback,
  useDeferredValue,
  useEffect,
  useMemo,
  useRef,
  useState
} from "react";
import { useTranslation } from "react-i18next";

import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle
} from "@/components/ui/dialog";
import { IconPlaceholder } from "@/components/ui/icons/icon-placeholder";
import { Input } from "@/components/ui/input";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue
} from "@/components/ui/select";
import { Switch } from "@/components/ui/switch";
import {
  SHADCN_CONTROL_RADIUS,
  SHADCN_ITEM_RADIUS,
  SHADCN_PANEL_RADIUS
} from "@/features/boomflow/constants";
import type { DesignQaIssueItem, DesignQaRuleResult } from "@/features/boomflow/generated";
import { cn } from "@/lib/utils";

import { localizeQaError, localizeQaIssue } from "./qa-issue-i18n";

interface QaIssueTableProps {
  selectedRuleId: string | null;
  activeResult: DesignQaRuleResult | null;
  allItems: DesignQaIssueItem[];
  focusedItemId: string | null;
  busy: boolean;
  onFocusItem: (item: DesignQaIssueItem) => void;
  onWaiveItem: (item: DesignQaIssueItem, reason: string) => void;
  onUnwaiveItem: (issueId: string) => void;
  onFixDangling: (itemIds: string[]) => void;
}

const ALL_LAYERS = "__ALL__";
const ROW_HEIGHT = 74;
const OVERSCAN = 6;

type SeverityFilter = "all" | "fail" | "warn";

function SeverityBadge({ severity, label }: { severity: string; label: string }) {
  if (severity === "fail") {
    return (
      <Badge variant="destructive" className="h-5 px-1.5 text-[10px]">
        {label}
      </Badge>
    );
  }
  if (severity === "warn") {
    return (
      <Badge
        variant="outline"
        className="h-5 border-amber-500/40 bg-amber-500/10 px-1.5 text-[10px] text-amber-600 dark:text-amber-300"
      >
        {label}
      </Badge>
    );
  }
  return (
    <Badge variant="secondary" className="h-5 px-1.5 text-[10px]">
      {label}
    </Badge>
  );
}

function RuleMetricsBar({ result }: { result: DesignQaRuleResult | null }) {
  const { t } = useTranslation("design-qa");
  if (!result?.metrics || typeof result.metrics !== "object") return null;
  const metrics = result.metrics as Record<string, unknown>;

  if (result.ruleId === "process_via_kind" && Array.isArray(metrics.viaTypes)) {
    const list = metrics.viaTypes as Array<{ name: string; count: number; drill?: number }>;
    if (list.length === 0) return null;
    const drillTypes = typeof metrics.drillTypeCount === "number" ? metrics.drillTypeCount : null;
    return (
      <div
        className={cn(
          "flex flex-wrap items-center gap-1.5 border border-border/60 bg-muted/30 px-2.5 py-1.5 text-[11px]",
          SHADCN_ITEM_RADIUS
        )}
      >
        <span className="font-medium text-muted-foreground">
          {t("metrics.viaDrills")}
          {drillTypes !== null ? t("metrics.viaDrillTypes", { count: drillTypes }) : ""}:
        </span>
        {list.slice(0, 16).map((v) => (
          <Badge key={v.name} variant="outline" className="h-5 gap-1 font-mono text-[10px]">
            <span>{v.name}</span>
            {typeof v.drill === "number" && (
              <span className="text-muted-foreground">Ø{v.drill.toFixed(2)}</span>
            )}
            <span className="text-primary">×{v.count}</span>
          </Badge>
        ))}
      </div>
    );
  }

  if (result.ruleId === "general_check_drc" && Array.isArray(metrics.breakdown)) {
    const list = metrics.breakdown as Array<{ name: string; count: number }>;
    if (list.length === 0) return null;
    return (
      <div
        className={cn(
          "flex flex-wrap items-center gap-1.5 border border-border/60 bg-muted/30 px-2.5 py-1.5 text-[11px]",
          SHADCN_ITEM_RADIUS
        )}
      >
        <span className="font-medium text-muted-foreground">{t("metrics.drcBreakdown")}:</span>
        {list.slice(0, 10).map((b) => (
          <Badge
            key={b.name}
            variant="outline"
            className="h-5 gap-1 border-destructive/30 bg-destructive/5 font-mono text-[10px]"
          >
            <span>{b.name}</span>
            <span className="font-semibold text-destructive">{b.count}</span>
          </Badge>
        ))}
      </div>
    );
  }

  if (result.ruleId === "process_copper_rate" && typeof metrics.topRate === "number") {
    const topRate = metrics.topRate as number;
    const bottomRate = (metrics.bottomRate as number) ?? 0;
    const outerDiff = (metrics.outerDiff as number) ?? 0;
    const layerCount = (metrics.layerCount as number) ?? 2;
    const innerUpper = (metrics.innerUpperSum as number) ?? 0;
    const innerLower = (metrics.innerLowerSum as number) ?? 0;
    const innerDiff = (metrics.innerDiff as number) ?? 0;
    return (
      <div
        className={cn(
          "flex flex-wrap items-center gap-1.5 border border-border/60 bg-muted/30 px-2.5 py-1.5 font-mono text-[10px]",
          SHADCN_ITEM_RADIUS
        )}
      >
        <Badge variant="outline" className="h-5">
          {t("metrics.topRate")}: {(topRate * 100).toFixed(1)}%
        </Badge>
        <Badge variant="outline" className="h-5">
          {t("metrics.bottomRate")}: {(bottomRate * 100).toFixed(1)}%
        </Badge>
        <Badge
          variant="outline"
          className={cn("h-5", outerDiff > 0.2 && "border-destructive/40 text-destructive")}
        >
          {t("metrics.outerDiff")}: {outerDiff.toFixed(4)}
        </Badge>
        {layerCount > 2 && (
          <>
            <Badge variant="outline" className="h-5">
              {t("metrics.innerUpper")}: {innerUpper.toFixed(4)}
            </Badge>
            <Badge variant="outline" className="h-5">
              {t("metrics.innerLower")}: {innerLower.toFixed(4)}
            </Badge>
            <Badge
              variant="outline"
              className={cn("h-5", innerDiff > 0.4 && "border-destructive/40 text-destructive")}
            >
              {t("metrics.innerDiff")}: {innerDiff.toFixed(4)}
            </Badge>
          </>
        )}
      </div>
    );
  }

  return null;
}

interface QaIssueRowProps {
  item: DesignQaIssueItem;
  displayTitle: string;
  displayDetail: string;
  displayNet: string | null;
  severityLabel: string;
  ruleLabel: string | null;
  isFocused: boolean;
  isChecked: boolean;
  waivedBadgeText: string;
  focusTitle: string;
  waiveTitle: string;
  unwaiveLabel: string;
  onFocus: (item: DesignQaIssueItem) => void;
  onToggleFix: (id: string, checked: boolean) => void;
  onOpenWaive: (item: DesignQaIssueItem) => void;
  onUnwaive: (issueId: string) => void;
}

const QaIssueRow = memo(function QaIssueRow({
  item,
  displayTitle,
  displayDetail,
  displayNet,
  severityLabel,
  ruleLabel,
  isFocused,
  isChecked,
  waivedBadgeText,
  focusTitle,
  waiveTitle,
  unwaiveLabel,
  onFocus,
  onToggleFix,
  onOpenWaive,
  onUnwaive
}: QaIssueRowProps) {
  return (
    <div
      style={{ height: ROW_HEIGHT }}
      onClick={() => onFocus(item)}
      className={cn(
        "group box-border flex cursor-pointer items-center gap-2.5 border-b border-border/50 px-3 text-xs transition-colors",
        isFocused ? "bg-primary/10" : "hover:bg-muted/40",
        item.waived && "opacity-55"
      )}
    >
      {item.fixable && !item.waived && (
        <div className="shrink-0" onClick={(e) => e.stopPropagation()}>
          <Checkbox
            checked={isChecked}
            onCheckedChange={(v) => onToggleFix(item.id, v === true)}
          />
        </div>
      )}

      <div className="shrink-0">
        <SeverityBadge severity={item.severity} label={severityLabel} />
      </div>

      <div className="min-w-0 flex-1 space-y-0.5">
        <div className="flex items-center gap-1.5 overflow-hidden">
          <span className="truncate font-medium text-foreground" title={displayTitle}>
            {displayTitle}
          </span>
          {ruleLabel && (
            <Badge variant="outline" className="h-4 shrink-0 px-1 font-mono text-[9px]">
              {ruleLabel}
            </Badge>
          )}
          {item.waived && (
            <Badge variant="secondary" className="h-4 shrink-0 px-1 text-[9px]">
              {waivedBadgeText}
              {item.waiverReason ? `: ${item.waiverReason}` : ""}
            </Badge>
          )}
        </div>
        <p className="truncate text-[11px] text-muted-foreground" title={displayDetail}>
          {displayDetail}
        </p>
        <div className="flex items-center gap-x-3 overflow-hidden font-mono text-[10px] text-muted-foreground">
          {item.layer && <span className="truncate">{item.layer}</span>}
          {item.refdes && <span className="shrink-0 text-foreground/80">{item.refdes}</span>}
          {displayNet && (
            <span className="truncate text-sky-600 dark:text-sky-400">{displayNet}</span>
          )}
          <span className="shrink-0">
            ({item.xMm.toFixed(2)}, {item.yMm.toFixed(2)} mm)
          </span>
        </div>
      </div>

      <div
        className="flex shrink-0 items-center gap-1"
        onClick={(e) => e.stopPropagation()}
      >
        <Button
          size="icon-xs"
          variant={isFocused ? "secondary" : "ghost"}
          title={focusTitle}
          onClick={() => onFocus(item)}
        >
          <IconPlaceholder
            lucide="Crosshair"
            hugeicons="Target01Icon"
            remixicon="RiCrosshair2Line"
            className="size-3.5"
          />
        </Button>

        {item.waived ? (
          <Button
            size="xs"
            variant="ghost"
            onClick={() => onUnwaive(item.id)}
            className="h-6 px-1.5 text-[10px]"
          >
            {unwaiveLabel}
          </Button>
        ) : (
          <Button
            size="icon-xs"
            variant="ghost"
            title={waiveTitle}
            onClick={() => onOpenWaive(item)}
            className="opacity-60 group-hover:opacity-100"
          >
            <IconPlaceholder
              lucide="EyeOff"
              hugeicons="ViewOffIcon"
              remixicon="RiEyeOffLine"
              className="size-3.5"
            />
          </Button>
        )}
      </div>
    </div>
  );
});

export const QaIssueTable = memo(function QaIssueTable({
  selectedRuleId,
  activeResult,
  allItems,
  focusedItemId,
  busy,
  onFocusItem,
  onWaiveItem,
  onUnwaiveItem,
  onFixDangling
}: QaIssueTableProps) {
  const { t } = useTranslation("design-qa");
  const [query, setQuery] = useState("");
  const deferredQuery = useDeferredValue(query);
  const [layerFilter, setLayerFilter] = useState(ALL_LAYERS);
  const [severityFilter, setSeverityFilter] = useState<SeverityFilter>("all");
  const [hideWaived, setHideWaived] = useState(false);
  const [onlyFixable, setOnlyFixable] = useState(false);
  const [selectedFixIds, setSelectedFixIds] = useState<Set<string>>(new Set());

  // Single shared Waive Dialog (replaces thousands of per-row Popovers!)
  const [waiveTarget, setWaiveTarget] = useState<DesignQaIssueItem | null>(null);
  const [waiveReasonDraft, setWaiveReasonDraft] = useState("");

  // Virtualizer viewport state
  const viewportRef = useRef<HTMLDivElement | null>(null);
  const rafRef = useRef<number | null>(null);
  const [scrollTop, setScrollTop] = useState(0);
  const [viewportHeight, setViewportHeight] = useState(420);

  useEffect(() => {
    const el = viewportRef.current;
    if (!el) return;
    const ro = new ResizeObserver((entries) => {
      const h = entries[0]?.contentRect?.height;
      if (h && h > 0) setViewportHeight(h);
    });
    ro.observe(el);
    return () => {
      ro.disconnect();
      if (rafRef.current !== null) cancelAnimationFrame(rafRef.current);
    };
  }, []);

  const handleScroll = useCallback(() => {
    if (rafRef.current !== null) return;
    rafRef.current = requestAnimationFrame(() => {
      rafRef.current = null;
      const el = viewportRef.current;
      if (el) setScrollTop(el.scrollTop);
    });
  }, []);

  const sourceItems = useMemo(() => {
    if (selectedRuleId && activeResult) {
      return activeResult.items;
    }
    return allItems;
  }, [selectedRuleId, activeResult, allItems]);

  const layers = useMemo(() => {
    const set = new Set<string>();
    for (const item of sourceItems) {
      if (item.layer) set.add(item.layer);
    }
    return Array.from(set).sort();
  }, [sourceItems]);

  const localizedRows = useMemo(
    () =>
      sourceItems.map((item) => {
        const loc = localizeQaIssue(item, t);
        return { item, title: loc.title, detail: loc.detail, net: loc.net };
      }),
    [sourceItems, t]
  );

  const filteredItems = useMemo(() => {
    const q = deferredQuery.trim().toLowerCase();
    return localizedRows.filter(({ item, title, detail, net }) => {
      if (hideWaived && item.waived) return false;
      if (onlyFixable && !item.fixable) return false;
      if (severityFilter !== "all" && item.severity !== severityFilter) return false;
      if (layerFilter !== ALL_LAYERS && (item.layer ?? "") !== layerFilter) return false;
      if (!q) return true;
      return (
        title.toLowerCase().includes(q) ||
        detail.toLowerCase().includes(q) ||
        (net ?? "").toLowerCase().includes(q) ||
        item.title.toLowerCase().includes(q) ||
        item.detail.toLowerCase().includes(q) ||
        (item.refdes ?? "").toLowerCase().includes(q) ||
        (item.net ?? "").toLowerCase().includes(q) ||
        (item.layer ?? "").toLowerCase().includes(q) ||
        item.ruleId.toLowerCase().includes(q)
      );
    });
  }, [localizedRows, deferredQuery, layerFilter, severityFilter, hideWaived, onlyFixable]);

  const fixableVisible = useMemo(
    () => filteredItems.filter((row) => row.item.fixable && !row.item.waived),
    [filteredItems]
  );

  const effectiveSelectedFixIds = useMemo(() => {
    const valid = new Set(fixableVisible.map((row) => row.item.id));
    const next = new Set<string>();
    for (const id of selectedFixIds) {
      if (valid.has(id)) next.add(id);
    }
    return next;
  }, [fixableVisible, selectedFixIds]);

  // Reset scrollTop when switching rule filter (DOM scroll fires handleScroll)
  const prevRuleRef = useRef(selectedRuleId);
  useEffect(() => {
    if (prevRuleRef.current !== selectedRuleId) {
      prevRuleRef.current = selectedRuleId;
      if (viewportRef.current) {
        viewportRef.current.scrollTop = 0;
      }
    }
  }, [selectedRuleId]);

  const scrollToIndex = useCallback(
    (idx: number) => {
      const el = viewportRef.current;
      if (!el) return;
      const top = idx * ROW_HEIGHT;
      const bottom = top + ROW_HEIGHT;
      if (top < el.scrollTop) {
        el.scrollTop = top;
      } else if (bottom > el.scrollTop + viewportHeight) {
        el.scrollTop = Math.max(0, bottom - viewportHeight);
      }
    },
    [viewportHeight]
  );

  // Keyboard ↑ / ↓ rapid fly-through across filtered issues
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key !== "ArrowDown" && e.key !== "ArrowUp") return;
      if (waiveTarget) return;
      const tag = (e.target as HTMLElement | null)?.tagName;
      if (tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT") return;
      if (filteredItems.length === 0) return;

      e.preventDefault();
      const idx = focusedItemId
        ? filteredItems.findIndex((row) => row.item.id === focusedItemId)
        : -1;
      const nextIdx =
        e.key === "ArrowDown"
          ? idx < filteredItems.length - 1
            ? idx + 1
            : 0
          : idx > 0
            ? idx - 1
            : filteredItems.length - 1;
      const nextRow = filteredItems[nextIdx];
      if (nextRow) {
        scrollToIndex(nextIdx);
        onFocusItem(nextRow.item);
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [filteredItems, focusedItemId, waiveTarget, onFocusItem, scrollToIndex]);

  const toggleAllFixable = useCallback(
    (checked: boolean) => {
      if (checked) {
        setSelectedFixIds(new Set(fixableVisible.map((row) => row.item.id)));
      } else {
        setSelectedFixIds(new Set());
      }
    },
    [fixableVisible]
  );

  const toggleFixOne = useCallback((id: string, checked: boolean) => {
    setSelectedFixIds((prev) => {
      const next = new Set(prev);
      if (checked) next.add(id);
      else next.delete(id);
      return next;
    });
  }, []);

  const handleOpenWaive = useCallback((item: DesignQaIssueItem) => {
    setWaiveTarget(item);
    setWaiveReasonDraft("");
  }, []);

  const handleConfirmWaive = () => {
    if (!waiveTarget) return;
    onWaiveItem(waiveTarget, waiveReasonDraft.trim() || t("table.waiveDefaultReason"));
    setWaiveTarget(null);
  };

  // Compute virtual window slice (at most ~20–25 DOM rows ever mounted!)
  const totalHeight = filteredItems.length * ROW_HEIGHT;
  const clampedScrollTop = Math.min(scrollTop, Math.max(0, totalHeight - viewportHeight));
  const startIdx = Math.max(0, Math.floor(clampedScrollTop / ROW_HEIGHT) - OVERSCAN);
  const visibleCount = Math.ceil(viewportHeight / ROW_HEIGHT) + OVERSCAN * 2;
  const endIdx = Math.min(filteredItems.length, startIdx + visibleCount);
  const visibleSlice = filteredItems.slice(startIdx, endIdx);

  const waivedBadgeText = t("categories.waived");
  const focusTitle = t("table.focus");
  const waiveTitle = t("table.waive");
  const unwaiveLabel = t("table.unwaive");

  return (
    <div
      className={cn(
        "flex h-full min-h-0 flex-col border border-border/75 bg-card",
        SHADCN_PANEL_RADIUS
      )}
    >
      {/* Top filter bar */}
      <div className="flex flex-wrap items-center gap-2 border-b border-border/60 p-2.5">
        <div className="relative min-w-[160px] flex-1">
          <IconPlaceholder
            lucide="Search"
            hugeicons="Search01Icon"
            remixicon="RiSearchLine"
            className="pointer-events-none absolute top-1/2 left-2.5 size-3.5 -translate-y-1/2 text-muted-foreground"
          />
          <Input
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder={t("table.searchPlaceholder")}
            className={cn("h-7 pl-8 text-xs", SHADCN_CONTROL_RADIUS)}
          />
        </div>

        {/* Severity quick filter pills */}
        <div className="flex items-center rounded-md border border-border/70 bg-muted/30 p-0.5 text-[10px]">
          {(["all", "fail", "warn"] as const).map((sev) => (
            <button
              key={sev}
              type="button"
              onClick={() => setSeverityFilter(sev)}
              className={cn(
                "rounded px-2 py-0.5 font-medium transition-colors",
                severityFilter === sev
                  ? "bg-primary text-primary-foreground"
                  : "text-muted-foreground hover:text-foreground"
              )}
            >
              {t(`severity.${sev}`)}
            </button>
          ))}
        </div>

        <Select value={layerFilter} onValueChange={setLayerFilter}>
          <SelectTrigger className={cn("h-7 w-[155px] text-xs", SHADCN_CONTROL_RADIUS)}>
            <SelectValue />
          </SelectTrigger>
          <SelectContent>
            <SelectItem value={ALL_LAYERS} className="text-xs">
              {t("table.allLayers")}
            </SelectItem>
            {layers.map((l) => (
              <SelectItem key={l} value={l} className="font-mono text-xs">
                {l}
              </SelectItem>
            ))}
          </SelectContent>
        </Select>

        <label className="flex cursor-pointer items-center gap-1.5 text-[11px] text-muted-foreground">
          <Switch checked={hideWaived} onCheckedChange={setHideWaived} />
          <span>{t("table.hideWaived")}</span>
        </label>

        {fixableVisible.length > 0 && (
          <label className="flex cursor-pointer items-center gap-1.5 text-[11px] text-muted-foreground">
            <Switch checked={onlyFixable} onCheckedChange={setOnlyFixable} />
            <span>{t("table.onlyFixable")}</span>
          </label>
        )}
      </div>

      {/* Selected rule description / error / metrics */}
      {selectedRuleId && (
        <div className="space-y-1.5 border-b border-border/60 bg-muted/20 px-3 py-2">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="min-w-0">
              <div className="flex items-center gap-2">
                <span className="text-xs font-semibold text-foreground">
                  {t(`rules.${selectedRuleId}.name`)}
                </span>
                {activeResult && (
                  <Badge variant="outline" className="h-4 px-1.5 text-[10px]">
                    {t(`categories.${activeResult.category}`, {
                      defaultValue: activeResult.category
                    })}
                  </Badge>
                )}
              </div>
              <p className="text-[11px] text-muted-foreground">
                {t(`rules.${selectedRuleId}.desc`)}
              </p>
            </div>
            {activeResult && (
              <span className="font-mono text-[11px] text-muted-foreground">
                {t("summary.duration", { ms: activeResult.durationMs })}
              </span>
            )}
          </div>

          {activeResult?.errorMessage && (
            <div className="rounded border border-purple-500/35 bg-purple-500/10 px-2.5 py-1.5 font-mono text-[11px] text-purple-600 dark:text-purple-300">
              {localizeQaError(activeResult.errorMessage, t)}
            </div>
          )}

          {activeResult?.truncated && (
            <div className="rounded border border-amber-500/35 bg-amber-500/10 px-2.5 py-1 text-[11px] text-amber-700 dark:text-amber-300">
              {t("table.truncatedNotice", {
                total: activeResult.issueCount,
                shown: activeResult.returnedCount
              })}
            </div>
          )}

          <RuleMetricsBar result={activeResult} />
        </div>
      )}

      {/* Batch fix bar for dangling items */}
      {fixableVisible.length > 0 && (
        <div className="flex items-center justify-between gap-2 border-b border-border/60 bg-amber-500/5 px-3 py-1.5">
          <label className="flex cursor-pointer items-center gap-2 text-xs">
            <Checkbox
              checked={
                effectiveSelectedFixIds.size === fixableVisible.length
                  ? true
                  : effectiveSelectedFixIds.size > 0
                    ? "indeterminate"
                    : false
              }
              onCheckedChange={(v) => toggleAllFixable(v === true)}
            />
            <span>
              {t("table.selectAllFixable")} ({fixableVisible.length})
            </span>
          </label>
          <Button
            size="xs"
            variant="destructive"
            disabled={busy || effectiveSelectedFixIds.size === 0}
            onClick={() => onFixDangling(Array.from(effectiveSelectedFixIds))}
          >
            <IconPlaceholder
              lucide="Trash2"
              hugeicons="Delete02Icon"
              remixicon="RiDeleteBinLine"
              className="size-3"
            />
            {t("table.fixSelectedDangling", { count: effectiveSelectedFixIds.size })}
          </Button>
        </div>
      )}

      {/* Virtualized issue list container */}
      <div
        ref={viewportRef}
        onScroll={handleScroll}
        className="min-h-0 flex-1 overflow-y-auto overscroll-contain"
      >
        {filteredItems.length === 0 ? (
          <div className="flex flex-col items-center justify-center gap-1.5 px-6 py-16 text-center">
            <IconPlaceholder
              lucide={activeResult?.status === "pass" ? "CheckCircle2" : "FileSearch"}
              hugeicons={
                activeResult?.status === "pass" ? "CheckmarkCircle02Icon" : "FileSearchIcon"
              }
              remixicon={
                activeResult?.status === "pass" ? "RiCheckboxCircleLine" : "RiFileSearchLine"
              }
              className={cn(
                "size-8",
                activeResult?.status === "pass" ? "text-emerald-500" : "text-muted-foreground/45"
              )}
            />
            <p className="text-xs font-medium text-foreground">
              {activeResult?.status === "pass" ? t("table.passTitle") : t("table.emptyTitle")}
            </p>
            <p className="max-w-sm text-[11px] text-muted-foreground">
              {activeResult?.status === "pass" ? t("table.passHint") : t("table.emptyHint")}
            </p>
          </div>
        ) : (
          <div style={{ height: totalHeight, position: "relative" }}>
            <div
              style={{
                position: "absolute",
                top: 0,
                left: 0,
                right: 0,
                transform: `translateY(${startIdx * ROW_HEIGHT}px)`
              }}
            >
              {visibleSlice.map(({ item, title, detail, net }) => (
                <QaIssueRow
                  key={item.id}
                  item={item}
                  displayTitle={title}
                  displayDetail={detail}
                  displayNet={net}
                  severityLabel={
                    item.severity === "fail"
                      ? t("severity.fail")
                      : item.severity === "warn"
                        ? t("severity.warn")
                        : t("severity.info")
                  }
                  ruleLabel={selectedRuleId ? null : t(`rules.${item.ruleId}.name`)}
                  isFocused={focusedItemId === item.id}
                  isChecked={effectiveSelectedFixIds.has(item.id)}
                  waivedBadgeText={waivedBadgeText}
                  focusTitle={focusTitle}
                  waiveTitle={waiveTitle}
                  unwaiveLabel={unwaiveLabel}
                  onFocus={onFocusItem}
                  onToggleFix={toggleFixOne}
                  onOpenWaive={handleOpenWaive}
                  onUnwaive={onUnwaiveItem}
                />
              ))}
            </div>
          </div>
        )}
      </div>

      {/* Bottom hint */}
      {filteredItems.length > 0 && (
        <div className="flex items-center justify-between border-t border-border/60 bg-muted/20 px-3 py-1 text-[10px] text-muted-foreground">
          <span>{t("table.keyboardHint")}</span>
          <span className="font-mono tabular-nums">{filteredItems.length}</span>
        </div>
      )}

      {/* Single shared Waive Dialog */}
      <Dialog open={waiveTarget !== null} onOpenChange={(open) => !open && setWaiveTarget(null)}>
        <DialogContent className="max-w-md gap-3 p-4">
          <DialogHeader className="space-y-1">
            <DialogTitle className="text-sm font-semibold">{t("table.waive")}</DialogTitle>
            <DialogDescription className="truncate text-xs">
              {waiveTarget ? localizeQaIssue(waiveTarget, t).title : ""}
            </DialogDescription>
          </DialogHeader>
          <div className="space-y-1.5">
            <div className="text-xs text-muted-foreground">{t("table.waivePrompt")}</div>
            <Input
              autoFocus
              value={waiveReasonDraft}
              onChange={(e) => setWaiveReasonDraft(e.target.value)}
              placeholder={t("table.waiveDefaultReason")}
              className="h-8 text-xs"
              onKeyDown={(e) => {
                if (e.key === "Enter") handleConfirmWaive();
              }}
            />
          </div>
          <DialogFooter>
            <Button size="xs" variant="outline" onClick={() => setWaiveTarget(null)}>
              {t("cancel")}
            </Button>
            <Button size="xs" onClick={handleConfirmWaive}>
              {t("table.waiveConfirm")}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
  );
});
