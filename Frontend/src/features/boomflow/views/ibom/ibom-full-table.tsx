import { toast } from "sonner";

import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import { IconPlaceholder } from "@/components/ui/icons/icon-placeholder";
import { Input } from "@/components/ui/input";
import { ScrollArea } from "@/components/ui/scroll-area";
import { ToggleGroup, ToggleGroupItem } from "@/components/ui/toggle-group";
import { SHADCN_CONTROL_RADIUS, SHADCN_PANEL_RADIUS } from "@/features/boomflow/constants";
import { cn } from "@/lib/utils";

import {
  buildBomTsv,
  type DisplayBomRow,
  type IbomBomSortKey,
  type IbomSideFilter
} from "./ibom-types";

interface IbomFullTableProps {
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
  onToggleRefsPlaced: (refs: string[], next?: boolean) => void;
  onToggleRefsSourced: (refs: string[], next?: boolean) => void;
  onSelectRow: (row: DisplayBomRow, singleRef?: string) => void;
}

export function IbomFullTable({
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
  onToggleRefsPlaced,
  onToggleRefsSourced,
  onSelectRow
}: IbomFullTableProps) {
  const handleCopyTsv = async () => {
    try {
      const tsv = buildBomTsv(bomRows, placedRefs, sourcedRefs);
      await navigator.clipboard.writeText(tsv);
      toast.success(`已复制 ${bomRows.length} 行 BOM（可直接粘贴至 Excel）`);
    } catch (err) {
      toast.error(err instanceof Error ? err.message : String(err));
    }
  };

  const renderSortHeader = (key: IbomBomSortKey, label: string, align: "left" | "center" = "left") => {
    const active = sortKey === key;
    return (
      <button
        type="button"
        onClick={() => onSortKeyChange(key)}
        className={cn(
          "inline-flex cursor-pointer items-center gap-1 transition-colors hover:text-foreground",
          align === "center" && "justify-center",
          active && "font-semibold text-foreground"
        )}
        title={`按${label}排序`}
      >
        <span>{label}</span>
        {active && <span className="text-[9px] text-primary">▼</span>}
      </button>
    );
  };

  return (
    <div
      className={cn(
        "flex min-h-0 flex-1 flex-col overflow-hidden border border-border bg-card",
        SHADCN_PANEL_RADIUS
      )}
    >
      {/* Uniform default-tier toolbar matching <Input> across all 6 themes */}
      <div className="flex flex-wrap items-center justify-between gap-2 border-b border-border px-2.5 py-2">
        <div className="flex min-w-0 flex-1 flex-wrap items-center gap-2">
          <Input
            value={bomQuery}
            onChange={(e) => onBomQueryChange(e.target.value)}
            placeholder="搜位号 / 数值 / 封装 / 属性 / 网络..."
            className="min-w-[180px] flex-1 text-xs sm:max-w-xs"
          />
          <ToggleGroup
            type="single"
            variant="outline"
            value={sideFilter}
            onValueChange={(v) => {
              if (v) onSideFilterChange(v as IbomSideFilter);
            }}
          >
            <ToggleGroupItem value="ALL" className="text-xs">
              全部面
            </ToggleGroupItem>
            <ToggleGroupItem value="F" className="text-xs">
              顶层 F
            </ToggleGroupItem>
            <ToggleGroupItem value="B" className="text-xs">
              底层 B
            </ToggleGroupItem>
          </ToggleGroup>
          <label className="flex shrink-0 cursor-pointer items-center gap-1.5 whitespace-nowrap text-xs">
            <Checkbox checked={groupedMode} onCheckedChange={(v) => onGroupedModeChange(v === true)} />
            <span>合并同类</span>
          </label>
          <label className="flex shrink-0 cursor-pointer items-center gap-1.5 whitespace-nowrap text-xs">
            <Checkbox checked={hidePlaced} onCheckedChange={(v) => onHidePlacedChange(v === true)} />
            <span>隐藏已贴</span>
          </label>
          <label className="flex shrink-0 cursor-pointer items-center gap-1.5 whitespace-nowrap text-xs">
            <Checkbox checked={hideDnp} onCheckedChange={(v) => onHideDnpChange(v === true)} />
            <span>隐藏 DNP</span>
          </label>
        </div>

        <div className="flex shrink-0 items-center gap-2">
          <span className="whitespace-nowrap font-mono text-xs text-muted-foreground tabular-nums">
            {bomRows.length} 行 · 已贴 {assemblyProgress.done}/{assemblyProgress.total} (
            {assemblyProgress.pct}%)
          </span>
          <Button
            type="button"
            variant="outline"
            onClick={() => void handleCopyTsv()}
            title="复制当前筛选 BOM 为制表符格式（可直接粘贴到 Excel）"
          >
            <IconPlaceholder
              lucide="Copy"
              hugeicons="Copy01Icon"
              remixicon="RiFileCopyLine"
              className="size-3.5"
            />
            <span>复制表格</span>
          </Button>
        </div>
      </div>

      <ScrollArea type="auto" className="min-h-0 flex-1" viewportClassName="[&>div]:!block [&>div]:!w-full">
        {bomRows.length === 0 ? (
          <div className="py-16 text-center text-xs text-muted-foreground">
            无匹配当前筛选条件的元器件
          </div>
        ) : (
          <table className="w-full border-collapse text-xs">
            <thead className="sticky top-0 z-10 border-b border-border bg-muted/70 text-[11px] text-muted-foreground backdrop-blur-xs">
              <tr>
                <th className="w-10 px-2 py-1.5 text-center">备料</th>
                <th className="w-10 px-2 py-1.5 text-center">贴片</th>
                <th className="w-14 px-2 py-1.5 text-center">
                  {renderSortHeader("qty", "数量", "center")}
                </th>
                <th className="px-2 py-1.5 text-left">
                  {renderSortHeader("ref", "位号 (点击定位画布)")}
                </th>
                <th className="w-40 px-2 py-1.5 text-left">{renderSortHeader("val", "数值")}</th>
                <th className="w-44 px-2 py-1.5 text-left">
                  {renderSortHeader("footprint", "封装")}
                </th>
                <th className="w-14 px-2 py-1.5 text-center">面</th>
                <th className="w-36 px-2 py-1.5 text-left">器件类型 / 料号</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-border/70">
              {bomRows.map((row) => {
                const allPlaced = row.refs.every((r) => placedRefs.has(r));
                const allSourced = row.refs.every((r) => sourcedRefs.has(r));
                const extraInfo =
                  row.extraSample.PART_NUMBER ||
                  row.extraSample.MPN ||
                  row.extraSample.DEVICE ||
                  "";
                return (
                  <tr
                    key={row.key}
                    onClick={() => onSelectRow(row)}
                    className={cn(
                      "cursor-pointer transition-colors",
                      allPlaced
                        ? "bg-emerald-500/8 hover:bg-emerald-500/12"
                        : "hover:bg-muted/40"
                    )}
                  >
                    <td className="px-2 py-1.5 text-center" onClick={(e) => e.stopPropagation()}>
                      <Checkbox
                        checked={allSourced}
                        onCheckedChange={(v) => onToggleRefsSourced(row.refs, v === true)}
                      />
                    </td>
                    <td className="px-2 py-1.5 text-center" onClick={(e) => e.stopPropagation()}>
                      <Checkbox
                        checked={allPlaced}
                        onCheckedChange={(v) => onToggleRefsPlaced(row.refs, v === true)}
                      />
                    </td>
                    <td className="px-2 py-1.5 text-center font-mono">{row.refs.length}</td>
                    <td className="px-2 py-1.5">
                      <div className="flex flex-wrap gap-1">
                        {row.refs.map((rf) => (
                          <button
                            key={rf}
                            type="button"
                            onClick={(e) => {
                              e.stopPropagation();
                              onSelectRow(row, rf);
                            }}
                            className={cn(
                              "cursor-pointer border border-border bg-muted/40 px-1.5 py-0.5 font-mono text-[10px] hover:border-primary",
                              SHADCN_CONTROL_RADIUS,
                              placedRefs.has(rf) &&
                                "border-emerald-500/40 bg-emerald-500/10 line-through"
                            )}
                          >
                            {rf}
                          </button>
                        ))}
                      </div>
                    </td>
                    <td className="px-2 py-1.5 font-mono">
                      {row.val || "-"}
                      {row.isDnp && (
                        <Badge
                          variant="outline"
                          className="ml-1.5 px-1 text-[9px] text-amber-500"
                        >
                          DNP
                        </Badge>
                      )}
                    </td>
                    <td className="px-2 py-1.5 font-mono text-muted-foreground">
                      {row.footprint || "-"}
                    </td>
                    <td className="px-2 py-1.5 text-center font-mono">{row.layerLabel}</td>
                    <td className="px-2 py-1.5 font-mono text-[11px] text-muted-foreground">
                      {extraInfo || "-"}
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        )}
      </ScrollArea>
    </div>
  );
}
