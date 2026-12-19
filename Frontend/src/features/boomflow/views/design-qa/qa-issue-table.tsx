import {
  memo,
  useCallback,
  useDeferredValue,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState
} from "react";
import { useTranslation } from "react-i18next";

import { Alert, AlertDescription } from "@/components/ui/alert";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardFooter, CardHeader } from "@/components/ui/card";
import { Checkbox } from "@/components/ui/checkbox";
import {
  Collapsible,
  CollapsibleContent,
  CollapsibleTrigger
} from "@/components/ui/collapsible";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle
} from "@/components/ui/dialog";
import {
  Empty,
  EmptyDescription,
  EmptyHeader,
  EmptyMedia,
  EmptyTitle
} from "@/components/ui/empty";
import { Field, FieldGroup, FieldLabel } from "@/components/ui/field";
import { IconPlaceholder } from "@/components/ui/icons/icon-placeholder";
import { Input } from "@/components/ui/input";
import {
  InputGroup,
  InputGroupAddon,
  InputGroupButton,
  InputGroupInput
} from "@/components/ui/input-group";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue
} from "@/components/ui/select";
import { Switch } from "@/components/ui/switch";
import { ToggleGroup, ToggleGroupItem } from "@/components/ui/toggle-group";
import type { DesignQaIssueItem, DesignQaRuleResult } from "@/features/boomflow/generated";
import { cn } from "@/lib/utils";

import { localizeQaError, localizeQaIssue } from "./qa-issue-i18n";

interface QaIssueTableProps {
  selectedRuleId: string | null;
  activeResult: DesignQaRuleResult | null;
  allItems: DesignQaIssueItem[];
  focusedItemId: string | null;
  busy: boolean;
  active?: boolean;
  ruleSummaryCollapsed?: boolean;
  onRuleSummaryCollapsedChange?: (collapsed: boolean) => void;
  onBackToRules?: () => void;
  onFocusItem: (item: DesignQaIssueItem) => void;
  onWaiveItem: (item: DesignQaIssueItem, reason: string) => void;
  onUnwaiveItem: (issueId: string) => void;
  onFixDangling: (itemIds: string[]) => void;
}

const ALL_LAYERS = "__ALL__";
const ROW_HEIGHT = 76;
const OVERSCAN = 6;

type SeverityFilter = "all" | "fail" | "warn";

function SeverityBadge({ severity, label }: { severity: string; label: string }) {
  if (severity === "fail") {
    return <Badge variant="destructive">{label}</Badge>;
  }
  if (severity === "warn") {
    return (
      <Badge
        variant="outline"
        className="border-amber-500/40 bg-amber-500/10 text-amber-600 dark:text-amber-300"
      >
        {label}
      </Badge>
    );
  }
  return <Badge variant="secondary">{label}</Badge>;
}

