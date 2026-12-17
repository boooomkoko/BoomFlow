import { memo, useState } from "react";
import { useTranslation } from "react-i18next";

import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import { IconPlaceholder } from "@/components/ui/icons/icon-placeholder";
import { ScrollArea } from "@/components/ui/scroll-area";
import { SHADCN_ITEM_RADIUS, SHADCN_PANEL_RADIUS } from "@/features/boomflow/constants";
import type { DesignQaRuleResult } from "@/features/boomflow/generated";
import { cn } from "@/lib/utils";

import { FP_QA_RULES, QA_CATEGORIES, type QaCategoryId } from "./qa-presets";

interface QaRuleTreeProps {
  enabledRuleIds: Set<string>;
  selectedRuleId: string | null; // null = ALL
  runningRuleId: string | null;
  running: boolean;
  resultsByRule: Record<string, DesignQaRuleResult>;
  onSelectRule: (ruleId: string | null) => void;
  onToggleRule: (ruleId: string, enabled: boolean) => void;
  onToggleCategory: (cat: QaCategoryId, enabled: boolean) => void;
  onRunSingleRule: (ruleId: string) => void;
}

const CATEGORIES: readonly QaCategoryId[] = QA_CATEGORIES;

function StatusDot({ status, isRunning }: { status?: string; isRunning: boolean }) {
  if (isRunning) {
    return (
      <IconPlaceholder
        lucide="Loader2"
        hugeicons="Loading03Icon"
        remixicon="RiLoader4Line"
        className="size-3.5 shrink-0 animate-spin text-primary"
      />
    );
  }
  switch (status) {
    case "pass":
      return (
        <IconPlaceholder
          lucide="CheckCircle2"
          hugeicons="CheckmarkCircle02Icon"
          remixicon="RiCheckboxCircleLine"
          className="size-3.5 shrink-0 text-emerald-500"
        />
      );
    case "fail":
      return (
        <IconPlaceholder
          lucide="AlertCircle"
          hugeicons="AlertCircleIcon"
          remixicon="RiErrorWarningLine"
          className="size-3.5 shrink-0 text-destructive"
        />
      );
    case "warn":
      return (
        <IconPlaceholder
          lucide="AlertTriangle"
          hugeicons="Alert02Icon"
          remixicon="RiAlertLine"
          className="size-3.5 shrink-0 text-amber-500"
        />
      );
    case "error":
      return (
        <IconPlaceholder
          lucide="Ban"
          hugeicons="UnavailableIcon"
          remixicon="RiProhibitedLine"
          className="size-3.5 shrink-0 text-purple-500"
        />
      );
    default:
      return <span className="size-2 shrink-0 rounded-full bg-muted-foreground/35" />;
  }
}

