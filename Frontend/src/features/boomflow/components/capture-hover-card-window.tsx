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

import { useStyle } from "@/components/style-context";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { IconPlaceholder } from "@/components/ui/icons/icon-placeholder";
import { ScrollArea } from "@/components/ui/scroll-area";
import { Switch } from "@/components/ui/switch";
import {
  boomflowApi,
  type HookEnrichItemDto
} from "@/features/boomflow/api/boomflow-api";
import { SHADCN_ITEM_RADIUS } from "@/features/boomflow/constants";
import {
  CAPTURE_HOVER_ALL_ORDER_STORAGE_KEY,
  mergeVisibleOrderIntoGlobal,
  readStoredHoverAllOrder,
  readStoredHoverShowAll,
  writeStoredHoverAllOrder,
  writeStoredHoverFieldsSync,
  writeStoredHoverFixedPanel,
  writeStoredHoverShowAll
} from "@/features/boomflow/lib/capture-hover-order";
import type {
  CaptureHoverCardStatePayload,
  CaptureHoverPartSnapshot,
  CaptureHoverTooltipConfig
} from "@/features/boomflow/types";
import i18n, { LANGUAGE_STORAGE_KEY } from "@/i18n";
import { cn } from "@/lib/utils";

const CORE_NON_DELETABLE_LOWER = new Set([
  "part reference",
  "reference",
  "value",
  "pcb footprint"
]);

