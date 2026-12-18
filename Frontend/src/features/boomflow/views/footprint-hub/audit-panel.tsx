import { memo, useMemo, useState } from "react";

import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { IconPlaceholder } from "@/components/ui/icons/icon-placeholder";
import { ScrollArea } from "@/components/ui/scroll-area";
import { SHADCN_CONTROL_RADIUS, SHADCN_ITEM_RADIUS, SHADCN_PANEL_RADIUS } from "@/features/boomflow/constants";
import type { FootprintAuditSummary, FootprintCatalogItem } from "@/features/boomflow/types";
import { cn } from "@/lib/utils";

interface AuditPanelProps {
  items: FootprintCatalogItem[];
  summary: FootprintAuditSummary;
  busy: boolean;
  onIndexAllUnindexed: () => void;
  onCompilePaths: (draPaths: string[]) => void;
  onInspectItem: (id: string) => void;
  onOpenInAllegro: (path: string) => void;
  onRevealPath: (path: string) => void;
}

type RuleFilter =
  | "ALL_ISSUES"
  | "MISSING_PSM"
  | "PSM_OUTDATED"
  | "LOAD_FAILED"
  | "MISSING_PADSTACK"
  | "MISSING_PLACE_BOUND"
  | "MISSING_HEIGHT"
  | "MISSING_REFDES"
  | "SILK_OVER_PAD"
  | "MISSING_MASK_PASTE"
  | "DUPLICATE_NAME"
  | "ORPHAN_PSM";

