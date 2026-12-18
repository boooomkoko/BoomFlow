import { useEffect, useMemo, useRef, useState } from "react";

import { IconPlaceholder } from "@/components/ui/icons/icon-placeholder";
import { Input } from "@/components/ui/input";
import { Popover, PopoverAnchor, PopoverContent } from "@/components/ui/popover";
import { ScrollArea } from "@/components/ui/scroll-area";
import { SHADCN_CONTROL_RADIUS, SHADCN_ITEM_RADIUS } from "@/features/boomflow/constants";
import { cn } from "@/lib/utils";

export interface SearchComboboxOption {
  value: string;
  label: string;
  searchKey?: string;
  meta?: string;
}

export interface SearchComboboxProps {
  /**
   * "free": input text IS the value (e.g. padstack name or catalog filter search).
   * "select": value is an option.value; typing searches options and closing snaps back to selected label.
   */
  mode?: "free" | "select";
  value: string;
  onChange: (next: string) => void;
  /** Optional custom handler when picking an option from the dropdown (overrides default onChange). */
  onSelectOption?: (option: SearchComboboxOption) => void;
  options: SearchComboboxOption[];
  placeholder?: string;
  emptyText?: string;
  chevronTitle?: string;
  clearTitle?: string;
  loading?: boolean;
  disabled?: boolean;
  openOnFocus?: boolean;
  openOnType?: boolean;
  showChevron?: boolean;
  showClear?: boolean;
  maxVisible?: number;
  className?: string;
  inputClassName?: string;
}

