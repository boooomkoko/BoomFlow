import { useMemo, useState } from "react";
import { useTranslation } from "react-i18next";

import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { IconPlaceholder } from "@/components/ui/icons/icon-placeholder";
import { Input } from "@/components/ui/input";
import { ScrollArea } from "@/components/ui/scroll-area";
import { ToggleGroup, ToggleGroupItem } from "@/components/ui/toggle-group";
import { SHADCN_ITEM_RADIUS, SHADCN_PANEL_RADIUS } from "@/features/boomflow/constants";
import type { AutoRefDesItemResult } from "@/features/boomflow/generated";
import { cn } from "@/lib/utils";

type StatusFilter = "all" | "clean" | "inside" | "omitted" | "fallback" | "issues" | "skipped";

interface AutoRefDesResultsPanelProps {
  items: AutoRefDesItemResult[];
  selectedRefdes: string | null;
  allegroReady: boolean;
  onFocusItem: (item: AutoRefDesItemResult) => void;
  onDragItem: (item: AutoRefDesItemResult) => void;
}

function statusBadgeVariant(
  item: AutoRefDesItemResult
): "default" | "secondary" | "destructive" | "outline" {
  if (item.status === "unplaced" || item.hasCrossing) return "destructive";
  if (item.status === "placed_clean" || item.status === "angle_fixed") return "default";
  if (item.status === "placed_inside" || item.status === "fallback_center") return "secondary";
  return "outline";
}

