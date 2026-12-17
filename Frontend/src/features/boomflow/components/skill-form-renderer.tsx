import { useState, useMemo, useCallback } from "react";
import { useTranslation } from "react-i18next";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Textarea } from "@/components/ui/textarea";
import { Checkbox } from "@/components/ui/checkbox";
import { Label } from "@/components/ui/label";
import { Badge } from "@/components/ui/badge";
import { Progress } from "@/components/ui/progress";
import { ScrollArea } from "@/components/ui/scroll-area";
import { Slider } from "@/components/ui/slider";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue
} from "@/components/ui/select";
import { cn } from "@/lib/utils";
import {
  SHADCN_CONTROL_RADIUS,
  SHADCN_PANEL_RADIUS
} from "@/features/boomflow/constants";
import type { SkillFormLayoutMode } from "@/features/boomflow/stores/custom-skill-store";
import type {
  FormFieldDef,
  FormGroupDef,
  FormPopupOption,
  FormTextDef,
  VirtualFormInstance,
  VirtualFormSchema
} from "@/features/boomflow/types";

const CELL_W = 9;
const CELL_H = 19;
const EMPTY_SELECT_SENTINEL = "__bf_empty_select__";

export interface SkillFormDispatchEvent {
  curField: string | null;
  curValue: unknown;
  curValueInt?: number | null;
  doneState?: number;
  allFields: Record<string, unknown>;
  listSelections: Record<string, string[]>;
}

interface SkillFormRendererProps {
  form?: VirtualFormInstance | null;
  previewSchema?: VirtualFormSchema | null;
  layoutMode: SkillFormLayoutMode;
  busy?: boolean;
  onDispatch?: (event: SkillFormDispatchEvent) => void;
  onClose?: (allFields: Record<string, unknown>, listSelections: Record<string, string[]>) => void;
}

function isTruthySkillBool(raw: unknown): boolean {
  if (raw === null || raw === undefined || raw === false || raw === 0) {
    return false;
  }
  if (typeof raw === "string") {
    const s = raw.trim().toLowerCase();
    if (s === "" || s === "0" || s === "false" || s === "nil" || s === "off" || s === "no") {
      return false;
    }
  }
  return Boolean(raw);
}

function coerceFieldValueForSkill(field: FormFieldDef, raw: unknown): unknown {
  if (raw === null || raw === undefined) {
    if (field.kind === "checkbox" || field.kind === "radio") return false;
    return "";
  }
  if (field.kind === "checkbox" || field.kind === "radio") {
    return isTruthySkillBool(raw);
  }
  if (field.kind === "intfillin" || field.kind === "slider") {
    if (typeof raw === "number" && Number.isFinite(raw)) return Math.trunc(raw);
    const n = parseInt(String(raw).trim(), 10);
    return Number.isFinite(n) ? n : 0;
  }
  if (field.kind === "realfillin") {
    if (typeof raw === "number" && Number.isFinite(raw)) return raw;
    const n = parseFloat(String(raw).trim());
    return Number.isFinite(n) ? n : 0.0;
  }
  return String(raw);
}

function formatInputValue(raw: unknown, decimalPlaces?: number | null): string {
  if (raw === null || raw === undefined) return "";
  if (typeof raw === "boolean") return raw ? "t" : "";
  if (typeof raw === "number" && Number.isFinite(raw) && typeof decimalPlaces === "number" && decimalPlaces >= 0) {
    // Eliminate IEEE-754 trailing noise like 25.400000000000002 while keeping clean precision
    return String(Number(raw.toFixed(Math.min(decimalPlaces, 8))));
  }
  return String(raw);
}

function isPrimaryButton(field: FormFieldDef, defaultButton?: string | null): boolean {
  if (defaultButton && field.name.toLowerCase() === defaultButton.toLowerCase()) {
    return true;
  }
  const key = `${field.name} ${field.label}`.toLowerCase();
  return (
    key.includes("apply") ||
    key.includes("ok") ||
    key.includes("run") ||
    key.includes("execute") ||
    key.includes("应用") ||
    key.includes("确定") ||
    key.includes("执行")
  );
}

function isDestructiveButton(field: FormFieldDef): boolean {
  const key = `${field.name} ${field.label}`.toLowerCase();
  return key.includes("delete") || key.includes("remove") || key.includes("删除");
}

