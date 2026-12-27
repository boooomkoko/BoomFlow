import {
  closestCenter,
  DndContext,
  PointerSensor,
  useSensor,
  useSensors,
  type DragEndEvent
} from "@dnd-kit/core";
import { restrictToParentElement, restrictToVerticalAxis } from "@dnd-kit/modifiers";
import {
  arrayMove,
  SortableContext,
  useSortable,
  verticalListSortingStrategy
} from "@dnd-kit/sortable";
import { CSS } from "@dnd-kit/utilities";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { toast } from "sonner";

import { useStyle } from "@/components/style-context";
import { Alert, AlertDescription } from "@/components/ui/alert";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import {
  Card,
  CardAction,
  CardContent,
  CardHeader,
  CardTitle
} from "@/components/ui/card";
import { Empty, EmptyDescription, EmptyHeader, EmptyTitle } from "@/components/ui/empty";
import {
  Field,
  FieldContent,
  FieldDescription,
  FieldGroup,
  FieldLabel,
  FieldTitle
} from "@/components/ui/field";
import { IconPlaceholder } from "@/components/ui/icons/icon-placeholder";
import { Input } from "@/components/ui/input";
import { Item, ItemActions, ItemContent, ItemGroup, ItemTitle } from "@/components/ui/item";
import { RadioGroup, RadioGroupItem } from "@/components/ui/radio-group";
import { ScrollArea } from "@/components/ui/scroll-area";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue
} from "@/components/ui/select";
import { Separator } from "@/components/ui/separator";
import { Switch } from "@/components/ui/switch";
import { boomflowApi } from "@/features/boomflow/api/boomflow-api";
import { SHADCN_ITEM_RADIUS } from "@/features/boomflow/constants";
import { useCaptureBridgeEvents } from "@/features/boomflow/hooks/use-capture-bridge-events";
import {
  CAPTURE_HOVER_FIELDS_SYNC_STORAGE_KEY,
  CAPTURE_HOVER_FIXED_PANEL_STORAGE_KEY,
  CAPTURE_HOVER_SHOW_ALL_STORAGE_KEY,
  clearStoredHoverAllOrder,
  mergeVisibleOrderIntoGlobal,
  readStoredHoverAllOrder,
  writeStoredHoverAllOrder,
  writeStoredHoverFixedPanel,
  writeStoredHoverShowAll
} from "@/features/boomflow/lib/capture-hover-order";
import { useAppStore } from "@/features/boomflow/store";
import type {
  CaptureHoverPartSnapshot,
  CaptureHoverTooltipConfig,
  CaptureHoverTooltipDisplayMode,
  CaptureHoverTooltipHeaderStyle,
  CaptureHoverTooltipPropsResult,
  CaptureHoverTooltipSamplePart,
  CaptureHoverTooltipStatus
} from "@/features/boomflow/types";
import { cn } from "@/lib/utils";

const DEFAULT_CONFIG: CaptureHoverTooltipConfig = {
  enabled: true,
  displayMode: "popup",
  fixedPanelMode: false,
  headerStyle: "banner",
  fields: ["PCB Footprint", "Value", "Description", "Tolerance"],
  skipEmpty: false,
  emptyPlaceholder: "-",
  maxValueLength: 96,
  maxLines: 16,
  showAllProperties: false
};

const COMMON_PROPERTIES: readonly string[] = [
  "PCB Footprint",
  "Value",
  "Description",
  "Tolerance",
  "Part Number",
  "MPN",
  "Manufacturer",
  "LCSC",
  "Package",
  "Voltage",
  "Power",
  "BOM_IGNORE",
  "Source Library",
  "Part Reference"
];

interface TooltipPreset {
  id: string;
  labelKey: string;
  patch: Partial<CaptureHoverTooltipConfig>;
}

const TOOLTIP_PRESETS: readonly TooltipPreset[] = [
  {
    id: "classic",
    labelKey: "presetClassic",
    patch: {
      headerStyle: "banner",
      fields: ["PCB Footprint", "Value", "Description", "Tolerance"],
      skipEmpty: false,
      emptyPlaceholder: "-",
      showAllProperties: false
    }
  },
  {
    id: "bom",
    labelKey: "presetBom",
    patch: {
      headerStyle: "banner",
      fields: ["PCB Footprint", "Value", "MPN", "Manufacturer", "LCSC", "Description"],
      skipEmpty: true,
      showAllProperties: false
    }
  },
  {
    id: "compact",
    labelKey: "presetCompact",
    patch: {
      headerStyle: "default",
      fields: ["PCB Footprint", "Value"],
      skipEmpty: true,
      showAllProperties: false
    }
  }
];

const BUILTIN_SAMPLE_PART: CaptureHoverTooltipSamplePart = {
  refdes: "L3",
  value: "220uH@10kHz",
  defaultHeader: "/L3 Value: 220uH@10kHz Ref: L3",
  properties: {
    "PCB Footprint": "DL4-34_5-T061100XX",
    Value: "220uH@10kHz",
    Description: "Inductor|-|-|CM|7Ts|DIP4|34.5x34.5x22mm|220uH@10kHz|-|30A|0.015Ohm",
    Tolerance: "",
    "Part Number": "DL4-34.5-T061100XX",
    MPN: "CM-220UH-30A",
    Manufacturer: "TDK",
    LCSC: "C2847312",
    "Part Reference": "L3",
    "Source Library": "PASSIVES.OLB"
  }
};