export function SearchCombobox({
  mode = "free",
  value,
  onChange,
  onSelectOption,
  options,
  placeholder,
  emptyText = "无匹配项",
  chevronTitle = "展开选项",
  clearTitle = "清空",
  loading = false,
  disabled = false,
  openOnFocus = true,
  openOnType = true,
  showChevron = true,
  showClear = true,
  maxVisible = 60,
  className,
  inputClassName
}: SearchComboboxProps) {
  const [open, setOpen] = useState(false);
  const [editing, setEditing] = useState(false);
  const [selectQuery, setSelectQuery] = useState("");
  const [activeIdx, setActiveIdx] = useState(0);
  const anchorRef = useRef<HTMLDivElement | null>(null);
  const inputRef = useRef<HTMLInputElement | null>(null);
  const itemRefs = useRef<(HTMLButtonElement | null)[]>([]);

  const selectedOption = useMemo(
    () => (mode === "select" && value ? options.find((o) => o.value === value) || null : null),
    [mode, value, options]
  );

  const displayValue = mode === "select" ? (editing ? selectQuery : selectedOption?.label ?? "") : value;

  const { visible, totalMatches } = useMemo(() => {
    if (!open) return { visible: [] as SearchComboboxOption[], totalMatches: 0 };

    const raw = (mode === "select" ? (editing ? selectQuery : "") : value).trim().toLowerCase();
    const shouldFilter =
      raw.length > 0 &&
      (mode === "select"
        ? editing
        : editing || !options.some((o) => (o.searchKey ?? o.label.toLowerCase()) === raw));

    if (!shouldFilter) {
      return {
        visible: options.slice(0, maxVisible),
        totalMatches: options.length
      };
    }

    const prefix: SearchComboboxOption[] = [];
    const sub: SearchComboboxOption[] = [];
    for (const opt of options) {
      const key = opt.searchKey ?? opt.label.toLowerCase();
      if (key.startsWith(raw)) prefix.push(opt);
      else if (key.includes(raw)) sub.push(opt);
    }
    const merged = [...prefix, ...sub];
    return {
      visible: merged.slice(0, maxVisible),
      totalMatches: merged.length
    };
  }, [open, mode, editing, selectQuery, value, options, maxVisible]);

  useEffect(() => {
    setActiveIdx(0);
  }, [displayValue, editing, open]);

  useEffect(() => {
    if (!open) return;
    itemRefs.current[activeIdx]?.scrollIntoView({ block: "nearest" });
  }, [activeIdx, open]);

  const closePopup = () => {
    setOpen(false);
    setEditing(false);
    setSelectQuery("");
  };

  const commitOption = (opt: SearchComboboxOption) => {
    if (onSelectOption) {
      onSelectOption(opt);
    } else {
      onChange(opt.value);
    }
    closePopup();
  };

  const canClear =
    showClear &&
    !disabled &&
    !loading &&
    (mode === "select" ? (editing && selectQuery.length > 0) || Boolean(value) : value.length > 0);
  const canToggleChevron = showChevron && !disabled;
  const chevronDisabled = options.length === 0 && !open;

  const rightPadClass =
    (canClear || loading) && canToggleChevron
      ? "pr-12"
      : canClear || loading || canToggleChevron
        ? "pr-7"
        : "";

  return (
    <Popover
      open={open}
      onOpenChange={(next) => {
        if (next) {
          setOpen(true);
        } else {
          closePopup();
        }
      }}
    >
      <PopoverAnchor asChild>
        <div ref={anchorRef} className={cn("relative flex items-center", className)}>
          <Input
            ref={inputRef}
            autoComplete="off"
            disabled={disabled}
            value={displayValue}
            onFocus={(e) => {
              if (openOnFocus && (options.length > 0 || mode === "select")) {
                setOpen(true);
              }
              if (mode === "select" && !editing && selectedOption) {
                e.currentTarget.select();
              }
            }}
            onClick={() => {
              if (openOnFocus && !open && (options.length > 0 || mode === "select")) {
                setOpen(true);
              }
            }}
            onChange={(e) => {
              const next = e.target.value;
              setEditing(true);
              if (mode === "select") {
                setSelectQuery(next);
              } else {
                onChange(next);
              }
              if (openOnType && (options.length > 0 || mode === "select")) {
                setOpen(true);
              }
            }}
            onKeyDown={(e) => {
              if (!open) {
                if (e.key === "ArrowDown" && (options.length > 0 || mode === "select")) {
                  e.preventDefault();
                  setOpen(true);
                } else if (e.key === "Escape" && mode === "free" && value) {
                  e.preventDefault();
                  e.stopPropagation();
                  onChange("");
                }
                return;
              }
              if (e.key === "ArrowDown") {
                e.preventDefault();
                if (visible.length > 0) setActiveIdx((i) => (i + 1) % visible.length);
              } else if (e.key === "ArrowUp") {
                e.preventDefault();
                if (visible.length > 0) setActiveIdx((i) => (i - 1 + visible.length) % visible.length);
              } else if (e.key === "Enter" && visible[activeIdx]) {
                e.preventDefault();
                commitOption(visible[activeIdx]);
              } else if (e.key === "Escape") {
                e.preventDefault();
                e.stopPropagation();
                closePopup();
              }
            }}
            placeholder={placeholder}
            className={cn("text-xs", rightPadClass, inputClassName)}
          />
          {(loading || canClear || canToggleChevron) && (
            <div className="absolute right-1 flex items-center gap-0.5">
              {loading && (
                <IconPlaceholder
                  lucide="Loader2"
                  hugeicons="Loading03Icon"
                  remixicon="RiLoader4Line"
                  className="size-3.5 animate-spin text-muted-foreground"
                />
              )}
              {canClear && (
                <button
                  type="button"
                  tabIndex={-1}
                  title={clearTitle}
                  onMouseDown={(e) => e.preventDefault()}
                  onClick={() => {
                    if (mode === "select") {
                      if (editing && selectQuery) {
                        setSelectQuery("");
                      } else {
                        onChange("");
                        setEditing(false);
                        setSelectQuery("");
                      }
                    } else {
                      onChange("");
                      setEditing(false);
                    }
                    inputRef.current?.focus();
                  }}
                  className={cn(
                    "inline-flex size-5 cursor-pointer items-center justify-center text-muted-foreground transition-colors hover:bg-muted hover:text-foreground",
                    SHADCN_CONTROL_RADIUS
                  )}
                >
                  <IconPlaceholder lucide="X" hugeicons="Cancel01Icon" remixicon="RiCloseLine" className="size-3" />
                </button>
              )}
              {canToggleChevron && (
                <button
                  type="button"
                  tabIndex={-1}
                  disabled={chevronDisabled}
                  title={chevronTitle}
                  onMouseDown={(e) => e.preventDefault()}
                  onClick={() => {
                    if (open) {
                      closePopup();
                    } else {
                      setEditing(false);
                      setSelectQuery("");
                      setOpen(true);
                      inputRef.current?.focus();
                    }
                  }}
                  className={cn(
                    "inline-flex size-5 cursor-pointer items-center justify-center text-muted-foreground transition-colors hover:bg-muted hover:text-foreground disabled:pointer-events-none disabled:opacity-40",
                    SHADCN_CONTROL_RADIUS
                  )}
                >
                  <IconPlaceholder
                    lucide="ChevronDown"
                    hugeicons="ArrowDown01Icon"
                    remixicon="RiArrowDownSLine"
                    className={cn("size-3.5 transition-transform", open && "rotate-180")}
                  />
                </button>
              )}
            </div>
          )}
        </div>
      </PopoverAnchor>
      <PopoverContent
        align="start"
        sideOffset={4}
        onOpenAutoFocus={(e) => e.preventDefault()}
        onInteractOutside={(e) => {
          if (anchorRef.current?.contains(e.target as Node)) {
            e.preventDefault();
          }
        }}
        className="w-(--radix-popover-trigger-width) min-w-[180px] gap-0 overflow-hidden p-1"
      >
        {visible.length === 0 ? (
          <div className="px-2 py-3 text-center text-[11px] text-muted-foreground">{emptyText}</div>
        ) : (
          <>
            <ScrollArea viewportClassName="max-h-52 [&>div]:!block [&>div]:!w-full [&>div]:!min-w-0">
              <div className="space-y-0.5">
                {visible.map((opt, idx) => {
                  const isSelected =
                    mode === "select"
                      ? opt.value === value
                      : value.trim().toLowerCase() === opt.label.toLowerCase();
                  const isActive = idx === activeIdx;
                  return (
                    <button
                      key={opt.value}
                      ref={(el) => {
                        itemRefs.current[idx] = el;
                      }}
                      type="button"
                      onMouseDown={(e) => e.preventDefault()}
                      onMouseEnter={() => setActiveIdx(idx)}
                      onClick={() => commitOption(opt)}
                      className={cn(
                        "flex w-full cursor-pointer items-center justify-between gap-2 px-2 py-1 text-left font-mono text-xs transition-colors",
                        SHADCN_ITEM_RADIUS,
                        isActive ? "bg-accent text-accent-foreground" : "text-popover-foreground hover:bg-accent/60"
                      )}
                    >
                      <span className="min-w-0 flex-1 truncate">{opt.label}</span>
                      {(opt.meta || isSelected) && (
                        <span className="flex shrink-0 items-center gap-1.5 text-[10px] text-muted-foreground tabular-nums">
                          {opt.meta && <span>{opt.meta}</span>}
                          {isSelected && (
                            <IconPlaceholder
                              lucide="Check"
                              hugeicons="Tick02Icon"
                              remixicon="RiCheckLine"
                              className="size-3.5 text-primary"
                            />
                          )}
                        </span>
                      )}
                    </button>
                  );
                })}
              </div>
            </ScrollArea>
            {totalMatches > visible.length && (
              <div className="border-t border-border/70 px-2 pt-1 pb-0.5 text-[10px] text-muted-foreground">
                显示前 {visible.length} / {totalMatches} 项，输入关键词继续筛选
              </div>
            )}
          </>
        )}
      </PopoverContent>
    </Popover>
  );
}
