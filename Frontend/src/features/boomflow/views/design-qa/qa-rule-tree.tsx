import { memo, useState } from "react";
import { useTranslation } from "react-i18next";

import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader } from "@/components/ui/card";
import { Checkbox } from "@/components/ui/checkbox";
import {
  Collapsible,
  CollapsibleContent,
  CollapsibleTrigger
} from "@/components/ui/collapsible";
import { IconPlaceholder } from "@/components/ui/icons/icon-placeholder";
import { ScrollArea } from "@/components/ui/scroll-area";
import { SHADCN_CONTROL_RADIUS } from "@/features/boomflow/constants";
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
      return <span className="mx-0.5 size-2 shrink-0 rounded-full bg-muted-foreground/35" />;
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
    <Card size="sm" className="h-full min-h-0 gap-0 pb-0">
      <CardHeader className="border-b">
        <Button
          type="button"
          size="sm"
          variant={selectedRuleId === null ? "secondary" : "ghost"}
          onClick={() => onSelectRule(null)}
          className="w-full justify-between"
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
            className="font-mono tabular-nums"
          >
            {totalActive}
          </Badge>
        </Button>
      </CardHeader>

      <CardContent className="flex min-h-0 flex-1 flex-col px-0">
        <ScrollArea className="min-h-0 flex-1" viewportClassName="[&>div]:!block">
          <div className="space-y-3 p-3">
            {CATEGORIES.map((cat) => {
              const catRules = FP_QA_RULES.filter((r) => r.category === cat);
              const allChecked = catRules.every((r) => enabledRuleIds.has(r.id));
              const someChecked = catRules.some((r) => enabledRuleIds.has(r.id));
              const isOpen = !collapsed[cat];
              const catActive = catRules.reduce(
                (sum, r) => sum + (resultsByRule[r.id]?.activeCount ?? 0),
                0
              );

              return (
                <Collapsible
                  key={cat}
                  open={isOpen}
                  onOpenChange={(nextOpen) =>
                    setCollapsed((prev) => ({ ...prev, [cat]: !nextOpen }))
                  }
                  className="space-y-1"
                >
                  <div className="flex items-center justify-between gap-2 px-1">
                    <div className="flex min-w-0 items-center gap-2">
                      <Checkbox
                        checked={allChecked ? true : someChecked ? "indeterminate" : false}
                        disabled={running}
                        onCheckedChange={(checked) => onToggleCategory(cat, checked === true)}
                      />
                      <CollapsibleTrigger asChild>
                        <button
                          type="button"
                          className="flex min-w-0 items-center gap-1 text-xs font-semibold text-foreground transition-colors hover:text-primary"
                        >
                          <IconPlaceholder
                            lucide={isOpen ? "ChevronDown" : "ChevronRight"}
                            hugeicons={isOpen ? "ArrowDown01Icon" : "ArrowRight01Icon"}
                            remixicon={isOpen ? "RiArrowDownSLine" : "RiArrowRightSLine"}
                            className="size-3.5 shrink-0 text-muted-foreground"
                          />
                          <span className="truncate">{t(`categories.${cat}`)}</span>
                        </button>
                      </CollapsibleTrigger>
                    </div>
                    {catActive > 0 && (
                      <Badge
                        variant="outline"
                        className="border-amber-500/40 bg-amber-500/10 font-mono tabular-nums text-amber-600 dark:text-amber-300"
                      >
                        {catActive}
                      </Badge>
                    )}
                  </div>

                  <CollapsibleContent className="space-y-0.5 pl-1">
                    {catRules.map((rule) => {
                      const res = resultsByRule[rule.id];
                      const isSelected = selectedRuleId === rule.id;
                      const isThisRunning = runningRuleId === rule.id;
                      const enabled = enabledRuleIds.has(rule.id);

                      return (
                        <div
                          key={rule.id}
                          className={cn(
                            "group flex items-center gap-2 px-2 py-0.5 transition-colors",
                            SHADCN_CONTROL_RADIUS,
                            isSelected
                              ? "bg-secondary text-secondary-foreground"
                              : "hover:bg-muted/60",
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
                                isSelected ? "font-medium text-foreground" : "text-foreground/90"
                              )}
                            >
                              {t(`rules.${rule.id}.name`)}
                            </span>
                          </button>

                          <div className="flex shrink-0 items-center gap-1">
                            <Button
                              size="icon-xs"
                              variant="ghost"
                              disabled={running}
                              title={t("rerunSingle")}
                              onClick={(e) => {
                                e.stopPropagation();
                                onRunSingleRule(rule.id);
                              }}
                              className="pointer-events-none opacity-0 transition-opacity group-hover:pointer-events-auto group-hover:opacity-100 focus-visible:pointer-events-auto focus-visible:opacity-100"
                            >
                              <IconPlaceholder
                                lucide="RefreshCw"
                                hugeicons="Refresh01Icon"
                                remixicon="RiRefreshLine"
                              />
                            </Button>
                            {res && (
                              <span
                                className={cn(
                                  "min-w-5 text-right font-mono text-xs tabular-nums",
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
                          </div>
                        </div>
                      );
                    })}
                  </CollapsibleContent>
                </Collapsible>
              );
            })}
          </div>
        </ScrollArea>
      </CardContent>
    </Card>
  );
});