const INTERNAL_NOISE_PROPS = new Set([
  "id",
  "primitive",
  "graphic",
  "occurrence",
  "split part",
  "color",
  "implementation path",
  "implementation type",
  "implementation",
  "location x-coordinate",
  "location y-coordinate"
]);

function formatPreviewValue(raw: string, maxLength: number): string {
  const normalized = raw.replace(/[\r\n\t]+/g, " ").replace(/\s{2,}/g, " ").trim();
  if (maxLength > 0 && normalized.length > maxLength) {
    if (maxLength <= 3) return normalized.slice(0, maxLength);
    return `${normalized.slice(0, maxLength - 3)}...`;
  }
  return normalized;
}

function buildPreviewLines(
  config: CaptureHoverTooltipConfig,
  sample: CaptureHoverTooltipSamplePart
): string[] {
  const headerText = (sample.defaultHeader || `/${sample.refdes} Ref: ${sample.refdes}`).trim();
  const lines: string[] = [];

  if (config.headerStyle === "banner" && headerText) {
    if (headerText.startsWith("[") && headerText.endsWith("]")) {
      lines.push(`==== ${headerText} ====`);
    } else {
      lines.push(`==== [${headerText} ] ====`);
    }
  } else if (config.headerStyle === "default" && headerText) {
    lines.push(headerText);
  }

  const lowerProps = new Map<string, { key: string; value: string }>();
  for (const [k, v] of Object.entries(sample.properties)) {
    const cleanKey = k.trim();
    if (!cleanKey) continue;
    const lk = cleanKey.toLowerCase();
    if (!lowerProps.has(lk) || !lowerProps.get(lk)?.value) {
      lowerProps.set(lk, { key: cleanKey, value: v ?? "" });
    }
  }

  const emittedLower = new Set<string>();
  let bodyCount = 0;

  for (const field of config.fields) {
    if (bodyCount >= config.maxLines) break;
    const cleanField = field.trim();
    if (!cleanField) continue;
    const lk = cleanField.toLowerCase();
    emittedLower.add(lk);

    const exact = sample.properties[cleanField];
    const rawVal = exact !== undefined && exact !== "" ? exact : (lowerProps.get(lk)?.value ?? "");
    const formatted = formatPreviewValue(rawVal, config.maxValueLength);

    if (!formatted) {
      if (config.skipEmpty) continue;
      lines.push(`${cleanField}: ${config.emptyPlaceholder}`);
    } else {
      lines.push(`${cleanField}: ${formatted}`);
    }
    bodyCount += 1;
  }

  if (config.showAllProperties && bodyCount < config.maxLines) {
    const extras = Object.entries(sample.properties)
      .map(([k, v]) => [k.trim(), formatPreviewValue(v ?? "", config.maxValueLength)] as const)
      .filter(([k, v]) => {
        if (!k || !v) return false;
        const lk = k.toLowerCase();
        return !emittedLower.has(lk) && !INTERNAL_NOISE_PROPS.has(lk);
      })
      .sort((a, b) => a[0].localeCompare(b[0]));

    for (const [k, v] of extras) {
      if (bodyCount >= config.maxLines) break;
      lines.push(`${k}: ${v}`);
      bodyCount += 1;
    }
  }

  if (lines.length === 0 && headerText) {
    lines.push(headerText);
  }
  return lines;
}

interface SortableConfigFieldItemProps {
  field: string;
  index: number;
  total: number;
  disabled: boolean;
  gripStrokeWidth: number;
  dragAriaLabel: string;
  moveUpAriaLabel: string;
  moveDownAriaLabel: string;
  removeAriaLabel: string;
  onMove: (index: number, delta: -1 | 1) => void;
  onRemove: (index: number) => void;
}

