import { Fragment } from "react";
import { useTranslation } from "react-i18next";

import { Badge } from "@/components/ui/badge";
import { IconPlaceholder } from "@/components/ui/icons/icon-placeholder";
import { Input } from "@/components/ui/input";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import {
  getFlatCombineMode,
  removeTermFromQuery,
  toggleFlatCombineMode,
  type FilterTerm,
  type ParsedMultiKeywordQuery
} from "@/features/boomflow/lib/multi-keyword-filter";
import { cn } from "@/lib/utils";

export interface MultiKeywordSearchInputProps {
  value: string;
  onChange: (next: string) => void;
  placeholder: string;
  minWidth?: number;
  className?: string;
  /** Optional search scope toggle ("visible" = displayed table columns only, "all" = all properties incl. hidden). */
  searchScope?: "visible" | "all";
  onToggleSearchScope?: () => void;
}

/**
 * Pure shadcn/ui search `<Input>` with inline clear (`X`), optional scope toggle (`显示列`/`全部`),
 * and syntax-help (`i`) popover. Drops directly into any native `default`-tier toolbar row.
 */
export function MultiKeywordSearchInput({
  value,
  onChange,
  placeholder,
  minWidth = 120,
  className,
  searchScope,
  onToggleSearchScope
}: MultiKeywordSearchInputProps) {
  const { t } = useTranslation("capture-property-manager");
  const hasScopeToggle = Boolean(searchScope && onToggleSearchScope);
  const rightPaddingClass = hasScopeToggle
    ? value
      ? "pr-24"
      : "pr-20"
    : value
      ? "pr-12"
      : "pr-7";

  return (
    <div className={cn("relative min-w-0 flex-1", className)} style={{ minWidth }}>
      <IconPlaceholder
        lucide="Search"
        hugeicons="Search01Icon"
        remixicon="RiSearchLine"
        className="pointer-events-none absolute top-1/2 left-2.5 size-3.5 -translate-y-1/2 text-muted-foreground"
      />
      <Input
        value={value}
        onChange={(e) => onChange(e.target.value)}
        placeholder={placeholder}
        className={cn("pl-8 text-xs", rightPaddingClass)}
      />
      <div className="absolute top-1/2 right-1.5 flex -translate-y-1/2 items-center gap-0.5">
        {value ? (
          <button
            type="button"
            onClick={() => onChange("")}
            className="inline-flex size-5 items-center justify-center rounded-sm text-muted-foreground hover:bg-accent hover:text-foreground"
            aria-label={t("searchClearAria")}
            title={t("searchClearAria")}
          >
            <IconPlaceholder
              lucide="X"
              hugeicons="Cancel01Icon"
              remixicon="RiCloseLine"
              className="size-3.5"
            />
          </button>
        ) : null}
        {hasScopeToggle ? (
          <button
            type="button"
            onClick={onToggleSearchScope}
            className={cn(
              "inline-flex items-center rounded-sm px-1.5 py-0.5 text-[10px] font-medium leading-none transition-colors",
              searchScope === "all"
                ? "bg-primary/15 text-primary hover:bg-primary/25"
                : "bg-muted text-muted-foreground hover:bg-accent hover:text-foreground"
            )}
            title={
              searchScope === "all"
                ? t("searchScopeAllHint")
                : t("searchScopeVisibleHint")
            }
          >
            {searchScope === "all" ? t("searchScopeAll") : t("searchScopeVisible")}
          </button>
        ) : null}
        <Popover modal={false}>
          <PopoverTrigger asChild>
            <button
              type="button"
              className="inline-flex size-5 items-center justify-center rounded-sm text-muted-foreground/75 hover:bg-accent hover:text-foreground"
              aria-label={t("searchSyntaxHelpTitle")}
              title={t("searchSyntaxHelpTitle")}
            >
              <IconPlaceholder
                lucide="Info"
                hugeicons="InformationCircleIcon"
                remixicon="RiInformationLine"
                className="size-3.5"
              />
            </button>
          </PopoverTrigger>
          <PopoverContent align="end" className="w-80 space-y-2 p-3 text-xs">
            <div className="font-medium text-foreground">{t("searchSyntaxHelpTitle")}</div>
            <div className="space-y-1.5 text-[11px] text-muted-foreground">
              <div className="flex items-start gap-2">
                <code className="shrink-0 rounded bg-muted px-1.5 py-0.5 font-mono text-[10px] text-foreground">
                  10k 0402
                </code>
                <span>{t("searchSyntaxAnd")}</span>
              </div>
              <div className="flex items-start gap-2">
                <code className="shrink-0 rounded bg-muted px-1.5 py-0.5 font-mono text-[10px] text-foreground">
                  0402 | 0603
                </code>
                <span>{t("searchSyntaxOr")}</span>
              </div>
              <div className="flex items-start gap-2">
                <code className="shrink-0 rounded bg-muted px-1.5 py-0.5 font-mono text-[10px] text-foreground">
                  -NC / !DNP
                </code>
                <span>{t("searchSyntaxNot")}</span>
              </div>
              <div className="flex items-start gap-2">
                <code className="shrink-0 rounded bg-muted px-1.5 py-0.5 font-mono text-[10px] text-foreground">
                  fp:0402 val:10k
                </code>
                <span>{t("searchSyntaxField")}</span>
              </div>
              <div className="flex items-start gap-2">
                <code className="shrink-0 rounded bg-muted px-1.5 py-0.5 font-mono text-[10px] text-foreground">
                  =10k / =R1
                </code>
                <span>{t("searchSyntaxExact")}</span>
              </div>
              <div className="flex items-start gap-2">
                <code className="shrink-0 rounded bg-muted px-1.5 py-0.5 font-mono text-[10px] text-foreground">
                  &quot;100 nF&quot;
                </code>
                <span>{t("searchSyntaxQuote")}</span>
              </div>
              {hasScopeToggle ? (
                <p className="border-t pt-1.5 text-[10px] leading-relaxed text-muted-foreground">
                  {t("searchScopeHelpNote")}
                </p>
              ) : null}
            </div>
          </PopoverContent>
        </Popover>
      </div>
    </div>
  );
}

