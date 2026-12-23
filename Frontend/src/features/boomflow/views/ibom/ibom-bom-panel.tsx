import { useEffect, useRef, useState } from "react";

import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import { IconPlaceholder } from "@/components/ui/icons/icon-placeholder";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { Progress } from "@/components/ui/progress";
import { ScrollArea } from "@/components/ui/scroll-area";
import { Separator } from "@/components/ui/separator";
import { Switch } from "@/components/ui/switch";
import { SHADCN_CONTROL_RADIUS } from "@/features/boomflow/constants";
import { cn } from "@/lib/utils";

import type { CompiledIbomBoard } from "./ibom-model";
import type { DisplayBomRow, IbomBomSortKey, IbomSideFilter } from "./ibom-types";

interface IbomBomPanelProps {
  board: CompiledIbomBoard;
  bomRows: DisplayBomRow[];
  bomQuery: string;
  onBomQueryChange: (q: string) => void;
  sideFilter: IbomSideFilter;
  onSideFilterChange: (side: IbomSideFilter) => void;
  groupedMode: boolean;
  onGroupedModeChange: (grouped: boolean) => void;
  hidePlaced: boolean;
  onHidePlacedChange: (hide: boolean) => void;
  hideDnp: boolean;
  onHideDnpChange: (hide: boolean) => void;
  sortKey: IbomBomSortKey;
  onSortKeyChange: (key: IbomBomSortKey) => void;
  placedRefs: Set<string>;
  sourcedRefs: Set<string>;
  assemblyProgress: { done: number; sourced: number; total: number; pct: number };
  activeRowKey: string | null;
  highlightedRefs: Set<string>;
  isWide: boolean;
  onToggleRefsPlaced: (refs: string[], next?: boolean) => void;
  onToggleRefsSourced: (refs: string[], next?: boolean) => void;
  onResetChecklist: () => void;
  onSelectRow: (row: DisplayBomRow, singleRef?: string) => void;
  onHoverRefs: (refs: Set<string>) => void;
  onOpenFullTable?: () => void;
}

const DEFAULT_VISIBLE_REFS = 12;