export function SkillFormRenderer({
  form,
  previewSchema,
  layoutMode,
  busy = false,
  onDispatch,
  onClose
}: SkillFormRendererProps) {
  const { t } = useTranslation("custom-skill");
  const isPreview = !form && Boolean(previewSchema);
  const schema = form?.schema ?? previewSchema ?? null;

  const [draft, setDraft] = useState<{
    snapshot: VirtualFormInstance | VirtualFormSchema | null;
    values: Record<string, unknown>;
    listSelections: Record<string, string[]>;
    dirty: Record<string, boolean>;
  }>({
    snapshot: null,
    values: {},
    listSelections: {},
    dirty: {}
  });
  const [tabState, setTabState] = useState<{ snapshot: unknown; tab: string }>({
    snapshot: null,
    tab: "0"
  });

  const currentSnapshot: VirtualFormInstance | VirtualFormSchema | null = form ?? previewSchema ?? null;

  const baseValues = useMemo<Record<string, unknown>>(() => {
    if (form) {
      return form.values;
    }
    if (previewSchema) {
      const defaults: Record<string, unknown> = {};
      for (const f of previewSchema.fields) {
        if (f.defaultValue !== null && f.defaultValue !== undefined) {
          defaults[f.name] = f.defaultValue;
        }
      }
      return defaults;
    }
    return {};
  }, [form, previewSchema]);

  const baseListSelections = useMemo<Record<string, string[]>>(
    () => (form ? form.listSelections : {}),
    [form]
  );

  const localValues = useMemo<Record<string, unknown>>(
    () => (draft.snapshot === currentSnapshot ? { ...baseValues, ...draft.values } : baseValues),
    [baseValues, draft, currentSnapshot]
  );

  const localListSelections = useMemo<Record<string, string[]>>(
    () =>
      draft.snapshot === currentSnapshot
        ? { ...baseListSelections, ...draft.listSelections }
        : baseListSelections,
    [baseListSelections, draft, currentSnapshot]
  );

  const dirtyTextFields = useMemo<Record<string, boolean>>(
    () => (draft.snapshot === currentSnapshot ? draft.dirty : {}),
    [draft, currentSnapshot]
  );

  const safeActiveTab = useMemo(() => {
    if (!schema || schema.tabs.length === 0) return "0";
    // Honor user tab click on current snapshot first; otherwise honor Allegro activeTab hint
    if (tabState.snapshot === currentSnapshot) {
      const idx = Number(tabState.tab);
      if (Number.isFinite(idx) && idx >= 0 && idx < schema.tabs.length) {
        return tabState.tab;
      }
    }
    if (form?.activeTab) {
      const hint = form.activeTab.trim();
      const numIdx = Number(hint);
      if (Number.isFinite(numIdx) && numIdx >= 0 && numIdx < schema.tabs.length) {
        return String(Math.trunc(numIdx));
      }
      const byTitle = schema.tabs.findIndex(
        (tab) => tab.title.toLowerCase() === hint.toLowerCase()
      );
      if (byTitle >= 0) {
        return String(byTitle);
      }
    }
    const idx = Number(tabState.tab);
    return Number.isFinite(idx) && idx >= 0 && idx < schema.tabs.length ? tabState.tab : "0";
  }, [schema, tabState, currentSnapshot, form]);

  const setActiveTab = useCallback(
    (nextTab: string) => {
      setTabState({ snapshot: currentSnapshot, tab: nextTab });
    },
    [currentSnapshot]
  );

  const updateDraft = useCallback(
    (patch: {
      values?: Record<string, unknown>;
      listSelections?: Record<string, string[]>;
      dirty?: Record<string, boolean>;
    }) => {
      setDraft((prev) => {
        const same = prev.snapshot === currentSnapshot;
        return {
          snapshot: currentSnapshot,
          values: patch.values ? { ...(same ? prev.values : {}), ...patch.values } : same ? prev.values : {},
          listSelections: patch.listSelections
            ? { ...(same ? prev.listSelections : {}), ...patch.listSelections }
            : same
              ? prev.listSelections
              : {},
          dirty: patch.dirty ? { ...(same ? prev.dirty : {}), ...patch.dirty } : same ? prev.dirty : {}
        };
      });
    },
    [currentSnapshot]
  );

  const buildNormalizedAllFields = useCallback(
    (overrides?: Record<string, unknown>): Record<string, unknown> => {
      const merged = { ...localValues, ...(overrides ?? {}) };
      if (!schema) return merged;
      const result: Record<string, unknown> = {};
      for (const f of schema.fields) {
        if (f.kind === "button" || f.kind === "unsupported" || f.kind === "text") {
          continue;
        }
        if (f.name in merged) {
          result[f.name] = coerceFieldValueForSkill(f, merged[f.name]);
        }
      }
      // Preserve any extra dynamic keys returned by Allegro
      for (const [k, v] of Object.entries(merged)) {
        if (!(k in result)) {
          result[k] = v;
        }
      }
      return result;
    },
    [localValues, schema]
  );

  const getFieldEditable = useCallback(
    (field: FormFieldDef): boolean => {
      if (form && field.name in form.editable) {
        return Boolean(form.editable[field.name]);
      }
      return !field.disabled;
    },
    [form]
  );

  const getFieldVisible = useCallback(
    (field: FormFieldDef): boolean => {
      if (form && field.name in form.visible) {
        return Boolean(form.visible[field.name]);
      }
      return true;
    },
    [form]
  );

  const getPopupOptions = useCallback(
    (field: FormFieldDef): FormPopupOption[] => {
      if (form?.dynamicPopups[field.name]?.length) {
        return form.dynamicPopups[field.name];
      }
      if (field.popupName && schema?.popups[field.popupName]?.length) {
        return schema.popups[field.popupName];
      }
      return [];
    },
    [form, schema]
  );

  const getListItems = useCallback(
    (field: FormFieldDef): string[] => {
      return form?.lists[field.name] ?? [];
    },
    [form]
  );

  const emitEvent = useCallback(
    (
      curField: string | null,
      curValue: unknown,
      curValueInt: number | null | undefined,
      nextValues?: Record<string, unknown>,
      nextListSel?: Record<string, string[]>
    ) => {
      if (isPreview || !onDispatch) return;
      onDispatch({
        curField,
        curValue,
        curValueInt: curValueInt ?? null,
        doneState: 0,
        allFields: buildNormalizedAllFields(nextValues),
        listSelections: nextListSel ?? localListSelections
      });
    },
    [isPreview, onDispatch, buildNormalizedAllFields, localListSelections]
  );

  const handleTextChange = (field: FormFieldDef, nextText: string) => {
    updateDraft({
      values: { [field.name]: nextText },
      dirty: { [field.name]: true }
    });
  };

  const commitTextField = (field: FormFieldDef) => {
    if (!dirtyTextFields[field.name]) return;
    updateDraft({ dirty: { [field.name]: false } });
    const coerced = coerceFieldValueForSkill(field, localValues[field.name]);
    const intVal =
      field.kind === "intfillin" && typeof coerced === "number" ? Math.trunc(coerced) : null;
    emitEvent(field.name, coerced, intVal, { [field.name]: coerced });
  };

  const handleCheckboxToggle = (field: FormFieldDef, checked: boolean) => {
    updateDraft({ values: { [field.name]: checked } });
    emitEvent(field.name, checked, checked ? 1 : 0, { [field.name]: checked });
  };

  const handleRadioSelect = (field: FormFieldDef) => {
    const patch: Record<string, unknown> = { [field.name]: true };
    if (schema && field.radioGroup) {
      for (const sibling of schema.fields) {
        if (sibling.kind === "radio" && sibling.radioGroup === field.radioGroup && sibling.name !== field.name) {
          patch[sibling.name] = false;
        }
      }
    }
    updateDraft({ values: patch });
    emitEvent(field.name, true, 1, patch);
  };

  const handlePopupSelect = (field: FormFieldDef, val: string) => {
    const actualVal = val === EMPTY_SELECT_SENTINEL ? "" : val;
    updateDraft({ values: { [field.name]: actualVal } });
    emitEvent(field.name, actualVal, null, { [field.name]: actualVal });
  };

  const handleListItemClick = (field: FormFieldDef, item: string, index: number) => {
    const prevSel = localListSelections[field.name] ?? [];
    let nextFieldSel: string[];
    if (field.multiselect) {
      if (prevSel.includes(item)) {
        nextFieldSel = prevSel.filter((x) => x !== item);
      } else {
        nextFieldSel = [...prevSel, item];
      }
    } else {
      nextFieldSel = [item];
    }
    const nextAllSel = { ...localListSelections, [field.name]: nextFieldSel };
    updateDraft({
      values: { [field.name]: item },
      listSelections: { [field.name]: nextFieldSel }
    });
    emitEvent(field.name, item, index, { [field.name]: item }, nextAllSel);
  };

  const handleButtonClick = (field: FormFieldDef) => {
    emitEvent(field.name, true, 1);
  };

  const renderControl = (field: FormFieldDef, inFlowMode: boolean, flowFallbackLabel?: string) => {
    const editable = getFieldEditable(field);
    const disabled = busy || !editable;
    const val = localValues[field.name];

    switch (field.kind) {
      case "strfillin":
      case "intfillin":
      case "realfillin": {
        const isNum = field.kind === "intfillin" || field.kind === "realfillin";
        const runtimeDecimal = form?.decimals?.[field.name] ?? field.decimal ?? null;
        const isEditing = Boolean(dirtyTextFields[field.name]);
        return (
          <Input
            type={isNum ? "number" : "text"}
            step={field.kind === "realfillin" ? "any" : field.kind === "intfillin" ? "1" : undefined}
            min={field.min ?? undefined}
            max={field.max ?? undefined}
            value={
              field.kind === "realfillin" && !isEditing
                ? formatInputValue(val, runtimeDecimal)
                : formatInputValue(val)
            }
            disabled={disabled}
            title={field.info ?? field.name}
            className={cn(
              "h-8 text-xs",
              !editable && "bg-muted/60 text-muted-foreground",
              inFlowMode && "w-full"
            )}
            onChange={(e) => handleTextChange(field, e.target.value)}
            onBlur={() => commitTextField(field)}
            onKeyDown={(e) => {
              if (e.key === "Enter") {
                e.currentTarget.blur();
              }
            }}
          />
        );
      }

      case "textedit":
        return (
          <Textarea
            value={formatInputValue(val)}
            disabled={disabled}
            title={field.info ?? field.name}
            className={cn(
              "h-full min-h-[72px] resize-none text-xs font-mono",
              !editable && "bg-muted/60 text-muted-foreground"
            )}
            onChange={(e) => handleTextChange(field, e.target.value)}
            onBlur={() => commitTextField(field)}
          />
        );

      case "button": {
        const variant = isDestructiveButton(field)
          ? "destructive"
          : isPrimaryButton(field, form?.defaultButton)
            ? "default"
            : "outline";
        const isNarrowBtn = !inFlowMode && field.width <= 4;
        return (
          <Button
            type="button"
            size="sm"
            variant={variant}
            disabled={disabled}
            title={field.info ?? field.name}
            className={cn(
              "h-8 truncate text-xs",
              isNarrowBtn ? "px-1.5" : "px-3",
              !inFlowMode && "w-full"
            )}
            onClick={() => handleButtonClick(field)}
          >
            {field.label || field.name}
          </Button>
        );
      }

      case "checkbox": {
        const checked = isTruthySkillBool(val);
        const trimmedLabel = field.label.trim();
        const displayLabel = trimmedLabel || (inFlowMode ? flowFallbackLabel || field.name : "");
        return (
          <label
            className={cn(
              "inline-flex select-none items-center gap-2 text-xs leading-none",
              disabled ? "cursor-not-allowed opacity-60" : "cursor-pointer"
            )}
            title={field.info ?? flowFallbackLabel ?? field.name}
          >
            <Checkbox
              checked={checked}
              disabled={disabled}
              onCheckedChange={(next) => handleCheckboxToggle(field, Boolean(next))}
            />
            {displayLabel ? <span className="whitespace-nowrap">{displayLabel}</span> : null}
          </label>
        );
      }

      case "radio": {
        const checked = isTruthySkillBool(val);
        const trimmedLabel = field.label.trim();
        const displayLabel = trimmedLabel || (inFlowMode ? flowFallbackLabel || field.name : "");
        return (
          <label
            className={cn(
              "inline-flex select-none items-center gap-2 text-xs leading-none",
              disabled ? "cursor-not-allowed opacity-60" : "cursor-pointer"
            )}
            title={field.info ?? flowFallbackLabel ?? field.name}
          >
            <input
              type="radio"
              name={`vf_radio_${form?.formId ?? "preview"}_${field.radioGroup ?? field.name}`}
              checked={checked}
              disabled={disabled}
              onChange={() => handleRadioSelect(field)}
              className="size-3.5 accent-primary"
            />
            {displayLabel ? <span className="whitespace-nowrap">{displayLabel}</span> : null}
          </label>
        );
      }

      case "popup": {
        const options = getPopupOptions(field);
        const curStr = formatInputValue(val);
        const matchedOpt = options.find((o) => o.value === curStr || o.label === curStr);
        const selectVal = matchedOpt
          ? matchedOpt.value === ""
            ? EMPTY_SELECT_SENTINEL
            : matchedOpt.value
          : curStr
            ? curStr
            : undefined;
        return (
          <Select
            value={selectVal}
            disabled={disabled || options.length === 0}
            onValueChange={(next) => handlePopupSelect(field, next)}
          >
            <SelectTrigger size="sm" className="h-8 w-full text-xs" title={field.info ?? field.name}>
              <SelectValue placeholder={options.length ? t("selectPlaceholder") : t("emptyPopup")} />
            </SelectTrigger>
            <SelectContent>
              {options.map((opt, idx) => (
                <SelectItem
                  key={`${opt.value}-${idx}`}
                  value={opt.value === "" ? EMPTY_SELECT_SENTINEL : opt.value}
                  className="text-xs"
                >
                  {opt.label}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        );
      }

      case "list": {
        const items = getListItems(field);
        const selected = localListSelections[field.name] ?? [];
        return (
          <div
            className={cn(
              "flex flex-col overflow-hidden border bg-background",
          SHADCN_CONTROL_RADIUS,
              inFlowMode ? "h-44 w-full" : "h-full w-full"
            )}
            title={field.info ?? field.name}
          >
            <div className="flex items-center justify-between border-b bg-muted/40 px-2.5 py-1 text-[11px] text-muted-foreground">
              <span className="truncate font-medium">{field.label || field.name}</span>
              <span>
                {selected.length}/{items.length}
                {field.multiselect ? ` · ${t("multiSelect")}` : ""}
              </span>
            </div>
            <ScrollArea
              className="min-h-0 flex-1"
              viewportClassName="[&>div]:!block"
            >
              <div className="p-1">
              {items.length === 0 ? (
                <div className="flex h-full items-center justify-center px-2 py-4 text-xs text-muted-foreground">
                  {isPreview ? t("previewListPlaceholder") : t("emptyList")}
                </div>
              ) : (
                <div className="space-y-0.5">
                  {items.map((item, idx) => {
                    const isSel = selected.includes(item);
                    return (
                      <button
                        key={`${item}-${idx}`}
                        type="button"
                        disabled={disabled}
                        onClick={() => handleListItemClick(field, item, idx)}
                        className={cn(
                          "flex w-full items-center justify-between px-2 py-1 text-left font-mono text-xs transition-colors",
                      SHADCN_CONTROL_RADIUS,
                          isSel
                            ? "bg-primary text-primary-foreground"
                            : "hover:bg-muted text-foreground",
                          disabled && "cursor-not-allowed opacity-60"
                        )}
                      >
                        <span className="truncate">{item}</span>
                        {isSel ? <span className="ml-2 text-[10px] opacity-80">✓</span> : null}
                      </button>
                    );
                  })}
                </div>
              )}
              </div>
            </ScrollArea>
          </div>
        );
      }

      case "slider": {
        const min = field.min ?? 0;
        const max = field.max ?? 100;
        const num = typeof val === "number" ? val : Number(val) || min;
        return (
          <div className="flex items-center gap-2 pt-1.5">
            <Slider
              value={[Math.min(max, Math.max(min, num))]}
              min={min}
              max={max}
              step={1}
              disabled={disabled}
              onValueChange={(vals) => {
                const v = vals[0] ?? min;
                updateDraft({ values: { [field.name]: v } });
              }}
              onValueCommit={(vals) => {
                const v = vals[0] ?? min;
                emitEvent(field.name, v, Math.trunc(v), { [field.name]: v });
              }}
            />
            <span className="w-8 text-right font-mono text-xs text-muted-foreground">{num}</span>
          </div>
        );
      }

      case "progress": {
        const num = Math.min(100, Math.max(0, Number(val) || 0));
        return (
          <div className="pt-2">
            <Progress value={num} />
          </div>
        );
      }

      case "color":
        return (
          <div
            className={cn("h-6 w-full border bg-primary/20", SHADCN_CONTROL_RADIUS)}
            title={field.info ?? field.name}
          />
        );

      case "text":
        return (
          <span className="inline-block truncate text-xs text-foreground">
            {formatInputValue(val) || field.label}
          </span>
        );

      case "unsupported":
      default:
        return (
          <div className={cn("flex h-full min-h-[36px] w-full flex-col items-center justify-center border border-dashed border-amber-500/50 bg-amber-500/5 px-2 py-1 text-center text-[11px] text-amber-700 dark:text-amber-400", SHADCN_CONTROL_RADIUS)}>
            <span className="font-medium">{field.rawType || "UNSUPPORTED"}</span>
            <span className="truncate text-[10px] opacity-80">{field.name}</span>
          </div>
        );
    }
  };

  // Classic Grid Canvas Renderer (renders a specific tab or the whole flat form)
  const renderGridSurface = (
    surfaceGroups: FormGroupDef[],
    surfaceTexts: FormTextDef[],
    surfaceFields: FormFieldDef[],
    fallbackW: number,
    fallbackH: number
  ) => {
    let maxW = fallbackW;
    let maxH = fallbackH;
    for (const g of surfaceGroups) {
      maxW = Math.max(maxW, g.x + g.width + 2);
      maxH = Math.max(maxH, g.y + g.height + 2);
    }
    for (const f of surfaceFields) {
      maxW = Math.max(maxW, f.x + Math.max(f.width, 8) + 2);
      maxH = Math.max(maxH, f.y + Math.max(f.height, 2) + 2);
    }
    for (const txt of surfaceTexts) {
      maxW = Math.max(maxW, txt.x + Math.max(txt.text.length, 6) + 2);
      maxH = Math.max(maxH, txt.y + 3);
    }

    const cellW = maxW > 70 ? 7.5 : CELL_W;
    const canvasWidth = Math.max(320, Math.round(maxW * cellW));
    const canvasHeight = Math.max(180, maxH * CELL_H);

    return (
      <ScrollArea orientation="horizontal" className="w-full max-w-full pb-1">
        <div
          className={cn("relative border bg-card/50", SHADCN_PANEL_RADIUS)}
          style={{ width: `${canvasWidth}px`, height: `${canvasHeight}px` }}
        >
          {/* Groups (render 1-row groups as horizontal dividers) */}
          {surfaceGroups.map((g, idx) =>
            g.height <= 1 ? (
              <div
                key={`grp-${idx}-${g.title}`}
                className="pointer-events-none absolute z-0 border-t border-border/80"
                style={{
                  left: `${Math.max(4, Math.round(g.x * cellW))}px`,
                  top: `${Math.max(6, g.y * CELL_H + 8)}px`,
                  width: `${Math.max(80, Math.round(g.width * cellW))}px`
                }}
              />
            ) : (
              <div
                key={`grp-${idx}-${g.title}`}
                className={cn("pointer-events-none absolute z-0 border border-border/80 bg-muted/15", SHADCN_PANEL_RADIUS)}
                style={{
                  left: `${Math.max(4, Math.round(g.x * cellW))}px`,
                  top: `${Math.max(6, g.y * CELL_H)}px`,
                  width: `${Math.max(80, Math.round(g.width * cellW))}px`,
                  height: `${Math.max(48, g.height * CELL_H)}px`
                }}
              >
                {g.title ? (
                  <span className={cn("absolute -top-2.5 left-3 bg-background px-1.5 text-[11px] font-medium text-muted-foreground", SHADCN_CONTROL_RADIUS)}>
                    {g.title}
                  </span>
                ) : null}
              </div>
            )
          )}

          {/* Static / dynamic texts */}
          {surfaceTexts.map((txt, idx) => {
            const dynamicText =
              txt.name && localValues[txt.name] !== undefined && localValues[txt.name] !== null
                ? formatInputValue(localValues[txt.name])
                : txt.text;
            return (
              <div
                key={`txt-${idx}`}
                className={cn(
                  "pointer-events-none absolute z-10 flex items-center whitespace-nowrap text-xs text-foreground/90",
                  txt.bold && "font-semibold"
                )}
                style={{
                  left: `${Math.round(txt.x * cellW)}px`,
                  top: `${txt.y * CELL_H + 5}px`,
                  height: "22px"
                }}
              >
                {dynamicText}
              </div>
            );
          })}

          {/* Interactive fields */}
          {surfaceFields.map((field) => {
            if (!getFieldVisible(field)) return null;
            const isAutoWidth = field.kind === "checkbox" || field.kind === "radio";
            const isBlankCheck = isAutoWidth && field.label.trim() === "";
            const isTallControl =
              field.kind === "list" ||
              field.kind === "textedit" ||
              field.kind === "unsupported";
            const minWidthPx = isBlankCheck
              ? 20
              : field.kind === "button"
                ? field.width <= 3
                  ? 32
                  : 68
                : 54;
            const widthPx = Math.max(Math.round(field.width * cellW), minWidthPx);
            const heightPx = isTallControl
              ? Math.max(72, field.height * CELL_H)
              : 32;

            return (
              <div
                key={field.name}
                className="absolute z-10 flex items-center"
                style={{
                  left: `${Math.round(field.x * cellW)}px`,
                  top: `${field.y * CELL_H}px`,
                  width: isAutoWidth ? undefined : `${widthPx}px`,
                  minWidth: isAutoWidth ? `${widthPx}px` : undefined,
                  height: `${heightPx}px`
                }}
              >
                {renderControl(field, false)}
              </div>
            );
          })}
        </div>
      </ScrollArea>
    );
  };

  // Modern Flow Layout Renderer (auto-groups fields into cards and pairs adjacent labels)
  const renderFlowSurface = (
    surfaceGroups: FormGroupDef[],
    surfaceTexts: FormTextDef[],
    surfaceFields: FormFieldDef[]
  ) => {
    const visibleFields = surfaceFields.filter(getFieldVisible);

    // Pair nearest left-side TEXT on same row as field label, or right-side button for blank checkboxes
    const pairedTextIdx = new Set<number>();
    const fieldLabelMap = new Map<string, string>();
    const blankCheckLabelMap = new Map<string, string>();
    for (const f of visibleFields) {
      if ((f.kind === "checkbox" || f.kind === "radio") && f.label.trim() === "") {
        let bestBtnLabel: string | null = null;
        let bestDist = Infinity;
        for (const other of visibleFields) {
          if (other.kind === "button" && Math.abs(other.y - f.y) <= 1 && other.x > f.x) {
            const dist = other.x - f.x;
            if (dist < bestDist && other.label.trim()) {
              bestDist = dist;
              bestBtnLabel = other.label.trim();
            }
          }
        }
        if (bestBtnLabel) {
          blankCheckLabelMap.set(f.name, bestBtnLabel);
        }
        continue;
      }
      if (f.kind === "button" || f.kind === "checkbox" || f.kind === "radio") continue;
      let bestIdx = -1;
      let bestDist = Infinity;
      surfaceTexts.forEach((txt, idx) => {
        if (pairedTextIdx.has(idx)) return;
        if (Math.abs(txt.y - f.y) <= 1 && txt.x < f.x) {
          const dist = f.x - txt.x;
          if (dist < bestDist) {
            bestDist = dist;
            bestIdx = idx;
          }
        }
      });
      if (bestIdx >= 0) {
        pairedTextIdx.add(bestIdx);
        fieldLabelMap.set(f.name, surfaceTexts[bestIdx].text.replace(/[:：]\s*$/, ""));
      }
    }

    const assignedFieldNames = new Set<string>();
    const groupBuckets = surfaceGroups.map((g) => {
      const members = visibleFields.filter((f) => {
        const inside =
          f.x >= g.x - 1 &&
          f.x <= g.x + g.width + 1 &&
          f.y >= g.y - 1 &&
          f.y <= g.y + g.height + 1;
        if (inside) assignedFieldNames.add(f.name);
        return inside;
      });
      return { group: g, fields: members };
    });

    const ungroupedFields = visibleFields.filter((f) => !assignedFieldNames.has(f.name));
    const standaloneTexts = surfaceTexts.filter((_, idx) => !pairedTextIdx.has(idx));

    const renderFieldGrid = (items: FormFieldDef[]) => {
      const nonButtons = items.filter((f) => f.kind !== "button");
      const buttons = items.filter((f) => f.kind === "button");
      return (
        <div className="space-y-3">
          {nonButtons.length > 0 ? (
            <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
              {nonButtons.map((f) => {
                const fullWidth =
                  f.kind === "list" || f.kind === "textedit" || f.kind === "unsupported";
                const lbl = fieldLabelMap.get(f.name);
                return (
                  <div
                    key={f.name}
                    className={cn("space-y-1.5", fullWidth && "sm:col-span-2")}
                  >
                    {lbl ? (
                      <Label className="text-xs text-muted-foreground">{lbl}</Label>
                    ) : f.kind !== "checkbox" && f.kind !== "radio" && f.kind !== "list" ? (
                      <Label className="text-xs text-muted-foreground">{f.label || f.name}</Label>
                    ) : null}
                    {renderControl(f, true, blankCheckLabelMap.get(f.name))}
                  </div>
                );
              })}
            </div>
          ) : null}
          {buttons.length > 0 ? (
            <div className="flex flex-wrap items-center gap-2 pt-1">
              {buttons.map((b) => (
                <div key={b.name}>{renderControl(b, true)}</div>
              ))}
            </div>
          ) : null}
        </div>
      );
    };

    return (
      <div className="space-y-3">
        {groupBuckets.map((bucket, idx) => (
          <div
            key={`flow-grp-${idx}`}
            className={cn("space-y-3 border bg-card/60 p-3.5", SHADCN_PANEL_RADIUS)}
          >
            {bucket.group.title ? (
              <div className="text-xs font-semibold text-foreground">{bucket.group.title}</div>
            ) : null}
            {renderFieldGrid(bucket.fields)}
          </div>
        ))}
        {standaloneTexts.length > 0 ? (
          <div className={cn("space-y-1 border bg-muted/20 p-3 text-xs text-muted-foreground", SHADCN_PANEL_RADIUS)}>
            {standaloneTexts.map((txt, idx) => (
              <div key={`st-${idx}`} className={cn(txt.bold && "font-semibold text-foreground")}>
                {txt.text}
              </div>
            ))}
          </div>
        ) : null}
        {ungroupedFields.length > 0 ? (
          <div className={cn("border bg-card/60 p-3.5", SHADCN_PANEL_RADIUS)}>
            {renderFieldGrid(ungroupedFields)}
          </div>
        ) : null}
      </div>
    );
  };

  const tabContentData = useMemo(() => {
    if (!schema) return null;
    const hasTabs = schema.tabs.length > 0;
    const outerGroups = schema.groups.filter((g) => g.tabIndex == null);
    const outerTexts = schema.texts.filter((tItem) => tItem.tabIndex == null);
    const outerFields = schema.fields.filter((f) => f.tabIndex == null);
    return { hasTabs, outerGroups, outerTexts, outerFields };
  }, [schema]);

  if (!schema || !tabContentData) {
    return null;
  }

  const effectiveTitle = form?.title || schema.title;

  return (
    <div className={cn("min-w-0 w-full space-y-3 overflow-hidden border bg-background shadow-sm", SHADCN_PANEL_RADIUS)}>
      {/* Virtual Form Window Titlebar */}
      <div className="flex flex-wrap items-center justify-between gap-2 border-b bg-muted/35 px-4 py-2.5">
        <div className="flex min-w-0 items-center gap-2">
          <span className="truncate text-sm font-semibold">{effectiveTitle}</span>
          {isPreview ? (
            <Badge variant="secondary" className="text-[10px]">
              {t("offlinePreviewBadge")}
            </Badge>
          ) : (
            <Badge variant="default" className="text-[10px]">
              {t("liveConnectedBadge")}
            </Badge>
          )}
          {form?.formId ? (
            <span className="font-mono text-[11px] text-muted-foreground">#{form.formId}</span>
          ) : null}
        </div>
        <div className="flex items-center gap-2">
          {!isPreview && onClose ? (
            <Button
              type="button"
              size="sm"
              variant="ghost"
              disabled={busy}
              className="h-7 px-2 text-xs text-muted-foreground hover:text-foreground"
              onClick={() => onClose(buildNormalizedAllFields(), localListSelections)}
            >
              {t("closeForm")}
            </Button>
          ) : null}
        </div>
      </div>

      {/* Unsupported controls notice */}
      {schema.unsupportedFields.length > 0 ? (
        <div className={cn("mx-4 border border-amber-500/40 bg-amber-500/10 px-3 py-2 text-xs text-amber-800 dark:text-amber-300", SHADCN_CONTROL_RADIUS)}>
          {t("unsupportedControlsHint", { list: schema.unsupportedFields.join(", ") })}
        </div>
      ) : null}

      {/* Form Body */}
      <div className="px-4 pb-4">
        {tabContentData.hasTabs ? (
          <div className="space-y-3">
            <Tabs value={safeActiveTab} onValueChange={setActiveTab}>
              <TabsList>
                {schema.tabs.map((tab) => (
                  <TabsTrigger key={tab.index} value={String(tab.index)} className="text-xs">
                    {tab.title}
                  </TabsTrigger>
                ))}
              </TabsList>
              {schema.tabs.map((tab) => {
                const tabGroups = schema.groups.filter((g) => g.tabIndex === tab.index);
                const tabTexts = schema.texts.filter((x) => x.tabIndex === tab.index);
                const tabFields = schema.fields.filter((f) => f.tabIndex === tab.index);
                return (
                  <TabsContent key={tab.index} value={String(tab.index)} className="mt-3">
                    {layoutMode === "classic"
                      ? renderGridSurface(tabGroups, tabTexts, tabFields, tab.width, tab.height)
                      : renderFlowSurface(tabGroups, tabTexts, tabFields)}
                  </TabsContent>
                );
              })}
            </Tabs>

            {/* Outer controls outside TABSET (e.g. bottom Close / OK buttons) */}
            {(tabContentData.outerFields.length > 0 || tabContentData.outerTexts.length > 0) ? (
              <div className="flex flex-wrap items-center justify-end gap-2 border-t pt-3">
                {tabContentData.outerTexts.map((txt, idx) => (
                  <span key={`ot-${idx}`} className="mr-auto text-xs text-muted-foreground">
                    {txt.text}
                  </span>
                ))}
                {tabContentData.outerFields.filter(getFieldVisible).map((field) => (
                  <div key={field.name}>{renderControl(field, true)}</div>
                ))}
              </div>
            ) : null}
          </div>
        ) : layoutMode === "classic" ? (
          renderGridSurface(
            schema.groups,
            schema.texts,
            schema.fields,
            schema.width,
            schema.height
          )
        ) : (
          renderFlowSurface(schema.groups, schema.texts, schema.fields)
        )}
      </div>

      {/* Status bar (axlFormMsg) */}
      {form?.statusMessage ? (
        <div className="flex items-center justify-between border-t bg-muted/25 px-4 py-2 text-xs text-muted-foreground">
          <span className="truncate">{form.statusMessage}</span>
        </div>
      ) : null}
    </div>
  );
}