function RuleMetricsBar({ result }: { result: DesignQaRuleResult | null }) {
  const { t } = useTranslation("design-qa");
  if (!result?.metrics || typeof result.metrics !== "object") return null;
  const metrics = result.metrics as Record<string, unknown>;

  if (result.ruleId === "process_via_kind" && Array.isArray(metrics.viaTypes)) {
    const list = metrics.viaTypes as Array<{
      name: string;
      count: number;
      drill?: number;
      through?: boolean;
    }>;
    if (list.length === 0) return null;
    const drillTypes = typeof metrics.drillTypeCount === "number" ? metrics.drillTypeCount : null;
    const thrTypes =
      typeof metrics.throughDrillTypeCount === "number" ? metrics.throughDrillTypeCount : null;
    const bbTypes =
      typeof metrics.bbDrillTypeCount === "number" ? metrics.bbDrillTypeCount : null;
    const maxViaTypes = typeof metrics.maxViaTypes === "number" ? metrics.maxViaTypes : null;
    return (
      <div className="flex flex-wrap items-center gap-1.5 pt-0.5 text-[11px]">
        <span className="font-medium text-muted-foreground">
          {t("metrics.viaDrills")}
          {drillTypes !== null ? t("metrics.viaDrillTypes", { count: drillTypes }) : ""}:
        </span>
        {thrTypes !== null && (
          <Badge
            variant="secondary"
            className={cn(
              "h-5 font-mono text-[10px]",
              maxViaTypes !== null && thrTypes > maxViaTypes && "text-destructive"
            )}
          >
            {t("metrics.viaThroughTypes", { count: thrTypes })}
            {maxViaTypes !== null ? ` / ${t("metrics.viaLimit", { limit: maxViaTypes })}` : ""}
          </Badge>
        )}
        {bbTypes !== null && bbTypes > 0 && (
          <Badge variant="outline" className="h-5 font-mono text-[10px]">
            {t("metrics.viaBbTypes", { count: bbTypes })}
          </Badge>
        )}
        {list.slice(0, 12).map((v) => (
          <Badge key={v.name} variant="outline" className="h-5 gap-1 font-mono text-[10px]">
            <span>{v.name}</span>
            {v.through === false && (
              <span className="text-[9px] text-amber-600 dark:text-amber-300">BB</span>
            )}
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
      <div className="flex flex-wrap items-center gap-1.5 pt-0.5 text-[11px]">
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
    const outerLimit = (metrics.outerLimit as number) ?? 0.2;
    const layerCount = (metrics.layerCount as number) ?? 2;
    const innerUpper = (metrics.innerUpperSum as number) ?? 0;
    const innerLower = (metrics.innerLowerSum as number) ?? 0;
    const innerDiff = (metrics.innerDiff as number) ?? 0;
    const innerLimit = (metrics.innerLimit as number) ?? 0.4;
    const areaSource = typeof metrics.areaSource === "string" ? metrics.areaSource : null;
    return (
      <div className="flex flex-wrap items-center gap-1.5 pt-0.5 font-mono text-[10px]">
        <Badge variant="outline" className="h-5">
          {t("metrics.topRate")}: {(topRate * 100).toFixed(1)}%
        </Badge>
        <Badge variant="outline" className="h-5">
          {t("metrics.bottomRate")}: {(bottomRate * 100).toFixed(1)}%
        </Badge>
        <Badge
          variant="outline"
          className={cn("h-5", outerDiff > outerLimit && "border-destructive/40 text-destructive")}
        >
          {t("metrics.outerDiff")}: {outerDiff.toFixed(4)} / {outerLimit.toFixed(2)}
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
              className={cn(
                "h-5",
                innerDiff > innerLimit && "border-destructive/40 text-destructive"
              )}
            >
              {t("metrics.innerDiff")}: {innerDiff.toFixed(4)} / {innerLimit.toFixed(2)}
            </Badge>
          </>
        )}
        {areaSource && (
          <Badge variant="secondary" className="h-5 text-[10px] text-muted-foreground">
            {t("metrics.areaSource")}: {areaSource}
          </Badge>
        )}
      </div>
    );
  }

  if (result.ruleId === "process_aspect_ratio" && typeof metrics.boardThicknessMm === "number") {
    const boardMm = metrics.boardThicknessMm as number;
    const maxAr = (metrics.maxAspectRatio as number) ?? 8.0;
    const minDrillMm = (metrics.minDrillMm as number) ?? 0;
    const worstRatio = (metrics.worstRatio as number) ?? 0;
    const src =
      metrics.thicknessSource === "xsection"
        ? t("metrics.aspectSourceAuto")
        : t("metrics.aspectSourceCfg");
    return (
      <div className="flex flex-wrap items-center gap-1.5 pt-0.5 font-mono text-[10px]">
        <Badge variant="outline" className="h-5">
          {t("metrics.aspectBoardThk")}: {boardMm.toFixed(2)} mm ({src})
        </Badge>
        {minDrillMm > 0 && (
          <Badge variant="outline" className="h-5">
            {t("metrics.aspectMinDrill")}: Ø{minDrillMm.toFixed(3)} mm
          </Badge>
        )}
        <Badge
          variant="outline"
          className={cn("h-5", worstRatio > maxAr && "border-destructive/40 text-destructive")}
        >
          {t("metrics.aspectWorstRatio")}: {worstRatio.toFixed(2)}:1 ({t("metrics.aspectLimit")}{" "}
          {maxAr.toFixed(1)}:1)
        </Badge>
      </div>
    );
  }

  if (result.ruleId === "process_copper_trace_cap" && typeof metrics.minWidthMil === "number") {
    const oz = typeof metrics.outerThickness === "string" ? metrics.outerThickness : "1OZ";
    const minCap = metrics.minWidthMil as number;
    const minFound = (metrics.minFoundMil as number) ?? 0;
    return (
      <div className="flex flex-wrap items-center gap-1.5 pt-0.5 font-mono text-[10px]">
        <Badge variant="outline" className="h-5">
          {t("metrics.copperWeight")}: {oz}
        </Badge>
        <Badge variant="outline" className="h-5">
          {t("metrics.copperMinCap")}: ≥ {minCap.toFixed(1)} mil
        </Badge>
        {minFound > 0 && (
          <Badge
            variant="outline"
            className={cn(
              "h-5",
              minFound < minCap - 0.02 && "border-destructive/40 text-destructive"
            )}
          >
            {t("metrics.copperMinFound")}: {minFound.toFixed(2)} mil
          </Badge>
        )}
      </div>
    );
  }

  if (result.ruleId === "process_annular_ring" && typeof metrics.minRingMil === "number") {
    const minRing = metrics.minRingMil as number;
    const worstRing = (metrics.worstRingMil as number) ?? 0;
    const checkedPs = (metrics.checkedPadstacks as number) ?? 0;
    return (
      <div className="flex flex-wrap items-center gap-1.5 pt-0.5 font-mono text-[10px]">
        <Badge variant="outline" className="h-5">
          {t("metrics.ringMinLimit")}: ≥ {minRing.toFixed(1)} mil
        </Badge>
        {checkedPs > 0 && (
          <Badge
            variant="outline"
            className={cn(
              "h-5",
              worstRing < minRing - 0.05 && "border-destructive/40 text-destructive"
            )}
          >
            {t("metrics.ringWorst")}: {worstRing.toFixed(2)} mil
          </Badge>
        )}
        <Badge variant="secondary" className="h-5 text-muted-foreground">
          {t("metrics.checkedPadstacks", { count: checkedPs })}
        </Badge>
      </div>
    );
  }

  if (result.ruleId === "design_antipad_clearance" && typeof metrics.minClearMil === "number") {
    const negCnt = (metrics.negativePlanes as number) ?? 0;
    const minClr = metrics.minClearMil as number;
    const worstClr = (metrics.worstClearMil as number) ?? 0;
    return (
      <div className="flex flex-wrap items-center gap-1.5 pt-0.5 font-mono text-[10px]">
        <Badge variant="outline" className="h-5">
          {t("metrics.negativePlanes", { count: negCnt })}
        </Badge>
        <Badge variant="outline" className="h-5">
          {t("metrics.antipadLimit")}: ≥ {minClr.toFixed(1)} mil
        </Badge>
        {negCnt > 0 && worstClr > 0 && (
          <Badge
            variant="outline"
            className={cn(
              "h-5",
              worstClr < minClr - 0.05 && "border-destructive/40 text-destructive"
            )}
          >
            {t("metrics.antipadWorst")}: {worstClr.toFixed(2)} mil
          </Badge>
        )}
      </div>
    );
  }

  if (result.ruleId === "si_cross_plane" && Array.isArray(metrics.planeLayers)) {
    const planes = metrics.planeLayers as string[];
    const minMil = (metrics.crossPlaneMinMil as number) ?? 15.0;
    const segs = (metrics.checkedSegs as number) ?? 0;
    return (
      <div className="flex flex-wrap items-center gap-1.5 pt-0.5 font-mono text-[10px]">
        <Badge variant="outline" className="h-5">
          {t("metrics.refPlanes")}: {planes.length > 0 ? planes.join(" / ") : "-"}
        </Badge>
        <Badge variant="outline" className="h-5">
          {t("metrics.crossPlaneMin")}: ≥ {minMil.toFixed(1)} mil
        </Badge>
        <Badge variant="secondary" className="h-5 text-muted-foreground">
          {t("metrics.checkedSegs", { count: segs })}
        </Badge>
      </div>
    );
  }

  if (result.ruleId === "si_testpoint_stub" && typeof metrics.maxStubMil === "number") {
    const maxStub = metrics.maxStubMil as number;
    const tps = (metrics.checkedTestpoints as number) ?? 0;
    return (
      <div className="flex flex-wrap items-center gap-1.5 pt-0.5 font-mono text-[10px]">
        <Badge variant="outline" className="h-5">
          {t("metrics.stubLimit")}: ≤ {maxStub.toFixed(0)} mil
        </Badge>
        <Badge variant="secondary" className="h-5 text-muted-foreground">
          {t("metrics.checkedTestpoints", { count: tps })}
        </Badge>
      </div>
    );
  }

  if (result.ruleId === "dfa_bga_rework_clear" && typeof metrics.bgaCount === "number") {
    const bgaCnt = metrics.bgaCount as number;
    const bgaClr = (metrics.bgaClearMm as number) ?? 2.5;
    return (
      <div className="flex flex-wrap items-center gap-1.5 pt-0.5 font-mono text-[10px]">
        <Badge variant="outline" className="h-5">
          {t("metrics.detectedBgas", { count: bgaCnt })}
        </Badge>
        <Badge variant="outline" className="h-5">
          {t("metrics.bgaClearLimit")}: ≥ {bgaClr.toFixed(1)} mm
        </Badge>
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
        "group box-border flex cursor-pointer items-center gap-2 border-b border-border/50 px-3 text-xs transition-colors",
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
            <Badge variant="outline" className="h-4 shrink-0 px-1.5 font-mono text-[9px]">
              {ruleLabel}
            </Badge>
          )}
          {item.waived && (
            <Badge variant="secondary" className="h-4 shrink-0 px-1.5 text-[9px]">
              {waivedBadgeText}
              {item.waiverReason ? `: ${item.waiverReason}` : ""}
            </Badge>
          )}
        </div>
        <p className="truncate text-[11px] text-muted-foreground" title={displayDetail}>
          {displayDetail}
        </p>
        <div className="flex items-center gap-x-2.5 overflow-hidden font-mono text-[10px] text-muted-foreground">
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

      <div className="flex shrink-0 items-center gap-1" onClick={(e) => e.stopPropagation()}>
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
            className="px-1.5 text-[10px]"
          >
            {unwaiveLabel}
          </Button>
        ) : (
          <Button
            size="icon-xs"
            variant="ghost"
            title={waiveTitle}
            onClick={() => onOpenWaive(item)}
            className="opacity-65 group-hover:opacity-100"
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
  active = true,
  ruleSummaryCollapsed = false,
  onRuleSummaryCollapsedChange,
  onBackToRules,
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

  // Single shared Waive Dialog
  const [waiveTarget, setWaiveTarget] = useState<DesignQaIssueItem | null>(null);
  const [waiveReasonDraft, setWaiveReasonDraft] = useState("");

  // Virtualizer viewport state
  const viewportRef = useRef<HTMLDivElement | null>(null);
  const rafRef = useRef<number | null>(null);
  const savedScrollTopRef = useRef(0);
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
    const el = viewportRef.current;
    if (!active || !el || el.clientHeight <= 0) return;
    savedScrollTopRef.current = el.scrollTop;
    if (rafRef.current !== null) return;
    rafRef.current = requestAnimationFrame(() => {
      rafRef.current = null;
      const cur = viewportRef.current;
      if (cur && cur.clientHeight > 0) {
        savedScrollTopRef.current = cur.scrollTop;
        setScrollTop(cur.scrollTop);
      }
    });
  }, [active]);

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

  const waivedCount = useMemo(
    () => sourceItems.reduce((acc, item) => acc + (item.waived ? 1 : 0), 0),
    [sourceItems]
  );

  const fixableVisible = useMemo(
    () => filteredItems.filter((row) => row.item.fixable && !row.item.waived),
    [filteredItems]
  );

  const showOnlyFixableToggle = fixableVisible.length > 0 || onlyFixable;
  const hideWaivedTitle =
    waivedCount > 0 ? `${t("table.hideWaived")} (${waivedCount})` : t("table.hideWaived");

  const effectiveSelectedFixIds = useMemo(() => {
    const valid = new Set(fixableVisible.map((row) => row.item.id));
    const next = new Set<string>();
    for (const id of selectedFixIds) {
      if (valid.has(id)) next.add(id);
    }
    return next;
  }, [fixableVisible, selectedFixIds]);

  // Reset scrollTop when switching rule filter, or restore saved scrollTop when returning to the active tab
  const prevRuleRef = useRef(selectedRuleId);
  useLayoutEffect(() => {
    const el = viewportRef.current;
    const ruleChanged = prevRuleRef.current !== selectedRuleId;
    if (ruleChanged) {
      prevRuleRef.current = selectedRuleId;
      savedScrollTopRef.current = 0;
      if (el) {
        el.scrollTop = 0;
      }
    } else if (active && el && savedScrollTopRef.current > 0) {
      el.scrollTop = savedScrollTopRef.current;
    }

    if (!active) return;
    const raf = window.requestAnimationFrame(() => {
      const cur = viewportRef.current;
      if (!cur || cur.clientHeight <= 0) return;
      if (
        !ruleChanged &&
        savedScrollTopRef.current > 0 &&
        Math.abs(cur.scrollTop - savedScrollTopRef.current) > 1
      ) {
        cur.scrollTop = savedScrollTopRef.current;
      }
      setViewportHeight(cur.clientHeight);
      setScrollTop(cur.scrollTop);
    });
    return () => window.cancelAnimationFrame(raf);
  }, [active, selectedRuleId]);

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
      savedScrollTopRef.current = el.scrollTop;
    },
    [viewportHeight]
  );

  // Keyboard ↑ / ↓ rapid fly-through across filtered issues
  useEffect(() => {
    if (!active) return;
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
  }, [active, filteredItems, focusedItemId, waiveTarget, onFocusItem, scrollToIndex]);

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

  // Compute virtual window slice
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
    <Card size="sm" className="h-full min-h-0 gap-0 pb-0">
      {/* Top Filter Bar (Pure Native shadcn default tier on Row 1, sm tier on Row 2) */}
      <CardHeader className="space-y-2 border-b">
        <div className="flex min-w-0 items-center gap-1.5">
          {onBackToRules && (
            <Button
              size="icon"
              variant="ghost"
              title={t("tabs.backToRules")}
              onClick={onBackToRules}
              className="shrink-0"
            >
              <IconPlaceholder
                lucide="ChevronLeft"
                hugeicons="ArrowLeft01Icon"
                remixicon="RiArrowLeftSLine"
              />
            </Button>
          )}

          <InputGroup className="min-w-0 flex-1">
            <InputGroupAddon align="inline-start">
              <IconPlaceholder
                lucide="Search"
                hugeicons="Search01Icon"
                remixicon="RiSearchLine"
              />
            </InputGroupAddon>
            <InputGroupInput
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              placeholder={t("table.searchPlaceholder")}
            />
            {query && (
              <InputGroupAddon align="inline-end">
                <InputGroupButton size="icon-xs" onClick={() => setQuery("")}>
                  <IconPlaceholder
                    lucide="X"
                    hugeicons="Cancel01Icon"
                    remixicon="RiCloseLine"
                  />
                </InputGroupButton>
              </InputGroupAddon>
            )}
          </InputGroup>

          {/* Desktop/Tablet inline severity ToggleGroup (native default size matches InputGroup) */}
          <ToggleGroup
            type="single"
            variant="outline"
            spacing={0}
            value={severityFilter}
            onValueChange={(v) => {
              if (v === "all" || v === "fail" || v === "warn") setSeverityFilter(v);
            }}
            className="hidden shrink-0 sm:flex"
          >
            {(["all", "fail", "warn"] as const).map((sev) => (
              <ToggleGroupItem
                key={sev}
                value={sev}
                className="data-[state=on]:bg-primary data-[state=on]:text-primary-foreground"
              >
                {t(`severity.${sev}`)}
              </ToggleGroupItem>
            ))}
          </ToggleGroup>
        </div>

        <div className="flex min-w-0 items-center gap-1.5">
          {/* Narrow screen severity ToggleGroup (native sm size matches SelectTrigger size="sm") */}
          <ToggleGroup
            type="single"
            variant="outline"
            size="sm"
            spacing={0}
            value={severityFilter}
            onValueChange={(v) => {
              if (v === "all" || v === "fail" || v === "warn") setSeverityFilter(v);
            }}
            className="shrink-0 sm:hidden"
          >
            {(["all", "fail", "warn"] as const).map((sev) => (
              <ToggleGroupItem
                key={sev}
                value={sev}
                className="data-[state=on]:bg-primary data-[state=on]:text-primary-foreground"
              >
                {t(`severity.${sev}`)}
              </ToggleGroupItem>
            ))}
          </ToggleGroup>

          <Select value={layerFilter} onValueChange={setLayerFilter}>
            <SelectTrigger size="sm" className="min-w-0 flex-1 sm:w-[165px] sm:flex-none">
              <SelectValue />
            </SelectTrigger>
            <SelectContent align="start">
              <SelectItem value={ALL_LAYERS}>{t("table.allLayers")}</SelectItem>
              {layers.map((l) => (
                <SelectItem key={l} value={l} className="font-mono">
                  {l}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>

          {/* Narrow (< 640px): native icon-sm toggle(s) stay inline on Row 2 with zero wrap */}
          <Button
            type="button"
            size="icon-sm"
            variant={hideWaived ? "default" : "outline"}
            aria-pressed={hideWaived}
            aria-label={hideWaivedTitle}
            title={hideWaivedTitle}
            onClick={() => setHideWaived((prev) => !prev)}
            className="shrink-0 sm:hidden"
          >
            <IconPlaceholder
              lucide="EyeOff"
              hugeicons="ViewOffIcon"
              remixicon="RiEyeOffLine"
            />
          </Button>

          {showOnlyFixableToggle && (
            <Button
              type="button"
              size="icon-sm"
              variant={onlyFixable ? "default" : "outline"}
              aria-pressed={onlyFixable}
              aria-label={t("table.onlyFixable")}
              title={t("table.onlyFixable")}
              onClick={() => setOnlyFixable((prev) => !prev)}
              className="shrink-0 sm:hidden"
            >
              <IconPlaceholder
                lucide="Wrench"
                hugeicons="Wrench01Icon"
                remixicon="RiToolsLine"
              />
            </Button>
          )}

          {/* Wide (>= 640px): inline labeled Switch controls */}
          <div className="ml-auto hidden shrink-0 items-center gap-3 sm:flex">
            <label className="flex cursor-pointer items-center gap-1.5 text-xs text-muted-foreground">
              <Switch checked={hideWaived} onCheckedChange={setHideWaived} />
              <span className="whitespace-nowrap">{t("table.hideWaived")}</span>
            </label>

            {showOnlyFixableToggle && (
              <label className="flex cursor-pointer items-center gap-1.5 text-xs text-muted-foreground">
                <Switch checked={onlyFixable} onCheckedChange={setOnlyFixable} />
                <span className="whitespace-nowrap">{t("table.onlyFixable")}</span>
              </label>
            )}
          </div>
        </div>
      </CardHeader>

      <CardContent className="flex min-h-0 flex-1 flex-col px-0">
        {/* Selected rule description / error / metrics (collapsible to show more issues) */}
        {selectedRuleId && (
          <Collapsible
            open={!ruleSummaryCollapsed}
            onOpenChange={(open) => onRuleSummaryCollapsedChange?.(!open)}
            className="shrink-0 border-b border-border/60 bg-muted/20"
          >
            <CollapsibleTrigger asChild>
              <button
                type="button"
                title={
                  ruleSummaryCollapsed
                    ? t("table.expandRuleSummary")
                    : t("table.collapseRuleSummary")
                }
                className="group flex w-full cursor-pointer items-center justify-between gap-2 px-3 py-1.5 text-left transition-colors hover:bg-muted/40 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/50 focus-visible:ring-inset"
              >
                <div className="flex min-w-0 flex-1 items-center gap-1.5">
                  <span className="truncate text-xs font-semibold text-foreground">
                    {t(`rules.${selectedRuleId}.name`)}
                  </span>
                  {activeResult && (
                    <Badge variant="outline" className="shrink-0">
                      {t(`categories.${activeResult.category}`, {
                        defaultValue: activeResult.category
                      })}
                    </Badge>
                  )}
                  {ruleSummaryCollapsed && activeResult?.errorMessage && (
                    <span
                      title={localizeQaError(activeResult.errorMessage, t)}
                      className="inline-flex shrink-0"
                    >
                      <IconPlaceholder
                        lucide="AlertCircle"
                        hugeicons="AlertCircleIcon"
                        remixicon="RiErrorWarningLine"
                        className="size-3.5 text-destructive"
                      />
                    </span>
                  )}
                  {ruleSummaryCollapsed &&
                    !activeResult?.errorMessage &&
                    activeResult?.truncated && (
                      <span
                        title={t("table.truncatedNotice", {
                          total: activeResult.issueCount,
                          shown: activeResult.returnedCount
                        })}
                        className="inline-flex shrink-0"
                      >
                        <IconPlaceholder
                          lucide="AlertTriangle"
                          hugeicons="Alert02Icon"
                          remixicon="RiAlertLine"
                          className="size-3.5 text-amber-500"
                        />
                      </span>
                    )}
                </div>

                <div className="flex shrink-0 items-center gap-1.5 text-muted-foreground">
                  {activeResult && (
                    <span className="font-mono text-xs tabular-nums">
                      {t("summary.duration", { ms: activeResult.durationMs })}
                    </span>
                  )}
                  <IconPlaceholder
                    lucide="ChevronDown"
                    hugeicons="ArrowDown01Icon"
                    remixicon="RiArrowDownSLine"
                    className={cn(
                      "size-3.5 shrink-0 transition-transform duration-150 group-hover:text-foreground",
                      !ruleSummaryCollapsed && "rotate-180"
                    )}
                  />
                </div>
              </button>
            </CollapsibleTrigger>

            <CollapsibleContent className="space-y-1.5 px-3 pb-2">
              <p className="line-clamp-2 text-xs text-muted-foreground">
                {t(`rules.${selectedRuleId}.desc`)}
              </p>

              {activeResult?.errorMessage && (
                <Alert variant="destructive">
                  <AlertDescription className="font-mono text-xs">
                    {localizeQaError(activeResult.errorMessage, t)}
                  </AlertDescription>
                </Alert>
              )}

              {activeResult?.truncated && (
                <Alert className="border-amber-500/35 bg-amber-500/10 text-amber-700 dark:text-amber-300">
                  <AlertDescription className="text-xs text-amber-700 dark:text-amber-300">
                    {t("table.truncatedNotice", {
                      total: activeResult.issueCount,
                      shown: activeResult.returnedCount
                    })}
                  </AlertDescription>
                </Alert>
              )}

              <RuleMetricsBar result={activeResult} />
            </CollapsibleContent>
          </Collapsible>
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
            <Empty className="h-full border-none py-10">
              <EmptyHeader>
                <EmptyMedia variant="icon">
                  <IconPlaceholder
                    lucide={activeResult?.status === "pass" ? "CheckCircle2" : "FileSearch"}
                    hugeicons={
                      activeResult?.status === "pass" ? "CheckmarkCircle02Icon" : "FileSearchIcon"
                    }
                    remixicon={
                      activeResult?.status === "pass" ? "RiCheckboxCircleLine" : "RiFileSearchLine"
                    }
                    className={cn(
                      activeResult?.status === "pass"
                        ? "text-emerald-500"
                        : "text-muted-foreground"
                    )}
                  />
                </EmptyMedia>
                <EmptyTitle>
                  {activeResult?.status === "pass" ? t("table.passTitle") : t("table.emptyTitle")}
                </EmptyTitle>
                <EmptyDescription>
                  {activeResult?.status === "pass" ? t("table.passHint") : t("table.emptyHint")}
                </EmptyDescription>
              </EmptyHeader>
            </Empty>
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
      </CardContent>

      {/* Native shadcn CardFooter */}
      {filteredItems.length > 0 && (
        <CardFooter className="justify-between gap-2 text-xs text-muted-foreground">
          <span className="truncate">{t("table.keyboardHint")}</span>
          <span className="shrink-0 font-mono tabular-nums">{filteredItems.length}</span>
        </CardFooter>
      )}

      {/* Single shared Waive Dialog (Pure Native shadcn Dialog + Field) */}
      <Dialog open={waiveTarget !== null} onOpenChange={(open) => !open && setWaiveTarget(null)}>
        <DialogContent className="sm:max-w-md">
          <DialogHeader>
            <DialogTitle>{t("table.waive")}</DialogTitle>
            <DialogDescription className="truncate">
              {waiveTarget ? localizeQaIssue(waiveTarget, t).title : ""}
            </DialogDescription>
          </DialogHeader>
          <FieldGroup>
            <Field>
              <FieldLabel htmlFor="qa-waive-reason">{t("table.waivePrompt")}</FieldLabel>
              <Input
                id="qa-waive-reason"
                autoFocus
                value={waiveReasonDraft}
                onChange={(e) => setWaiveReasonDraft(e.target.value)}
                placeholder={t("table.waiveDefaultReason")}
                onKeyDown={(e) => {
                  if (e.key === "Enter") handleConfirmWaive();
                }}
              />
            </Field>
          </FieldGroup>
          <DialogFooter>
            <Button variant="outline" onClick={() => setWaiveTarget(null)}>
              {t("cancel")}
            </Button>
            <Button onClick={handleConfirmWaive}>{t("table.waiveConfirm")}</Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </Card>
  );
});