const INTERNAL_NOISE_LOWER = new Set([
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

interface PropertyRowItem {
  key: string;
  value: string;
  readOnly: boolean;
  canDelete: boolean;
  isPinnedField: boolean;
  configField?: string;
}

interface InlineFeedback {
  kind: "ok" | "error";
  text: string;
}

const DEFAULT_FALLBACK_CONFIG: CaptureHoverTooltipConfig = {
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

interface SortablePropertyRowProps {
  row: PropertyRowItem;
  disabled: boolean;
  gripStrokeWidth: number;
  emptyPlaceholder: string;
  savingProp: boolean;
  dragAriaLabel: string;
  clickToEditTitle: string;
  readOnlyTitle: string;
  emptyValueLabel: string;
  copyAriaLabel: string;
  deleteAriaLabel: string;
  onStartEdit: (row: PropertyRowItem) => void;
  onCopy: (value: string) => void;
  onDelete: (key: string) => void;
}

function SortablePropertyRow({
  row,
  disabled,
  gripStrokeWidth,
  emptyPlaceholder,
  savingProp,
  dragAriaLabel,
  clickToEditTitle,
  readOnlyTitle,
  emptyValueLabel,
  copyAriaLabel,
  deleteAriaLabel,
  onStartEdit,
  onCopy,
  onDelete
}: SortablePropertyRowProps) {
  const {
    attributes,
    listeners,
    setNodeRef,
    transform,
    transition,
    isDragging
  } = useSortable({ id: row.key, disabled });

  const style: React.CSSProperties = {
    transform: CSS.Translate.toString(transform),
    transition
  };

  return (
    <div
      ref={setNodeRef}
      style={style}
      className={cn(
        "group flex items-start gap-1.5 px-1.5 py-1 text-xs transition-colors",
        isDragging
          ? "relative z-20 bg-popover ring-1 ring-primary/50 shadow-md"
          : "hover:bg-muted/50",
        SHADCN_ITEM_RADIUS
      )}
    >
      <div
        {...attributes}
        {...listeners}
        role="button"
        tabIndex={-1}
        aria-label={dragAriaLabel}
        title={`${row.key} · ${dragAriaLabel}`}
        className={cn(
          "flex w-28 shrink-0 touch-none items-center gap-1 pt-0.5 text-muted-foreground",
          disabled ? "cursor-default" : "cursor-grab active:cursor-grabbing"
        )}
      >
        <IconPlaceholder
          lucide="GripVertical"
          hugeicons="DragDropVerticalIcon"
          remixicon="RiDraggable"
          strokeWidth={gripStrokeWidth}
          className={cn(
            "size-4 shrink-0 transition-colors",
            isDragging
              ? "text-primary"
              : "text-foreground/70 group-hover:text-foreground"
          )}
        />
        <span className="min-w-0 truncate font-mono text-[11px]">{row.key}</span>
      </div>

      {row.readOnly ? (
        <div
          className="min-w-0 flex-1 break-words pt-0.5 font-mono text-xs text-muted-foreground select-text"
          title={readOnlyTitle}
        >
          {row.value || emptyPlaceholder || "-"}
        </div>
      ) : (
        <button
          type="button"
          className={cn(
            "flex min-w-0 flex-1 cursor-pointer items-start justify-between gap-1.5 px-1.5 py-0.5 text-left font-mono text-xs transition-colors hover:bg-accent hover:text-accent-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring",
            SHADCN_ITEM_RADIUS
          )}
          title={clickToEditTitle}
          onClick={() => onStartEdit(row)}
        >
          <span
            className={cn(
              "min-w-0 flex-1 break-words",
              !row.value && "italic text-muted-foreground"
            )}
          >
            {row.value || emptyValueLabel}
          </span>
          <IconPlaceholder
            lucide="Pencil"
            hugeicons="Edit02Icon"
            remixicon="RiEditLine"
            className={cn(
              "mt-0.5 size-3 shrink-0 text-muted-foreground opacity-0 transition-opacity",
              !isDragging && "group-hover:opacity-100"
            )}
          />
        </button>
      )}

      <div
        className={cn(
          "flex shrink-0 items-center gap-0.5 opacity-0 transition-opacity",
          !isDragging && "group-hover:opacity-100"
        )}
      >
        {row.value ? (
          <Button
            type="button"
            variant="ghost"
            size="icon-xs"
            aria-label={copyAriaLabel}
            title={copyAriaLabel}
            onClick={() => onCopy(row.value)}
          >
            <IconPlaceholder
              lucide="Copy"
              hugeicons="Copy01Icon"
              remixicon="RiFileCopyLine"
              className="size-3"
            />
          </Button>
        ) : null}
        {row.canDelete ? (
          <Button
            type="button"
            variant="ghost"
            size="icon-xs"
            disabled={savingProp}
            aria-label={deleteAriaLabel}
            title={deleteAriaLabel}
            onClick={() => onDelete(row.key)}
          >
            <IconPlaceholder
              lucide="Trash2"
              hugeicons="Delete02Icon"
              remixicon="RiDeleteBinLine"
              className="size-3 text-destructive"
            />
          </Button>
        ) : null}
      </div>
    </div>
  );
}

export function CaptureHoverCardWindow() {
  const { t } = useTranslation("capture-hover-tooltip");
  const { uiScale, iconLibrary } = useStyle();
  const gripStrokeWidth = iconLibrary === "hugeicons" ? 3.6 : 2;

  const [part, setPart] = useState<CaptureHoverPartSnapshot | null>(null);
  const [config, setConfig] = useState<CaptureHoverTooltipConfig>(DEFAULT_FALLBACK_CONFIG);
  const [pinned, setPinned] = useState(false);
  const [isPreview, setIsPreview] = useState(false);
  const [showAll, setShowAll] = useState<boolean>(() => readStoredHoverShowAll() ?? false);
  const [allOrder, setAllOrder] = useState<string[]>(() => readStoredHoverAllOrder());
  const [isDraggingRow, setIsDraggingRow] = useState(false);

  const [editingKey, setEditingKey] = useState<string | null>(null);
  const [editingValue, setEditingValue] = useState("");
  const [savingProp, setSavingProp] = useState(false);

  const [addingProp, setAddingProp] = useState(false);
  const [newPropName, setNewPropName] = useState("");
  const [newPropValue, setNewPropValue] = useState("");

  const [feedback, setFeedback] = useState<InlineFeedback | null>(null);
  const [pluginEnrichments, setPluginEnrichments] = useState<HookEnrichItemDto[]>([]);
  const enrichSeqRef = useRef(0);

  const rootRef = useRef<HTMLDivElement | null>(null);
  const editInputRef = useRef<HTMLTextAreaElement | null>(null);
  const newPropNameRef = useRef<HTMLTextAreaElement | null>(null);
  const newPropValueRef = useRef<HTMLTextAreaElement | null>(null);
  const feedbackTimerRef = useRef<number | null>(null);
  const editingKeyRef = useRef<string | null>(null);
  const addingPropRef = useRef(false);
  const lastConfigShowAllRef = useRef<boolean | null>(null);
  const configRef = useRef<CaptureHoverTooltipConfig>(DEFAULT_FALLBACK_CONFIG);

  editingKeyRef.current = editingKey;
  addingPropRef.current = addingProp;
  configRef.current = config;

  const sensors = useSensors(
    useSensor(PointerSensor, {
      activationConstraint: { distance: 4 }
    })
  );

  const flashFeedback = useCallback((kind: "ok" | "error", text: string) => {
    setFeedback({ kind, text });
    if (feedbackTimerRef.current !== null) {
      window.clearTimeout(feedbackTimerRef.current);
    }
    feedbackTimerRef.current = window.setTimeout(() => {
      feedbackTimerRef.current = null;
      setFeedback(null);
    }, 2400);
  }, []);

  useEffect(() => {
    return () => {
      if (feedbackTimerRef.current !== null) {
        window.clearTimeout(feedbackTimerRef.current);
      }
    };
  }, []);

  // Sync language / sort order changes made in the main BoomFlow window via shared localStorage
  useEffect(() => {
    const onStorage = (event: StorageEvent) => {
      if (event.key === LANGUAGE_STORAGE_KEY && event.newValue) {
        void i18n.changeLanguage(event.newValue);
      } else if (event.key === CAPTURE_HOVER_ALL_ORDER_STORAGE_KEY) {
        setAllOrder(readStoredHoverAllOrder());
      }
    };
    window.addEventListener("storage", onStorage);
    return () => window.removeEventListener("storage", onStorage);
  }, []);

  // Asynchronously enrich hovered part card via managed `enrich:capture.hoverCard` plugin hooks
  useEffect(() => {
    const seq = ++enrichSeqRef.current;
    if (!part || isPreview) {
      setPluginEnrichments([]);
      return;
    }
    const props = part.properties ?? {};
    const mpn =
      props["Manufacturer Part Number"] ??
      props["MPN"] ??
      props["Part Number"] ??
      props["Mfr_Part_Number"] ??
      "";
    const footprint = props["PCB Footprint"] ?? "";
    const value = props["Value"] ?? "";

    void boomflowApi
      .pluginTriggerHooks({
        event: "enrich:capture.hoverCard",
        payload: { mpn, footprint, value }
      })
      .then((rep) => {
        if (enrichSeqRef.current !== seq) return;
        setPluginEnrichments(Array.isArray(rep?.enrichItems) ? rep.enrichItems : []);
      })
      .catch(() => {
        if (enrichSeqRef.current === seq) {
          setPluginEnrichments([]);
        }
      });
  }, [isPreview, part]);

  const applyCardState = useCallback((payload: CaptureHoverCardStatePayload) => {
    const nextCfg = payload.config ?? DEFAULT_FALLBACK_CONFIG;
    setConfig(nextCfg);
    setPinned(Boolean(payload.pinned));
    setIsPreview(Boolean(payload.preview));

    const incomingShowAll = Boolean(nextCfg.showAllProperties);
    if (lastConfigShowAllRef.current === null) {
      lastConfigShowAllRef.current = incomingShowAll;
      const stored = readStoredHoverShowAll();
      setShowAll(stored !== null ? stored : incomingShowAll);
    } else if (lastConfigShowAllRef.current !== incomingShowAll) {
      lastConfigShowAllRef.current = incomingShowAll;
      setShowAll(incomingShowAll);
      writeStoredHoverShowAll(incomingShowAll);
    }

    if (payload.part) {
      setPart((prev) => {
        const switchedPart =
          !prev ||
          (payload.part!.objectId && prev.objectId !== payload.part!.objectId) ||
          prev.refdes !== payload.part!.refdes;
        if (switchedPart) {
          if (editingKeyRef.current !== null) {
            setEditingKey(null);
          }
          if (addingPropRef.current) {
            setAddingProp(false);
            setNewPropName("");
            setNewPropValue("");
          }
          setFeedback(null);
        }
        return payload.part;
      });
    }
  }, []);

  const handleToggleShowAll = useCallback(() => {
    setShowAll((prev) => {
      const next = !prev;
      lastConfigShowAllRef.current = next;
      writeStoredHoverShowAll(next);
      const nextCfg: CaptureHoverTooltipConfig = {
        ...configRef.current,
        showAllProperties: next
      };
      setConfig(nextCfg);
      void boomflowApi.saveCaptureHoverTooltipConfig(nextCfg).catch(() => {
        // Local storage already persisted; ignore offline/fallback save error
      });
      return next;
    });
  }, []);

  const handleToggleFixedPanelMode = useCallback(
    (checked: boolean) => {
      const nextCfg: CaptureHoverTooltipConfig = {
        ...configRef.current,
        fixedPanelMode: checked
      };
      setConfig(nextCfg);
      if (checked) {
        setPinned(false);
      }
      writeStoredHoverFixedPanel(checked);
      flashFeedback("ok", checked ? t("cardFixedModeOnToast") : t("cardFixedModeOffToast"));
      void boomflowApi.saveCaptureHoverTooltipConfig(nextCfg).catch(() => {
        // Keep optimistic local toggle; ignore offline/fallback save error
      });
    },
    [flashFeedback, t]
  );

  useEffect(() => {
    let active = true;
    void boomflowApi
      .getCaptureHoverCardState()
      .then((initial) => {
        if (active && initial) {
          applyCardState(initial);
        }
      })
      .catch(() => {
        // Ignore initial state fetch errors in preview
      });

    const dispose = boomflowApi.onCaptureHoverCardData((payload) => {
      if (payload) {
        applyCardState(payload);
      }
    });

    return () => {
      active = false;
      dispose();
    };
  }, [applyCardState]);

  // Keep Rust auto-hide state machine informed whenever user is editing, adding, or dragging
  const isInteractingWithInput = editingKey !== null || addingProp || isDraggingRow;
  useEffect(() => {
    void boomflowApi.setCaptureHoverCardInteraction({
      editing: isInteractingWithInput
    });
  }, [isInteractingWithInput]);

  const autoSizeTextarea = useCallback((el: HTMLTextAreaElement | null, maxHeightPx = 168) => {
    if (!el) return;
    el.style.height = "auto";
    const nextH = Math.min(el.scrollHeight, maxHeightPx);
    el.style.height = `${nextH}px`;
    el.style.overflowY = el.scrollHeight > maxHeightPx ? "auto" : "hidden";
  }, []);

  // Focus & select inline textarea right when edit mode opens, matching natural wrapped height
  useEffect(() => {
    if (editingKey !== null) {
      window.requestAnimationFrame(() => {
        const el = editInputRef.current;
        if (!el) return;
        autoSizeTextarea(el);
        el.focus();
        el.select();
      });
    }
  }, [autoSizeTextarea, editingKey]);

  useEffect(() => {
    if (editingKey !== null) {
      autoSizeTextarea(editInputRef.current);
    }
  }, [autoSizeTextarea, editingKey, editingValue]);

  useEffect(() => {
    if (addingProp) {
      window.requestAnimationFrame(() => {
        autoSizeTextarea(newPropNameRef.current, 72);
        autoSizeTextarea(newPropValueRef.current, 120);
        newPropNameRef.current?.focus();
      });
    }
  }, [addingProp, autoSizeTextarea]);

  useEffect(() => {
    if (addingProp) {
      autoSizeTextarea(newPropNameRef.current, 72);
    }
  }, [addingProp, autoSizeTextarea, newPropName]);

  useEffect(() => {
    if (addingProp) {
      autoSizeTextarea(newPropValueRef.current, 120);
    }
  }, [addingProp, autoSizeTextarea, newPropValue]);

  // Global Escape closes card when not actively editing
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== "Escape") return;
      if (editingKeyRef.current !== null) {
        event.preventDefault();
        setEditingKey(null);
        return;
      }
      if (addingPropRef.current) {
        event.preventDefault();
        setAddingProp(false);
        return;
      }
      void boomflowApi.hideCaptureHoverCard();
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, []);

  // Prevent native OS document scrollbars on the frameless hover card window;
  // only the inner shadcn <ScrollArea> scrolls when property lists grow tall.
  useEffect(() => {
    const prevHtmlOverflow = document.documentElement.style.overflow;
    const prevBodyOverflow = document.body.style.overflow;
    document.documentElement.style.overflow = "hidden";
    document.body.style.overflow = "hidden";
    return () => {
      document.documentElement.style.overflow = prevHtmlOverflow;
      document.body.style.overflow = prevBodyOverflow;
    };
  }, []);

  // Measure actual card height (accounting for BoomFlow UI zoom) and ask Rust to snugly size the popup
  useEffect(() => {
    const node = rootRef.current;
    if (!node || typeof ResizeObserver === "undefined") return;

    const zoom = Number.isFinite(uiScale) && uiScale > 0 ? uiScale : 1;
    let rafId = 0;
    const syncBounds = () => {
      if (rafId) window.cancelAnimationFrame(rafId);
      rafId = window.requestAnimationFrame(() => {
        const measured = Math.ceil(node.getBoundingClientRect().height * zoom);
        const width = Math.ceil(388 * zoom);
        if (measured > 40) {
          void boomflowApi.resizeCaptureHoverCard({ width, height: measured });
        }
      });
    };

    syncBounds();
    const observer = new ResizeObserver(syncBounds);
    observer.observe(node);
    return () => {
      if (rafId) window.cancelAnimationFrame(rafId);
      observer.disconnect();
    };
  }, [part, showAll, editingKey, addingProp, isPreview, uiScale]);

  const { rows, totalPropCount, pinnedRowCount } = useMemo(() => {
    if (!part) {
      return { rows: [] as PropertyRowItem[], totalPropCount: 0, pinnedRowCount: 0 };
    }

    const readOnlyLower = new Set(
      (part.readOnlyProps ?? []).map((name) => name.trim().toLowerCase())
    );
    const propsLowerMap = new Map<string, { key: string; value: string }>();
    for (const [k, v] of Object.entries(part.properties ?? {})) {
      const clean = k.trim();
      if (!clean || INTERNAL_NOISE_LOWER.has(clean.toLowerCase())) continue;
      const lk = clean.toLowerCase();
      if (!propsLowerMap.has(lk) || !propsLowerMap.get(lk)?.value) {
        propsLowerMap.set(lk, { key: clean, value: v ?? "" });
      }
    }

    const emittedLower = new Set<string>();
    const pinnedRows: PropertyRowItem[] = [];

    for (const configuredField of config.fields ?? []) {
      const cleanField = configuredField.trim();
      if (!cleanField) continue;
      const lk = cleanField.toLowerCase();
      if (emittedLower.has(lk)) continue;
      emittedLower.add(lk);

      const matched = propsLowerMap.get(lk);
      const effectiveKey = matched?.key ?? cleanField;
      const effectiveVal = matched?.value ?? "";
      const isReadOnly = readOnlyLower.has(lk);

      if (!effectiveVal && config.skipEmpty && !showAll) {
        continue;
      }

      pinnedRows.push({
        key: effectiveKey,
        value: effectiveVal,
        readOnly: isReadOnly,
        canDelete: !isReadOnly && !CORE_NON_DELETABLE_LOWER.has(lk) && Boolean(matched),
        isPinnedField: true,
        configField: cleanField
      });
    }

    const extraRows: PropertyRowItem[] = [];
    for (const [lk, entry] of propsLowerMap.entries()) {
      if (emittedLower.has(lk)) continue;
      const isReadOnly = readOnlyLower.has(lk);
      if (!entry.value && config.skipEmpty) continue;
      extraRows.push({
        key: entry.key,
        value: entry.value,
        readOnly: isReadOnly,
        canDelete: !isReadOnly && !CORE_NON_DELETABLE_LOWER.has(lk),
        isPinnedField: false
      });
    }
    extraRows.sort((a, b) => a.key.localeCompare(b.key));

    let combined: PropertyRowItem[];
    if (!showAll) {
      combined = pinnedRows;
    } else if (allOrder.length === 0) {
      combined = [...pinnedRows, ...extraRows];
    } else {
      const orderRank = new Map<string, number>();
      allOrder.forEach((name, idx) => {
        const lk = name.trim().toLowerCase();
        if (lk && !orderRank.has(lk)) {
          orderRank.set(lk, idx);
        }
      });
      const defaultAll = [...pinnedRows, ...extraRows];
      const defaultIdx = new Map<string, number>();
      defaultAll.forEach((item, idx) => defaultIdx.set(item.key.toLowerCase(), idx));

      combined = [...defaultAll].sort((a, b) => {
        const ra = orderRank.get(a.key.toLowerCase());
        const rb = orderRank.get(b.key.toLowerCase());
        if (ra !== undefined && rb !== undefined) return ra - rb;
        if (ra !== undefined) return -1;
        if (rb !== undefined) return 1;
        return (defaultIdx.get(a.key.toLowerCase()) ?? 0) - (defaultIdx.get(b.key.toLowerCase()) ?? 0);
      });
    }

    return {
      rows: combined,
      totalPropCount: pinnedRows.length + extraRows.length,
      pinnedRowCount: pinnedRows.length
    };
  }, [allOrder, config.fields, config.skipEmpty, part, showAll]);

  const handleDragEnd = useCallback(
    (event: DragEndEvent) => {
      setIsDraggingRow(false);
      const { active, over } = event;
      if (!over || active.id === over.id) return;

      const oldIndex = rows.findIndex((r) => r.key === active.id);
      const newIndex = rows.findIndex((r) => r.key === over.id);
      if (oldIndex < 0 || newIndex < 0 || oldIndex === newIndex) return;

      const reorderedRows = arrayMove(rows, oldIndex, newIndex);
      const reorderedKeys = reorderedRows.map((r) => r.key);

      // 1. Always persist remembered global order for All-properties view
      const nextGlobalOrder = mergeVisibleOrderIntoGlobal(
        allOrder.length > 0 ? allOrder : rows.map((r) => r.key),
        reorderedKeys
      );
      setAllOrder(nextGlobalOrder);
      writeStoredHoverAllOrder(nextGlobalOrder);

      // 2. Also update persisted config.fields order if pinned fields changed relative order
      const prevFields = configRef.current.fields ?? [];
      const pinnedVisibleOrder = reorderedRows
        .filter((r) => r.isPinnedField)
        .map((r) => r.configField ?? r.key);
      if (pinnedVisibleOrder.length > 1) {
        const nextFields = mergeVisibleOrderIntoGlobal(prevFields, pinnedVisibleOrder);
        const fieldsChanged =
          nextFields.length === prevFields.length &&
          nextFields.some((f, idx) => f.toLowerCase() !== prevFields[idx]?.toLowerCase());
        if (fieldsChanged) {
          const nextCfg: CaptureHoverTooltipConfig = {
            ...configRef.current,
            fields: nextFields
          };
          setConfig(nextCfg);
          writeStoredHoverFieldsSync(nextFields);
          void boomflowApi.saveCaptureHoverTooltipConfig(nextCfg).catch(() => {
            // Keep optimistic local order
          });
        }
      }

      flashFeedback("ok", t("cardOrderSaved"));
    },
    [allOrder, flashFeedback, rows, t]
  );

  const handleTogglePin = useCallback(() => {
    setPinned((prev) => {
      const next = !prev;
      void boomflowApi.setCaptureHoverCardInteraction({ pinned: next });
      return next;
    });
  }, []);

  const handleHeaderMouseDown = useCallback((event: React.MouseEvent<HTMLDivElement>) => {
    if (event.button !== 0 || event.detail !== 1) return;
    const target = event.target as HTMLElement | null;
    if (target?.closest("button, a, input, textarea, [data-no-drag='true']")) {
      return;
    }
    event.preventDefault();
    void boomflowApi.startCaptureHoverCardDrag().catch(() => {
      // Ignore outside desktop runtime (e.g. web preview)
    });
  }, []);

  const handleLocatePart = useCallback(async () => {
    if (!part || isPreview) return;
    try {
      await boomflowApi.locateCapturePart({
        objectId: part.objectId || undefined,
        refdes: part.refdes || undefined,
        pageName: part.pageName || undefined,
        zoom: false
      });
    } catch (error) {
      flashFeedback(
        "error",
        error instanceof Error ? error.message : t("cardEditFailed")
      );
    }
  }, [flashFeedback, isPreview, part, t]);

  const handleCopyValue = useCallback(
    async (value: string) => {
      if (!value) return;
      try {
        await navigator.clipboard.writeText(value);
        flashFeedback("ok", t("cardCopied"));
      } catch {
        // Ignore clipboard denial
      }
    },
    [flashFeedback, t]
  );

  const startEditRow = useCallback(
    (row: PropertyRowItem) => {
      if (row.readOnly || savingProp) return;
      setAddingProp(false);
      setEditingKey(row.key);
      setEditingValue(row.value);
    },
    [savingProp]
  );

  const commitPropertyChange = useCallback(
    async (propName: string, propValue: string, deleteProp = false) => {
      if (!part || savingProp) return;
      const cleanName = propName.trim();
      if (!cleanName) return;

      if (isPreview) {
        setPart((prev) => {
          if (!prev) return prev;
          const nextProps = { ...prev.properties };
          if (deleteProp) {
            delete nextProps[cleanName];
          } else {
            nextProps[cleanName] = propValue;
          }
          return {
            ...prev,
            value:
              cleanName.toLowerCase() === "value" && !deleteProp ? propValue : prev.value,
            properties: nextProps
          };
        });
        setEditingKey(null);
        setAddingProp(false);
        setNewPropName("");
        setNewPropValue("");
        flashFeedback(
          "ok",
          deleteProp
            ? t("cardDeletedHint", { prop: cleanName })
            : t("cardSavedHint", { prop: cleanName })
        );
        return;
      }

      setSavingProp(true);
      try {
        const res = await boomflowApi.updateCaptureHoverPartProperty({
          objectId: part.objectId,
          occId: part.occId,
          refdes: part.refdes,
          pageName: part.pageName,
          propName: cleanName,
          propValue,
          delete: deleteProp
        });
        if (res.part) {
          setPart(res.part);
        }
        setEditingKey(null);
        setAddingProp(false);
        setNewPropName("");
        setNewPropValue("");
        flashFeedback(
          "ok",
          deleteProp
            ? t("cardDeletedHint", { prop: cleanName })
            : t("cardSavedHint", { prop: cleanName })
        );
      } catch (error) {
        flashFeedback(
          "error",
          error instanceof Error ? error.message : t("cardEditFailed")
        );
      } finally {
        setSavingProp(false);
      }
    },
    [flashFeedback, isPreview, part, savingProp, t]
  );

  const isNcPart = Boolean(part?.value && /^nc\//i.test(part.value.trim()));
  const fixedPanelMode = Boolean(config.fixedPanelMode);
  const pinAriaLabel = fixedPanelMode
    ? pinned
      ? t("cardUnlockPartAria")
      : t("cardLockPartAria")
    : pinned
      ? t("cardUnpinAria")
      : t("cardPinAria");
  const rowIds = useMemo(() => rows.map((r) => r.key), [rows]);

  return (
    <div
      ref={rootRef}
      className="flex w-full flex-col border border-border bg-popover text-popover-foreground select-none"
    >
      {/* Header Bar */}
      <div
        aria-label={t("cardDragWindowAria")}
        onMouseDown={handleHeaderMouseDown}
        className="group/header relative flex cursor-grab items-center justify-between gap-2 border-b bg-muted/35 px-3 pt-2.5 pb-2 active:cursor-grabbing"
      >
        <span
          aria-hidden="true"
          className="pointer-events-none absolute top-1 left-1/2 h-[3px] w-8 -translate-x-1/2 rounded-full bg-muted-foreground/25 transition-colors group-hover/header:bg-muted-foreground/45"
        />
        <div className="flex min-w-0 flex-wrap items-center gap-1.5">
          <span className="truncate font-mono text-sm font-semibold text-foreground">
            {part?.refdes || "Capture"}
          </span>
          {part?.value ? (
            <Badge
              variant={isNcPart ? "destructive" : "secondary"}
              className="max-w-36 truncate font-mono text-[11px]"
            >
              {part.value}
            </Badge>
          ) : null}
          {part?.hasOccurrence ? (
            <Badge variant="outline" className="text-[10px]">
              {part.occurrenceCount && part.occurrenceCount > 1
                ? t("cardOccurrenceCountBadge", { count: part.occurrenceCount })
                : t("cardOccurrenceBadge")}
            </Badge>
          ) : null}
        </div>

        <div
          data-no-drag="true"
          className="flex shrink-0 cursor-default items-center gap-0.5"
        >
          <Button
            type="button"
            variant={pinned ? "secondary" : "ghost"}
            size="icon-xs"
            aria-label={pinAriaLabel}
            title={pinAriaLabel}
            onClick={handleTogglePin}
          >
            <IconPlaceholder
              lucide="Pin"
              hugeicons="PinIcon"
              remixicon="RiPushpinLine"
              className={cn("size-3.5", pinned && "text-primary")}
            />
          </Button>
          {part && !isPreview ? (
            <Button
              type="button"
              variant="ghost"
              size="icon-xs"
              aria-label={t("cardLocateAria")}
              title={t("cardLocateAria")}
              onClick={() => void handleLocatePart()}
            >
              <IconPlaceholder
                lucide="Crosshair"
                hugeicons="Target02Icon"
                remixicon="RiFocus3Line"
                className="size-3.5"
              />
            </Button>
          ) : null}
          <Button
            type="button"
            variant="ghost"
            size="icon-xs"
            aria-label={t("cardCloseAria")}
            title={t("cardCloseAria")}
            onClick={() => void boomflowApi.hideCaptureHoverCard()}
          >
            <IconPlaceholder
              lucide="X"
              hugeicons="Cancel01Icon"
              remixicon="RiCloseLine"
              className="size-3.5"
            />
          </Button>
        </div>
      </div>

      {isPreview ? (
        <div className="border-b bg-muted/20 px-3 py-1 text-[11px] text-muted-foreground">
          {t("cardPreviewBadge")}
        </div>
      ) : null}

      {/* Properties Body */}
      {!part ? (
        <div className="px-3 py-5 text-center text-xs text-muted-foreground">
          {fixedPanelMode ? t("cardNoPartFixed") : t("cardNoPart")}
        </div>
      ) : (
        <ScrollArea viewportClassName="max-h-72 [&>div]:!block">
          <div className="space-y-0.5 p-1.5">
            <DndContext
              sensors={sensors}
              collisionDetection={closestCenter}
              modifiers={[restrictToVerticalAxis, restrictToParentElement]}
              onDragStart={() => setIsDraggingRow(true)}
              onDragCancel={() => setIsDraggingRow(false)}
              onDragEnd={handleDragEnd}
            >
              <SortableContext items={rowIds} strategy={verticalListSortingStrategy}>
                {rows.map((row) => {
                  const isRowEditing = editingKey === row.key;
                  if (isRowEditing) {
                    return (
                      <form
                        key={row.key}
                        className={cn(
                          "flex items-start gap-1.5 bg-accent/35 px-1.5 py-1 text-xs",
                          SHADCN_ITEM_RADIUS
                        )}
                        onSubmit={(event) => {
                          event.preventDefault();
                          void commitPropertyChange(row.key, editingValue, false);
                        }}
                      >
                        <div
                          className="flex w-28 shrink-0 items-center gap-1 pt-0.5 text-muted-foreground"
                          title={row.key}
                        >
                          <IconPlaceholder
                            lucide="GripVertical"
                            hugeicons="DragDropVerticalIcon"
                            remixicon="RiDraggable"
                            strokeWidth={gripStrokeWidth}
                            className="size-4 shrink-0 text-foreground/30"
                          />
                          <span className="min-w-0 truncate font-mono text-[11px]">
                            {row.key}
                          </span>
                        </div>
                        <textarea
                          ref={editInputRef}
                          rows={1}
                          value={editingValue}
                          disabled={savingProp}
                          onChange={(event) => setEditingValue(event.target.value)}
                          onKeyDown={(event) => {
                            if (event.key === "Escape") {
                              event.preventDefault();
                              event.stopPropagation();
                              setEditingKey(null);
                              return;
                            }
                            if (
                              event.key === "Enter" &&
                              !event.shiftKey &&
                              !event.nativeEvent.isComposing
                            ) {
                              event.preventDefault();
                              void commitPropertyChange(row.key, editingValue, false);
                            }
                          }}
                          className={cn(
                            "min-w-0 flex-1 resize-none border border-ring/70 bg-background px-1.5 py-0.5 font-mono text-xs leading-normal text-foreground outline-none focus-visible:ring-2 focus-visible:ring-ring/40 select-text break-words",
                            SHADCN_ITEM_RADIUS
                          )}
                        />
                        <div className="flex shrink-0 items-center gap-0.5">
                          <Button
                            type="submit"
                            variant="default"
                            size="icon-xs"
                            disabled={savingProp}
                            aria-label={t("cardSaveAria")}
                            title={t("cardSaveAria")}
                          >
                            <IconPlaceholder
                              lucide="Check"
                              hugeicons="Tick01Icon"
                              remixicon="RiCheckLine"
                              className="size-3"
                            />
                          </Button>
                          <Button
                            type="button"
                            variant="ghost"
                            size="icon-xs"
                            disabled={savingProp}
                            aria-label={t("cardCancelAria")}
                            title={t("cardCancelAria")}
                            onClick={() => setEditingKey(null)}
                          >
                            <IconPlaceholder
                              lucide="X"
                              hugeicons="Cancel01Icon"
                              remixicon="RiCloseLine"
                              className="size-3"
                            />
                          </Button>
                        </div>
                      </form>
                    );
                  }

                  return (
                    <SortablePropertyRow
                      key={row.key}
                      row={row}
                      disabled={editingKey !== null}
                      gripStrokeWidth={gripStrokeWidth}
                      emptyPlaceholder={config.emptyPlaceholder}
                      savingProp={savingProp}
                      dragAriaLabel={t("cardDragSortAria")}
                      clickToEditTitle={t("cardClickToEdit")}
                      readOnlyTitle={t("cardReadOnly")}
                      emptyValueLabel={t("cardEmptyValue")}
                      copyAriaLabel={t("cardCopyAria")}
                      deleteAriaLabel={t("cardDeleteAria")}
                      onStartEdit={startEditRow}
                      onCopy={(val) => void handleCopyValue(val)}
                      onDelete={(key) => void commitPropertyChange(key, "", true)}
                    />
                  );
                })}
              </SortableContext>
            </DndContext>
            {pluginEnrichments.length > 0 ? (
              <div className="mt-1.5 border-t border-border/70 pt-1.5">
                <div className="flex flex-col gap-1">
                  {pluginEnrichments.map((item, idx) => (
                    <div
                      key={`${item.sourcePluginId}-${item.label}-${idx}`}
                      className={cn(
                        "flex items-center justify-between gap-2 bg-muted/40 px-1.5 py-1 text-xs",
                        SHADCN_ITEM_RADIUS
                      )}
                    >
                      <span className="min-w-0 truncate text-[11px] text-muted-foreground">
                        {item.label}
                      </span>
                      <div className="flex min-w-0 items-center gap-1.5">
                        <span className="truncate font-mono text-xs text-foreground">
                          {item.value}
                        </span>
                        {item.badge ? (
                          <Badge variant="secondary" className="shrink-0">
                            {item.badge}
                          </Badge>
                        ) : null}
                        <Badge
                          variant="outline"
                          className="shrink-0 font-mono text-[10px]"
                          title={item.sourcePluginId}
                        >
                          {item.sourcePluginId.split(".").pop() ?? item.sourcePluginId}
                        </Badge>
                      </div>
                    </div>
                  ))}
                </div>
              </div>
            ) : null}
          </div>
        </ScrollArea>
      )}

      {/* Inline Add New Property Bar */}
      {addingProp && part ? (
        <form
          className="border-t bg-muted/25 px-3 py-2"
          onSubmit={(event) => {
            event.preventDefault();
            if (!newPropName.trim()) return;
            void commitPropertyChange(newPropName, newPropValue, false);
          }}
        >
          <div className="flex items-start gap-1.5">
            <textarea
              ref={newPropNameRef}
              rows={1}
              value={newPropName}
              disabled={savingProp}
              placeholder={t("cardAddPropNamePlaceholder")}
              onChange={(event) => setNewPropName(event.target.value)}
              onKeyDown={(event) => {
                if (event.key === "Escape") {
                  event.preventDefault();
                  event.stopPropagation();
                  setAddingProp(false);
                  return;
                }
                if (
                  event.key === "Enter" &&
                  !event.shiftKey &&
                  !event.nativeEvent.isComposing
                ) {
                  event.preventDefault();
                  newPropValueRef.current?.focus();
                }
              }}
              className={cn(
                "w-28 shrink-0 resize-none border border-input bg-background px-1.5 py-0.5 font-mono text-xs leading-normal text-foreground outline-none focus-visible:border-ring focus-visible:ring-2 focus-visible:ring-ring/40 select-text",
                SHADCN_ITEM_RADIUS
              )}
            />
            <textarea
              ref={newPropValueRef}
              rows={1}
              value={newPropValue}
              disabled={savingProp}
              placeholder={t("cardAddPropValuePlaceholder")}
              onChange={(event) => setNewPropValue(event.target.value)}
              onKeyDown={(event) => {
                if (event.key === "Escape") {
                  event.preventDefault();
                  event.stopPropagation();
                  setAddingProp(false);
                  return;
                }
                if (
                  event.key === "Enter" &&
                  !event.shiftKey &&
                  !event.nativeEvent.isComposing
                ) {
                  event.preventDefault();
                  if (!newPropName.trim()) return;
                  void commitPropertyChange(newPropName, newPropValue, false);
                }
              }}
              className={cn(
                "min-w-0 flex-1 resize-none border border-input bg-background px-1.5 py-0.5 font-mono text-xs leading-normal text-foreground outline-none focus-visible:border-ring focus-visible:ring-2 focus-visible:ring-ring/40 select-text break-words",
                SHADCN_ITEM_RADIUS
              )}
            />
            <div className="flex shrink-0 items-center gap-0.5">
              <Button
                type="submit"
                variant="default"
                size="icon-xs"
                disabled={savingProp || !newPropName.trim()}
                aria-label={t("cardSaveAria")}
                title={t("cardSaveAria")}
              >
                <IconPlaceholder
                  lucide="Check"
                  hugeicons="Tick01Icon"
                  remixicon="RiCheckLine"
                  className="size-3"
                />
              </Button>
              <Button
                type="button"
                variant="ghost"
                size="icon-xs"
                disabled={savingProp}
                aria-label={t("cardCancelAria")}
                title={t("cardCancelAria")}
                onClick={() => {
                  setAddingProp(false);
                  setNewPropName("");
                  setNewPropValue("");
                }}
              >
                <IconPlaceholder
                  lucide="X"
                  hugeicons="Cancel01Icon"
                  remixicon="RiCloseLine"
                  className="size-3"
                />
              </Button>
            </div>
          </div>
        </form>
      ) : null}

      {/* Footer Bar */}
      <div className="flex items-center justify-between gap-2 border-t bg-muted/25 px-2.5 py-1.5">
        <div className="flex shrink-0 items-center gap-1">
          {part ? (
            <>
              <Button
                type="button"
                variant={addingProp ? "secondary" : "ghost"}
                size="xs"
                disabled={savingProp}
                onClick={() => {
                  setEditingKey(null);
                  setAddingProp((prev) => !prev);
                }}
              >
                <IconPlaceholder
                  lucide="Plus"
                  hugeicons="Add01Icon"
                  remixicon="RiAddLine"
                  className="size-3"
                />
                <span>{t("cardAddProp")}</span>
              </Button>
              {totalPropCount > pinnedRowCount ? (
                <Button
                  type="button"
                  variant={showAll ? "secondary" : "ghost"}
                  size="xs"
                  onClick={handleToggleShowAll}
                >
                  {showAll
                    ? t("cardShowPinned", { count: pinnedRowCount })
                    : t("cardShowAll", { count: totalPropCount })}
                </Button>
              ) : null}
            </>
          ) : null}
        </div>

        <div className="min-w-0 flex-1 truncate text-center text-[11px]">
          {feedback ? (
            <span
              title={feedback.text}
              className={cn(
                "font-medium",
                feedback.kind === "error" ? "text-destructive" : "text-primary"
              )}
            >
              {feedback.text}
            </span>
          ) : null}
        </div>

        <label
          htmlFor="capture-hover-card-fixed-mode"
          title={t("cardFixedModeHint")}
          className="flex shrink-0 cursor-pointer items-center gap-1.5 text-[11px] text-muted-foreground transition-colors hover:text-foreground"
        >
          <span className={cn(fixedPanelMode && "font-medium text-foreground")}>
            {t("cardFixedModeLabel")}
          </span>
          <Switch
            id="capture-hover-card-fixed-mode"
            size="sm"
            checked={fixedPanelMode}
            onCheckedChange={handleToggleFixedPanelMode}
          />
        </label>
      </div>
    </div>
  );
}
