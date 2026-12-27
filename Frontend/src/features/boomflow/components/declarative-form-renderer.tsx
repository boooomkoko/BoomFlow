import { useMemo } from "react";
import { useTranslation } from "react-i18next";

import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import {
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from "@/components/ui/card";
import {
  Field,
  FieldDescription,
  FieldGroup,
  FieldLabel,
  FieldSet,
  FieldTitle,
} from "@/components/ui/field";
import { IconPlaceholder } from "@/components/ui/icons/icon-placeholder";
import { Input } from "@/components/ui/input";
import {
  Item,
  ItemActions,
  ItemContent,
  ItemDescription,
  ItemGroup,
  ItemTitle,
} from "@/components/ui/item";
import { RadioGroup, RadioGroupItem } from "@/components/ui/radio-group";
import { ScrollArea } from "@/components/ui/scroll-area";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { Switch } from "@/components/ui/switch";
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "@/components/ui/table";
import { Textarea } from "@/components/ui/textarea";
import type {
  DeclarativeFormSpecDto,
  FormFieldSpecDto,
  FormPredicateDto,
  PluginLocalizedTextDto,
  PluginPlanPreviewRowDto,
  ResultViewSpecDto,
} from "@/features/boomflow/api/extension-runtime-api";

const MAX_PREDICATE_DEPTH = 16;
const DEFAULT_LENGTH_UNITS = ["mil", "mm", "inch", "um", "cm"];

export function resolvePluginText(
  text: PluginLocalizedTextDto | string | null | undefined,
  lang: string,
  fallback = ""
): string {
  if (!text) return fallback;
  if (typeof text === "string") return text || fallback;
  const isZh = lang.toLowerCase().startsWith("zh");
  return (isZh ? text.zh || text.en : text.en || text.zh) || fallback;
}

/**
 * Pure bounded JSON predicate evaluator matching `plugin-core::form::evaluate_predicate`.
 * Zero eval / arbitrary code execution.
 */
export function evaluateFormPredicate(
  pred: FormPredicateDto | null | undefined,
  values: Record<string, unknown>,
  depth = 0
): boolean {
  if (!pred) return true;
  if (depth > MAX_PREDICATE_DEPTH) return false;

  switch (pred.op) {
    case "and":
      return Array.isArray(pred.conditions)
        ? pred.conditions.every((c) => evaluateFormPredicate(c, values, depth + 1))
        : false;
    case "or":
      return Array.isArray(pred.conditions)
        ? pred.conditions.some((c) => evaluateFormPredicate(c, values, depth + 1))
        : false;
    case "not":
      return !evaluateFormPredicate(pred.condition, values, depth + 1);
    case "eq":
      return values[pred.field] === pred.value;
    case "neq":
      return values[pred.field] !== pred.value;
    case "in":
      return Array.isArray(pred.value) && pred.value.includes(values[pred.field]);
    case "gt":
      return Number(values[pred.field]) > Number(pred.value);
    case "gte":
      return Number(values[pred.field]) >= Number(pred.value);
    case "lt":
      return Number(values[pred.field]) < Number(pred.value);
    case "lte":
      return Number(values[pred.field]) <= Number(pred.value);
    default:
      return false;
  }
}

export function buildDefaultFormValues(
  spec: DeclarativeFormSpecDto
): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const field of spec.fields) {
    if (field.defaultValue !== undefined) {
      out[field.key] = field.defaultValue;
    } else if (field.type === "toggle") {
      out[field.key] = false;
    } else if (field.type === "number") {
      out[field.key] = field.min ?? 0;
    } else if (field.type === "number-unit") {
      out[field.key] = {
        type: "length",
        value: field.min ?? 0,
        unit: field.unit || "mil",
      };
    } else if (field.type === "select" || field.type === "radio-card") {
      out[field.key] = field.options?.[0]?.value ?? "";
    } else {
      out[field.key] = "";
    }
  }
  return out;
}

interface DeclarativeFormRendererProps {
  spec: DeclarativeFormSpecDto;
  values: Record<string, unknown>;
  onChange: (key: string, nextValue: unknown) => void;
  disabled?: boolean;
  activePickField?: string | null;
  onStartPick?: (field: FormFieldSpecDto) => void;
  onCancelPick?: () => void;
  onPickFile?: (field: FormFieldSpecDto) => void;
}