export function AutoRefDesResultsPanel({
  items,
  selectedRefdes,
  allegroReady,
  onFocusItem,
  onDragItem
}: AutoRefDesResultsPanelProps) {
  const { t } = useTranslation("auto-refdes");
  const [query, setQuery] = useState("");
  const [filter, setFilter] = useState<StatusFilter>("all");

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase();
    return items.filter((item) => {
      if (q) {
        const hit =
          item.refdes.toLowerCase().includes(q) ||
          item.symName.toLowerCase().includes(q) ||
          item.side.toLowerCase().includes(q);
        if (!hit) return false;
      }
      switch (filter) {
        case "clean":
          return item.status === "placed_clean" || item.status === "angle_fixed";
        case "inside":
          return item.status === "placed_inside";
        case "omitted":
          return item.status === "omitted_silk";
        case "fallback":
          return item.status === "fallback_center";
        case "issues":
          return item.status === "unplaced" || item.hasCrossing || item.hasAmbiguity || item.exceedsBody;
        case "skipped":
          return item.status.startsWith("skipped_");
        default:
          return true;
      }
    });
  }, [items, query, filter]);

  return (
    <div className="flex min-h-0 flex-1 flex-col gap-2">
      {/* Search Row (default tier because Input is present) */}
      <div className="flex items-center gap-2">
        <Input
          value={query}
          onChange={(e) => setQuery(e.target.value)}
          placeholder={t("results.searchPlaceholder")}
          className="flex-1"
        />
        {query && (
          <Button type="button" variant="outline" size="icon" onClick={() => setQuery("")}>
            <IconPlaceholder
              lucide="X"
              hugeicons="Cancel01Icon"
              remixicon="RiCloseLine"
              className="size-4"
            />
          </Button>
        )}
      </div>

      {/* Filter Strip (uniform sm tier) */}
      <div className="flex items-center justify-between gap-2">
        <ScrollArea orientation="horizontal" className="min-w-0 flex-1 pb-1">
          <ToggleGroup
            type="single"
            size="sm"
            variant="outline"
            value={filter}
            onValueChange={(v) => {
              if (v) setFilter(v as StatusFilter);
            }}
            className="w-max"
          >
            <ToggleGroupItem value="all">{t("results.filterAll")}</ToggleGroupItem>
            <ToggleGroupItem value="clean">{t("results.filterClean")}</ToggleGroupItem>
            <ToggleGroupItem value="omitted">{t("results.filterOmitted")}</ToggleGroupItem>
            <ToggleGroupItem value="inside">{t("results.filterInside")}</ToggleGroupItem>
            <ToggleGroupItem value="fallback">{t("results.filterFallback")}</ToggleGroupItem>
            <ToggleGroupItem value="issues">{t("results.filterIssues")}</ToggleGroupItem>
            <ToggleGroupItem value="skipped">{t("results.filterSkipped")}</ToggleGroupItem>
          </ToggleGroup>
        </ScrollArea>
        <Badge variant="outline" className="shrink-0 font-mono text-xs">
          {filtered.length} / {items.length}
        </Badge>
      </div>

      {/* Results List */}
      <ScrollArea
        className={cn("min-h-0 flex-1 border border-border", SHADCN_PANEL_RADIUS)}
        viewportClassName="[&>div]:!block"
      >
        <div className="flex flex-col gap-1 p-1.5">
          {filtered.length === 0 ? (
            <div className="py-10 text-center text-xs text-muted-foreground">
              {t("results.empty")}
            </div>
          ) : (
            filtered.slice(0, 600).map((item) => {
              const isSelected = item.refdes === selectedRefdes;
              return (
                <div
                  key={`${item.targetLayer}:${item.refdes}`}
                  className={cn(
                    "flex w-full items-center justify-between gap-2 border px-2.5 py-1.5 text-left text-xs transition-colors",
                    SHADCN_ITEM_RADIUS,
                    isSelected
                      ? "border-primary bg-primary/10 text-foreground"
                      : "border-transparent bg-muted/25 hover:border-border hover:bg-muted/50"
                  )}
                >
                  <button
                    type="button"
                    onClick={() => onFocusItem(item)}
                    className="min-w-0 flex-1 text-left"
                  >
                    <div className="flex flex-wrap items-center gap-1.5">
                      <span className="font-mono font-semibold text-foreground">{item.refdes}</span>
                      <Badge variant="outline" className="font-mono text-[10px]">
                        {item.side}
                      </Badge>
                      <Badge variant={statusBadgeVariant(item)} className="text-[10px]">
                        {t(`results.status.${item.status}`)}
                      </Badge>
                      {item.createdMissing && (
                        <Badge variant="secondary" className="text-[10px]">
                          {t("results.flags.restored")}
                        </Badge>
                      )}
                      {item.hasCrossing && (
                        <Badge variant="destructive" className="text-[10px]">
                          {t("results.flags.crossing")}
                        </Badge>
                      )}
                      {item.hasAmbiguity && (
                        <Badge
                          variant="outline"
                          className="text-[10px] text-amber-600 dark:text-amber-400"
                        >
                          {t("results.flags.ambiguity")}
                        </Badge>
                      )}
                      {item.exceedsBody && (
                        <Badge
                          variant="outline"
                          className="text-[10px] text-amber-600 dark:text-amber-400"
                        >
                          {t("results.flags.overflow")}
                        </Badge>
                      )}
                    </div>
                    <div className="mt-0.5 truncate text-[11px] text-muted-foreground">
                      {item.symName}
                    </div>
                  </button>

                  <div className="flex shrink-0 items-center gap-2">
                    <div className="text-right font-mono text-[11px] text-muted-foreground">
                      {item.status === "omitted_silk" ? (
                        <div>{t("results.omittedMeta")}</div>
                      ) : (
                        <>
                          <div>
                            {Math.round(item.oldRotation)}° → {Math.round(item.newRotation)}°
                            {item.newFontSizeLabel && <span> · {item.newFontSizeLabel}</span>}
                            {(item.newTextBlock === 0 || item.newTextBlock !== item.oldTextBlock) && (
                              <span>
                                {" · "}TB#{item.oldTextBlock}→
                                {item.newTextBlock === 0 ? t("font.newTbTag") : `#${item.newTextBlock}`}
                              </span>
                            )}
                          </div>
                          <div>
                            {item.distanceMil.toFixed(1)} / Δ{item.movedMil.toFixed(0)} mil
                          </div>
                        </>
                      )}
                    </div>
                    <Button
                      type="button"
                      size="icon-xs"
                      variant="ghost"
                      disabled={!allegroReady}
                      title={t("results.dragInAllegro")}
                      onClick={() => onDragItem(item)}
                    >
                      <IconPlaceholder
                        lucide="Crosshair"
                        hugeicons="Target01Icon"
                        remixicon="RiCrosshair2Line"
                        className="size-3.5"
                      />
                    </Button>
                  </div>
                </div>
              );
            })
          )}
        </div>
      </ScrollArea>
    </div>
  );
}