function SortableConfigFieldItem({
  field,
  index,
  total,
  disabled,
  gripStrokeWidth,
  dragAriaLabel,
  moveUpAriaLabel,
  moveDownAriaLabel,
  removeAriaLabel,
  onMove,
  onRemove
}: SortableConfigFieldItemProps) {
  const { attributes, listeners, setNodeRef, transform, transition, isDragging } = useSortable({
    id: field,
    disabled
  });

  const style: React.CSSProperties = {
    transform: CSS.Translate.toString(transform),
    transition
  };

  return (
    <Item
      ref={setNodeRef}
      style={style}
      variant="outline"
      size="xs"
      className={cn(isDragging && "relative z-20 bg-card ring-1 ring-primary/50 shadow-md")}
    >
      <ItemContent>
        <ItemTitle className="font-mono text-xs">
          <span
            {...attributes}
            {...listeners}
            role="button"
            tabIndex={-1}
            aria-label={dragAriaLabel}
            title={dragAriaLabel}
            className={cn(
              "mr-1 inline-flex touch-none items-center text-muted-foreground",
              disabled ? "cursor-default opacity-40" : "cursor-grab active:cursor-grabbing"
            )}
          >
            <IconPlaceholder
              lucide="GripVertical"
              hugeicons="DragDropVerticalIcon"
              remixicon="RiDraggable"
              strokeWidth={gripStrokeWidth}
              className={cn(
                "size-4 transition-colors",
                isDragging
                  ? "text-primary"
                  : "text-foreground/70 hover:text-foreground"
              )}
            />
          </span>
          <span className="mr-1.5 tabular-nums text-muted-foreground">{index + 1}.</span>
          <span>{field}</span>
        </ItemTitle>
      </ItemContent>
      <ItemActions>
        <Button
          type="button"
          variant="ghost"
          size="icon-xs"
          disabled={disabled || index === 0}
          aria-label={moveUpAriaLabel}
          onClick={() => onMove(index, -1)}
        >
          <IconPlaceholder
            lucide="ChevronUp"
            hugeicons="ArrowUp01Icon"
            remixicon="RiArrowUpSLine"
            className="size-3.5"
          />
        </Button>
        <Button
          type="button"
          variant="ghost"
          size="icon-xs"
          disabled={disabled || index === total - 1}
          aria-label={moveDownAriaLabel}
          onClick={() => onMove(index, 1)}
        >
          <IconPlaceholder
            lucide="ChevronDown"
            hugeicons="ArrowDown01Icon"
            remixicon="RiArrowDownSLine"
            className="size-3.5"
          />
        </Button>
        <Button
          type="button"
          variant="ghost"
          size="icon-xs"
          disabled={disabled}
          aria-label={removeAriaLabel}
          onClick={() => onRemove(index)}
        >
          <IconPlaceholder
            lucide="X"
            hugeicons="Cancel01Icon"
            remixicon="RiCloseLine"
            className="size-3.5"
          />
        </Button>
      </ItemActions>
    </Item>
  );
}