export const QaRuleTree = memo(function QaRuleTree({
  enabledRuleIds,
  selectedRuleId,
  runningRuleId,
  running,
  resultsByRule,
  onSelectRule,
  onToggleRule,
  onToggleCategory,
  onRunSingleRule
}: QaRuleTreeProps) {
  const { t } = useTranslation("design-qa");
  const [collapsed, setCollapsed] = useState<Record<string, boolean>>({});

  const totalActive = Object.values(resultsByRule).reduce((acc, r) => acc + r.activeCount, 0);

  return (
    <div
      className={cn(
        "flex h-full min-h-0 flex-col border border-border/75 bg-card",
        SHADCN_PANEL_RADIUS
      )}
    >
      {/* All rules summary selector */}
      <div className="border-b border-border/60 p-2">
        <button
          type="button"
          onClick={() => onSelectRule(null)}
          className={cn(
            "flex w-full items-center justify-between gap-2 px-2.5 py-1.5 text-left text-xs font-medium transition-colors",
            SHADCN_ITEM_RADIUS,
            selectedRuleId === null
              ? "bg-primary/10 text-primary"
              : "text-foreground hover:bg-muted/60"
          )}
        >
          <span className="flex items-center gap-2">
            <IconPlaceholder
              lucide="Layers"
              hugeicons="Layers01Icon"
              remixicon="RiStackLine"
              className="size-3.5"
            />
            {t("categories.all")}
          </span>
          <Badge
            variant={totalActive > 0 ? "destructive" : "secondary"}
            className="h-5 px-1.5 font-mono text-[10px] tabular-nums"
          >
            {totalActive}
          </Badge>
        </button>
      </div>

      <ScrollArea className="min-h-0 flex-1">
        <div className="space-y-2 p-2">
          {CATEGORIES.map((cat) => {
            const catRules = FP_QA_RULES.filter((r) => r.category === cat);
            const allChecked = catRules.every((r) => enabledRuleIds.has(r.id));
            const someChecked = catRules.some((r) => enabledRuleIds.has(r.id));
            const isCollapsed = !!collapsed[cat];
            const catActive = catRules.reduce(
              (sum, r) => sum + (resultsByRule[r.id]?.activeCount ?? 0),
              0
            );

            return (
              <div key={cat} className="space-y-1">
                <div className="flex items-center justify-between gap-1.5 px-1 py-0.5">
                  <div className="flex min-w-0 items-center gap-1.5">
                    <Checkbox
                      checked={allChecked ? true : someChecked ? "indeterminate" : false}
                      disabled={running}
                      onCheckedChange={(checked) => onToggleCategory(cat, checked === true)}
                    />
                    <button
                      type="button"
                      onClick={() => setCollapsed((prev) => ({ ...prev, [cat]: !prev[cat] }))}
                      className="flex min-w-0 items-center gap-1 text-xs font-semibold text-foreground hover:text-primary"
                    >
                      <IconPlaceholder
                        lucide={isCollapsed ? "ChevronRight" : "ChevronDown"}
                        hugeicons={isCollapsed ? "ArrowRight01Icon" : "ArrowDown01Icon"}
                        remixicon={isCollapsed ? "RiArrowRightSLine" : "RiArrowDownSLine"}
                        className="size-3.5 shrink-0 text-muted-foreground"
                      />
                      <span className="truncate">{t(`categories.${cat}`)}</span>
                    </button>
                  </div>
                  {catActive > 0 && (
                    <Badge
                      variant="outline"
                      className="h-4 border-amber-500/40 bg-amber-500/10 px-1.5 font-mono text-[10px] text-amber-600 dark:text-amber-300"
                    >
                      {catActive}
                    </Badge>
                  )}
                </div>

                {!isCollapsed && (
                  <div className="space-y-0.5 pl-1">
                    {catRules.map((rule) => {
                      const res = resultsByRule[rule.id];
                      const isSelected = selectedRuleId === rule.id;
                      const isThisRunning = runningRuleId === rule.id;
                      const enabled = enabledRuleIds.has(rule.id);

                      return (
                        <div
                          key={rule.id}
                          className={cn(
                            "group flex items-center gap-1.5 px-1.5 py-1 transition-colors",
                            SHADCN_ITEM_RADIUS,
                            isSelected ? "bg-primary/10" : "hover:bg-muted/50",
                            !enabled && "opacity-55"
                          )}
                        >
                          <Checkbox
                            checked={enabled}
                            disabled={running}
                            onCheckedChange={(checked) => onToggleRule(rule.id, checked === true)}
                          />
                          <button
                            type="button"
                            onClick={() => onSelectRule(rule.id)}
                            title={t(`rules.${rule.id}.desc`)}
                            className="flex min-w-0 flex-1 items-center gap-1.5 text-left"
                          >
                            <StatusDot status={res?.status} isRunning={isThisRunning} />
                            <span
                              className={cn(
                                "truncate text-xs",
                                isSelected ? "font-medium text-primary" : "text-foreground"
                              )}
                            >
                              {t(`rules.${rule.id}.name`)}
                            </span>
                          </button>

                          <div className="flex shrink-0 items-center gap-1">
                            {res && (
                              <span
                                className={cn(
                                  "min-w-[20px] text-right font-mono text-[11px] tabular-nums",
                                  res.activeCount > 0
                                    ? res.status === "fail"
                                      ? "font-semibold text-destructive"
                                      : "font-semibold text-amber-600 dark:text-amber-400"
                                    : "text-muted-foreground"
                                )}
                              >
                                {res.status === "error" ? "!" : res.activeCount}
                              </span>
                            )}
                            <Button
                              size="icon-xs"
                              variant="ghost"
                              disabled={running}
                              title={t("rerunSingle")}
                              onClick={(e) => {
                                e.stopPropagation();
                                onRunSingleRule(rule.id);
                              }}
                              className="size-5 opacity-0 transition-opacity group-hover:opacity-100"
                            >
                              <IconPlaceholder
                                lucide="RefreshCw"
                                hugeicons="Refresh01Icon"
                                remixicon="RiRefreshLine"
                                className="size-3"
                              />
                            </Button>
                          </div>
                        </div>
                      );
                    })}
                  </div>
                )}
              </div>
            );
          })}
        </div>
      </ScrollArea>
    </div>
  );
});