export function DeclarativeFormRenderer({
  spec,
  values,
  onChange,
  disabled = false,
  activePickField = null,
  onStartPick,
  onCancelPick,
  onPickFile,
}: DeclarativeFormRendererProps) {
  const { t, i18n } = useTranslation(["home", "common"]);

  const visibleFields = useMemo(
    () =>
      spec.fields.filter((f) =>
        f.visibleWhen ? evaluateFormPredicate(f.visibleWhen, values) : true
      ),
    [spec.fields, values]
  );

  return (
    <FieldGroup>
      <FieldSet>
        {visibleFields.map((field) => {
          const label = resolvePluginText(field.label, i18n.language, field.key);
          const desc = resolvePluginText(field.description, i18n.language, "");
          const placeholder = resolvePluginText(field.placeholder, i18n.language, "");
          const isFieldDisabled =
            disabled ||
            (field.disabledWhen ? evaluateFormPredicate(field.disabledWhen, values) : false);
          const currentVal = values[field.key];

          if (field.type === "toggle") {
            return (
              <Item key={field.key} variant="outline" size="sm">
                <ItemContent className="min-w-0">
                  <ItemTitle>{label}</ItemTitle>
                  {desc ? <ItemDescription className="text-xs">{desc}</ItemDescription> : null}
                </ItemContent>
                <ItemActions>
                  <Switch
                    checked={Boolean(currentVal)}
                    disabled={isFieldDisabled}
                    onCheckedChange={(checked) => onChange(field.key, checked)}
                  />
                </ItemActions>
              </Item>
            );
          }

          if (field.type === "radio-card") {
            const strVal = String(currentVal ?? "");
            return (
              <Field key={field.key}>
                <FieldLabel>{label}</FieldLabel>
                {desc ? <FieldDescription>{desc}</FieldDescription> : null}
                <RadioGroup
                  value={strVal}
                  disabled={isFieldDisabled}
                  onValueChange={(next) => onChange(field.key, next)}
                  className="grid grid-cols-1 gap-2 sm:grid-cols-2"
                >
                  {(field.options ?? []).map((opt) => {
                    const optLabel = resolvePluginText(opt.label, i18n.language, opt.value);
                    const optDesc = resolvePluginText(opt.description, i18n.language, "");
                    const id = `pf-${field.key}-${opt.value}`;
                    return (
                      <FieldLabel key={opt.value} htmlFor={id} className="cursor-pointer">
                        <Field orientation="horizontal">
                          <RadioGroupItem value={opt.value} id={id} />
                          <div className="min-w-0 space-y-0.5">
                            <FieldTitle>{optLabel}</FieldTitle>
                            {optDesc ? <FieldDescription>{optDesc}</FieldDescription> : null}
                          </div>
                        </Field>
                      </FieldLabel>
                    );
                  })}
                </RadioGroup>
              </Field>
            );
          }

          if (field.type === "select") {
            const strVal = String(currentVal ?? "");
            return (
              <Field key={field.key}>
                <FieldLabel>{label}</FieldLabel>
                <Select
                  value={strVal}
                  disabled={isFieldDisabled}
                  onValueChange={(next) => onChange(field.key, next)}
                >
                  <SelectTrigger>
                    <SelectValue placeholder={placeholder || label} />
                  </SelectTrigger>
                  <SelectContent>
                    {(field.options ?? []).map((opt) => (
                      <SelectItem key={opt.value} value={opt.value}>
                        {resolvePluginText(opt.label, i18n.language, opt.value)}
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
                {desc ? <FieldDescription>{desc}</FieldDescription> : null}
              </Field>
            );
          }

          if (field.type === "number-unit") {
            const obj =
              currentVal && typeof currentVal === "object"
                ? (currentVal as { value?: number; unit?: string })
                : { value: Number(currentVal ?? 0), unit: field.unit || "mil" };
            const unitChoices = field.units && field.units.length > 0 ? field.units : DEFAULT_LENGTH_UNITS;
            const unit = obj.unit || field.unit || "mil";
            return (
              <Field key={field.key}>
                <FieldLabel>{label}</FieldLabel>
                {/* Native default tier row: Input + SelectTrigger */}
                <div className="flex items-center gap-2">
                  <Input
                    type="number"
                    min={field.min}
                    max={field.max}
                    step={field.step ?? "any"}
                    disabled={isFieldDisabled}
                    value={obj.value ?? 0}
                    onChange={(e) =>
                      onChange(field.key, {
                        type: "length",
                        value: Number(e.target.value),
                        unit,
                      })
                    }
                  />
                  <Select
                    value={unit}
                    disabled={isFieldDisabled}
                    onValueChange={(nextUnit) =>
                      onChange(field.key, {
                        type: "length",
                        value: Number(obj.value ?? 0),
                        unit: nextUnit,
                      })
                    }
                  >
                    <SelectTrigger className="w-24 shrink-0">
                      <SelectValue />
                    </SelectTrigger>
                    <SelectContent>
                      {unitChoices.map((u) => (
                        <SelectItem key={u} value={u}>
                          {u}
                        </SelectItem>
                      ))}
                    </SelectContent>
                  </Select>
                </div>
                {desc ? <FieldDescription>{desc}</FieldDescription> : null}
              </Field>
            );
          }

          if (field.type === "number") {
            return (
              <Field key={field.key}>
                <FieldLabel>{label}</FieldLabel>
                <Input
                  type="number"
                  min={field.min}
                  max={field.max}
                  step={field.step ?? "any"}
                  disabled={isFieldDisabled}
                  placeholder={placeholder}
                  value={currentVal === undefined || currentVal === null ? "" : String(currentVal)}
                  onChange={(e) => onChange(field.key, Number(e.target.value))}
                />
                {desc ? <FieldDescription>{desc}</FieldDescription> : null}
              </Field>
            );
          }

          if (field.type === "pick-in-canvas") {
            const isPicking = activePickField === field.key;
            return (
              <Field key={field.key}>
                <FieldLabel>{label}</FieldLabel>
                <div className="flex items-center gap-2">
                  <Input
                    value={String(currentVal ?? "")}
                    disabled={isFieldDisabled}
                    placeholder={placeholder || t("pluginTool.pickPlaceholder")}
                    onChange={(e) => onChange(field.key, e.target.value)}
                  />
                  {isPicking ? (
                    <Button
                      type="button"
                      variant="destructive"
                      onClick={() => onCancelPick?.()}
                    >
                      {t("common:cancel")}
                    </Button>
                  ) : (
                    <Button
                      type="button"
                      variant="outline"
                      disabled={isFieldDisabled}
                      onClick={() => onStartPick?.(field)}
                    >
                      <IconPlaceholder
                        lucide="Crosshair"
                        hugeicons="Target01Icon"
                        remixicon="RiCrosshair2Line"
                        aria-hidden="true"
                      />
                      <span>{t("pluginTool.pickInCanvas")}</span>
                    </Button>
                  )}
                </div>
                {desc ? <FieldDescription>{desc}</FieldDescription> : null}
              </Field>
            );
          }

          if (field.type === "file") {
            return (
              <Field key={field.key}>
                <FieldLabel>{label}</FieldLabel>
                <div className="flex items-center gap-2">
                  <Input
                    value={String(currentVal ?? "")}
                    disabled={isFieldDisabled}
                    placeholder={placeholder}
                    onChange={(e) => onChange(field.key, e.target.value)}
                  />
                  {onPickFile ? (
                    <Button
                      type="button"
                      variant="outline"
                      disabled={isFieldDisabled}
                      onClick={() => onPickFile(field)}
                    >
                      {t("pluginTool.browse")}
                    </Button>
                  ) : null}
                </div>
                {desc ? <FieldDescription>{desc}</FieldDescription> : null}
              </Field>
            );
          }

          if (field.type === "table") {
            const textValue =
              typeof currentVal === "string"
                ? currentVal
                : JSON.stringify(currentVal ?? [], null, 2);
            return (
              <Field key={field.key}>
                <FieldLabel>{label}</FieldLabel>
                <Textarea
                  rows={4}
                  disabled={isFieldDisabled}
                  placeholder={placeholder || "[]"}
                  className="font-mono text-xs"
                  value={textValue}
                  onChange={(e) => {
                    try {
                      onChange(field.key, JSON.parse(e.target.value));
                    } catch {
                      onChange(field.key, e.target.value);
                    }
                  }}
                />
                {desc ? <FieldDescription>{desc}</FieldDescription> : null}
              </Field>
            );
          }

          // text + EDA pickers (layer-picker, net-picker, refdes-picker, subclass-picker, capture-page-picker)
          const isEdaPicker = field.type !== "text";
          return (
            <Field key={field.key}>
              <FieldLabel className="flex items-center gap-1.5">
                <span>{label}</span>
                {isEdaPicker ? (
                  <Badge variant="outline" className="font-mono text-[10px]">
                    {field.type}
                  </Badge>
                ) : null}
              </FieldLabel>
              <Input
                value={String(currentVal ?? "")}
                disabled={isFieldDisabled}
                placeholder={placeholder}
                onChange={(e) => onChange(field.key, e.target.value)}
              />
              {desc ? <FieldDescription>{desc}</FieldDescription> : null}
            </Field>
          );
        })}
      </FieldSet>
    </FieldGroup>
  );
}

interface DeclarativeResultViewsProps {
  views: ResultViewSpecDto[];
  report: unknown;
  previewRows: PluginPlanPreviewRowDto[];
  logs: string[];
  onHighlightKeys?: (objectKeys: string[]) => void;
}

function unwrapReportPayload(raw: unknown): unknown {
  let cur: unknown = raw;
  for (let i = 0; i < 3; i += 1) {
    if (typeof cur === "string") {
      const trimmed = cur.trim();
      if (trimmed.startsWith("{") || trimmed.startsWith("[") || trimmed.startsWith("\"")) {
        try {
          cur = JSON.parse(trimmed);
          continue;
        } catch {
          break;
        }
      }
      break;
    }
    if (cur && typeof cur === "object" && !Array.isArray(cur)) {
      const rec = cur as Record<string, unknown>;
      if ("result" in rec && typeof rec.result !== "undefined" && !("rows" in rec) && !("summary" in rec)) {
        cur = rec.result;
        continue;
      }
      if ("ok" in rec && "data" in rec && rec.ok === true) {
        cur = rec.data;
        continue;
      }
    }
    break;
  }
  return cur;
}

function extractSummaryEntries(
  reportObj: Record<string, unknown> | null
): Array<[string, unknown]> {
  if (!reportObj) return [];
  if (
    reportObj.summary &&
    typeof reportObj.summary === "object" &&
    !Array.isArray(reportObj.summary)
  ) {
    return Object.entries(reportObj.summary as Record<string, unknown>);
  }
  return Object.entries(reportObj).filter(
    ([, v]) => v === null || typeof v !== "object"
  );
}

function extractTableRows(
  reportObj: Record<string, unknown> | null,
  preferredKey?: string
): Array<Record<string, unknown>> {
  if (!reportObj) return [];
  const candidateKeys = [
    ...(preferredKey ? [preferredKey] : []),
    "rows",
    "nets",
    "items",
    "parts",
    "pages",
    "findings",
    "results",
  ];
  for (const key of candidateKeys) {
    const val = reportObj[key];
    if (Array.isArray(val) && val.length > 0 && typeof val[0] === "object" && val[0] !== null) {
      return val as Array<Record<string, unknown>>;
    }
  }
  return [];
}

export function DeclarativeResultViews({
  views,
  report,
  previewRows,
  logs,
  onHighlightKeys,
}: DeclarativeResultViewsProps) {
  const { t, i18n } = useTranslation(["home"]);

  const unwrapped = useMemo(() => unwrapReportPayload(report), [report]);
  const reportObj =
    unwrapped && typeof unwrapped === "object" && !Array.isArray(unwrapped)
      ? (unwrapped as Record<string, unknown>)
      : null;

  const effectiveViews: ResultViewSpecDto[] =
    views.length > 0
      ? views
      : [
          {
            id: "default-summary",
            type: "key-value",
            title: { zh: "执行摘要", en: "Summary" },
          },
          {
            id: "default-table",
            type: "result-table",
            title: { zh: "结果明细", en: "Result Rows" },
          },
          {
            id: "default-diff",
            type: "plan-diff-card",
            title: { zh: "变更提案", en: "Proposed Operations" },
          },
        ];

  const renderedBlocks = effectiveViews
    .map((view) => {
      const title = resolvePluginText(view.title, i18n.language, view.id);

      if (view.type === "key-value") {
        const entries = extractSummaryEntries(reportObj);
        if (entries.length === 0) return null;

        return (
          <Card key={view.id} size="sm">
            <CardHeader>
              <CardTitle>{title}</CardTitle>
            </CardHeader>
            <CardContent>
              <ItemGroup className="gap-1.5">
                {entries.map(([k, v]) => (
                  <Item key={k} variant="muted" size="xs">
                    <ItemContent className="min-w-0 flex-row items-center justify-between gap-2">
                      <ItemTitle className="text-xs">{k}</ItemTitle>
                      <span className="truncate font-mono text-xs text-muted-foreground">
                        {typeof v === "object" ? JSON.stringify(v) : String(v ?? "")}
                      </span>
                    </ItemContent>
                  </Item>
                ))}
              </ItemGroup>
            </CardContent>
          </Card>
        );
      }

      if (view.type === "result-table") {
        const dataKey = (view as ResultViewSpecDto & { dataKey?: string }).dataKey;
        const rows = extractTableRows(reportObj, dataKey);
        if (rows.length === 0) return null;

        const cols =
          view.columns && view.columns.length > 0
            ? view.columns
            : Object.keys(rows[0]).map((k) => ({ key: k, label: k }));

        return (
          <Card key={view.id} size="sm">
            <CardHeader>
              <CardTitle>{title}</CardTitle>
              <CardDescription>
                {t("pluginTool.rowCount", { count: rows.length })}
              </CardDescription>
            </CardHeader>
            <CardContent>
              <ScrollArea viewportClassName="max-h-72 [&>div]:!block">
                <div className="p-0.5">
                  <Table>
                    <TableHeader>
                      <TableRow>
                        {cols.map((col) => (
                          <TableHead key={col.key}>
                            {resolvePluginText(col.label, i18n.language, col.key)}
                          </TableHead>
                        ))}
                        {onHighlightKeys ? <TableHead>{t("pluginTool.actionCol")}</TableHead> : null}
                      </TableRow>
                    </TableHeader>
                    <TableBody>
                      {rows.slice(0, 200).map((row, idx) => {
                        const objKey =
                          typeof row.objectKey === "string"
                            ? row.objectKey
                            : typeof row.net === "string"
                              ? `net/${row.net}`
                              : typeof row.name === "string"
                                ? `net/${row.name}`
                                : null;
                        return (
                          <TableRow key={idx}>
                            {cols.map((col) => (
                              <TableCell key={col.key} className="font-mono text-xs">
                                {typeof row[col.key] === "object"
                                  ? JSON.stringify(row[col.key])
                                  : String(row[col.key] ?? "")}
                              </TableCell>
                            ))}
                            {onHighlightKeys ? (
                              <TableCell>
                                {objKey ? (
                                  <Button
                                    type="button"
                                    size="xs"
                                    variant="ghost"
                                    onClick={() => onHighlightKeys([objKey])}
                                  >
                                    {t("pluginTool.locate")}
                                  </Button>
                                ) : null}
                              </TableCell>
                            ) : null}
                          </TableRow>
                        );
                      })}
                    </TableBody>
                  </Table>
                </div>
              </ScrollArea>
            </CardContent>
          </Card>
        );
      }

      if (view.type === "plan-diff-card") {
        if (previewRows.length === 0) return null;
        return (
          <Card key={view.id} size="sm">
            <CardHeader>
              <CardTitle>{title}</CardTitle>
              <CardDescription>
                {t("pluginTool.opCount", { count: previewRows.length })}
              </CardDescription>
            </CardHeader>
            <CardContent>
              <ScrollArea viewportClassName="max-h-60 [&>div]:!block">
                <div className="p-0.5">
                  <ItemGroup className="gap-1.5">
                    {previewRows.map((op, i) => (
                      <Item key={`${op.op}-${op.target}-${i}`} variant="outline" size="xs">
                        <ItemContent className="min-w-0">
                          <ItemTitle className="flex flex-wrap items-center gap-1.5 text-xs">
                            <Badge variant={op.isWrite ? "default" : "secondary"}>{op.op}</Badge>
                            <span className="truncate font-mono">{op.target}</span>
                          </ItemTitle>
                          <ItemDescription className="text-xs">{op.summary}</ItemDescription>
                        </ItemContent>
                      </Item>
                    ))}
                  </ItemGroup>
                </div>
              </ScrollArea>
            </CardContent>
          </Card>
        );
      }

      if (view.type === "log") {
        if (logs.length === 0) return null;
        return (
          <Card key={view.id} size="sm">
            <CardHeader>
              <CardTitle>{title}</CardTitle>
            </CardHeader>
            <CardContent>
              <ScrollArea viewportClassName="max-h-40 [&>div]:!block">
                <pre className="p-1 font-mono text-xs whitespace-pre-wrap text-muted-foreground">
                  {logs.join("\n")}
                </pre>
              </ScrollArea>
            </CardContent>
          </Card>
        );
      }

      return null;
    })
    .filter(Boolean);

  if (renderedBlocks.length === 0 && unwrapped !== null && unwrapped !== undefined) {
    return (
      <Card size="sm">
        <CardHeader>
          <CardTitle>{t("pluginTool.rawOutputTitle")}</CardTitle>
        </CardHeader>
        <CardContent>
          <ScrollArea viewportClassName="max-h-72 [&>div]:!block">
            <pre className="p-1 font-mono text-xs whitespace-pre-wrap break-all text-muted-foreground">
              {typeof unwrapped === "string" ? unwrapped : JSON.stringify(unwrapped, null, 2)}
            </pre>
          </ScrollArea>
        </CardContent>
      </Card>
    );
  }

  return <div className="space-y-3">{renderedBlocks}</div>;
}