export function CaptureHoverTooltipView() {
  const { t } = useTranslation("capture-hover-tooltip");
  const { iconLibrary } = useStyle();
  const gripStrokeWidth = iconLibrary === "hugeicons" ? 3.6 : 2;
  const busy = useAppStore((s) => s.busy);
  const captureBridgeStatus = useAppStore((s) => s.captureBridgeStatus);

  const [config, setConfig] = useState<CaptureHoverTooltipConfig>(DEFAULT_CONFIG);
  const [status, setStatus] = useState<CaptureHoverTooltipStatus | null>(null);
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [customFieldInput, setCustomFieldInput] = useState("");
  const [scanningScope, setScanningScope] = useState<"page" | "design" | null>(null);
  const [scanResult, setScanResult] = useState<CaptureHoverTooltipPropsResult | null>(null);

  const saveSeqRef = useRef(0);
  const debounceTimerRef = useRef<number | null>(null);
  const prevBridgeReadyRef = useRef<boolean>(false);
  const scanningRef = useRef(false);
  const tRef = useRef(t);
  useEffect(() => {
    tRef.current = t;
  }, [t]);
  const scanScopeRef = useRef<"page" | "design" | undefined>(undefined);
  scanScopeRef.current = scanResult?.scope as "page" | "design" | undefined;

  const bridgeReady = Boolean(captureBridgeStatus?.bridgeReady);
  const bridgeChecked = captureBridgeStatus !== null;

  const refreshStatus = useCallback(async () => {
    try {
      const next = await boomflowApi.getCaptureHoverTooltipStatus();
      setStatus(next);
      setConfig(next.config);
    } catch (error) {
      toast.error(tRef.current("toastSaveError"), {
        description: error instanceof Error ? error.message : undefined
      });
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    let cancelled = false;
    const rafId = window.requestAnimationFrame(() => {
      if (!cancelled) {
        void refreshStatus();
      }
    });
    return () => {
      cancelled = true;
      window.cancelAnimationFrame(rafId);
    };
  }, [refreshStatus]);

  // Keep settings in sync when user toggles All/Compact or reorders pinned fields in the hover card
  useEffect(() => {
    const onStorage = (event: StorageEvent) => {
      if (event.key === CAPTURE_HOVER_SHOW_ALL_STORAGE_KEY && event.newValue !== null) {
        const nextShowAll = event.newValue === "true";
        setConfig((prev) =>
          prev.showAllProperties === nextShowAll
            ? prev
            : { ...prev, showAllProperties: nextShowAll }
        );
      } else if (event.key === CAPTURE_HOVER_FIXED_PANEL_STORAGE_KEY && event.newValue !== null) {
        const nextFixed = event.newValue === "true";
        setConfig((prev) =>
          prev.fixedPanelMode === nextFixed ? prev : { ...prev, fixedPanelMode: nextFixed }
        );
      } else if (event.key === CAPTURE_HOVER_FIELDS_SYNC_STORAGE_KEY && event.newValue) {
        try {
          const parsed = JSON.parse(event.newValue);
          if (Array.isArray(parsed)) {
            const nextFields = parsed.filter((x): x is string => typeof x === "string");
            setConfig((prev) => ({ ...prev, fields: nextFields }));
          }
        } catch {
          // Ignore malformed JSON
        }
      }
    };
    window.addEventListener("storage", onStorage);
    return () => window.removeEventListener("storage", onStorage);
  }, []);

  // Re-sync live status automatically when Capture bridge transitions from offline -> online
  useEffect(() => {
    if (bridgeReady && !prevBridgeReadyRef.current && !loading) {
      void refreshStatus();
    }
    prevBridgeReadyRef.current = bridgeReady;
  }, [bridgeReady, loading, refreshStatus]);

  useEffect(() => {
    return () => {
      if (debounceTimerRef.current !== null) {
        window.clearTimeout(debounceTimerRef.current);
      }
    };
  }, []);

  const persistConfig = useCallback(
    async (nextConfig: CaptureHoverTooltipConfig, notify = false) => {
      const seq = ++saveSeqRef.current;
      setSaving(true);
      try {
        const res = await boomflowApi.saveCaptureHoverTooltipConfig(nextConfig);
        if (seq !== saveSeqRef.current) return;
        setStatus(res);
        setConfig(res.config);
        if (notify) {
          if (res.warning) {
            toast.warning(res.warning);
          } else if (res.bridgeSynced) {
            toast.success(t("toastSynced"));
          } else {
            toast.info(t("toastSavedOffline"));
          }
        }
      } catch (error) {
        if (seq !== saveSeqRef.current) return;
        toast.error(t("toastSaveError"), {
          description: error instanceof Error ? error.message : undefined
        });
      } finally {
        if (seq === saveSeqRef.current) {
          setSaving(false);
        }
      }
    },
    [t]
  );

  const commitConfig = useCallback(
    (
      updater: (prev: CaptureHoverTooltipConfig) => CaptureHoverTooltipConfig,
      options?: { debounce?: boolean; notify?: boolean }
    ) => {
      setConfig((prev) => {
        const next = updater(prev);
        if (debounceTimerRef.current !== null) {
          window.clearTimeout(debounceTimerRef.current);
          debounceTimerRef.current = null;
        }
        if (options?.debounce) {
          debounceTimerRef.current = window.setTimeout(() => {
            debounceTimerRef.current = null;
            void persistConfig(next, Boolean(options.notify));
          }, 350);
        } else {
          void persistConfig(next, Boolean(options?.notify));
        }
        return next;
      });
    },
    [persistConfig]
  );

  const activeFieldLowerSet = useMemo(() => {
    const set = new Set<string>();
    for (const field of config.fields) {
      set.add(field.trim().toLowerCase());
    }
    return set;
  }, [config.fields]);

  const handleAddField = useCallback(
    (rawName: string) => {
      const trimmed = rawName.trim();
      if (!trimmed) return;
      if (activeFieldLowerSet.has(trimmed.toLowerCase())) {
        toast.info(t("toastFieldExists", { name: trimmed }));
        return;
      }
      commitConfig((prev) => ({
        ...prev,
        fields: [...prev.fields, trimmed]
      }));
      setCustomFieldInput("");
    },
    [activeFieldLowerSet, commitConfig, t]
  );

  const handleToggleChipField = useCallback(
    (fieldName: string) => {
      const lowered = fieldName.trim().toLowerCase();
      commitConfig((prev) => {
        const exists = prev.fields.some((f) => f.trim().toLowerCase() === lowered);
        return {
          ...prev,
          fields: exists
            ? prev.fields.filter((f) => f.trim().toLowerCase() !== lowered)
            : [...prev.fields, fieldName.trim()]
        };
      });
    },
    [commitConfig]
  );

  const handleRemoveField = useCallback(
    (index: number) => {
      commitConfig((prev) => ({
        ...prev,
        fields: prev.fields.filter((_, idx) => idx !== index)
      }));
    },
    [commitConfig]
  );

  const syncFieldsIntoAllOrder = useCallback((nextFields: string[]) => {
    const storedAll = readStoredHoverAllOrder();
    if (storedAll.length > 0) {
      writeStoredHoverAllOrder(mergeVisibleOrderIntoGlobal(storedAll, nextFields));
    }
  }, []);

  const handleMoveField = useCallback(
    (index: number, delta: -1 | 1) => {
      commitConfig((prev) => {
        const target = index + delta;
        if (target < 0 || target >= prev.fields.length) return prev;
        const copy = [...prev.fields];
        const [item] = copy.splice(index, 1);
        copy.splice(target, 0, item);
        syncFieldsIntoAllOrder(copy);
        return { ...prev, fields: copy };
      });
    },
    [commitConfig, syncFieldsIntoAllOrder]
  );

  const fieldSensors = useSensors(
    useSensor(PointerSensor, {
      activationConstraint: { distance: 4 }
    })
  );

  const handleFieldDragEnd = useCallback(
    (event: DragEndEvent) => {
      const { active, over } = event;
      if (!over || active.id === over.id) return;
      commitConfig((prev) => {
        const oldIndex = prev.fields.indexOf(String(active.id));
        const newIndex = prev.fields.indexOf(String(over.id));
        if (oldIndex < 0 || newIndex < 0 || oldIndex === newIndex) return prev;
        const nextFields = arrayMove(prev.fields, oldIndex, newIndex);
        syncFieldsIntoAllOrder(nextFields);
        return {
          ...prev,
          fields: nextFields
        };
      });
    },
    [commitConfig, syncFieldsIntoAllOrder]
  );

  const handleResetDefaults = useCallback(() => {
    const resetTarget: CaptureHoverTooltipConfig = {
      ...DEFAULT_CONFIG,
      enabled: config.enabled
    };
    clearStoredHoverAllOrder();
    writeStoredHoverShowAll(resetTarget.showAllProperties);
    writeStoredHoverFixedPanel(resetTarget.fixedPanelMode);
    setConfig(resetTarget);
    void persistConfig(resetTarget, false).then(() => {
      toast.success(t("toastResetDone"));
    });
  }, [config.enabled, persistConfig, t]);

  const handleScanSchematicProps = useCallback(
    async (scope: "page" | "design", silent = false) => {
      if (!bridgeReady || scanningRef.current) return;
      scanningRef.current = true;
      setScanningScope(scope);
      try {
        const result = await boomflowApi.scanCaptureHoverTooltipProps({ scope });
        setScanResult(result);
        if (!silent) {
          if (result.propertyNames.length === 0) {
            toast.info(t("toastScanEmpty"));
          } else {
            toast.success(
              t("toastScanSuccess", {
                count: result.propertyNames.length,
                parts: result.scannedParts
              })
            );
          }
        }
      } catch (error) {
        if (!silent) {
          toast.error(t("toastScanError"), {
            description: error instanceof Error ? error.message : undefined
          });
        }
      } finally {
        scanningRef.current = false;
        setScanningScope(null);
      }
    },
    [bridgeReady, t]
  );

  // Auto-scan current schematic page on open & bridge connect so real fields & sample appear automatically
  useEffect(() => {
    if (!bridgeReady) return;
    void handleScanSchematicProps("page", true);
  }, [bridgeReady, handleScanSchematicProps]);

  // Proactive Capture event push (zero polling): keep preview sample & discovered props synced
  useCaptureBridgeEvents({
    enabled: bridgeReady,
    events: ["capture.design.changed", "capture.page.changed", "capture.selection.changed"],
    coalesceMs: 140,
    onEvent: (envelope) => {
      if (envelope.event === "capture.design.changed") {
        void refreshStatus();
        void handleScanSchematicProps("page", true);
        return;
      }
      if (envelope.event === "capture.page.changed") {
        if (scanScopeRef.current !== "design") {
          void handleScanSchematicProps("page", true);
        }
        return;
      }
      if (envelope.event === "capture.selection.changed") {
        if (scanScopeRef.current !== "design") {
          void handleScanSchematicProps("page", true);
        }
      }
    }
  });

  const activeSample = scanResult?.samplePart ?? BUILTIN_SAMPLE_PART;
  const previewLines = useMemo(
    () => buildPreviewLines(config, activeSample),
    [config, activeSample]
  );

  const discoveredExtraProps = useMemo(() => {
    if (!scanResult?.propertyNames.length) return [];
    const commonLower = new Set(COMMON_PROPERTIES.map((p) => p.toLowerCase()));
    return scanResult.propertyNames.filter((name) => !commonLower.has(name.toLowerCase()));
  }, [scanResult]);

  const statusBadge = useMemo(() => {
    if (status?.warning) {
      return { variant: "destructive" as const, label: t("statusWarning") };
    }
    if (!config.enabled) {
      return { variant: "secondary" as const, label: t("statusDisabled") };
    }
    if (status?.bridgeSynced && status?.registered) {
      if (config.displayMode === "popup" && status.popupHostActive) {
        return { variant: "default" as const, label: t("statusPopupActive") };
      }
      return { variant: "default" as const, label: t("statusActive") };
    }
    return { variant: "outline" as const, label: t("statusSavedOffline") };
  }, [config.displayMode, config.enabled, status, t]);

  const handlePreviewPopup = useCallback(async () => {
    const sample = activeSample;
    const payload: CaptureHoverPartSnapshot = {
      objectId: "",
      refdes: sample.refdes || "L3",
      value: sample.value || "",
      pageName: scanResult?.activePageName || "Preview",
      defaultHeader: sample.defaultHeader || "",
      hasOccurrence: false,
      properties: { ...sample.properties },
      readOnlyProps: ["Source Library"]
    };
    try {
      await boomflowApi.previewCaptureHoverCard(payload);
    } catch (error) {
      toast.error(t("toastSaveError"), {
        description: error instanceof Error ? error.message : undefined
      });
    }
  }, [activeSample, scanResult?.activePageName, t]);

  const isPopupMode = config.displayMode === "popup";

  return (
    <div className="space-y-3">
      {/* Card 1: Enable & Display Mode */}
      <Card size="sm">
        <CardHeader>
          <div className="flex flex-wrap items-center gap-2">
            <CardTitle>{t("title")}</CardTitle>
            <Badge variant={statusBadge.variant}>{statusBadge.label}</Badge>
          </div>
          <CardAction>
            <div className="flex items-center gap-1">
              {bridgeReady ? (
                <Button
                  type="button"
                  variant="ghost"
                  size="icon-sm"
                  disabled={busy || saving || loading}
                  aria-label={t("syncNow")}
                  title={t("syncNow")}
                  onClick={() => void persistConfig(config, true)}
                >
                  <IconPlaceholder
                    lucide="RefreshCw"
                    hugeicons="Refresh01Icon"
                    remixicon="RiRefreshLine"
                    className={cn("size-3.5", saving && "animate-spin")}
                  />
                </Button>
              ) : null}
              <Button
                type="button"
                variant="ghost"
                size="icon-sm"
                disabled={busy || saving || loading}
                aria-label={t("resetDefaults")}
                title={t("resetDefaults")}
                onClick={handleResetDefaults}
              >
                <IconPlaceholder
                  lucide="RotateCcw"
                  hugeicons="RefreshIcon"
                  remixicon="RiRestartLine"
                  className="size-3.5"
                />
              </Button>
            </div>
          </CardAction>
        </CardHeader>

        <CardContent className="space-y-3">
          {bridgeChecked && !bridgeReady ? (
            <Alert>
              <AlertDescription>{t("bridgeOfflineAlert")}</AlertDescription>
            </Alert>
          ) : null}

          {status?.warning ? (
            <Alert variant="destructive">
              <AlertDescription>{status.warning}</AlertDescription>
            </Alert>
          ) : null}

          <div className={cn("flex items-center justify-between gap-3 border bg-muted/20 px-3 py-2", SHADCN_ITEM_RADIUS)}>
            <FieldLabel htmlFor="capture-hover-tooltip-enabled" className="cursor-pointer">
              {t("enableTitle")}
            </FieldLabel>
            <Switch
              id="capture-hover-tooltip-enabled"
              checked={config.enabled}
              disabled={busy || loading}
              onCheckedChange={(checked) =>
                commitConfig((prev) => ({ ...prev, enabled: checked }), { notify: true })
              }
            />
          </div>

          <RadioGroup
            value={config.displayMode}
            disabled={busy || loading}
            onValueChange={(value) =>
              commitConfig(
                (prev) => ({
                  ...prev,
                  displayMode: value as CaptureHoverTooltipDisplayMode
                }),
                { notify: true }
              )
            }
            className="grid grid-cols-1 gap-2"
          >
            <FieldLabel htmlFor="capture-hover-mode-popup" className="w-full cursor-pointer">
              <Field orientation="horizontal">
                <FieldContent>
                  <FieldTitle>{t("displayModePopupTitle")}</FieldTitle>
                  <FieldDescription>{t("displayModePopupDesc")}</FieldDescription>
                </FieldContent>
                <RadioGroupItem value="popup" id="capture-hover-mode-popup" />
              </Field>
            </FieldLabel>
            <FieldLabel htmlFor="capture-hover-mode-native" className="w-full cursor-pointer">
              <Field orientation="horizontal">
                <FieldContent>
                  <FieldTitle>{t("displayModeNativeTitle")}</FieldTitle>
                  <FieldDescription>{t("displayModeNativeDesc")}</FieldDescription>
                </FieldContent>
                <RadioGroupItem value="native" id="capture-hover-mode-native" />
              </Field>
            </FieldLabel>
          </RadioGroup>

          {isPopupMode ? (
            <Button
              type="button"
              variant="secondary"
              size="sm"
              className="w-full"
              disabled={busy || loading}
              onClick={() => void handlePreviewPopup()}
            >
              <IconPlaceholder
                lucide="Sparkles"
                hugeicons="SparklesIcon"
                remixicon="RiSparkling2Line"
                className="size-3.5"
              />
              <span>{t("previewPopupButton")}</span>
            </Button>
          ) : (
            <div className="space-y-2 pt-1">
              <div className="flex items-center justify-between gap-2">
                <span className="text-xs font-medium text-muted-foreground">
                  {t("previewCardTitle")}
                </span>
                <Badge variant="outline">
                  {scanResult?.samplePart?.refdes
                    ? t("previewSourceLive", { refdes: scanResult.samplePart.refdes })
                    : t("previewSourceSample")}
                </Badge>
              </div>
              <div
                className={cn(
                  "border bg-popover px-3 py-2 font-mono text-xs text-popover-foreground shadow-xs",
                  !config.enabled && "opacity-60",
                  SHADCN_ITEM_RADIUS
                )}
              >
                <pre className="whitespace-pre-wrap break-words font-mono text-xs leading-5">
                  {previewLines.join("\n")}
                </pre>
              </div>
            </div>
          )}
        </CardContent>
      </Card>

      {/* Card 2: Property Fields Selection & Ordering */}
      <Card size="sm">
        <CardHeader>
          <div className="flex items-center gap-2">
            <CardTitle>{t("fieldsCardTitle")}</CardTitle>
            <Badge variant="secondary" className="tabular-nums">
              {config.fields.length}
            </Badge>
          </div>
          <CardAction>
            <div className="flex items-center gap-1">
              {TOOLTIP_PRESETS.map((preset) => (
                <Button
                  key={preset.id}
                  type="button"
                  variant="outline"
                  size="xs"
                  disabled={busy || loading}
                  onClick={() => {
                    if (preset.patch.fields) {
                      syncFieldsIntoAllOrder(preset.patch.fields);
                    }
                    if (preset.patch.showAllProperties !== undefined) {
                      writeStoredHoverShowAll(preset.patch.showAllProperties);
                    }
                    commitConfig(
                      (prev) => ({
                        ...prev,
                        ...preset.patch
                      }),
                      { notify: true }
                    );
                  }}
                >
                  {t(preset.labelKey)}
                </Button>
              ))}
            </div>
          </CardAction>
        </CardHeader>

        <CardContent className="space-y-3">
          {config.fields.length === 0 ? (
            <Empty className={cn("border border-dashed py-5", SHADCN_ITEM_RADIUS)}>
              <EmptyHeader>
                <EmptyTitle>{t("activeFieldsEmpty")}</EmptyTitle>
                <EmptyDescription>{t("activeFieldsEmptyHint")}</EmptyDescription>
              </EmptyHeader>
            </Empty>
          ) : (
            <ScrollArea
              className={cn("border", SHADCN_ITEM_RADIUS)}
              viewportClassName="max-h-52 [&>div]:!block"
            >
              <div className="p-1">
                <DndContext
                  sensors={fieldSensors}
                  collisionDetection={closestCenter}
                  modifiers={[restrictToVerticalAxis, restrictToParentElement]}
                  onDragEnd={handleFieldDragEnd}
                >
                  <SortableContext items={config.fields} strategy={verticalListSortingStrategy}>
                    <ItemGroup className="gap-1">
                      {config.fields.map((field, index) => (
                        <SortableConfigFieldItem
                          key={field}
                          field={field}
                          index={index}
                          total={config.fields.length}
                          disabled={busy || loading}
                          gripStrokeWidth={gripStrokeWidth}
                          dragAriaLabel={t("cardDragSortAria")}
                          moveUpAriaLabel={t("moveUpAria")}
                          moveDownAriaLabel={t("moveDownAria")}
                          removeAriaLabel={t("removeFieldAria")}
                          onMove={handleMoveField}
                          onRemove={handleRemoveField}
                        />
                      ))}
                    </ItemGroup>
                  </SortableContext>
                </DndContext>
              </div>
            </ScrollArea>
          )}

          {/* Add Custom Property Name Row (Native Default Tier) */}
          <form
            className="flex items-center gap-2"
            onSubmit={(event) => {
              event.preventDefault();
              handleAddField(customFieldInput);
            }}
          >
            <Input
              value={customFieldInput}
              onChange={(event) => setCustomFieldInput(event.target.value)}
              placeholder={t("customFieldPlaceholder")}
              disabled={busy || loading}
              className="flex-1 font-mono text-xs"
            />
            <Button
              type="submit"
              variant="secondary"
              disabled={busy || loading || customFieldInput.trim().length === 0}
            >
              <IconPlaceholder
                lucide="Plus"
                hugeicons="Add01Icon"
                remixicon="RiAddLine"
                className="size-4"
              />
              <span>{t("addField")}</span>
            </Button>
          </form>

          <Separator />

          {/* Quick-Add Chips + Schematic Scan */}
          <div className="space-y-2">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <span className="text-xs font-medium text-muted-foreground">
                {t("commonPropsLabel")}
              </span>
              <div className="flex items-center gap-1">
                <Button
                  type="button"
                  variant="outline"
                  size="xs"
                  disabled={busy || !bridgeReady || scanningScope !== null}
                  onClick={() => void handleScanSchematicProps("page")}
                >
                  <IconPlaceholder
                    lucide="FileSearch"
                    hugeicons="FileSearchIcon"
                    remixicon="RiFileSearchLine"
                    className="size-3"
                  />
                  <span>{scanningScope === "page" ? t("scanning") : t("scanPage")}</span>
                </Button>
                <Button
                  type="button"
                  variant="outline"
                  size="xs"
                  disabled={busy || !bridgeReady || scanningScope !== null}
                  onClick={() => void handleScanSchematicProps("design")}
                >
                  <IconPlaceholder
                    lucide="FileSearch"
                    hugeicons="FileSearchIcon"
                    remixicon="RiFileSearchLine"
                    className="size-3"
                  />
                  <span>{scanningScope === "design" ? t("scanning") : t("scanDesign")}</span>
                </Button>
              </div>
            </div>

            <div className="flex flex-wrap gap-1.5">
              {COMMON_PROPERTIES.map((propName) => {
                const selected = activeFieldLowerSet.has(propName.toLowerCase());
                return (
                  <Button
                    key={propName}
                    type="button"
                    variant={selected ? "secondary" : "outline"}
                    size="xs"
                    disabled={busy || loading}
                    onClick={() => handleToggleChipField(propName)}
                  >
                    <IconPlaceholder
                      lucide={selected ? "Check" : "Plus"}
                      hugeicons={selected ? "Tick01Icon" : "Add01Icon"}
                      remixicon={selected ? "RiCheckLine" : "RiAddLine"}
                      className="size-3"
                    />
                    <span className="font-mono">{propName}</span>
                  </Button>
                );
              })}
              {discoveredExtraProps.map((propName) => {
                const selected = activeFieldLowerSet.has(propName.toLowerCase());
                return (
                  <Button
                    key={propName}
                    type="button"
                    variant={selected ? "secondary" : "outline"}
                    size="xs"
                    disabled={busy || loading}
                    onClick={() => handleToggleChipField(propName)}
                  >
                    <IconPlaceholder
                      lucide={selected ? "Check" : "Plus"}
                      hugeicons={selected ? "Tick01Icon" : "Add01Icon"}
                      remixicon={selected ? "RiCheckLine" : "RiAddLine"}
                      className="size-3"
                    />
                    <span className="font-mono">{propName}</span>
                  </Button>
                );
              })}
            </div>

            {scanResult ? (
              <p className="text-xs text-muted-foreground">
                {t("scanSummary", {
                  parts: scanResult.scannedParts,
                  count: scanResult.propertyNames.length
                })}
              </p>
            ) : null}
          </div>
        </CardContent>
      </Card>

      {/* Card 3: Contextual Options (Popup vs Native) */}
      <Card size="sm">
        <CardHeader>
          <CardTitle>{isPopupMode ? t("formatCardTitlePopup") : t("formatCardTitle")}</CardTitle>
        </CardHeader>

        <CardContent>
          <FieldGroup>
            {isPopupMode ? (
              <Field orientation="horizontal">
                <FieldContent>
                  <FieldLabel htmlFor="capture-hover-fixed-panel-mode" className="cursor-pointer">
                    {t("fixedPanelModeLabel")}
                  </FieldLabel>
                  <FieldDescription>{t("fixedPanelModeDesc")}</FieldDescription>
                </FieldContent>
                <Switch
                  id="capture-hover-fixed-panel-mode"
                  checked={config.fixedPanelMode}
                  disabled={busy || loading}
                  onCheckedChange={(checked) => {
                    writeStoredHoverFixedPanel(checked);
                    commitConfig((prev) => ({ ...prev, fixedPanelMode: checked }), {
                      notify: true
                    });
                  }}
                />
              </Field>
            ) : null}

            {!isPopupMode ? (
              <Field>
                <FieldLabel htmlFor="capture-hover-header-style">
                  {t("headerStyleLabel")}
                </FieldLabel>
                <Select
                  value={config.headerStyle}
                  disabled={busy || loading}
                  onValueChange={(value) =>
                    commitConfig((prev) => ({
                      ...prev,
                      headerStyle: value as CaptureHoverTooltipHeaderStyle
                    }))
                  }
                >
                  <SelectTrigger id="capture-hover-header-style" className="w-full">
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    <SelectItem value="banner">{t("headerStyleBanner")}</SelectItem>
                    <SelectItem value="default">{t("headerStyleDefault")}</SelectItem>
                    <SelectItem value="none">{t("headerStyleNone")}</SelectItem>
                  </SelectContent>
                </Select>
              </Field>
            ) : null}

            <Field orientation="horizontal">
              <FieldContent>
                <FieldLabel htmlFor="capture-hover-show-all" className="cursor-pointer">
                  {isPopupMode ? t("showAllPropsLabelPopup") : t("showAllPropsLabel")}
                </FieldLabel>
              </FieldContent>
              <Switch
                id="capture-hover-show-all"
                checked={config.showAllProperties}
                disabled={busy || loading}
                onCheckedChange={(checked) => {
                  writeStoredHoverShowAll(checked);
                  commitConfig((prev) => ({ ...prev, showAllProperties: checked }));
                }}
              />
            </Field>

            <Field orientation="horizontal">
              <FieldContent>
                <FieldLabel htmlFor="capture-hover-skip-empty" className="cursor-pointer">
                  {t("skipEmptyLabel")}
                </FieldLabel>
              </FieldContent>
              <Switch
                id="capture-hover-skip-empty"
                checked={config.skipEmpty}
                disabled={busy || loading}
                onCheckedChange={(checked) =>
                  commitConfig((prev) => ({ ...prev, skipEmpty: checked }))
                }
              />
            </Field>

            {!config.skipEmpty ? (
              <Field>
                <FieldLabel htmlFor="capture-hover-empty-placeholder">
                  {t("emptyPlaceholderLabel")}
                </FieldLabel>
                <Input
                  id="capture-hover-empty-placeholder"
                  value={config.emptyPlaceholder}
                  maxLength={16}
                  disabled={busy || loading}
                  onChange={(event) =>
                    commitConfig(
                      (prev) => ({ ...prev, emptyPlaceholder: event.target.value }),
                      { debounce: true }
                    )
                  }
                  className="font-mono text-xs"
                />
              </Field>
            ) : null}

            {!isPopupMode ? (
              <div className="grid grid-cols-2 gap-3">
                <Field>
                  <FieldLabel htmlFor="capture-hover-max-value-len">
                    {t("maxValueLengthLabel")}
                  </FieldLabel>
                  <Input
                    id="capture-hover-max-value-len"
                    type="number"
                    min={0}
                    max={300}
                    value={config.maxValueLength}
                    disabled={busy || loading}
                    onChange={(event) => {
                      const parsed = Number.parseInt(event.target.value, 10);
                      const val = Number.isFinite(parsed)
                        ? Math.max(0, Math.min(300, parsed))
                        : 0;
                      commitConfig(
                        (prev) => ({ ...prev, maxValueLength: val }),
                        { debounce: true }
                      );
                    }}
                    className="font-mono text-xs tabular-nums"
                  />
                </Field>

                <Field>
                  <FieldLabel htmlFor="capture-hover-max-lines">
                    {t("maxLinesLabel")}
                  </FieldLabel>
                  <Input
                    id="capture-hover-max-lines"
                    type="number"
                    min={2}
                    max={40}
                    value={config.maxLines}
                    disabled={busy || loading}
                    onChange={(event) => {
                      const parsed = Number.parseInt(event.target.value, 10);
                      const val = Number.isFinite(parsed)
                        ? Math.max(2, Math.min(40, parsed))
                        : 16;
                      commitConfig(
                        (prev) => ({ ...prev, maxLines: val }),
                        { debounce: true }
                      );
                    }}
                    className="font-mono text-xs tabular-nums"
                  />
                </Field>
              </div>
            ) : null}
          </FieldGroup>
        </CardContent>
      </Card>
    </div>
  );
}