export const AuditPanel = memo(function AuditPanel({
  items,
  summary,
  busy,
  onIndexAllUnindexed,
  onCompilePaths,
  onInspectItem,
  onOpenInAllegro,
  onRevealPath
}: AuditPanelProps) {
  const [rule, setRule] = useState<RuleFilter>("ALL_ISSUES");
  const [showOrphans, setShowOrphans] = useState(false);

  const compilablePaths = useMemo(
    () =>
      items
        .filter((i) => i.draPath && (i.sourceKind === "dra_only" || i.psmOutdated))
        .map((i) => i.draPath as string),
    [items]
  );

  const unindexedCount = Math.max(0, summary.total - summary.indexed);

  const cards: { id: RuleFilter; label: string; count: number; tone: "err" | "warn" | "info" }[] = [
    { id: "ALL_ISSUES", label: "全部告警项", count: items.filter((i) => i.issues.length > 0).length, tone: "info" },
    { id: "MISSING_PSM", label: "待编译 (.dra)", count: summary.draOnlyCount, tone: "warn" },
    { id: "PSM_OUTDATED", label: ".psm 已过期", count: summary.outdatedCount, tone: "warn" },
    { id: "LOAD_FAILED", label: "加载失败", count: summary.loadErrorCount, tone: "err" },
    { id: "MISSING_PADSTACK", label: "缺失焊盘 .pad", count: summary.missingPadstackCount, tone: "err" },
    { id: "SILK_OVER_PAD", label: "丝印压焊盘", count: summary.silkOverPadItems, tone: "warn" },
    { id: "MISSING_PLACE_BOUND", label: "缺 PLACE_BOUND", count: summary.missingPlaceBoundCount, tone: "warn" },
    { id: "MISSING_HEIGHT", label: "缺最大高度属性", count: summary.missingHeightCount, tone: "info" },
    { id: "MISSING_REFDES", label: "缺丝印/装配位号", count: summary.missingRefDesCount, tone: "warn" },
    { id: "MISSING_MASK_PASTE", label: "漏阻焊 / 钢网", count: summary.missingMaskPasteItems, tone: "info" },
    { id: "DUPLICATE_NAME", label: "同名重复文件", count: summary.duplicateNameCount, tone: "warn" },
    { id: "ORPHAN_PSM", label: "仅 .psm 无 .dra", count: summary.psmOnlyCount, tone: "info" }
  ];

  const filtered = useMemo(() => {
    return items.filter((item) => {
      if (rule === "ALL_ISSUES") return item.issues.length > 0;
      if (rule === "MISSING_REFDES") {
        return item.issues.some((x) => x.code === "MISSING_REFDES_SILK" || x.code === "MISSING_REFDES_ASSY");
      }
      if (rule === "MISSING_MASK_PASTE") {
        return item.issues.some((x) => x.code === "MISSING_SOLDERMASK" || x.code === "MISSING_PASTEMASK");
      }
      return item.issues.some((x) => x.code === rule);
    });
  }, [items, rule]);

  return (
    <div className="flex min-h-0 flex-1 flex-col gap-2 p-2.5 sm:gap-3 sm:p-3">
      {/* Top action bar */}
      <div className={cn("flex flex-wrap items-center justify-between gap-2 border border-border bg-card px-2.5 py-2 sm:px-3", SHADCN_PANEL_RADIUS)}>
        <div className="space-y-0.5 text-xs">
          <div className="font-medium">
            全库健康体检 · 已深度索引{" "}
            <span className="font-mono tabular-nums text-primary">
              {summary.indexed}/{summary.total}
            </span>
          </div>
          <div className="text-[11px] text-muted-foreground">
            文件配对/过期/重复立即生效；缺失焊盘、丝印压焊盘、占位框与孤儿 .pad 基于已索引几何统计。
          </div>
        </div>
        <div className="flex flex-wrap items-center gap-1.5">
          {unindexedCount > 0 && (
            <Button type="button" size="sm" variant="outline" className="text-xs" disabled={busy} onClick={onIndexAllUnindexed}>
              <IconPlaceholder lucide="Database" hugeicons="DatabaseIcon" remixicon="RiDatabase2Line" className="mr-1 size-3.5" />
              索引剩余 {unindexedCount} 个
            </Button>
          )}
          <Button
            type="button"
            size="sm"
            className="text-xs"
            disabled={busy || compilablePaths.length === 0}
            onClick={() => onCompilePaths(compilablePaths)}
          >
            <IconPlaceholder lucide="Hammer" hugeicons="Wrench01Icon" remixicon="RiHammerLine" className="mr-1 size-3.5" />
            一键重编缺失/过期 .psm ({compilablePaths.length})
          </Button>
        </div>
      </div>

      {/* KPI Rule Filter Grid */}
      <div className="grid grid-cols-2 gap-1 sm:grid-cols-3 sm:gap-1.5 lg:grid-cols-4 xl:grid-cols-6">
        {cards.map((c) => {
          const active = rule === c.id;
          const numCls =
            c.count === 0
              ? "text-muted-foreground"
              : c.tone === "err"
                ? "text-destructive"
                : c.tone === "warn"
                  ? "text-amber-600 dark:text-amber-400"
                  : "text-foreground";
          return (
            <button
              key={c.id}
              type="button"
              onClick={() => setRule(c.id)}
              className={cn(
                "flex cursor-pointer flex-row items-center justify-between gap-1.5 border px-2 py-1.5 text-left transition-colors sm:flex-col sm:items-start sm:gap-0 sm:px-2.5 sm:py-2",
                SHADCN_ITEM_RADIUS,
                active ? "border-primary bg-primary/10" : "border-border/80 bg-card hover:bg-muted/40"
              )}
            >
              <span className="min-w-0 truncate text-[11px] text-muted-foreground sm:w-full">{c.label}</span>
              <span className={cn("shrink-0 font-mono text-xs font-semibold tabular-nums sm:mt-0.5 sm:text-base", numCls)}>
                {c.count}
              </span>
            </button>
          );
        })}
      </div>

      {/* Orphan PADs collapsible banner */}
      <div className={cn("border border-border/80 bg-card px-3 py-2 text-xs", SHADCN_ITEM_RADIUS)}>
        <div className="flex items-center justify-between gap-2">
          <div className="min-w-0">
            <span className="font-medium">未引用孤儿 .pad 文件：</span>
            <span className="font-mono tabular-nums">
              {summary.indexed === 0 ? "索引后统计" : `${summary.orphanPads.length} / ${summary.totalPadFiles}`}
            </span>
            {summary.indexed > 0 && !summary.orphanPadsComplete && (
              <span className="ml-2 text-[11px] text-amber-600 dark:text-amber-400">
                （当前仅基于已索引的 {summary.indexed} 个封装，全量索引后结果准确）
              </span>
            )}
          </div>
          {summary.orphanPads.length > 0 && (
            <Button type="button" size="xs" variant="ghost" className="px-2 text-xs" onClick={() => setShowOrphans((v) => !v)}>
              {showOrphans ? "收起" : "展开查看"}
            </Button>
          )}
        </div>
        {showOrphans && summary.orphanPads.length > 0 && (
          <ScrollArea
            className="mt-2 border-t border-border pt-2"
            viewportClassName="max-h-28 [&>div]:!block"
          >
            <div className="flex flex-wrap gap-1 pr-2">
              {summary.orphanPads.slice(0, 400).map((name) => (
                <Badge key={name} variant="secondary" className="font-mono text-[10px] font-normal">
                  {name}.pad
                </Badge>
              ))}
              {summary.orphanPads.length > 400 && (
                <span className="text-[11px] text-muted-foreground">
                  … 其余 {summary.orphanPads.length - 400} 个未展开
                </span>
              )}
            </div>
          </ScrollArea>
        )}
      </div>

      {/* Filtered Issue Table */}
      <div className={cn("flex min-h-0 flex-1 flex-col overflow-hidden border border-border bg-card", SHADCN_PANEL_RADIUS)}>
        <div className="flex items-center justify-between border-b border-border px-3 py-1.5 text-xs text-muted-foreground">
          <span>匹配封装：{filtered.length}</span>
          <span>点击“预览”立即跳转画布检查</span>
        </div>
        <ScrollArea className="min-h-0 flex-1 [&_[data-slot=scroll-area-viewport]>div]:!block [&_[data-slot=scroll-area-viewport]>div]:!w-full [&_[data-slot=scroll-area-viewport]>div]:!min-w-0">
          {filtered.length === 0 ? (
            <div className="flex h-36 items-center justify-center text-xs text-muted-foreground">
              当前规则下无告警封装
            </div>
          ) : (
            <div className="divide-y divide-border/70">
              {filtered.slice(0, 500).map((item) => {
                const filePath = item.draPath || item.psmPath || "";
                return (
                  <div
                    key={item.id}
                    style={{ contentVisibility: "auto", containIntrinsicSize: "auto 46px" }}
                    className="flex flex-wrap items-center justify-between gap-2 px-3 py-2 text-xs hover:bg-muted/30"
                  >
                    <div className="min-w-0 flex-1 space-y-1">
                      <div className="flex items-center gap-2">
                        <span className="truncate font-mono font-medium">{item.name}</span>
                        {item.indexed && !item.loadError && (
                          <span className="font-mono text-[11px] text-muted-foreground">
                            {item.pinCount}P · {item.widthMm.toFixed(1)}×{item.heightMm.toFixed(1)}mm
                          </span>
                        )}
                      </div>
                      <div className="flex min-w-0 flex-wrap gap-1">
                        {item.issues.map((iss, idx) => (
                          <span
                            key={`${item.id}-${iss.code}-${idx}`}
                            className={cn(
                              "inline-block max-w-full border px-2 py-0.5 text-left text-[10px] leading-snug font-normal whitespace-normal break-words",
                              SHADCN_CONTROL_RADIUS,
                              iss.severity === "error"
                                ? "border-destructive/50 bg-destructive/5 text-destructive"
                                : iss.severity === "warn"
                                  ? "border-amber-500/45 bg-amber-500/5 text-amber-600 dark:text-amber-400"
                                  : "border-border text-muted-foreground"
                            )}
                          >
                            {iss.message}
                          </span>
                        ))}
                      </div>
                    </div>
                    <div className="flex shrink-0 items-center gap-1">
                      <Button type="button" size="xs" variant="secondary" className="px-2 text-[11px]" onClick={() => onInspectItem(item.id)}>
                        预览
                      </Button>
                      {item.draPath && (item.sourceKind === "dra_only" || item.psmOutdated) && (
                        <Button
                          type="button"
                          size="xs"
                          variant="outline"
                          className="px-2 text-[11px]"
                          disabled={busy}
                          onClick={() => onCompilePaths([item.draPath as string])}
                        >
                          编译
                        </Button>
                      )}
                      {item.draPath && (
                        <Button
                          type="button"
                          size="xs"
                          variant="ghost"
                          className="px-2 text-[11px]"
                          onClick={() => onOpenInAllegro(item.draPath as string)}
                          title="在 Allegro 中打开 .dra"
                        >
                          Allegro
                        </Button>
                      )}
                      {filePath && (
                        <Button
                          type="button"
                          size="icon-xs"
                          variant="ghost"
                          onClick={() => onRevealPath(filePath)}
                          title="在资源管理器中定位"
                        >
                          <IconPlaceholder lucide="FolderOpen" hugeicons="Folder02Icon" remixicon="RiFolderOpenLine" className="size-3.5" />
                        </Button>
                      )}
                    </div>
                  </div>
                );
              })}
            </div>
          )}
        </ScrollArea>
      </div>
    </div>
  );
});