export interface MultiKeywordFilterChipsProps {
  parsed: ParsedMultiKeywordQuery;
  onChangeQuery: (next: string) => void;
  className?: string;
}

function formatTermChipLabel(
  term: FilterTerm,
  excludePrefix: string
): string {
  const core = term.exact ? `=${term.value}` : term.value;
  const scoped = term.field ? `${term.field}:${core}` : core;
  return term.negated ? `${excludePrefix} ${scoped}` : scoped;
}

/**
 * Compact active multi-keyword filter chip strip rendered below the toolbar ONLY when
 * multiple keywords or advanced operators (OR / NOT / column / exact) are active.
 * Uses pure flex-wrap + native shadcn `<Badge>` across all 6 themes.
 */
export function MultiKeywordFilterChips({
  parsed,
  onChangeQuery,
  className
}: MultiKeywordFilterChipsProps) {
  const { t } = useTranslation("capture-property-manager");

  if (!parsed.isAdvanced || parsed.branches.length === 0) {
    return null;
  }

  const flatMode = getFlatCombineMode(parsed);
  const excludePrefix = t("searchChipExclude");
  const orLabel = t("searchChipOr");

  return (
    <div className={cn("flex min-w-0 flex-wrap items-center gap-1 text-[11px]", className)}>
      {flatMode ? (
        <button
          type="button"
          onClick={() => {
            const next = toggleFlatCombineMode(parsed);
            if (next !== null) onChangeQuery(next);
          }}
          title={t("searchToggleCombineHint")}
          className="inline-flex items-center gap-1 rounded-sm border border-border bg-muted/60 px-1.5 py-0.5 text-[10px] font-medium text-muted-foreground transition-colors hover:bg-accent hover:text-foreground"
        >
          <span>{flatMode === "and" ? t("searchModeAnd") : t("searchModeOr")}</span>
          <IconPlaceholder
            lucide="ArrowLeftRight"
            hugeicons="ArrowLeftRightIcon"
            remixicon="RiArrowLeftRightLine"
            className="size-2.5"
          />
        </button>
      ) : null}

      {parsed.branches.map((branch, bi) => (
        <Fragment key={`b-${bi}`}>
          {bi > 0 ? (
            <span className="px-0.5 text-[10px] font-medium text-muted-foreground">{orLabel}</span>
          ) : null}
          {branch.map((term, ti) => (
            <Badge
              key={`b-${bi}-t-${ti}-${term.raw}`}
              variant={term.negated ? "destructive" : term.field ? "outline" : "secondary"}
              className="gap-1 pr-1 font-mono text-[10px] font-normal"
            >
              <span className="max-w-40 truncate">
                {formatTermChipLabel(term, excludePrefix)}
              </span>
              <button
                type="button"
                onClick={() => onChangeQuery(removeTermFromQuery(parsed, bi, ti))}
                className="inline-flex size-3.5 items-center justify-center rounded-full opacity-70 hover:opacity-100"
                aria-label={t("searchRemoveChipAria", { term: term.raw })}
              >
                <IconPlaceholder
                  lucide="X"
                  hugeicons="Cancel01Icon"
                  remixicon="RiCloseLine"
                  className="size-2.5"
                />
              </button>
            </Badge>
          ))}
        </Fragment>
      ))}
    </div>
  );
}