export function IbomBomPanel({
  board,
  bomRows,
  bomQuery,
  onBomQueryChange,
  sideFilter,
  onSideFilterChange,
  groupedMode,
  onGroupedModeChange,
  hidePlaced,
  onHidePlacedChange,
  hideDnp,
  onHideDnpChange,
  sortKey,
  onSortKeyChange,
  placedRefs,
  sourcedRefs,
  assemblyProgress,
  activeRowKey,
  highlightedRefs,
  isWide,
  onToggleRefsPlaced,
  onToggleRefsSourced,
  onResetChecklist,
  onSelectRow,
  onHoverRefs,
  onOpenFullTable
}: IbomBomPanelProps) {
  const [expandedRowKeys, setExpandedRowKeys] = useState<Set<string>>(() => new Set());
  const rowRefsMap = useRef<Map<string, HTMLDivElement>>(new Map());

  const hasBomFilter = sideFilter !== "ALL" || hidePlaced || hideDnp || !groupedMode;

  // Auto-scroll active row into view when user clicks a component on the PCB canvas
  useEffect(() => {
    if (!activeRowKey) return;
    const el = rowRefsMap.current.get(activeRowKey);
    if (el) {
      el.scrollIntoView({ block: "nearest", behavior: "smooth" });
    }
  }, [activeRowKey]);

  const toggleExpandRow = (key: string) => {
    setExpandedRowKeys((prev) => {
      const next = new Set(prev);
      if (next.has(key)) next.delete(key);
      else next.add(key);
      return next;
    });
  };

  return (
    <div className="flex min-h-0 flex-1 flex-col bg-card">
      {/* Search, Filter Popover & Assembly Progress */}
      <div className="space-y-2 border-b border-border p-2">
        <div className="flex items-center gap-1">
          <div className="relative min-w-0 flex-1">
            <Input
              value={bomQuery}
              onChange={(e) => onBomQueryChange(e.target.value)}
              placeholder="搜位号 / 数值 / 封装 / 网络..."
              className="pr-6 text-xs"
            />
            {bomQuery && (
              <button
                type="button"
                onClick={() => onBomQueryChange("")}
                className="absolute top-1/2 right-1.5 -translate-y-1/2 cursor-pointer text-muted-foreground hover:text-foreground"
                title="清空搜索"
              >
                <IconPlaceholder
                  lucide="X"
                  hugeicons="Cancel01Icon"
                  remixicon="RiCloseLine"
                  className="size-3"
                />
              </button>
            )}
          </div>

          <Popover>
            <PopoverTrigger asChild>
              <Button
                type="button"
                size="icon"
                variant={hasBomFilter ? "secondary" : "outline"}
                className="relative shrink-0"
                title="BOM 筛选、排序与分组选项"
              >
                <IconPlaceholder
                  lucide="SlidersHorizontal"
                  hugeicons="FilterHorizontalIcon"
                  remixicon="RiEqualizerLine"
                  className="size-3.5"
                />
                {hasBomFilter && (
                  <span className="absolute top-1 right-1 size-1.5 rounded-full bg-primary" />
                )}
              </Button>
            </PopoverTrigger>
            <PopoverContent align="end" className="w-60 space-y-2.5 p-3 text-xs">
              <div className="flex items-center justify-between">
                <span className="font-medium">BOM 筛选与分组</span>
                <button
                  type="button"
                  className="cursor-pointer text-[11px] text-primary hover:underline"
                  onClick={() => {
                    onSideFilterChange("ALL");
                    onGroupedModeChange(true);
                    onHidePlacedChange(false);
                    onHideDnpChange(false);
                    onSortKeyChange("ref");
                  }}
                >
                  重置
                </button>
              </div>
              <div className="space-y-2">
                <div className="space-y-1">
                  <Label className="text-[11px] text-muted-foreground">贴装面</Label>
                  <div className="grid grid-cols-3 gap-1">
                    {(
                      [
                        ["ALL", "全部"],
                        ["F", "顶层 F"],
                        ["B", "底层 B"]
                      ] as const
                    ).map(([val, label]) => (
                      <Button
                        key={val}
                        type="button"
                        size="xs"
                        variant={sideFilter === val ? "secondary" : "outline"}
                        className="px-1 text-[11px]"
                        onClick={() => onSideFilterChange(val)}
                      >
                        {label}
                      </Button>
                    ))}
                  </div>
                </div>
                <div className="space-y-1">
                  <Label className="text-[11px] text-muted-foreground">排序</Label>
                  <div className="grid grid-cols-4 gap-1">
                    {(
                      [
                        ["ref", "位号"],
                        ["qty", "数量"],
                        ["val", "数值"],
                        ["footprint", "封装"]
                      ] as const
                    ).map(([val, label]) => (
                      <Button
                        key={val}
                        type="button"
                        size="xs"
                        variant={sortKey === val ? "secondary" : "outline"}
                        className="px-1 text-[11px]"
                        onClick={() => onSortKeyChange(val)}
                      >
                        {label}
                      </Button>
                    ))}
                  </div>
                </div>
              </div>
              <label className="flex cursor-pointer items-center justify-between">
                <span>按数值 + 封装合并同类</span>
                <Switch checked={groupedMode} onCheckedChange={onGroupedModeChange} />
              </label>
              <label className="flex cursor-pointer items-center justify-between">
                <span>隐藏已贴片完成项</span>
                <Switch checked={hidePlaced} onCheckedChange={onHidePlacedChange} />
              </label>
              <label className="flex cursor-pointer items-center justify-between">
                <span>隐藏 DNP / NC 器件</span>
                <Switch checked={hideDnp} onCheckedChange={onHideDnpChange} />
              </label>
              {(placedRefs.size > 0 || sourcedRefs.size > 0) && (
                <>
                  <Separator />
                  <Button
                    type="button"
                    size="sm"
                    variant="outline"
                    className="w-full text-xs"
                    onClick={onResetChecklist}
                  >
                    清空当前单板勾选进度
                  </Button>
                </>
              )}
            </PopoverContent>
          </Popover>

          {!isWide && onOpenFullTable && (
            <Button
              type="button"
              size="icon"
              variant="outline"
              className="shrink-0"
              onClick={onOpenFullTable}
              title="展开宽屏完整 BOM 表格"
            >
              <IconPlaceholder
                lucide="TableProperties"
                hugeicons="Table01Icon"
                remixicon="RiTableView"
                className="size-3.5"
              />
            </Button>
          )}
        </div>

        {/* Active Filter Pills (always visible so filters never silently hide components) */}
        {hasBomFilter && (
          <div className="flex flex-wrap items-center gap-1">
            {sideFilter !== "ALL" && (
              <Badge
                variant="secondary"
                className="cursor-pointer gap-1 px-1.5 text-[10px]"
                onClick={() => onSideFilterChange("ALL")}
                title="点击清除"
              >
                {sideFilter === "F" ? "仅顶层 F" : "仅底层 B"} ×
              </Badge>
            )}
            {hidePlaced && (
              <Badge
                variant="secondary"
                className="cursor-pointer gap-1 px-1.5 text-[10px]"
                onClick={() => onHidePlacedChange(false)}
                title="点击清除"
              >
                隐藏已贴 ×
              </Badge>
            )}
            {hideDnp && (
              <Badge
                variant="secondary"
                className="cursor-pointer gap-1 px-1.5 text-[10px]"
                onClick={() => onHideDnpChange(false)}
                title="点击清除"
              >
                隐藏 DNP ×
              </Badge>
            )}
            {!groupedMode && (
              <Badge
                variant="secondary"
                className="cursor-pointer gap-1 px-1.5 text-[10px]"
                onClick={() => onGroupedModeChange(true)}
                title="点击恢复合并同类"
              >
                逐颗展开 ×
              </Badge>
            )}
          </div>
        )}

        {/* Assembly Progress Strip */}
        <div className="space-y-1">
          <div className="flex items-center justify-between font-mono text-[10px] text-muted-foreground tabular-nums">
            <span>
              已贴 {assemblyProgress.done}/{assemblyProgress.total} ({assemblyProgress.pct}%)
            </span>
            <span>
              备料 {assemblyProgress.sourced}/{assemblyProgress.total} · {bomRows.length} 行
            </span>
          </div>
          <Progress value={assemblyProgress.pct} className="h-1.5" />
        </div>
      </div>

      {/* Explicit Column Legend for the Two Checkboxes (Fixes unmarked checkbox ambiguity) */}
      <div className="flex shrink-0 items-center justify-between border-b border-border/80 bg-muted/35 px-2 py-1 text-[10px] text-muted-foreground">
        <div className="flex items-center gap-2">
          <div className="flex shrink-0 items-center gap-1.5 font-medium">
            <span className="w-4 text-center" title="备料勾选列 (Sourced)">
              备
            </span>
            <span className="w-4 text-center" title="贴片勾选列 (Placed)">
              贴
            </span>
          </div>
          <span>物料 / 封装 / 位号</span>
        </div>
        <span>面 · 数量</span>
      </div>

      {/* Scrollable BOM Checklist Rows */}
      <ScrollArea className="min-h-0 flex-1" viewportClassName="[&>div]:!block [&>div]:!w-full">
        {bomRows.length === 0 ? (
          <div className="px-4 py-10 text-center text-xs text-muted-foreground">
            无匹配当前筛选条件的元器件（共 {board.stats.totalComponents} 颗）
          </div>
        ) : (
          <div className="divide-y divide-border/70">
            {bomRows.map((row) => {
              const allPlaced = row.refs.every((r) => placedRefs.has(r));
              const allSourced = row.refs.every((r) => sourcedRefs.has(r));
              const isActive =
                activeRowKey === row.key || row.refs.some((r) => highlightedRefs.has(r));
              const isExpanded = expandedRowKeys.has(row.key);
              const visibleRefs = isExpanded ? row.refs : row.refs.slice(0, DEFAULT_VISIBLE_REFS);
              const hiddenCount = row.refs.length - visibleRefs.length;

              return (
                <div
                  key={row.key}
                  ref={(el) => {
                    if (el) rowRefsMap.current.set(row.key, el);
                    else rowRefsMap.current.delete(row.key);
                  }}
                  onClick={() => onSelectRow(row)}
                  onMouseEnter={() => onHoverRefs(new Set(row.refs))}
                  onMouseLeave={() => onHoverRefs(new Set())}
                  className={cn(
                    "cursor-pointer px-2 py-1.5 text-xs transition-colors",
                    isActive
                      ? "bg-primary/12"
                      : allPlaced
                        ? "bg-emerald-500/8 hover:bg-emerald-500/12"
                        : "hover:bg-muted/50"
                  )}
                >
                  <div className="flex items-start gap-2">
                    <div
                      className="flex shrink-0 items-center gap-1.5 pt-0.5"
                      onClick={(e) => e.stopPropagation()}
                    >
                      <Checkbox
                        checked={allSourced}
                        title="标记已备料 (Sourced)"
                        onCheckedChange={(v) => onToggleRefsSourced(row.refs, v === true)}
                      />
                      <Checkbox
                        checked={allPlaced}
                        title="标记已贴片 (Placed)"
                        onCheckedChange={(v) => onToggleRefsPlaced(row.refs, v === true)}
                      />
                    </div>

                    <div className="min-w-0 flex-1 space-y-0.5">
                      <div className="flex items-center justify-between gap-1.5">
                        <span
                          className={cn(
                            "truncate font-mono text-[11px] font-semibold",
                            allPlaced && "line-through opacity-70"
                          )}
                          title={row.val || "-"}
                        >
                          {row.val || "-"}
                        </span>
                        <div className="flex shrink-0 items-center gap-1">
                          {row.isDnp && (
                            <Badge
                              variant="outline"
                              className="border-amber-500/50 px-1 font-mono text-[9px] text-amber-600 dark:text-amber-400"
                            >
                              DNP
                            </Badge>
                          )}
                          <Badge variant="outline" className="px-1 font-mono text-[9px]">
                            {row.layerLabel}
                          </Badge>
                          <Badge variant="secondary" className="px-1 font-mono text-[10px]">
                            ×{row.refs.length}
                          </Badge>
                        </div>
                      </div>

                      <div
                        className="truncate font-mono text-[10px] text-muted-foreground"
                        title={row.footprint || "-"}
                      >
                        {row.footprint || "未定义封装"}
                      </div>

                      <div className="flex flex-wrap gap-1 pt-0.5">
                        {visibleRefs.map((rf) => {
                          const chipActive = highlightedRefs.has(rf);
                          const chipDone = placedRefs.has(rf);
                          return (
                            <button
                              key={rf}
                              type="button"
                              onClick={(e) => {
                                e.stopPropagation();
                                onSelectRow(row, rf);
                              }}
                              className={cn(
                                "cursor-pointer border px-1 py-0 font-mono text-[10px] leading-4 transition-colors",
                                SHADCN_CONTROL_RADIUS,
                                chipActive
                                  ? "border-primary bg-primary text-primary-foreground"
                                  : chipDone
                                    ? "border-emerald-500/40 bg-emerald-500/10 text-emerald-600 line-through dark:text-emerald-400"
                                    : "border-border/80 bg-muted/40 text-foreground hover:border-primary/50"
                              )}
                            >
                              {rf}
                            </button>
                          );
                        })}
                        {hiddenCount > 0 && (
                          <button
                            type="button"
                            onClick={(e) => {
                              e.stopPropagation();
                              toggleExpandRow(row.key);
                            }}
                            className={cn(
                              "cursor-pointer border border-dashed border-border px-1 font-mono text-[10px] leading-4 text-primary hover:border-primary",
                              SHADCN_CONTROL_RADIUS
                            )}
                            title="展开全部位号"
                          >
                            +{hiddenCount}
                          </button>
                        )}
                        {isExpanded && row.refs.length > DEFAULT_VISIBLE_REFS && (
                          <button
                            type="button"
                            onClick={(e) => {
                              e.stopPropagation();
                              toggleExpandRow(row.key);
                            }}
                            className="cursor-pointer px-1 text-[10px] text-muted-foreground hover:text-foreground"
                          >
                            收起
                          </button>
                        )}
                      </div>
                    </div>
                  </div>
                </div>
              );
            })}
          </div>
        )}
      </ScrollArea>
    </div>
  );
}
