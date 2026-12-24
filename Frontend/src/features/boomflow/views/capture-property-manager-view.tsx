import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { toast } from "sonner";

import { IconPlaceholder } from "@/components/ui/icons/icon-placeholder";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Checkbox } from "@/components/ui/checkbox";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { ScrollArea } from "@/components/ui/scroll-area";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Switch } from "@/components/ui/switch";
import { Tabs, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { boomflowApi } from "@/features/boomflow/api/boomflow-api";
import { CaptureBomExportDialog } from "@/features/boomflow/components/capture-bom-export-dialog";
import { COMPACT_WINDOW_WIDTH, SHADCN_PANEL_RADIUS } from "@/features/boomflow/constants";
import { useCaptureBridgeEvents } from "@/features/boomflow/hooks/use-capture-bridge-events";
import { useAppStore } from "@/features/boomflow/store";
import type {
  CapturePartTargetRef,
  CapturePropertyCellEdit,
  CapturePropertyManagerDataResult,
  CapturePropertyManagerItem,
  CapturePropertyManagerScope
} from "@/features/boomflow/types";
import { loadWideModePref, saveWideModePref, setWindowExpandedByTool } from "@/features/boomflow/utils";
import { cn } from "@/lib/utils";

const WIDE_PREF_TOOL_ID = "capture-property-manager";

const STORAGE_KEY_PREFS = "boomflow.capturePropertyManager.prefs.v2";
const DEFAULT_COLUMNS = ["Value", "PCB Footprint", "Tolerance", "Voltage"];
const WIDE_BREAKPOINT_PX = 680;
const WIDE_WINDOW_WIDTH = 1120;
const MAX_UNDO_HISTORY = 50;
const GRID_ROW_HEIGHT_PX = 27;
const GRID_OVERSCAN_ROWS = 12;
const CORE_NON_DELETABLE_LOWER = new Set([
  "part reference",
  "reference",
  "value",
  "pcb footprint",
  "source library",
  "source package",
  "source part",
  "primitive",
  "graphic",
  "occurrence",
  "split part",
  "implementation path",
  "id"
]);

interface StoredPrefs {
  scope: CapturePropertyManagerScope;
  autoLocate: boolean;
  autoZoom: boolean;
  visibleColumns: string[];
  columnWidths: Record<string, number>;
}

interface CellCoord {
  row: number;
  col: number;
}

interface GridColumnDef {
  key: string;
  propName: string;
  label: string;
  readOnly: boolean;
  isPage?: boolean;
  isRefdes?: boolean;
  width: number;
}

type DirtyMap = Record<string, Record<string, string>>;

function loadPrefs(): StoredPrefs {
  try {
    const raw = localStorage.getItem(STORAGE_KEY_PREFS);
    if (raw) {
      const parsed = JSON.parse(raw) as Partial<StoredPrefs>;
      const scope: CapturePropertyManagerScope =
        parsed.scope === "page" || parsed.scope === "selection" ? parsed.scope : "design";
      const visibleColumns =
        Array.isArray(parsed.visibleColumns) && parsed.visibleColumns.length > 0
          ? parsed.visibleColumns.filter((c): c is string => typeof c === "string" && c.trim() !== "")
          : DEFAULT_COLUMNS;
      const columnWidths: Record<string, number> = {};
      if (parsed.columnWidths && typeof parsed.columnWidths === "object") {
        for (const [k, v] of Object.entries(parsed.columnWidths)) {
          if (typeof v === "number" && Number.isFinite(v) && v >= 56 && v <= 480) {
            columnWidths[k] = Math.round(v);
          }
        }
      }
      return {
        scope,
        autoLocate: parsed.autoLocate !== false,
        autoZoom: parsed.autoZoom !== false,
        visibleColumns,
        columnWidths
      };
    }
  } catch {
    // ignore corrupted storage
  }
  return {
    scope: "design",
    autoLocate: true,
    autoZoom: true,
    visibleColumns: DEFAULT_COLUMNS,
    columnWidths: {}
  };
}

function getDefaultColumnWidth(colKey: string): number {
  if (colKey === "__refdes__") return 108;
  if (colKey === "__page__") return 132;
  const low = colKey.toLowerCase();
  if (low === "value") return 128;
  if (low === "pcb footprint") return 132;
  if (low === "tolerance" || low === "voltage") return 96;
  if (low === "source library" || low === "description") return 172;
  return 112;
}

let measureCanvasCtx: CanvasRenderingContext2D | null | undefined;
function measureTextWidthPx(text: string, isMono = false): number {
  if (!text) return 0;
  if (measureCanvasCtx === undefined) {
    try {
      const canvas = document.createElement("canvas");
      measureCanvasCtx = canvas.getContext("2d");
    } catch {
      measureCanvasCtx = null;
    }
  }
  if (measureCanvasCtx) {
    measureCanvasCtx.font = isMono
      ? '500 12px "JetBrains Mono", monospace'
      : '400 12px "Inter", "Segoe UI", sans-serif';
    return Math.ceil(measureCanvasCtx.measureText(text).width);
  }
  return text.length * 8;
}

function savePrefs(prefs: StoredPrefs): void {
  try {
    localStorage.setItem(STORAGE_KEY_PREFS, JSON.stringify(prefs));
  } catch {
    // ignore storage quota errors
  }
}

function getErrorMessage(error: unknown): string {
  if (error && typeof error === "object") {
    const maybe = error as { message?: unknown; detail?: unknown };
    if (typeof maybe.message === "string" && maybe.message.trim()) {
      return maybe.message;
    }
    if (typeof maybe.detail === "string" && maybe.detail.trim()) {
      return maybe.detail;
    }
  }
  return String(error ?? "Unknown error");
}

function getItemKey(item: CapturePropertyManagerItem): string {
  if (item.occId && item.occId.trim()) {
    return `occ:${item.occId.trim()}`;
  }
  const scopePrefix = item.schOccId?.trim()
    ? `schocc:${item.schOccId.trim()}`
    : item.hierPath?.trim()
      ? `hier:${item.hierPath.trim()}`
      : item.pageName || "";
  const baseId = item.objectKey || item.objectId || item.refdes || "";
  return scopePrefix ? `${scopePrefix}::${baseId}` : baseId;
}

function shortPageLabel(item: { pageName: string; rawPageName?: string; hierPath?: string }): string {
  const cleanHier = (item.hierPath || "").replace(/^\/+/, "").trim();
  if (item.rawPageName && item.rawPageName.trim()) {
    return cleanHier ? `${cleanHier}/${item.rawPageName.trim()}` : item.rawPageName.trim();
  }
  const slashIdx = item.pageName.indexOf("/");
  return slashIdx >= 0 ? item.pageName.slice(slashIdx + 1) : item.pageName;
}

function getRawPropertyValue(item: CapturePropertyManagerItem, propName: string): string {
  if (propName in item.properties) {
    return item.properties[propName] ?? "";
  }
  const lower = propName.toLowerCase();
  if (lower === "part reference" || lower === "reference") return item.refdes;
  if (lower === "value") return item.value;
  if (lower === "pcb footprint") return item.footprint;
  for (const [k, v] of Object.entries(item.properties)) {
    if (k.toLowerCase() === lower) {
      return v ?? "";
    }
  }
  return "";
}

function cloneDirtyMap(map: DirtyMap): DirtyMap {
  const next: DirtyMap = {};
  for (const [itemKey, props] of Object.entries(map)) {
    next[itemKey] = { ...props };
  }
  return next;
}

function parseClipboardTsv(text: string): string[][] {
  const normalized = text.replace(/\r\n/g, "\n").replace(/\r/g, "\n");
  const trimmed = normalized.endsWith("\n") ? normalized.slice(0, -1) : normalized;
  if (trimmed === "") return [[""]];
  return trimmed.split("\n").map((line) => line.split("\t"));
}

const NATURAL_COLLATOR = new Intl.Collator(undefined, { numeric: true, sensitivity: "base" });

type SortField = "__refdes__" | "__page__" | string;

export function CapturePropertyManagerView() {
  const { t } = useTranslation("capture-property-manager");
  const captureBridgeStatus = useAppStore((s) => s.captureBridgeStatus);
  const bridgeAvailable = useAppStore((s) => s.bridgeAvailable);
  const bridgeReady = Boolean(captureBridgeStatus?.bridgeReady);
  const selectedCaptureDesign = captureBridgeStatus?.selectedDesign ?? "";

  const initialPrefs = useMemo(() => loadPrefs(), []);
  const [scope, setScope] = useState<CapturePropertyManagerScope>(initialPrefs.scope);
  const [autoLocate, setAutoLocate] = useState<boolean>(initialPrefs.autoLocate);
  const [autoZoom, setAutoZoom] = useState<boolean>(initialPrefs.autoZoom);
  const [visibleColumns, setVisibleColumns] = useState<string[]>(initialPrefs.visibleColumns);
  const [columnWidths, setColumnWidths] = useState<Record<string, number>>(initialPrefs.columnWidths);

  // Column resize & drag-to-reorder state
  const [resizingColKey, setResizingColKey] = useState<string | null>(null);
  const [draggingColKey, setDraggingColKey] = useState<string | null>(null);
  const [colDropTarget, setColDropTarget] = useState<{
    colKey: string;
    side: "left" | "right";
  } | null>(null);
  const colResizeRef = useRef<{ colKey: string; startX: number; startWidth: number } | null>(null);
  const colDragPendingRef = useRef<{ colKey: string; startX: number; active: boolean } | null>(null);
  const colDropTargetRef = useRef<{ colKey: string; side: "left" | "right" } | null>(null);
  colDropTargetRef.current = colDropTarget;
  const suppressSortUntilRef = useRef(0);

  const [data, setData] = useState<CapturePropertyManagerDataResult | null>(null);
  const [customColumns, setCustomColumns] = useState<string[]>([]);
  const [loading, setLoading] = useState(false);
  const [searchText, setSearchText] = useState("");
  const [pageFilter, setPageFilter] = useState<string>("__ALL__");
  const [pageFilterOpen, setPageFilterOpen] = useState(false);
  const [sortField, setSortField] = useState<SortField>("__refdes__");
  const [sortDir, setSortDir] = useState<"asc" | "desc">("asc");

  // Excel cell selection & drag-fill state
  const [selAnchor, setSelAnchor] = useState<CellCoord | null>(null);
  const [selFocus, setSelFocus] = useState<CellCoord | null>(null);
  const [dragMode, setDragMode] = useState<"none" | "select" | "fill">("none");
  const [fillTargetRow, setFillTargetRow] = useState<number | null>(null);

  // Inline grid cell editor
  const [editingCell, setEditingCell] = useState<CellCoord | null>(null);
  const [editingCellValue, setEditingCellValue] = useState("");

  // Pending draft edits & undo stack (0ms Excel editing -> batch apply to Capture!)
  const [dirtyMap, setDirtyMap] = useState<DirtyMap>({});
  const dirtyMapRef = useRef<DirtyMap>({});
  dirtyMapRef.current = dirtyMap;
  const [undoStack, setUndoStack] = useState<DirtyMap[]>([]);
  const [applyingEdits, setApplyingEdits] = useState(false);

  // Add new column popover
  const [addColOpen, setAddColOpen] = useState(false);
  const [addColName, setAddColName] = useState("");
  const [addColDefault, setAddColDefault] = useState("");

  // Inline Find & Replace bar (Ctrl+H)
  const [replaceOpen, setReplaceOpen] = useState(false);
  const [replaceFind, setReplaceFind] = useState("");
  const [replaceWith, setReplaceWith] = useState("");
  const [replaceScope, setReplaceScope] = useState<"all" | "activeCol">("all");
  const [replaceMatchCase, setReplaceMatchCase] = useState(false);

  // Side/Bottom Property Inspector & BOM Export Dialog state
  const [showInspector, setShowInspector] = useState(false);
  const [bomDialogOpen, setBomDialogOpen] = useState(false);
  const [inspectorSearch, setInspectorSearch] = useState("");
  const [inspectorEditingProp, setInspectorEditingProp] = useState<string | null>(null);
  const [inspectorEditingValue, setInspectorEditingValue] = useState("");
  const [addingInspectorProp, setAddingInspectorProp] = useState(false);
  const [newInspectorPropName, setNewInspectorPropName] = useState("");
  const [newInspectorPropValue, setNewInspectorPropValue] = useState("");
  const [deletingProp, setDeletingProp] = useState(false);

  // Locate & responsive window state
  const [locatingKey, setLocatingKey] = useState<string>("");
  const [isWideWindow, setIsWideWindow] = useState(false);
  const [isWideLayout, setIsWideLayout] = useState(false);
  const [windowTransition, setWindowTransition] = useState<"expanding" | "collapsing" | null>(null);
  const [justRevealed, setJustRevealed] = useState(false);

  const cardRef = useRef<HTMLDivElement | null>(null);
  const gridContainerRef = useRef<HTMLDivElement | null>(null);
  const tableScrollRef = useRef<HTMLDivElement | null>(null);
  const headerRowRef = useRef<HTMLTableRowElement | null>(null);
  const [tableScrollTop, setTableScrollTop] = useState(0);
  const [tableViewportHeight, setTableViewportHeight] = useState(520);
  const [tableViewportWidth, setTableViewportWidth] = useState(0);
  const expandedByUserRef = useRef(false);
  const resizingWindowRef = useRef(false);
  const windowTransitionSeqRef = useRef(0);
  const revealTimerRef = useRef<number | null>(null);
  const updateMetricsRef = useRef<() => void>(() => {});
  const locateSeqRef = useRef(0);
  const lastLocatedKeyRef = useRef("");
  const readSeqRef = useRef(0);
  const suppressCaptureEventUntilRef = useRef(0);
  const applyingEditsRef = useRef(false);
  applyingEditsRef.current = applyingEdits;
  const deletingPropRef = useRef(false);
  deletingPropRef.current = deletingProp;
  const editingCellRef = useRef<CellCoord | null>(null);
  editingCellRef.current = editingCell;

  // Observe card width & table scroll viewport size (for responsive layout, exact col widths + virtualization)
  useEffect(() => {
    const el = cardRef.current;
    if (!el || typeof ResizeObserver === "undefined") return;
    let rafId: number | null = null;
    const applyMetrics = () => {
      if (resizingWindowRef.current) return;
      const w = el.getBoundingClientRect().width;
      if (w > 0) setIsWideLayout(w >= WIDE_BREAKPOINT_PX);
      const scroller = tableScrollRef.current;
      if (scroller) {
        const h = scroller.clientHeight;
        if (h > 0) setTableViewportHeight(h);
        const sw = scroller.clientWidth;
        if (sw > 0) setTableViewportWidth(sw);
      }
    };
    updateMetricsRef.current = applyMetrics;
    const scheduleMetrics = () => {
      if (resizingWindowRef.current) return;
      if (rafId !== null) window.cancelAnimationFrame(rafId);
      rafId = window.requestAnimationFrame(() => {
        rafId = null;
        applyMetrics();
      });
    };
    applyMetrics();
    const observer = new ResizeObserver(scheduleMetrics);
    observer.observe(el);
    if (tableScrollRef.current) {
      observer.observe(tableScrollRef.current);
    }
    return () => {
      observer.disconnect();
      if (rafId !== null) window.cancelAnimationFrame(rafId);
    };
  }, [bridgeReady, data, showInspector]);

  const scrollRowIntoView = useCallback((rowIdx: number) => {
    const scroller = tableScrollRef.current;
    if (!scroller) return;
    const headerHeight = 30;
    const rowTop = rowIdx * GRID_ROW_HEIGHT_PX;
    const rowBottom = rowTop + GRID_ROW_HEIGHT_PX;
    const viewTop = scroller.scrollTop;
    const viewBottom = viewTop + Math.max(0, scroller.clientHeight - headerHeight);
    if (rowTop < viewTop) {
      scroller.scrollTop = rowTop;
    } else if (rowBottom > viewBottom) {
      scroller.scrollTop = Math.max(0, rowBottom - (scroller.clientHeight - headerHeight));
    }
  }, []);

  // Persist user preferences
  useEffect(() => {
    savePrefs({ scope, autoLocate, autoZoom, visibleColumns, columnWidths });
  }, [scope, autoLocate, autoZoom, visibleColumns, columnWidths]);

  // Global mouse handlers for smooth column width resizing
  useEffect(() => {
    if (!resizingColKey) return;
    const prevCursor = document.body.style.cursor;
    document.body.style.cursor = "col-resize";
    const onMouseMove = (event: MouseEvent) => {
      const state = colResizeRef.current;
      if (!state) return;
      const nextWidth = Math.max(56, Math.min(480, Math.round(state.startWidth + (event.clientX - state.startX))));
      setColumnWidths((prev) => (prev[state.colKey] === nextWidth ? prev : { ...prev, [state.colKey]: nextWidth }));
    };
    const onMouseUp = () => {
      colResizeRef.current = null;
      setResizingColKey(null);
      suppressSortUntilRef.current = Date.now() + 250;
      document.body.style.cursor = prevCursor;
    };
    window.addEventListener("mousemove", onMouseMove);
    window.addEventListener("mouseup", onMouseUp);
    return () => {
      document.body.style.cursor = prevCursor;
      window.removeEventListener("mousemove", onMouseMove);
      window.removeEventListener("mouseup", onMouseUp);
    };
  }, [resizingColKey]);

  const reorderVisibleColumn = useCallback(
    (sourceKey: string, targetKey: string, side: "left" | "right") => {
      if (sourceKey === targetKey) return;
      setVisibleColumns((prev) => {
        const list = prev.includes(sourceKey) && prev.includes(targetKey) ? [...prev] : [...prev];
        if (!list.includes(sourceKey)) list.push(sourceKey);
        if (!list.includes(targetKey)) list.push(targetKey);
        const fromIdx = list.indexOf(sourceKey);
        if (fromIdx < 0) return prev;
        list.splice(fromIdx, 1);
        const toIdx = list.indexOf(targetKey);
        if (toIdx < 0) return prev;
        const insertIdx = side === "right" ? toIdx + 1 : toIdx;
        list.splice(insertIdx, 0, sourceKey);
        return list;
      });
    },
    []
  );

  // Global mouse handlers for header drag-to-reorder (with 5px drag threshold so click still sorts)
  const startHeaderDragWatch = useCallback(
    (colKey: string, startX: number) => {
      colDragPendingRef.current = { colKey, startX, active: false };
      const onMouseMove = (event: MouseEvent) => {
        const pending = colDragPendingRef.current;
        if (!pending) return;
        if (!pending.active && Math.abs(event.clientX - pending.startX) >= 5) {
          pending.active = true;
          setDraggingColKey(pending.colKey);
          document.body.style.cursor = "grabbing";
        }
        if (!pending.active) return;

        // Track drop target horizontally by X even if cursor drifts vertically outside the header row
        const rowEl = headerRowRef.current;
        if (!rowEl) return;
        const headers = Array.from(rowEl.querySelectorAll<HTMLTableCellElement>("[data-reorder-col]"));
        if (headers.length === 0) return;

        let matched: { colKey: string; side: "left" | "right" } | null = null;
        for (let i = 0; i < headers.length; i++) {
          const th = headers[i];
          const key = th.dataset.reorderCol || "";
          if (!key) continue;
          const rect = th.getBoundingClientRect();
          if (event.clientX <= rect.right || i === headers.length - 1) {
            const side: "left" | "right" =
              event.clientX < rect.left + rect.width / 2 ? "left" : "right";
            matched = key === pending.colKey ? null : { colKey: key, side };
            break;
          }
        }
        setColDropTarget((prev) => {
          if (!matched) return prev ? null : prev;
          if (prev && prev.colKey === matched.colKey && prev.side === matched.side) return prev;
          return matched;
        });
      };
      const onMouseUp = () => {
        const pending = colDragPendingRef.current;
        const target = colDropTargetRef.current;
        colDragPendingRef.current = null;
        if (pending?.active) {
          suppressSortUntilRef.current = Date.now() + 250;
          if (target && target.colKey !== pending.colKey) {
            reorderVisibleColumn(pending.colKey, target.colKey, target.side);
          }
          document.body.style.cursor = "";
        }
        setDraggingColKey(null);
        setColDropTarget(null);
        window.removeEventListener("mousemove", onMouseMove);
        window.removeEventListener("mouseup", onMouseUp);
      };
      window.addEventListener("mousemove", onMouseMove);
      window.addEventListener("mouseup", onMouseUp);
    },
    [reorderVisibleColumn]
  );

  const runWindowWidthTransition = useCallback(
    async (nextWide: boolean, persistPref: boolean) => {
      const seq = ++windowTransitionSeqRef.current;
      const backgroundHex = document.documentElement.classList.contains("dark") ? "#0a0a0a" : "#ffffff";

      if (revealTimerRef.current !== null) {
        window.clearTimeout(revealTimerRef.current);
        revealTimerRef.current = null;
      }
      setJustRevealed(false);

      if (persistPref) {
        saveWideModePref(WIDE_PREF_TOOL_ID, nextWide);
      }
      expandedByUserRef.current = nextWide;
      setWindowExpandedByTool(nextWide);
      resizingWindowRef.current = true;
      setWindowTransition(nextWide ? "expanding" : "collapsing");

      // Wait two frames so the lightweight skeleton is committed and the heavy table/popovers
      // are suspended via content-visibility: hidden before Win32 SetWindowPos starts gliding.
      await new Promise<void>((resolve) =>
        window.requestAnimationFrame(() => window.requestAnimationFrame(() => resolve()))
      );
      if (windowTransitionSeqRef.current !== seq) return;

      try {
        await boomflowApi.setWindowSize({
          width: nextWide ? WIDE_WINDOW_WIDTH : COMPACT_WINDOW_WIDTH,
          animate: true,
          durationMs: nextWide ? 185 : 165,
          backgroundHex
        });
      } catch {
        // Ignore in web preview
      }
      if (windowTransitionSeqRef.current !== seq) return;

      resizingWindowRef.current = false;
      setIsWideWindow(nextWide);
      setWindowTransition(null);
      setJustRevealed(true);
      window.requestAnimationFrame(() => {
        updateMetricsRef.current();
      });
      revealTimerRef.current = window.setTimeout(() => {
        revealTimerRef.current = null;
        setJustRevealed(false);
      }, 180);
    },
    []
  );

  // Auto-expand smoothly on mount if user last used this tool in wide mode.
  // Returning to Home/Settings compact collapse is orchestrated centrally by AppContent.
  useEffect(() => {
    if (bridgeAvailable && loadWideModePref(WIDE_PREF_TOOL_ID) && window.innerWidth < WIDE_BREAKPOINT_PX) {
      void runWindowWidthTransition(true, false);
    } else if (window.innerWidth >= WIDE_BREAKPOINT_PX) {
      setIsWideWindow(true);
    }
    return () => {
      windowTransitionSeqRef.current += 1;
      if (revealTimerRef.current !== null) {
        window.clearTimeout(revealTimerRef.current);
        revealTimerRef.current = null;
      }
    };
  }, [bridgeAvailable, runWindowWidthTransition]);

  const handleToggleWindowWidth = useCallback(async () => {
    const effectiveWide =
      windowTransition === "expanding"
        ? true
        : windowTransition === "collapsing"
          ? false
          : isWideWindow;
    await runWindowWidthTransition(!effectiveWide, true);
  }, [isWideWindow, windowTransition, runWindowWidthTransition]);

  const readOnlyColumnSet = useMemo(() => {
    return new Set((data?.readOnlyColumns ?? []).map((k) => k.toLowerCase()));
  }, [data]);

  const { itemKeyByObj, itemByKeyMap } = useMemo(() => {
    const keyByObj = new Map<CapturePropertyManagerItem, string>();
    const byKey = new Map<string, CapturePropertyManagerItem>();
    const usedCounts = new Map<string, number>();
    for (const item of data?.items ?? []) {
      const baseKey = getItemKey(item) || "__item__";
      const seen = usedCounts.get(baseKey) ?? 0;
      usedCounts.set(baseKey, seen + 1);
      const uniqueKey = seen === 0 ? baseKey : `${baseKey}#${seen}`;
      keyByObj.set(item, uniqueKey);
      byKey.set(uniqueKey, item);
    }
    return { itemKeyByObj: keyByObj, itemByKeyMap: byKey };
  }, [data]);

  const resolveItemKey = useCallback(
    (item: CapturePropertyManagerItem): string => itemKeyByObj.get(item) ?? getItemKey(item),
    [itemKeyByObj]
  );

  const getCellDisplayValue = useCallback(
    (item: CapturePropertyManagerItem, propName: string): string => {
      const key = resolveItemKey(item);
      const draftRow = dirtyMap[key];
      if (draftRow && propName in draftRow) {
        return draftRow[propName];
      }
      return getRawPropertyValue(item, propName);
    },
    [dirtyMap, resolveItemKey]
  );

  const isCellDirty = useCallback(
    (item: CapturePropertyManagerItem, propName: string): boolean => {
      const key = resolveItemKey(item);
      const draftRow = dirtyMap[key];
      return Boolean(draftRow && propName in draftRow);
    },
    [dirtyMap, resolveItemKey]
  );

  const isPropReadOnlyOnItem = useCallback(
    (item: CapturePropertyManagerItem, propName: string): boolean => {
      const low = propName.toLowerCase();
      if (readOnlyColumnSet.has(low)) return true;
      return item.readOnlyKeys.some((k) => k.toLowerCase() === low);
    },
    [readOnlyColumnSet]
  );

  const dirtyCount = useMemo(() => {
    let total = 0;
    for (const props of Object.values(dirtyMap)) {
      total += Object.keys(props).length;
    }
    return total;
  }, [dirtyMap]);

  // Available dynamic columns (discovered + newly added custom columns)
  const selectableColumns = useMemo(() => {
    const raw = [...(data?.propertyColumns ?? []), ...customColumns];
    const seen = new Set<string>();
    const list: string[] = [];
    for (const col of raw) {
      const low = col.toLowerCase();
      if (low === "part reference" || low === "reference") continue;
      if (!seen.has(low)) {
        seen.add(low);
        list.push(col);
      }
    }
    return list;
  }, [customColumns, data]);

  const effectivePropColumns = useMemo(() => {
    if (selectableColumns.length === 0) {
      return DEFAULT_COLUMNS.slice(0, 2);
    }
    const availableSet = new Set(selectableColumns);
    const filtered = visibleColumns.filter((c) => availableSet.has(c));
    return filtered.length > 0 ? filtered : selectableColumns.slice(0, 2);
  }, [selectableColumns, visibleColumns]);

  const showPageColumn = scope === "design" && (data?.pages.length ?? 0) > 1;

  // Ordered Excel grid columns: [Reference, ...visiblePropColumns, ...(Page if multi-page)]
  const gridColumns = useMemo<GridColumnDef[]>(() => {
    const cols: GridColumnDef[] = [
      {
        key: "__refdes__",
        propName: "Part Reference",
        label: "Reference",
        readOnly: false,
        isRefdes: true,
        width: columnWidths["__refdes__"] ?? getDefaultColumnWidth("__refdes__")
      }
    ];
    for (const propName of effectivePropColumns) {
      const low = propName.toLowerCase();
      cols.push({
        key: propName,
        propName,
        label: propName,
        readOnly: readOnlyColumnSet.has(low),
        width: columnWidths[propName] ?? getDefaultColumnWidth(propName)
      });
    }
    if (showPageColumn) {
      cols.push({
        key: "__page__",
        propName: "__page__",
        label: "Page",
        readOnly: true,
        isPage: true,
        width: columnWidths["__page__"] ?? getDefaultColumnWidth("__page__")
      });
    }
    return cols;
  }, [columnWidths, effectivePropColumns, readOnlyColumnSet, showPageColumn]);

  const totalTableWidth = useMemo(() => {
    return 34 + gridColumns.reduce((sum, c) => sum + c.width, 0);
  }, [gridColumns]);

  // Filtered and sorted items (incorporates live draft values when searching/sorting!)
  const filteredItems = useMemo(() => {
    const items = data?.items ?? [];
    const query = searchText.trim().toLowerCase();
    const list = items.filter((item) => {
      if (pageFilter !== "__ALL__" && item.pageName !== pageFilter) {
        return false;
      }
      if (!query) return true;
      const curRef = getCellDisplayValue(item, "Part Reference").toLowerCase();
      const curVal = getCellDisplayValue(item, "Value").toLowerCase();
      const curFp = getCellDisplayValue(item, "PCB Footprint").toLowerCase();
      if (
        curRef.includes(query) ||
        curVal.includes(query) ||
        curFp.includes(query) ||
        item.partName.toLowerCase().includes(query) ||
        item.pageName.toLowerCase().includes(query)
      ) {
        return true;
      }
      for (const [k, v] of Object.entries(item.properties)) {
        const effectiveVal = getCellDisplayValue(item, k);
        if (k.toLowerCase().includes(query) || effectiveVal.toLowerCase().includes(query) || (v ?? "").toLowerCase().includes(query)) {
          return true;
        }
      }
      return false;
    });

    const dir = sortDir === "asc" ? 1 : -1;
    return [...list].sort((a, b) => {
      let va = "";
      let vb = "";
      if (sortField === "__refdes__") {
        va = getCellDisplayValue(a, "Part Reference");
        vb = getCellDisplayValue(b, "Part Reference");
      } else if (sortField === "__page__") {
        va = a.pageName;
        vb = b.pageName;
      } else {
        va = getCellDisplayValue(a, sortField);
        vb = getCellDisplayValue(b, sortField);
      }
      const cmp = NATURAL_COLLATOR.compare(va, vb);
      if (cmp !== 0) return cmp * dir;
      return NATURAL_COLLATOR.compare(a.refdes, b.refdes);
    });
  }, [data, getCellDisplayValue, pageFilter, searchText, sortDir, sortField]);

  // Normalized selection bounding box clamped to visible rows/cols
  const selBox = useMemo(() => {
    if (!selAnchor || !selFocus || filteredItems.length === 0 || gridColumns.length === 0) {
      return null;
    }
    const maxR = filteredItems.length - 1;
    const maxC = gridColumns.length - 1;
    const ar = Math.max(0, Math.min(maxR, selAnchor.row));
    const ac = Math.max(0, Math.min(maxC, selAnchor.col));
    const fr = Math.max(0, Math.min(maxR, selFocus.row));
    const fc = Math.max(0, Math.min(maxC, selFocus.col));
    return {
      r1: Math.min(ar, fr),
      r2: Math.max(ar, fr),
      c1: Math.min(ac, fc),
      c2: Math.max(ac, fc)
    };
  }, [filteredItems.length, gridColumns.length, selAnchor, selFocus]);

  const activeRowIndex = selAnchor ? Math.min(selAnchor.row, filteredItems.length - 1) : -1;
  const activeColIndex = selAnchor ? Math.min(selAnchor.col, gridColumns.length - 1) : -1;
  const activeItem = activeRowIndex >= 0 ? filteredItems[activeRowIndex] ?? null : null;
  const activeColDef = activeColIndex >= 0 ? gridColumns[activeColIndex] ?? null : null;

  // Fill preview row range while dragging the fill handle
  const fillPreviewRange = useMemo(() => {
    if (dragMode !== "fill" || !selBox || fillTargetRow === null) return null;
    if (fillTargetRow > selBox.r2) {
      return { r1: selBox.r2 + 1, r2: fillTargetRow, c1: selBox.c1, c2: selBox.c2, dir: "down" as const };
    }
    if (fillTargetRow < selBox.r1) {
      return { r1: fillTargetRow, r2: selBox.r1 - 1, c1: selBox.c1, c2: selBox.c2, dir: "up" as const };
    }
    return null;
  }, [dragMode, fillTargetRow, selBox]);

  const handleReadData = useCallback(
    async (targetScope?: CapturePropertyManagerScope, silent = false) => {
      const effectiveScope = targetScope ?? scope;
      const seq = ++readSeqRef.current;
      setLoading(true);
      try {
        const result = await boomflowApi.getCapturePropertyManagerData({ scope: effectiveScope });
        if (readSeqRef.current !== seq) return;
        setData(result);
        dirtyMapRef.current = {};
        setDirtyMap({});
        setUndoStack([]);
        setPageFilter("__ALL__");
        setEditingCell(null);
        setInspectorEditingProp(null);
        if (result.items.length > 0) {
          setSelAnchor({ row: 0, col: 0 });
          setSelFocus({ row: 0, col: 0 });
        } else {
          setSelAnchor(null);
          setSelFocus(null);
        }
      } catch (error) {
        if (readSeqRef.current !== seq) return;
        if (!silent) {
          toast.error(t("loadFailed", { message: getErrorMessage(error) }));
        }
      } finally {
        if (readSeqRef.current === seq) {
          setLoading(false);
        }
      }
    },
    [scope, t]
  );

  // Auto-load on open, Capture bridge connect, scope switch, or footer design switch
  useEffect(() => {
    if (bridgeReady) {
      void handleReadData(scope, true);
    }
  }, [bridgeReady, scope, selectedCaptureDesign, handleReadData]);

  // Proactive Capture event push (zero polling): design switch, active page switch, selection change, schematic edits
  useCaptureBridgeEvents({
    enabled: bridgeReady,
    events: [
      "capture.design.changed",
      "capture.page.changed",
      "capture.selection.changed",
      "capture.schematic.modified"
    ],
    coalesceMs: 120,
    onEvent: (envelope) => {
      if (
        Date.now() < suppressCaptureEventUntilRef.current ||
        applyingEditsRef.current ||
        deletingPropRef.current
      ) {
        return;
      }
      const hasDirty = Object.keys(dirtyMapRef.current).length > 0;

      if (envelope.event === "capture.design.changed") {
        if (hasDirty) {
          toast.warning(t("designChangedWithDirty"));
          return;
        }
        void handleReadData(scope, true);
        toast.info(t("designChangedToast"));
        return;
      }

      if (envelope.event === "capture.page.changed") {
        if (scope === "page" && !hasDirty && !editingCellRef.current) {
          void handleReadData("page", true);
        }
        return;
      }

      if (envelope.event === "capture.selection.changed") {
        if (scope === "selection" && !hasDirty && !editingCellRef.current) {
          void handleReadData("selection", true);
        }
        return;
      }

      if (envelope.event === "capture.schematic.modified") {
        if (!hasDirty && !editingCellRef.current) {
          void handleReadData(scope, true);
        }
      }
    }
  });

  const handleLocatePart = useCallback(
    async (item: CapturePropertyManagerItem, showToast: boolean) => {
      const key = resolveItemKey(item);
      lastLocatedKeyRef.current = key;
      const seq = ++locateSeqRef.current;
      suppressCaptureEventUntilRef.current = Date.now() + 900;
      setLocatingKey(key);
      try {
        const result = await boomflowApi.locateCapturePart({
          objectId: item.objectId,
          occId: item.occId,
          schOccId: item.schOccId,
          hierPath: item.hierPath,
          refdes: item.refdes,
          pageName: item.pageName,
          schematicName: item.schematicName,
          rawPageName: item.rawPageName,
          zoom: autoZoom,
          zoomOutSteps: 1
        });
        suppressCaptureEventUntilRef.current = Date.now() + 500;
        if (seq !== locateSeqRef.current) return;
        if (!result.located) {
          toast.warning(t("locateNotFound", { refdes: item.refdes || item.objectId }));
        } else if (showToast) {
          toast.success(
            t("locatedToast", {
              refdes: result.refdes || item.refdes,
              page: shortPageLabel({
                pageName: result.pageName || item.pageName,
                rawPageName: result.rawPageName || item.rawPageName,
                hierPath: item.hierPath
              })
            })
          );
        }
      } catch (error) {
        if (seq !== locateSeqRef.current) return;
        toast.error(t("locateFailed", { message: getErrorMessage(error) }));
      } finally {
        if (seq === locateSeqRef.current) {
          setLocatingKey("");
        }
      }
    },
    [autoZoom, resolveItemKey, t]
  );

  // Stage one or more cell edits into dirtyMap atomically (with pure Undo snapshot)
  const stageCellEdits = useCallback(
    (changes: Array<{ item: CapturePropertyManagerItem; propName: string; value: string }>) => {
      if (changes.length === 0) return 0;
      const prev = dirtyMapRef.current;
      const next = cloneDirtyMap(prev);
      let changedCount = 0;

      for (const { item, propName, value } of changes) {
        if (isPropReadOnlyOnItem(item, propName)) continue;
        const itemKey = resolveItemKey(item);
        const original = getRawPropertyValue(item, propName);
        const current = next[itemKey] && propName in next[itemKey] ? next[itemKey][propName] : original;
        if (current === value) continue;
        changedCount++;
        if (value === original) {
          if (next[itemKey]) {
            delete next[itemKey][propName];
            if (Object.keys(next[itemKey]).length === 0) {
              delete next[itemKey];
            }
          }
        } else {
          if (!next[itemKey]) next[itemKey] = {};
          next[itemKey][propName] = value;
        }
      }

      if (changedCount === 0) return 0;
      dirtyMapRef.current = next;
      setUndoStack((stack) => [...stack.slice(-(MAX_UNDO_HISTORY - 1)), prev]);
      setDirtyMap(next);
      return changedCount;
    },
    [isPropReadOnlyOnItem, resolveItemKey]
  );

  const handleUndo = useCallback(() => {
    setUndoStack((stack) => {
      if (stack.length === 0) return stack;
      const previous = stack[stack.length - 1];
      dirtyMapRef.current = previous;
      setDirtyMap(previous);
      return stack.slice(0, -1);
    });
  }, []);

  const handleDiscardAll = useCallback(() => {
    if (dirtyCount === 0) return;
    dirtyMapRef.current = {};
    setDirtyMap({});
    setUndoStack([]);
    setEditingCell(null);
    setInspectorEditingProp(null);
    toast.info(t("discardedToast"));
  }, [dirtyCount, t]);

  // Apply ALL staged dirty cells in ONE fast Capture batch IPC call!
  const handleApplyAllEdits = useCallback(async () => {
    if (dirtyCount === 0 || applyingEdits) return;
    const edits: CapturePropertyCellEdit[] = [];
    for (const [itemKey, props] of Object.entries(dirtyMap)) {
      const item = itemByKeyMap.get(itemKey);
      if (!item) continue;
      for (const [propName, propValue] of Object.entries(props)) {
        edits.push({
          objectId: item.objectId,
          occId: item.occId,
          refdes: item.refdes,
          pageName: item.pageName,
          propName,
          propValue
        });
      }
    }
    if (edits.length === 0) return;

    setApplyingEdits(true);
    suppressCaptureEventUntilRef.current = Date.now() + 1200;
    try {
      const res = await boomflowApi.batchApplyCapturePropertyEdits({ edits });
      suppressCaptureEventUntilRef.current = Date.now() + 500;
      const appliedKeySet = new Set(
        res.appliedEdits.map((e) => `${e.occId ? `occ:${e.occId}` : e.objectId || e.refdes}::${e.propName}`)
      );

      // Merge applied edits into local base data
      if (res.appliedCount > 0) {
        setData((prev) => {
          if (!prev) return prev;
          const nextColSet = new Set(prev.propertyColumns.map((c) => c.toLowerCase()));
          const addedCols: string[] = [];
          const nextItems = prev.items.map((item) => {
            const itemKey = resolveItemKey(item);
            const draftRow = dirtyMap[itemKey];
            if (!draftRow) return item;
            let touched = false;
            const nextProps = { ...item.properties };
            let nextRefdes = item.refdes;
            let nextValue = item.value;
            let nextFootprint = item.footprint;

            for (const [propName, propValue] of Object.entries(draftRow)) {
              const matchKeyOcc = item.occId ? `occ:${item.occId}::${propName}` : "";
              const matchKeyA = `${item.objectId}::${propName}`;
              const matchKeyB = `${item.refdes}::${propName}`;
              if (
                (!matchKeyOcc || !appliedKeySet.has(matchKeyOcc)) &&
                !appliedKeySet.has(matchKeyA) &&
                !appliedKeySet.has(matchKeyB)
              ) {
                continue;
              }
              touched = true;
              nextProps[propName] = propValue;
              const low = propName.toLowerCase();
              if (low === "part reference" || low === "reference") nextRefdes = propValue;
              if (low === "value") nextValue = propValue;
              if (low === "pcb footprint") nextFootprint = propValue;
              if (!nextColSet.has(low)) {
                nextColSet.add(low);
                addedCols.push(propName);
              }
            }
            if (!touched) return item;
            return {
              ...item,
              refdes: nextRefdes,
              value: nextValue,
              footprint: nextFootprint,
              properties: nextProps
            };
          });
          return {
            ...prev,
            propertyColumns:
              addedCols.length > 0 ? [...prev.propertyColumns, ...addedCols] : prev.propertyColumns,
            items: nextItems
          };
        });

        // Clear applied edits from dirtyMap (keep only failed ones if partial)
        setDirtyMap((prev) => {
          const next = cloneDirtyMap(prev);
          for (const [itemKey, props] of Object.entries(next)) {
            const item = itemByKeyMap.get(itemKey);
            if (!item) continue;
            for (const propName of Object.keys(props)) {
              if (
                (item.occId && appliedKeySet.has(`occ:${item.occId}::${propName}`)) ||
                appliedKeySet.has(`${item.objectId}::${propName}`) ||
                appliedKeySet.has(`${item.refdes}::${propName}`)
              ) {
                delete props[propName];
              }
            }
            if (Object.keys(props).length === 0) {
              delete next[itemKey];
            }
          }
          return next;
        });
        setUndoStack([]);
      }

      if (res.failedCount === 0) {
        toast.success(t("applySuccess", { count: res.appliedCount }));
      } else if (res.appliedCount > 0) {
        toast.warning(t("applyPartial", { applied: res.appliedCount, failed: res.failedCount }));
      } else {
        const msg = res.failures[0]?.message || "Apply failed";
        toast.error(t("applyFailed", { message: msg }));
      }
    } catch (error) {
      toast.error(t("applyFailed", { message: getErrorMessage(error) }));
    } finally {
      setApplyingEdits(false);
    }
  }, [applyingEdits, dirtyCount, dirtyMap, itemByKeyMap, resolveItemKey, t]);

  const commitInlineEdit = useCallback(
    (moveDir?: "down" | "up" | "right" | "left") => {
      if (!editingCell) return;
      const item = filteredItems[editingCell.row];
      const colDef = gridColumns[editingCell.col];
      if (item && colDef && !colDef.readOnly && !colDef.isPage) {
        stageCellEdits([{ item, propName: colDef.propName, value: editingCellValue }]);
      }
      const prevRow = editingCell.row;
      const prevCol = editingCell.col;
      setEditingCell(null);

      if (moveDir && filteredItems.length > 0 && gridColumns.length > 0) {
        let nextRow = prevRow;
        let nextCol = prevCol;
        if (moveDir === "down") nextRow = Math.min(filteredItems.length - 1, prevRow + 1);
        if (moveDir === "up") nextRow = Math.max(0, prevRow - 1);
        if (moveDir === "right") nextCol = Math.min(gridColumns.length - 1, prevCol + 1);
        if (moveDir === "left") nextCol = Math.max(0, prevCol - 1);
        setSelAnchor({ row: nextRow, col: nextCol });
        setSelFocus({ row: nextRow, col: nextCol });
        const targetItem = filteredItems[nextRow];
        if (targetItem) {
          scrollRowIntoView(nextRow);
          if (autoLocate && nextRow !== prevRow) {
            void handleLocatePart(targetItem, false);
          }
        }
        gridContainerRef.current?.focus();
      }
    },
    [autoLocate, editingCell, editingCellValue, filteredItems, gridColumns, handleLocatePart, scrollRowIntoView, stageCellEdits]
  );

  const startEditingCell = useCallback(
    (row: number, col: number, initialTypedChar?: string) => {
      const item = filteredItems[row];
      const colDef = gridColumns[col];
      if (!item || !colDef || colDef.readOnly || colDef.isPage) return;
      if (isPropReadOnlyOnItem(item, colDef.propName)) return;
      const currentVal = getCellDisplayValue(item, colDef.propName);
      setEditingCell({ row, col });
      setEditingCellValue(initialTypedChar !== undefined ? initialTypedChar : currentVal);
    },
    [filteredItems, getCellDisplayValue, gridColumns, isPropReadOnlyOnItem]
  );

  // Fill Down (Ctrl+D or button)
  const handleFillDown = useCallback(() => {
    if (!selBox) return;
    const changes: Array<{ item: CapturePropertyManagerItem; propName: string; value: string }> = [];
    if (selBox.r2 > selBox.r1) {
      const srcItem = filteredItems[selBox.r1];
      if (!srcItem) return;
      for (let c = selBox.c1; c <= selBox.c2; c++) {
        const colDef = gridColumns[c];
        if (!colDef || colDef.readOnly || colDef.isPage) continue;
        const srcVal = getCellDisplayValue(srcItem, colDef.propName);
        for (let r = selBox.r1 + 1; r <= selBox.r2; r++) {
          const dstItem = filteredItems[r];
          if (!dstItem || isPropReadOnlyOnItem(dstItem, colDef.propName)) continue;
          changes.push({ item: dstItem, propName: colDef.propName, value: srcVal });
        }
      }
    } else if (selBox.r1 > 0) {
      // Single row selected: copy from row immediately above (classic Excel Ctrl+D!)
      const srcItem = filteredItems[selBox.r1 - 1];
      const dstItem = filteredItems[selBox.r1];
      if (!srcItem || !dstItem) return;
      for (let c = selBox.c1; c <= selBox.c2; c++) {
        const colDef = gridColumns[c];
        if (!colDef || colDef.readOnly || colDef.isPage) continue;
        if (isPropReadOnlyOnItem(dstItem, colDef.propName)) continue;
        changes.push({
          item: dstItem,
          propName: colDef.propName,
          value: getCellDisplayValue(srcItem, colDef.propName)
        });
      }
    }
    const count = stageCellEdits(changes);
    if (count > 0) {
      toast.success(t("fillDone", { count }));
    }
  }, [filteredItems, getCellDisplayValue, gridColumns, isPropReadOnlyOnItem, selBox, stageCellEdits, t]);

  // Execute drag-fill when mouse releases on fill handle
  const finishFillDrag = useCallback(() => {
    if (dragMode !== "fill" || !selBox || !fillPreviewRange) {
      setDragMode("none");
      setFillTargetRow(null);
      return;
    }
    const changes: Array<{ item: CapturePropertyManagerItem; propName: string; value: string }> = [];
    const srcRowCount = selBox.r2 - selBox.r1 + 1;

    for (let c = selBox.c1; c <= selBox.c2; c++) {
      const colDef = gridColumns[c];
      if (!colDef || colDef.readOnly || colDef.isPage) continue;
      const srcVals: string[] = [];
      for (let sr = selBox.r1; sr <= selBox.r2; sr++) {
        const srcItem = filteredItems[sr];
        srcVals.push(srcItem ? getCellDisplayValue(srcItem, colDef.propName) : "");
      }
      if (fillPreviewRange.dir === "down") {
        for (let r = fillPreviewRange.r1; r <= fillPreviewRange.r2; r++) {
          const dstItem = filteredItems[r];
          if (!dstItem || isPropReadOnlyOnItem(dstItem, colDef.propName)) continue;
          const val = srcVals[(r - fillPreviewRange.r1) % srcRowCount];
          changes.push({ item: dstItem, propName: colDef.propName, value: val });
        }
      } else {
        for (let r = fillPreviewRange.r2; r >= fillPreviewRange.r1; r--) {
          const dstItem = filteredItems[r];
          if (!dstItem || isPropReadOnlyOnItem(dstItem, colDef.propName)) continue;
          const offset = fillPreviewRange.r2 - r;
          const val = srcVals[(srcRowCount - 1 - (offset % srcRowCount) + srcRowCount) % srcRowCount];
          changes.push({ item: dstItem, propName: colDef.propName, value: val });
        }
      }
    }

    const count = stageCellEdits(changes);
    // Expand selection to include filled rows (Excel behavior)
    if (fillPreviewRange.dir === "down") {
      setSelAnchor({ row: selBox.r1, col: selBox.c1 });
      setSelFocus({ row: fillPreviewRange.r2, col: selBox.c2 });
    } else {
      setSelAnchor({ row: fillPreviewRange.r1, col: selBox.c1 });
      setSelFocus({ row: selBox.r2, col: selBox.c2 });
    }
    setDragMode("none");
    setFillTargetRow(null);
    if (count > 0) {
      toast.success(t("fillDone", { count }));
    }
  }, [dragMode, fillPreviewRange, filteredItems, getCellDisplayValue, gridColumns, isPropReadOnlyOnItem, selBox, stageCellEdits, t]);

  // Global mouseup to end select / fill drag cleanly
  useEffect(() => {
    if (dragMode === "none") return;
    const onMouseUp = () => {
      if (dragMode === "fill") {
        finishFillDrag();
      } else {
        setDragMode("none");
      }
    };
    window.addEventListener("mouseup", onMouseUp);
    return () => window.removeEventListener("mouseup", onMouseUp);
  }, [dragMode, finishFillDrag]);

  // Double-click fill handle -> auto fill down to bottom of filtered list (Excel shortcut!)
  const handleDoubleClickFillHandle = useCallback(() => {
    if (!selBox || selBox.r2 >= filteredItems.length - 1) return;
    const changes: Array<{ item: CapturePropertyManagerItem; propName: string; value: string }> = [];
    const srcRowCount = selBox.r2 - selBox.r1 + 1;
    for (let c = selBox.c1; c <= selBox.c2; c++) {
      const colDef = gridColumns[c];
      if (!colDef || colDef.readOnly || colDef.isPage) continue;
      const srcVals: string[] = [];
      for (let sr = selBox.r1; sr <= selBox.r2; sr++) {
        const srcItem = filteredItems[sr];
        srcVals.push(srcItem ? getCellDisplayValue(srcItem, colDef.propName) : "");
      }
      for (let r = selBox.r2 + 1; r < filteredItems.length; r++) {
        const dstItem = filteredItems[r];
        if (!dstItem || isPropReadOnlyOnItem(dstItem, colDef.propName)) continue;
        changes.push({
          item: dstItem,
          propName: colDef.propName,
          value: srcVals[(r - (selBox.r2 + 1)) % srcRowCount]
        });
      }
    }
    const count = stageCellEdits(changes);
    setSelAnchor({ row: selBox.r1, col: selBox.c1 });
    setSelFocus({ row: filteredItems.length - 1, col: selBox.c2 });
    if (count > 0) {
      toast.success(t("fillDone", { count }));
    }
  }, [filteredItems, getCellDisplayValue, gridColumns, isPropReadOnlyOnItem, selBox, stageCellEdits, t]);

  // Build TSV of current selection for Ctrl+C
  const buildSelectionTsv = useCallback(() => {
    if (!selBox) return "";
    const lines: string[] = [];
    for (let r = selBox.r1; r <= selBox.r2; r++) {
      const item = filteredItems[r];
      if (!item) continue;
      const cells: string[] = [];
      for (let c = selBox.c1; c <= selBox.c2; c++) {
        const colDef = gridColumns[c];
        if (!colDef) continue;
        const val = colDef.isPage
          ? shortPageLabel(item)
          : getCellDisplayValue(item, colDef.propName);
        cells.push(val.replace(/[\t\r\n]/g, " "));
      }
      lines.push(cells.join("\t"));
    }
    return lines.join("\n");
  }, [filteredItems, getCellDisplayValue, gridColumns, selBox]);

  // Apply pasted TSV matrix into selected range (Excel-compatible!)
  const applyPastedText = useCallback(
    (rawText: string) => {
      if (!selBox) return;
      const matrix = parseClipboardTsv(rawText);
      const srcRows = matrix.length;
      const srcCols = Math.max(1, ...matrix.map((r) => r.length));
      const changes: Array<{ item: CapturePropertyManagerItem; propName: string; value: string }> = [];
      let skippedRo = 0;

      if (srcRows === 1 && srcCols === 1) {
        // Single clipboard value -> fill entire selected range!
        const singleVal = matrix[0][0] ?? "";
        for (let r = selBox.r1; r <= selBox.r2; r++) {
          const item = filteredItems[r];
          if (!item) continue;
          for (let c = selBox.c1; c <= selBox.c2; c++) {
            const colDef = gridColumns[c];
            if (!colDef || colDef.readOnly || colDef.isPage || isPropReadOnlyOnItem(item, colDef.propName)) {
              skippedRo++;
              continue;
            }
            changes.push({ item, propName: colDef.propName, value: singleVal });
          }
        }
      } else {
        // Matrix paste starting from top-left of selection
        const endR = Math.min(filteredItems.length - 1, selBox.r1 + srcRows - 1);
        const endC = Math.min(gridColumns.length - 1, selBox.c1 + srcCols - 1);
        for (let dr = 0; dr <= endR - selBox.r1; dr++) {
          const item = filteredItems[selBox.r1 + dr];
          if (!item) continue;
          const rowVals = matrix[dr] ?? [];
          for (let dc = 0; dc <= endC - selBox.c1; dc++) {
            const colDef = gridColumns[selBox.c1 + dc];
            if (!colDef || colDef.readOnly || colDef.isPage || isPropReadOnlyOnItem(item, colDef.propName)) {
              skippedRo++;
              continue;
            }
            changes.push({ item, propName: colDef.propName, value: rowVals[dc] ?? "" });
          }
        }
        setSelAnchor({ row: selBox.r1, col: selBox.c1 });
        setSelFocus({ row: endR, col: endC });
      }

      const count = stageCellEdits(changes);
      if (count > 0) {
        if (skippedRo > 0) {
          toast.info(t("pastedReadOnlySkipped", { count, skipped: skippedRo }));
        } else {
          toast.success(t("pastedCells", { count }));
        }
      }
    },
    [filteredItems, gridColumns, isPropReadOnlyOnItem, selBox, stageCellEdits, t]
  );

  const handleGridCopy = useCallback(
    (event: React.ClipboardEvent<HTMLDivElement>) => {
      const tag = (event.target as HTMLElement | null)?.tagName;
      if (tag === "INPUT" || tag === "TEXTAREA" || !selBox) return;
      const tsv = buildSelectionTsv();
      event.preventDefault();
      event.clipboardData.setData("text/plain", tsv);
      toast.success(
        t("copiedRange", {
          rows: selBox.r2 - selBox.r1 + 1,
          cols: selBox.c2 - selBox.c1 + 1
        })
      );
    },
    [buildSelectionTsv, selBox, t]
  );

  const handleGridPaste = useCallback(
    (event: React.ClipboardEvent<HTMLDivElement>) => {
      const tag = (event.target as HTMLElement | null)?.tagName;
      if (tag === "INPUT" || tag === "TEXTAREA" || !selBox) return;
      const text = event.clipboardData.getData("text/plain");
      if (text === "") return;
      event.preventDefault();
      applyPastedText(text);
    },
    [applyPastedText, selBox]
  );

  // Keyboard navigation & Excel shortcuts on the spreadsheet grid
  const handleGridKeyDown = useCallback(
    (event: React.KeyboardEvent<HTMLDivElement>) => {
      const tag = (event.target as HTMLElement | null)?.tagName;
      if (tag === "INPUT" || tag === "TEXTAREA") return;
      if (filteredItems.length === 0 || gridColumns.length === 0) return;

      const ctrl = event.ctrlKey || event.metaKey;

      if (ctrl && event.key.toLowerCase() === "z") {
        event.preventDefault();
        handleUndo();
        return;
      }
      if (ctrl && event.key.toLowerCase() === "s") {
        event.preventDefault();
        void handleApplyAllEdits();
        return;
      }
      if (ctrl && event.key.toLowerCase() === "d") {
        event.preventDefault();
        handleFillDown();
        return;
      }
      if (ctrl && event.key.toLowerCase() === "h") {
        event.preventDefault();
        setReplaceOpen((v) => !v);
        return;
      }
      if (ctrl && event.key.toLowerCase() === "a") {
        event.preventDefault();
        setSelAnchor({ row: 0, col: 0 });
        setSelFocus({ row: filteredItems.length - 1, col: gridColumns.length - 1 });
        return;
      }

      const curAnchor = selAnchor ?? { row: 0, col: 0 };
      const curFocus = selFocus ?? curAnchor;

      // Navigation keys
      if (
        event.key === "ArrowDown" ||
        event.key === "ArrowUp" ||
        event.key === "ArrowLeft" ||
        event.key === "ArrowRight" ||
        event.key === "Tab"
      ) {
        event.preventDefault();
        let dr = 0;
        let dc = 0;
        if (event.key === "ArrowDown") dr = 1;
        else if (event.key === "ArrowUp") dr = -1;
        else if (event.key === "ArrowRight" || (event.key === "Tab" && !event.shiftKey)) dc = 1;
        else if (event.key === "ArrowLeft" || (event.key === "Tab" && event.shiftKey)) dc = -1;

        const base = event.shiftKey && event.key !== "Tab" ? curFocus : curAnchor;
        const nextRow = Math.max(0, Math.min(filteredItems.length - 1, base.row + dr));
        const nextCol = Math.max(0, Math.min(gridColumns.length - 1, base.col + dc));

        if (event.shiftKey && event.key !== "Tab") {
          setSelFocus({ row: nextRow, col: nextCol });
        } else {
          setSelAnchor({ row: nextRow, col: nextCol });
          setSelFocus({ row: nextRow, col: nextCol });
        }

        const nextItem = filteredItems[nextRow];
        if (nextItem) {
          scrollRowIntoView(nextRow);
          if (autoLocate && dr !== 0 && resolveItemKey(nextItem) !== lastLocatedKeyRef.current) {
            void handleLocatePart(nextItem, false);
          }
        }
        return;
      }

      // Enter / F2 -> open inline editor on active cell
      if (event.key === "Enter" || event.key === "F2") {
        event.preventDefault();
        startEditingCell(curAnchor.row, curAnchor.col);
        return;
      }

      // Delete / Backspace -> clear editable cells in selection
      if (event.key === "Delete" || event.key === "Backspace") {
        if (!selBox) return;
        event.preventDefault();
        const changes: Array<{ item: CapturePropertyManagerItem; propName: string; value: string }> = [];
        for (let r = selBox.r1; r <= selBox.r2; r++) {
          const item = filteredItems[r];
          if (!item) continue;
          for (let c = selBox.c1; c <= selBox.c2; c++) {
            const colDef = gridColumns[c];
            if (!colDef || colDef.readOnly || colDef.isPage || colDef.isRefdes) continue;
            if (isPropReadOnlyOnItem(item, colDef.propName)) continue;
            changes.push({ item, propName: colDef.propName, value: "" });
          }
        }
        const count = stageCellEdits(changes);
        if (count > 0) {
          toast.info(t("clearedCells", { count }));
        }
        return;
      }

      // Direct typing any printable character enters edit mode immediately (just like Excel!)
      if (!ctrl && !event.altKey && event.key.length === 1) {
        const item = filteredItems[curAnchor.row];
        const colDef = gridColumns[curAnchor.col];
        if (item && colDef && !colDef.readOnly && !colDef.isPage && !isPropReadOnlyOnItem(item, colDef.propName)) {
          event.preventDefault();
          startEditingCell(curAnchor.row, curAnchor.col, event.key);
        }
      }
    },
    [
      autoLocate,
      filteredItems,
      gridColumns,
      handleApplyAllEdits,
      handleFillDown,
      handleLocatePart,
      handleUndo,
      isPropReadOnlyOnItem,
      resolveItemKey,
      scrollRowIntoView,
      selAnchor,
      selBox,
      selFocus,
      stageCellEdits,
      startEditingCell,
      t
    ]
  );

  // Add a brand-new custom property column to the spreadsheet
  const handleAddColumn = useCallback(() => {
    const cleanName = addColName.trim();
    if (!cleanName) return;
    setCustomColumns((prev) =>
      prev.some((c) => c.toLowerCase() === cleanName.toLowerCase()) ? prev : [...prev, cleanName]
    );
    setVisibleColumns((prev) =>
      prev.some((c) => c.toLowerCase() === cleanName.toLowerCase()) ? prev : [...prev, cleanName]
    );
    if (addColDefault !== "" && filteredItems.length > 0) {
      stageCellEdits(
        filteredItems.map((item) => ({
          item,
          propName: cleanName,
          value: addColDefault
        }))
      );
    }
    setAddColName("");
    setAddColDefault("");
    setAddColOpen(false);
    toast.success(t("addColumnAdded", { name: cleanName }));
  }, [addColDefault, addColName, filteredItems, stageCellEdits, t]);

  // Batch Find & Replace across visible editable columns (stages into dirtyMap for Ctrl+Z & review!)
  const handleBatchReplace = useCallback(() => {
    if (!replaceFind) return;
    const targetCols =
      replaceScope === "activeCol" && activeColDef && !activeColDef.readOnly && !activeColDef.isPage
        ? [activeColDef]
        : gridColumns.filter((c) => !c.readOnly && !c.isPage && !c.isRefdes);

    const escaped = replaceFind.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    const regex = new RegExp(escaped, replaceMatchCase ? "g" : "gi");
    const changes: Array<{ item: CapturePropertyManagerItem; propName: string; value: string }> = [];

    for (const item of filteredItems) {
      for (const colDef of targetCols) {
        if (isPropReadOnlyOnItem(item, colDef.propName)) continue;
        const cur = getCellDisplayValue(item, colDef.propName);
        if (!cur) continue;
        const nextVal = cur.replace(regex, replaceWith);
        if (nextVal !== cur) {
          changes.push({ item, propName: colDef.propName, value: nextVal });
        }
      }
    }

    const count = stageCellEdits(changes);
    if (count === 0) {
      toast.info(t("replaceNone"));
    } else {
      toast.success(t("replaceDone", { count }));
    }
  }, [
    activeColDef,
    filteredItems,
    getCellDisplayValue,
    gridColumns,
    isPropReadOnlyOnItem,
    replaceFind,
    replaceMatchCase,
    replaceScope,
    replaceWith,
    stageCellEdits,
    t
  ]);

  const handleToggleSort = useCallback(
    (field: SortField) => {
      if (Date.now() < suppressSortUntilRef.current) return;
      if (sortField === field) {
        setSortDir((prev) => (prev === "asc" ? "desc" : "asc"));
      } else {
        setSortField(field);
        setSortDir("asc");
      }
    },
    [sortField]
  );

  const handleAutoFitColumn = useCallback(
    (colDef: GridColumnDef) => {
      let maxPx = measureTextWidthPx(colDef.label, false) + 30;
      const sampleLimit = Math.min(filteredItems.length, 400);
      for (let i = 0; i < sampleLimit; i++) {
        const item = filteredItems[i];
        if (!item) continue;
        const val = colDef.isPage
          ? shortPageLabel(item)
          : getCellDisplayValue(item, colDef.propName);
        if (!val) continue;
        const px = measureTextWidthPx(val, Boolean(colDef.isRefdes)) + 20;
        if (px > maxPx) maxPx = px;
      }
      const clamped = Math.max(64, Math.min(380, Math.round(maxPx)));
      setColumnWidths((prev) => ({ ...prev, [colDef.key]: clamped }));
    },
    [filteredItems, getCellDisplayValue]
  );

  const handleMoveVisibleColumnStep = useCallback((colName: string, delta: -1 | 1) => {
    setVisibleColumns((prev) => {
      const idx = prev.indexOf(colName);
      if (idx < 0) return prev;
      const nextIdx = idx + delta;
      if (nextIdx < 0 || nextIdx >= prev.length) return prev;
      const next = [...prev];
      const [moved] = next.splice(idx, 1);
      next.splice(nextIdx, 0, moved);
      return next;
    });
  }, []);

  const handleToggleColumn = useCallback((colName: string) => {
    setVisibleColumns((prev) => {
      if (prev.includes(colName)) {
        return prev.length > 1 ? prev.filter((c) => c !== colName) : prev;
      }
      return [...prev, colName];
    });
  }, []);

  const handleResetColumns = useCallback(() => {
    setVisibleColumns(DEFAULT_COLUMNS);
    setColumnWidths({});
  }, []);

  // Inspector properties list (synced live with draft dirtyMap!)
  const activeInspectorProps = useMemo(() => {
    if (!activeItem) return [];
    const orderedKeys = [...(data?.propertyColumns ?? []), ...customColumns];
    const draftRow = dirtyMap[resolveItemKey(activeItem)] ?? {};
    const seen = new Set<string>();
    const entries: Array<{
      name: string;
      value: string;
      readOnly: boolean;
      deletable: boolean;
      dirty: boolean;
    }> = [];

    const pushKey = (name: string) => {
      const low = name.toLowerCase();
      if (seen.has(low)) return;
      seen.add(low);
      const value = getCellDisplayValue(activeItem, name);
      const readOnly = isPropReadOnlyOnItem(activeItem, name);
      const deletable = !readOnly && !CORE_NON_DELETABLE_LOWER.has(low);
      const dirty = isCellDirty(activeItem, name);
      entries.push({ name, value, readOnly, deletable, dirty });
    };

    for (const key of orderedKeys) {
      if (key in activeItem.properties || key in draftRow) {
        pushKey(key);
      }
    }
    for (const key of Object.keys({ ...activeItem.properties, ...draftRow }).sort((a, b) =>
      NATURAL_COLLATOR.compare(a, b)
    )) {
      pushKey(key);
    }

    const q = inspectorSearch.trim().toLowerCase();
    if (!q) return entries;
    return entries.filter(
      (e) => e.name.toLowerCase().includes(q) || e.value.toLowerCase().includes(q)
    );
  }, [
    activeItem,
    customColumns,
    data,
    dirtyMap,
    getCellDisplayValue,
    inspectorSearch,
    isCellDirty,
    isPropReadOnlyOnItem,
    resolveItemKey
  ]);

  const handleDeleteInspectorProperty = useCallback(
    async (propName: string) => {
      if (!activeItem) return;
      setDeletingProp(true);
      suppressCaptureEventUntilRef.current = Date.now() + 900;
      try {
        const targets: CapturePartTargetRef[] = [
          {
            objectId: activeItem.objectId,
            occId: activeItem.occId,
            refdes: activeItem.refdes,
            pageName: activeItem.pageName
          }
        ];
        const res = await boomflowApi.deleteCapturePartProperty({ propName, targets });
        suppressCaptureEventUntilRef.current = Date.now() + 500;
        if (res.deletedCount > 0) {
          const itemKey = resolveItemKey(activeItem);
          setData((prev) => {
            if (!prev) return prev;
            return {
              ...prev,
              items: prev.items.map((it) => {
                if (resolveItemKey(it) !== itemKey) return it;
                const nextProps = { ...it.properties };
                delete nextProps[propName];
                return { ...it, properties: nextProps };
              })
            };
          });
          setDirtyMap((prev) => {
            if (!prev[itemKey] || !(propName in prev[itemKey])) return prev;
            const next = cloneDirtyMap(prev);
            delete next[itemKey][propName];
            if (Object.keys(next[itemKey]).length === 0) delete next[itemKey];
            return next;
          });
          toast.success(t("deleteSuccess", { count: res.deletedCount, prop: propName }));
        } else {
          toast.error(t("deleteFailed", { message: res.failures[0]?.message || "Delete failed" }));
        }
      } catch (error) {
        toast.error(t("deleteFailed", { message: getErrorMessage(error) }));
      } finally {
        setDeletingProp(false);
      }
    },
    [activeItem, resolveItemKey, t]
  );

  const handleCopyValue = useCallback(
    (name: string, value: string) => {
      if (!navigator.clipboard) return;
      void navigator.clipboard.writeText(value).then(() => {
        toast.success(t("copiedValue", { name }));
      });
    },
    [t]
  );

  const selectedCellRows = selBox ? selBox.r2 - selBox.r1 + 1 : 0;
  const selectedCellCols = selBox ? selBox.c2 - selBox.c1 + 1 : 0;

  // Virtual row windowing for instant 60fps interaction even on large schematics
  const totalFilteredRows = filteredItems.length;
  const maxScrollTop = Math.max(0, totalFilteredRows * GRID_ROW_HEIGHT_PX - tableViewportHeight);
  const clampedScrollTop = Math.min(tableScrollTop, maxScrollTop);
  const visStart = Math.max(
    0,
    Math.floor(clampedScrollTop / GRID_ROW_HEIGHT_PX) - GRID_OVERSCAN_ROWS
  );
  const visEnd = Math.min(
    totalFilteredRows,
    Math.ceil((clampedScrollTop + tableViewportHeight) / GRID_ROW_HEIGHT_PX) + GRID_OVERSCAN_ROWS
  );
  const visibleSlice = filteredItems.slice(visStart, visEnd);
  const topSpacerHeight = visStart * GRID_ROW_HEIGHT_PX;
  const bottomSpacerHeight = Math.max(0, (totalFilteredRows - visEnd) * GRID_ROW_HEIGHT_PX);
  const trailingFillerWidth = Math.max(0, tableViewportWidth - totalTableWidth);
  const totalTableColSpan = gridColumns.length + 1 + (trailingFillerWidth > 0 ? 1 : 0);

  const activePageFilterLabel = useMemo(() => {
    if (!data) return t("allPages");
    if (pageFilter === "__ALL__") {
      return `${t("allPages")} (${data.totalCount})`;
    }
    const found = data.pages.find((p) => p.pageName === pageFilter);
    return found ? `${shortPageLabel(found)} (${found.partCount})` : pageFilter;
  }, [data, pageFilter, t]);

  const isWindowResizing = windowTransition !== null;
  const showCollapseLabel =
    windowTransition === "expanding" || (windowTransition === null && isWideWindow);

  return (
    <Card ref={cardRef} className="flex min-h-0 w-full min-w-0 flex-1 flex-col overflow-hidden">
      <CardHeader className="flex min-w-0 shrink-0 flex-col items-stretch gap-1">
        <div className="flex w-full min-w-0 items-start justify-between gap-2">
          <CardTitle className="flex min-w-0 flex-wrap items-center gap-1.5 text-base">
            <span>{t("title")}</span>
            {data?.rootSchematicName ? (
              <Badge variant="secondary" className="font-mono text-[10px] font-normal">
                {t("rootBadge", { name: data.rootSchematicName })}
              </Badge>
            ) : null}
          </CardTitle>

          <div className="flex shrink-0 items-center gap-1">
            {!isWindowResizing ? (
              <Button
                type="button"
                variant="outline"
                size="sm"
                className="gap-1 px-2 text-xs"
                disabled={!data || data.items.length === 0}
                onClick={() => setBomDialogOpen(true)}
                title={t("bomExportBtn")}
              >
                <IconPlaceholder
                  lucide="FileSpreadsheet"
                  hugeicons="Invoice01Icon"
                  remixicon="RiFileExcel2Line"
                  className="size-3.5"
                />
                <span>{t("bomExportBtn")}</span>
              </Button>
            ) : null}
            {!isWindowResizing ? (
              <Button
                type="button"
                variant="outline"
                size="sm"
                className="gap-1 px-2 text-xs"
                disabled={!bridgeReady || loading}
                onClick={() => void handleReadData()}
              >
                <IconPlaceholder
                  lucide="RefreshCw"
                  hugeicons="RefreshIcon"
                  remixicon="RiRefreshLine"
                  className={cn("size-3.5", loading && "animate-spin")}
                />
                <span>{loading ? t("refreshing") : t("refresh")}</span>
              </Button>
            ) : null}
            {bridgeAvailable ? (
              <Button
                type="button"
                variant="outline"
                size={showCollapseLabel ? "sm" : "icon-sm"}
                className={cn(showCollapseLabel && "gap-1 px-2 text-xs")}
                onClick={() => void handleToggleWindowWidth()}
                title={showCollapseLabel ? t("collapseWidth") : t("expandWidth")}
              >
                {showCollapseLabel ? (
                  <IconPlaceholder
                    lucide="Minimize2"
                    hugeicons="ArrowShrink01Icon"
                    remixicon="RiFullscreenExitLine"
                    className="size-3.5"
                  />
                ) : (
                  <IconPlaceholder
                    lucide="Maximize2"
                    hugeicons="ArrowExpand01Icon"
                    remixicon="RiFullscreenLine"
                    className="size-3.5"
                  />
                )}
                {showCollapseLabel ? <span>{t("collapseWidth")}</span> : null}
              </Button>
            ) : null}
          </div>
        </div>
        <CardDescription className={cn("text-xs", isWindowResizing && "truncate")}>
          {t("description")}
        </CardDescription>
      </CardHeader>

      <div className="relative flex min-h-0 flex-1 flex-col">
        {isWindowResizing ? (
          <div
            aria-hidden="true"
            style={{ contain: "strict" }}
            className="cn-card-content absolute inset-0 z-20 flex flex-col gap-2.5 bg-card pt-0 pb-4"
          >
            <div className="grid h-8 shrink-0 grid-cols-3 gap-1.5">
              <div className="rounded bg-muted/70" />
              <div className="rounded bg-muted/45" />
              <div className="rounded bg-muted/45" />
            </div>
            <div className="flex h-8 shrink-0 items-center gap-1.5">
              <div className="h-full flex-1 rounded bg-muted/60" />
              <div className="h-full w-16 shrink-0 rounded bg-muted/45" />
              <div className="h-full w-16 shrink-0 rounded bg-muted/45" />
            </div>
            <div className={cn("flex min-h-0 flex-1 overflow-hidden border border-border bg-background", SHADCN_PANEL_RADIUS)}>
              <div className="flex min-w-0 flex-1 flex-col">
                <div className="flex h-8 shrink-0 items-center gap-2 border-b border-border/80 bg-muted/40 px-3">
                  <div className="h-3 w-16 rounded bg-muted/80" />
                  <div className="h-3 w-24 rounded bg-muted/70" />
                  <div className="h-3 w-28 rounded bg-muted/60" />
                  {windowTransition === "expanding" ? (
                    <div className="h-3 flex-1 rounded bg-muted/50" />
                  ) : null}
                </div>
                <div className="flex flex-1 flex-col gap-2 overflow-hidden p-3">
                  <div className="h-6 w-full rounded bg-muted/55" />
                  <div className="h-6 w-full rounded bg-muted/45" />
                  <div className="h-6 w-full rounded bg-muted/50" />
                  <div className="h-6 w-full rounded bg-muted/40" />
                  <div className="h-6 w-full rounded bg-muted/45" />
                  <div className="h-6 w-full rounded bg-muted/35" />
                  <div className="mt-auto flex items-center justify-center pb-2">
                    <div className="flex items-center gap-1.5 rounded-full border border-border/80 bg-card px-3 py-1 text-[11px] text-muted-foreground">
                      <IconPlaceholder
                        lucide={windowTransition === "expanding" ? "Maximize2" : "Minimize2"}
                        hugeicons={windowTransition === "expanding" ? "ArrowExpand01Icon" : "ArrowShrink01Icon"}
                        remixicon={windowTransition === "expanding" ? "RiFullscreenLine" : "RiFullscreenExitLine"}
                        className="size-3"
                      />
                      <span>{windowTransition === "expanding" ? t("expandWidth") : t("collapseWidth")}</span>
                    </div>
                  </div>
                </div>
              </div>
              {windowTransition === "expanding" ? (
                <div className="flex w-[28%] max-w-72 min-w-28 shrink-0 flex-col gap-2.5 border-l border-border/80 bg-card p-3">
                  <div className="h-4 w-24 rounded bg-muted/70" />
                  <div className="h-7 w-full rounded bg-muted/55" />
                  <div className="space-y-2 pt-1">
                    <div className="h-3.5 w-full rounded bg-muted/50" />
                    <div className="h-3.5 w-5/6 rounded bg-muted/45" />
                    <div className="h-3.5 w-full rounded bg-muted/40" />
                    <div className="h-3.5 w-3/4 rounded bg-muted/35" />
                    <div className="h-3.5 w-4/5 rounded bg-muted/30" />
                  </div>
                </div>
              ) : null}
            </div>
          </div>
        ) : null}

        <div
          style={isWindowResizing ? { contentVisibility: "hidden", contain: "strict" } : undefined}
          className={cn(
            "flex min-h-0 flex-1 flex-col",
            isWindowResizing && "pointer-events-none select-none",
            justRevealed && "animate-in fade-in duration-150"
          )}
        >
          <div className="cn-card-header flex min-w-0 shrink-0 flex-col items-stretch gap-2 pt-0 pb-2.5">
            {/* Scope switcher */}
        <Tabs
          value={scope}
          onValueChange={(v) => setScope(v as CapturePropertyManagerScope)}
          className="w-full"
        >
          <TabsList className="grid w-full grid-cols-3">
            <TabsTrigger value="design" disabled={loading} className="gap-1 px-1.5 text-xs">
              <IconPlaceholder
                lucide="Layers"
                hugeicons="Layers01Icon"
                remixicon="RiStackLine"
                className="size-3.5 shrink-0"
              />
              <span className="truncate">{t("scopeDesign")}</span>
            </TabsTrigger>
            <TabsTrigger value="page" disabled={loading} className="gap-1 px-1.5 text-xs">
              <IconPlaceholder
                lucide="FileText"
                hugeicons="File01Icon"
                remixicon="RiFileTextLine"
                className="size-3.5 shrink-0"
              />
              <span className="truncate">{t("scopePage")}</span>
            </TabsTrigger>
            <TabsTrigger value="selection" disabled={loading} className="gap-1 px-1.5 text-xs">
              <IconPlaceholder
                lucide="MousePointerClick"
                hugeicons="Cursor01Icon"
                remixicon="RiCursorLine"
                className="size-3.5 shrink-0"
              />
              <span className="truncate">{t("scopeSelection")}</span>
            </TabsTrigger>
          </TabsList>
        </Tabs>

        {/* Search + Page filter + Excel toolbar actions */}
        <div className="flex w-full min-w-0 flex-wrap items-center gap-1.5">
          <div className="relative min-w-0 flex-1" style={{ minWidth: 120 }}>
            <IconPlaceholder
              lucide="Search"
              hugeicons="Search01Icon"
              remixicon="RiSearchLine"
              className="pointer-events-none absolute top-1/2 left-2.5 size-3.5 -translate-y-1/2 text-muted-foreground"
            />
            <Input
              value={searchText}
              onChange={(e) => {
                setSearchText(e.target.value);
                if (tableScrollRef.current) tableScrollRef.current.scrollTop = 0;
                setTableScrollTop(0);
              }}
              placeholder={t("searchPlaceholder")}
              className="pl-8 pr-7 text-xs"
            />
            {searchText ? (
              <button
                type="button"
                onClick={() => setSearchText("")}
                className="absolute top-1/2 right-2 -translate-y-1/2 text-muted-foreground hover:text-foreground"
                aria-label="Clear search"
              >
                <IconPlaceholder
                  lucide="X"
                  hugeicons="Cancel01Icon"
                  remixicon="RiCloseLine"
                  className="size-3.5"
                />
              </button>
            ) : null}
          </div>

          {data && data.pages.length > 1 ? (
            <Popover modal={false} open={pageFilterOpen} onOpenChange={setPageFilterOpen}>
              <PopoverTrigger asChild>
                <Button
                  type="button"
                  variant="outline"
                  className="shrink-0 justify-between gap-1 px-2 text-xs font-normal"
                  style={{ maxWidth: 132 }}
                >
                  <span className="truncate">{activePageFilterLabel}</span>
                  <IconPlaceholder
                    lucide="ChevronDown"
                    hugeicons="ArrowDown01Icon"
                    remixicon="RiArrowDownSLine"
                    className="size-3.5 shrink-0 text-muted-foreground"
                  />
                </Button>
              </PopoverTrigger>
              <PopoverContent align="start" className="w-60 p-1">
                <ScrollArea viewportClassName="max-h-64 [&>div]:!block">
                  <button
                    type="button"
                    onClick={() => {
                      setPageFilter("__ALL__");
                      setPageFilterOpen(false);
                      if (tableScrollRef.current) tableScrollRef.current.scrollTop = 0;
                      setTableScrollTop(0);
                    }}
                    className={cn(
                      "flex w-full items-center justify-between rounded px-2 py-1.5 text-left text-xs hover:bg-accent",
                      pageFilter === "__ALL__" && "bg-accent font-medium"
                    )}
                  >
                    <span className="truncate">{t("allPages")}</span>
                    <span className="shrink-0 font-mono text-[11px] text-muted-foreground">
                      {data.totalCount}
                    </span>
                  </button>
                  {data.pages.map((p) => {
                    const active = pageFilter === p.pageName;
                    return (
                      <button
                        key={p.pageName}
                        type="button"
                        onClick={() => {
                          setPageFilter(p.pageName);
                          setPageFilterOpen(false);
                          if (tableScrollRef.current) tableScrollRef.current.scrollTop = 0;
                          setTableScrollTop(0);
                        }}
                        className={cn(
                          "flex w-full items-center justify-between rounded px-2 py-1.5 text-left text-xs hover:bg-accent",
                          active && "bg-accent font-medium"
                        )}
                      >
                        <span className="truncate" title={p.pageName}>
                          {shortPageLabel(p)}
                        </span>
                        <span className="shrink-0 font-mono text-[11px] text-muted-foreground">
                          {p.partCount}
                        </span>
                      </button>
                    );
                  })}
                </ScrollArea>
              </PopoverContent>
            </Popover>
          ) : null}

          <div className="flex min-w-0 flex-wrap items-center gap-1">
            {/* Columns visibility picker */}
            <Popover modal={false}>
              <PopoverTrigger asChild>
                <Button type="button" variant="outline" className="gap-1 px-2 text-xs">
                  <IconPlaceholder
                    lucide="Columns3"
                    hugeicons="ColumnInsertIcon"
                    remixicon="RiLayoutColumnLine"
                    className="size-3.5"
                  />
                  <span>{t("columns")}</span>
                </Button>
              </PopoverTrigger>
              <PopoverContent align="end" className="w-60 p-3">
                <div className="mb-2 flex items-center justify-between">
                  <span className="text-xs font-medium">{t("columnsTitle")}</span>
                  <Button
                    type="button"
                    variant="ghost"
                    size="xs"
                    className="px-1.5 text-[11px]"
                    onClick={handleResetColumns}
                  >
                    {t("resetColumns")}
                  </Button>
                </div>
                <ScrollArea viewportClassName="max-h-56 overscroll-contain [&>div]:!block">
                  <div className="space-y-0.5 pr-2">
                  {effectivePropColumns.map((col, idx) => (
                    <div
                      key={col}
                      className="flex h-7 items-center gap-2 px-1.5 text-xs text-foreground hover:bg-muted"
                    >
                      <Checkbox checked={true} onCheckedChange={() => handleToggleColumn(col)} />
                      <span className="min-w-0 flex-1 truncate">{col}</span>
                      {readOnlyColumnSet.has(col.toLowerCase()) ? (
                        <IconPlaceholder
                          lucide="Lock"
                          hugeicons="LockIcon"
                          remixicon="RiLockLine"
                          className="size-3 shrink-0 text-muted-foreground"
                        />
                      ) : null}
                      <div className="flex shrink-0 items-center">
                        <button
                          type="button"
                          disabled={idx === 0}
                          onClick={() => handleMoveVisibleColumnStep(col, -1)}
                          className="inline-flex size-5 items-center justify-center rounded text-muted-foreground hover:bg-accent hover:text-foreground disabled:opacity-30"
                        >
                          <IconPlaceholder
                            lucide="ChevronUp"
                            hugeicons="ArrowUp01Icon"
                            remixicon="RiArrowUpSLine"
                            className="size-3"
                          />
                        </button>
                        <button
                          type="button"
                          disabled={idx === effectivePropColumns.length - 1}
                          onClick={() => handleMoveVisibleColumnStep(col, 1)}
                          className="inline-flex size-5 items-center justify-center rounded text-muted-foreground hover:bg-accent hover:text-foreground disabled:opacity-30"
                        >
                          <IconPlaceholder
                            lucide="ChevronDown"
                            hugeicons="ArrowDown01Icon"
                            remixicon="RiArrowDownSLine"
                            className="size-3"
                          />
                        </button>
                      </div>
                    </div>
                  ))}
                  {selectableColumns
                    .filter((col) => !effectivePropColumns.includes(col))
                    .map((col) => (
                      <label
                        key={col}
                        className="flex h-7 cursor-pointer items-center gap-2 px-1.5 text-xs text-foreground/85 hover:bg-muted hover:text-foreground"
                      >
                        <Checkbox checked={false} onCheckedChange={() => handleToggleColumn(col)} />
                        <span className="min-w-0 flex-1 truncate">{col}</span>
                        {readOnlyColumnSet.has(col.toLowerCase()) ? (
                          <IconPlaceholder
                            lucide="Lock"
                            hugeicons="LockIcon"
                            remixicon="RiLockLine"
                            className="size-3 shrink-0 text-muted-foreground"
                          />
                        ) : null}
                      </label>
                    ))}
                  </div>
                </ScrollArea>
              </PopoverContent>
            </Popover>

            {/* + Add Custom Property Column */}
            <Popover modal={false} open={addColOpen} onOpenChange={setAddColOpen}>
              <PopoverTrigger asChild>
                <Button
                  type="button"
                  variant="outline"
                  className="gap-1 px-2 text-xs"
                  disabled={!data || data.items.length === 0}
                >
                  <IconPlaceholder
                    lucide="Plus"
                    hugeicons="PlusSignIcon"
                    remixicon="RiAddLine"
                    className="size-3.5"
                  />
                  <span>{t("addColumn")}</span>
                </Button>
              </PopoverTrigger>
              <PopoverContent align="end" className="w-64 gap-2 p-3">
                <div className="text-xs font-medium">{t("addColumnTitle")}</div>
                <Input
                  value={addColName}
                  onChange={(e) => setAddColName(e.target.value)}
                  placeholder={t("addColumnPlaceholder")}
                  className="text-xs"
                  onKeyDown={(e) => {
                    if (e.key === "Enter") {
                      e.preventDefault();
                      handleAddColumn();
                    }
                  }}
                />
                <Input
                  value={addColDefault}
                  onChange={(e) => setAddColDefault(e.target.value)}
                  placeholder={t("addColumnDefaultPlaceholder")}
                  className="text-xs"
                  onKeyDown={(e) => {
                    if (e.key === "Enter") {
                      e.preventDefault();
                      handleAddColumn();
                    }
                  }}
                />
                <Button
                  type="button"
                  size="sm"
                  className="w-full text-xs"
                  disabled={!addColName.trim()}
                  onClick={handleAddColumn}
                >
                  {t("addColumnConfirm")}
                </Button>
              </PopoverContent>
            </Popover>

            {/* Find & Replace toggle */}
            <Button
              type="button"
              variant={replaceOpen ? "secondary" : "outline"}
              className="gap-1 px-2 text-xs"
              disabled={!data || data.items.length === 0}
              onClick={() => setReplaceOpen((v) => !v)}
              title="Ctrl+H"
            >
              <IconPlaceholder
                lucide="Replace"
                hugeicons="SearchReplaceIcon"
                remixicon="RiFindReplaceLine"
                className="size-3.5"
              />
              <span>{t("replaceBtn")}</span>
            </Button>

            {/* Locate settings popover (icon-only with status dot; Ctrl+D / fill handle handle fill-down) */}
            <Popover modal={false}>
              <PopoverTrigger asChild>
                <Button
                  type="button"
                  variant="outline"
                  size="icon"
                  className="relative"
                  title={t("locateSettingsTitle")}
                >
                  <IconPlaceholder
                    lucide="Crosshair"
                    hugeicons="Target01Icon"
                    remixicon="RiFocus3Line"
                    className={cn("size-3.5", autoLocate ? "text-primary" : "text-muted-foreground")}
                  />
                  {autoLocate ? (
                    <span
                      className="inline-block size-1.5 rounded-full bg-emerald-500"
                      style={{ position: "absolute", top: 4, right: 4 }}
                    />
                  ) : null}
                </Button>
              </PopoverTrigger>
              <PopoverContent align="end" className="w-52 gap-2.5 p-3">
                <div className="text-xs font-medium">{t("locateSettingsTitle")}</div>
                <label className="flex cursor-pointer items-center justify-between gap-2 text-xs">
                  <span>{t("autoLocate")}</span>
                  <Switch checked={autoLocate} onCheckedChange={setAutoLocate} className="scale-90" />
                </label>
                <label className="flex cursor-pointer items-center justify-between gap-2 text-xs text-muted-foreground">
                  <span className={cn(autoLocate && "text-foreground")}>{t("autoZoom")}</span>
                  <Switch
                    checked={autoZoom}
                    onCheckedChange={setAutoZoom}
                    disabled={!autoLocate}
                    className="scale-90"
                  />
                </label>
              </PopoverContent>
            </Popover>

            {/* Toggle Inspector panel */}
            <Button
              type="button"
              variant={showInspector ? "secondary" : "outline"}
              className="gap-1 px-2 text-xs"
              disabled={!data || data.items.length === 0}
              onClick={() => setShowInspector((v) => !v)}
            >
              <IconPlaceholder
                lucide="PanelRight"
                hugeicons="SidebarRight01Icon"
                remixicon="RiSideBarLine"
                className="size-3.5"
              />
              <span>{t("toggleInspector")}</span>
            </Button>
          </div>
        </div>

        {/* Inline Find & Replace bar (Ctrl+H) */}
        {replaceOpen ? (
          <div
            className={cn(
              "flex flex-wrap items-center gap-1.5 border bg-muted/40 p-2",
              SHADCN_PANEL_RADIUS
            )}
          >
            <Select
              value={replaceScope}
              onValueChange={(v) => setReplaceScope(v as "all" | "activeCol")}
            >
              <SelectTrigger className="shrink-0 text-xs" style={{ width: 132 }}>
                <SelectValue />
              </SelectTrigger>
              <SelectContent position="popper">
                <SelectItem value="all">{t("replaceScopeAll")}</SelectItem>
                {activeColDef && !activeColDef.readOnly && !activeColDef.isPage ? (
                  <SelectItem value="activeCol">
                    {t("replaceScopeCol", { col: activeColDef.label })}
                  </SelectItem>
                ) : null}
              </SelectContent>
            </Select>
            <Input
              value={replaceFind}
              onChange={(e) => setReplaceFind(e.target.value)}
              placeholder={t("replaceFindPlaceholder")}
              className="min-w-0 flex-1 text-xs"
              style={{ minWidth: 96 }}
              onKeyDown={(e) => {
                if (e.key === "Enter") {
                  e.preventDefault();
                  handleBatchReplace();
                }
              }}
            />
            <Input
              value={replaceWith}
              onChange={(e) => setReplaceWith(e.target.value)}
              placeholder={t("replaceWithPlaceholder")}
              className="min-w-0 flex-1 text-xs"
              style={{ minWidth: 96 }}
              onKeyDown={(e) => {
                if (e.key === "Enter") {
                  e.preventDefault();
                  handleBatchReplace();
                }
              }}
            />
            <label className="flex shrink-0 cursor-pointer items-center gap-1 text-[11px] text-muted-foreground">
              <Checkbox
                checked={replaceMatchCase}
                onCheckedChange={(v) => setReplaceMatchCase(v === true)}
              />
              <span>{t("replaceMatchCase")}</span>
            </label>
            <Button
              type="button"
              variant="outline"
              className="shrink-0 px-2 text-xs"
              disabled={!replaceFind}
              onClick={handleBatchReplace}
            >
              {t("replaceRun")}
            </Button>
            <Button
              type="button"
              variant="ghost"
              size="icon"
              className="shrink-0"
              onClick={() => setReplaceOpen(false)}
            >
              <IconPlaceholder
                lucide="X"
                hugeicons="Cancel01Icon"
                remixicon="RiCloseLine"
                className="size-3.5"
              />
            </Button>
          </div>
        ) : null}
          </div>

          <CardContent className="flex min-h-0 flex-1 flex-col gap-2.5 pt-0">
        {!bridgeReady ? (
          <div
            className={cn(
              "flex flex-1 flex-col items-center justify-center gap-2 border border-dashed p-6 text-center text-xs text-muted-foreground",
              SHADCN_PANEL_RADIUS
            )}
          >
            <p>{t("bridgeOffline")}</p>
          </div>
        ) : !data || data.items.length === 0 ? (
          <div
            className={cn(
              "flex flex-1 flex-col items-center justify-center gap-2 border border-dashed p-6 text-center",
              SHADCN_PANEL_RADIUS
            )}
          >
            <IconPlaceholder
              lucide="TableProperties"
              hugeicons="Table01Icon"
              remixicon="RiTableView"
              className="size-8 text-muted-foreground/60"
            />
            <p className="text-sm font-medium">{t("emptyTitle")}</p>
            <p className="max-w-xs text-xs text-muted-foreground">
              {scope === "selection" ? t("emptySelectionDescription") : t("emptyDescription")}
            </p>
            <Button
              type="button"
              variant="outline"
              size="sm"
              className="mt-1 gap-1.5 text-xs"
              disabled={loading}
              onClick={() => void handleReadData()}
            >
              <IconPlaceholder
                lucide="RefreshCw"
                hugeicons="RefreshIcon"
                remixicon="RiRefreshLine"
                className={cn("size-3.5", loading && "animate-spin")}
              />
              <span>{t("refresh")}</span>
            </Button>
          </div>
        ) : (
          <>
            {/* Main Excel Grid + Optional Property Inspector */}
            <div
              className={cn(
                "min-h-0 flex-1",
                showInspector && isWideLayout ? "grid gap-3" : "flex flex-col gap-2.5"
              )}
              style={
                showInspector && isWideLayout
                  ? {
                      gridTemplateColumns: "minmax(0, 1fr) 296px",
                      gridTemplateRows: "minmax(0, 1fr)"
                    }
                  : undefined
              }
            >
              {/* Excel Spreadsheet Grid */}
              <div
                ref={gridContainerRef}
                tabIndex={0}
                onKeyDown={handleGridKeyDown}
                onCopy={handleGridCopy}
                onPaste={handleGridPaste}
                className={cn(
                  "flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden border outline-none focus-visible:ring-1 focus-visible:ring-ring select-none",
                  SHADCN_PANEL_RADIUS
                )}
              >
                <ScrollArea
                  orientation="both"
                  viewportRef={tableScrollRef}
                  onViewportScroll={(e) => setTableScrollTop(e.currentTarget.scrollTop)}
                  className="min-h-0 flex-1"
                >
                  {filteredItems.length === 0 ? (
                    <div className="flex h-full items-center justify-center p-4 text-xs text-muted-foreground">
                      {t("emptyFiltered")}
                    </div>
                  ) : (
                    <table
                      className="text-xs"
                      style={{
                        tableLayout: "fixed",
                        borderCollapse: "separate",
                        borderSpacing: 0,
                        width: totalTableWidth + trailingFillerWidth
                      }}
                    >
                      <colgroup>
                        <col style={{ width: 34 }} />
                        {gridColumns.map((colDef) => (
                          <col key={colDef.key} style={{ width: colDef.width }} />
                        ))}
                        {trailingFillerWidth > 0 ? (
                          <col style={{ width: trailingFillerWidth }} />
                        ) : null}
                      </colgroup>
                      <thead className="sticky top-0 z-30 bg-muted">
                        <tr ref={headerRowRef}>
                          <th
                            className="border-b border-r bg-muted px-1.5 py-1.5 text-center font-mono text-[10px] font-normal text-muted-foreground"
                            style={{
                              width: 34,
                              position: "sticky",
                              left: 0,
                              zIndex: 35,
                              backgroundColor: "var(--muted)"
                            }}
                          >
                            #
                          </th>
                          {gridColumns.map((colDef, colIdx) => {
                            const isStickyRef = Boolean(colDef.isRefdes);
                            const isReorderable = !colDef.isRefdes && !colDef.isPage;
                            const isActiveCol = selBox !== null && colIdx >= selBox.c1 && colIdx <= selBox.c2;
                            const isDraggingThis = draggingColKey === colDef.key;
                            const isDropHere =
                              draggingColKey !== null &&
                              colDropTarget !== null &&
                              colDropTarget.colKey === colDef.key &&
                              draggingColKey !== colDef.key;
                            const isResizingThis = resizingColKey === colDef.key;

                            return (
                              <th
                                key={colDef.key}
                                data-reorder-col={isReorderable ? colDef.key : undefined}
                                title={isReorderable ? t("dragColHint") : undefined}
                                onClick={() => handleToggleSort(colDef.key)}
                                onMouseDown={(e) => {
                                  if (e.button !== 0 || !isReorderable) return;
                                  startHeaderDragWatch(colDef.key, e.clientX);
                                }}
                                style={{
                                  width: colDef.width,
                                  position: isStickyRef ? "sticky" : "relative",
                                  left: isStickyRef ? 34 : undefined,
                                  zIndex: isStickyRef ? 35 : isResizingThis ? 25 : 20,
                                  backgroundColor: isStickyRef
                                    ? isActiveCol
                                      ? "var(--accent)"
                                      : "var(--muted)"
                                    : undefined,
                                  opacity: isDraggingThis ? 0.5 : 1,
                                  boxShadow: isDropHere
                                    ? colDropTarget?.side === "left"
                                      ? "inset 3px 0 0 var(--primary)"
                                      : "inset -3px 0 0 var(--primary)"
                                    : undefined
                                }}
                                className={cn(
                                  "border-b border-r px-2 py-1.5 text-left font-medium transition-colors",
                                  draggingColKey
                                    ? "cursor-grabbing"
                                    : isReorderable
                                      ? "cursor-grab"
                                      : "cursor-pointer",
                                  isActiveCol ? "bg-accent text-foreground" : "bg-muted text-foreground/85"
                                )}
                              >
                                <div className="flex items-center gap-1 overflow-hidden pr-1">
                                  <span className="truncate">{colDef.label}</span>
                                  {colDef.readOnly && !colDef.isPage ? (
                                    <IconPlaceholder
                                      lucide="Lock"
                                      hugeicons="LockIcon"
                                      remixicon="RiLockLine"
                                      className="size-2.5 shrink-0 text-muted-foreground"
                                    />
                                  ) : null}
                                  {sortField === colDef.key ? (
                                    <IconPlaceholder
                                      lucide={sortDir === "asc" ? "ChevronUp" : "ChevronDown"}
                                      hugeicons={
                                        sortDir === "asc" ? "ArrowUp01Icon" : "ArrowDown01Icon"
                                      }
                                      remixicon={
                                        sortDir === "asc" ? "RiArrowUpSLine" : "RiArrowDownSLine"
                                      }
                                      className="size-3 shrink-0"
                                    />
                                  ) : null}
                                </div>

                                {/* Column right-edge resize handle (drag to resize, double-click to auto-fit) */}
                                <div
                                  title={t("resizeColHint")}
                                  onClick={(e) => e.stopPropagation()}
                                  onMouseDown={(e) => {
                                    if (e.button !== 0) return;
                                    e.preventDefault();
                                    e.stopPropagation();
                                    colResizeRef.current = {
                                      colKey: colDef.key,
                                      startX: e.clientX,
                                      startWidth: colDef.width
                                    };
                                    setResizingColKey(colDef.key);
                                  }}
                                  onDoubleClick={(e) => {
                                    e.preventDefault();
                                    e.stopPropagation();
                                    handleAutoFitColumn(colDef);
                                  }}
                                  style={{
                                    position: "absolute",
                                    top: 0,
                                    right: -3,
                                    bottom: 0,
                                    width: 7,
                                    cursor: "col-resize",
                                    zIndex: 35
                                  }}
                                  className="group/resize flex items-center justify-center"
                                >
                                  <span
                                    style={{ width: 2 }}
                                    className={cn(
                                      "h-full transition-colors",
                                      isResizingThis
                                        ? "bg-primary"
                                        : "bg-transparent group-hover/resize:bg-primary/60"
                                    )}
                                  />
                                </div>
                              </th>
                            );
                          })}
                          {trailingFillerWidth > 0 ? (
                            <th aria-hidden="true" className="border-b bg-muted p-0" />
                          ) : null}
                        </tr>
                      </thead>
                      <tbody>
                        {topSpacerHeight > 0 ? (
                          <tr aria-hidden="true">
                            <td
                              colSpan={totalTableColSpan}
                              style={{ height: topSpacerHeight, padding: 0, border: 0 }}
                            />
                          </tr>
                        ) : null}
                        {visibleSlice.map((item, sliceIdx) => {
                          const rowIdx = visStart + sliceIdx;
                          const itemKey = resolveItemKey(item);
                          const isRowInSelection =
                            selBox !== null && rowIdx >= selBox.r1 && rowIdx <= selBox.r2;
                          const isLocating = itemKey === locatingKey;

                          return (
                            <tr
                              key={itemKey}
                              style={{ height: GRID_ROW_HEIGHT_PX }}
                              className="group"
                            >
                              {/* Excel Row Header (#) — click to select entire row & locate */}
                              <td
                                title={t("locateAction")}
                                onClick={() => {
                                  if (editingCell) commitInlineEdit();
                                  setSelAnchor({ row: rowIdx, col: 0 });
                                  setSelFocus({ row: rowIdx, col: gridColumns.length - 1 });
                                  void handleLocatePart(item, !autoLocate);
                                }}
                                style={{
                                  position: "sticky",
                                  left: 0,
                                  zIndex: 20,
                                  width: 34,
                                  backgroundColor:
                                    isLocating || isRowInSelection ? "var(--accent)" : "var(--muted)"
                                }}
                                className={cn(
                                  "cursor-pointer border-b border-r px-1 py-1 text-center font-mono text-[10px]",
                                  isLocating
                                    ? "font-semibold text-primary"
                                    : isRowInSelection
                                      ? "font-medium text-foreground"
                                      : "text-muted-foreground"
                                )}
                              >
                                {rowIdx + 1}
                              </td>

                              {gridColumns.map((colDef, colIdx) => {
                                const isStickyRef = Boolean(colDef.isRefdes);
                                const isActiveCell =
                                  selAnchor !== null &&
                                  selAnchor.row === rowIdx &&
                                  selAnchor.col === colIdx;
                                const isInRange =
                                  selBox !== null &&
                                  rowIdx >= selBox.r1 &&
                                  rowIdx <= selBox.r2 &&
                                  colIdx >= selBox.c1 &&
                                  colIdx <= selBox.c2;
                                const isFillHandleCell =
                                  selBox !== null &&
                                  rowIdx === selBox.r2 &&
                                  colIdx === selBox.c2 &&
                                  !editingCell;
                                const isInFillPreview =
                                  fillPreviewRange !== null &&
                                  rowIdx >= fillPreviewRange.r1 &&
                                  rowIdx <= fillPreviewRange.r2 &&
                                  colIdx >= fillPreviewRange.c1 &&
                                  colIdx <= fillPreviewRange.c2;
                                const isEditingThis =
                                  editingCell !== null &&
                                  editingCell.row === rowIdx &&
                                  editingCell.col === colIdx;

                                const readOnlyCell =
                                  colDef.readOnly ||
                                  colDef.isPage ||
                                  isPropReadOnlyOnItem(item, colDef.propName);
                                const dirtyCell =
                                  !colDef.isPage && isCellDirty(item, colDef.propName);
                                const displayVal = colDef.isPage
                                  ? shortPageLabel(item)
                                  : getCellDisplayValue(item, colDef.propName);

                                let cellBg: string | undefined;
                                if (isInFillPreview) {
                                  cellBg = "rgba(59, 130, 246, 0.14)";
                                } else if (dirtyCell && isInRange) {
                                  cellBg = "rgba(245, 158, 11, 0.24)";
                                } else if (dirtyCell) {
                                  cellBg = "rgba(245, 158, 11, 0.13)";
                                } else if (isInRange) {
                                  cellBg = "rgba(59, 130, 246, 0.10)";
                                }

                                return (
                                  <td
                                    key={colDef.key}
                                    title={displayVal || undefined}
                                    onMouseDown={(e) => {
                                      if (e.button !== 0) return;
                                      if (isEditingThis) return;
                                      if (editingCell) {
                                        commitInlineEdit();
                                      }
                                      const prevRow = selAnchor?.row ?? -1;
                                      if (e.shiftKey && selAnchor) {
                                        setSelFocus({ row: rowIdx, col: colIdx });
                                      } else {
                                        setSelAnchor({ row: rowIdx, col: colIdx });
                                        setSelFocus({ row: rowIdx, col: colIdx });
                                        setDragMode("select");
                                      }
                                      if (
                                        autoLocate &&
                                        (rowIdx !== prevRow || itemKey !== lastLocatedKeyRef.current)
                                      ) {
                                        void handleLocatePart(item, false);
                                      }
                                      gridContainerRef.current?.focus({ preventScroll: true });
                                    }}
                                    onMouseEnter={() => {
                                      if (dragMode === "select") {
                                        setSelFocus({ row: rowIdx, col: colIdx });
                                      } else if (dragMode === "fill") {
                                        setFillTargetRow(rowIdx);
                                      }
                                    }}
                                    onDoubleClick={() => {
                                      startEditingCell(rowIdx, colIdx);
                                    }}
                                    style={{
                                      position: isStickyRef ? "sticky" : "relative",
                                      left: isStickyRef ? 34 : undefined,
                                      zIndex: isStickyRef
                                        ? isActiveCell
                                          ? 22
                                          : 18
                                        : isActiveCell || isFillHandleCell
                                          ? 5
                                          : 1,
                                      backgroundColor: isStickyRef ? "var(--card)" : cellBg,
                                      backgroundImage:
                                        isStickyRef && cellBg
                                          ? `linear-gradient(${cellBg}, ${cellBg})`
                                          : undefined,
                                      boxShadow: isActiveCell
                                        ? "inset 0 0 0 2px var(--primary)"
                                        : undefined,
                                      outline: isInFillPreview
                                        ? "1px dashed var(--primary)"
                                        : undefined,
                                      outlineOffset: isInFillPreview ? -1 : undefined
                                    }}
                                    className={cn(
                                      "border-b border-r p-0 align-middle",
                                      readOnlyCell
                                        ? "cursor-default italic text-muted-foreground"
                                        : "cursor-cell",
                                      isStickyRef && "font-mono font-medium"
                                    )}
                                  >
                                    {isEditingThis ? (
                                      <input
                                        autoFocus
                                        value={editingCellValue}
                                        onChange={(e) => setEditingCellValue(e.target.value)}
                                        onBlur={() => commitInlineEdit()}
                                        onKeyDown={(e) => {
                                          if (e.key === "Enter") {
                                            e.preventDefault();
                                            commitInlineEdit(e.shiftKey ? "up" : "down");
                                          } else if (e.key === "Tab") {
                                            e.preventDefault();
                                            commitInlineEdit(e.shiftKey ? "left" : "right");
                                          } else if (e.key === "Escape") {
                                            e.preventDefault();
                                            setEditingCell(null);
                                            gridContainerRef.current?.focus();
                                          }
                                        }}
                                        style={{
                                          width: "100%",
                                          height: 26,
                                          padding: "0 6px",
                                          fontSize: 12,
                                          outline: "none",
                                          background: "var(--background)",
                                          color: "var(--foreground)"
                                        }}
                                        className="font-mono"
                                      />
                                    ) : (
                                      <div
                                        className="truncate px-2 py-1"
                                        style={{ minHeight: 26, lineHeight: "18px" }}
                                      >
                                        {displayVal || (
                                          <span className="text-muted-foreground/35">-</span>
                                        )}
                                      </div>
                                    )}

                                    {/* Dirty cell corner marker */}
                                    {dirtyCell && !isEditingThis ? (
                                      <span
                                        style={{
                                          position: "absolute",
                                          top: 0,
                                          right: 0,
                                          width: 0,
                                          height: 0,
                                          borderTop: "6px solid rgb(217, 119, 6)",
                                          borderLeft: "6px solid transparent",
                                          pointerEvents: "none"
                                        }}
                                      />
                                    ) : null}

                                    {/* Excel Fill Handle on bottom-right corner of selected range */}
                                    {isFillHandleCell ? (
                                      <div
                                        title={t("fillDownHint")}
                                        onMouseDown={(e) => {
                                          e.preventDefault();
                                          e.stopPropagation();
                                          setDragMode("fill");
                                          setFillTargetRow(rowIdx);
                                        }}
                                        onDoubleClick={(e) => {
                                          e.preventDefault();
                                          e.stopPropagation();
                                          handleDoubleClickFillHandle();
                                        }}
                                        style={{
                                          position: "absolute",
                                          right: -4,
                                          bottom: -4,
                                          width: 8,
                                          height: 8,
                                          backgroundColor: "var(--primary)",
                                          border: "1px solid var(--background)",
                                          cursor: "crosshair",
                                          zIndex: 25
                                        }}
                                      />
                                    ) : null}
                                  </td>
                                );
                              })}
                              {trailingFillerWidth > 0 ? (
                                <td aria-hidden="true" className="border-b p-0" />
                              ) : null}
                            </tr>
                          );
                        })}
                        {bottomSpacerHeight > 0 ? (
                          <tr aria-hidden="true">
                            <td
                              colSpan={totalTableColSpan}
                              style={{ height: bottomSpacerHeight, padding: 0, border: 0 }}
                            />
                          </tr>
                        ) : null}
                      </tbody>
                    </table>
                  )}
                </ScrollArea>

                {/* Fixed-height Excel-style bottom status bar: hints + selection badge + part count */}
                <div
                  className="flex shrink-0 items-center justify-between gap-2 border-t bg-muted/30 px-2.5 text-[11px] text-muted-foreground"
                  style={{ height: 28 }}
                >
                  <span className="min-w-0 truncate text-[10px]">{t("shortcutBar")}</span>
                  <div className="flex shrink-0 items-center gap-2 font-mono text-[11px]">
                    {selBox && (selectedCellRows > 1 || selectedCellCols > 1) ? (
                      <Badge
                        variant="outline"
                        className="h-5 px-1.5 font-mono text-[10px] font-normal"
                      >
                        {t("selectionSummary", { rows: selectedCellRows, cols: selectedCellCols })}
                      </Badge>
                    ) : null}
                    {data ? (
                      <span className="whitespace-nowrap">
                        {t("countSummary", { shown: filteredItems.length, total: data.totalCount })}
                      </span>
                    ) : null}
                  </div>
                </div>
              </div>

              {/* Optional Selected Part Full Property Inspector */}
              {showInspector ? (
                <div
                  style={!isWideLayout ? { maxHeight: 320 } : undefined}
                  className={cn(
                    "flex min-h-0 min-w-0 flex-col overflow-hidden border",
                    !isWideLayout && "flex-1",
                    SHADCN_PANEL_RADIUS
                  )}
                >
                  <div className="flex shrink-0 items-center justify-between gap-2 border-b bg-muted/40 px-2.5 py-2">
                    <div className="flex min-w-0 flex-1 items-center gap-1.5">
                      {activeItem ? (
                        <>
                          <span className="font-mono text-xs font-semibold">
                            {getCellDisplayValue(activeItem, "Part Reference") || activeItem.partName}
                          </span>
                          <span
                            className="truncate text-[11px] text-muted-foreground"
                            title={activeItem.pageName}
                          >
                            {shortPageLabel(activeItem)}
                          </span>
                        </>
                      ) : (
                        <span className="text-xs font-medium">{t("inspectorTitle")}</span>
                      )}
                    </div>
                    {activeItem ? (
                      <div className="flex shrink-0 items-center gap-1">
                        <Button
                          type="button"
                          variant="outline"
                          size="icon-xs"
                          title={t("locateAction")}
                          onClick={() => void handleLocatePart(activeItem, true)}
                        >
                          <IconPlaceholder
                            lucide="Crosshair"
                            hugeicons="Target01Icon"
                            remixicon="RiFocus3Line"
                            className="size-3"
                          />
                        </Button>
                        <Button
                          type="button"
                          variant="outline"
                          size="icon-xs"
                          title={t("addProp")}
                          onClick={() => setAddingInspectorProp((v) => !v)}
                        >
                          <IconPlaceholder
                            lucide="Plus"
                            hugeicons="PlusSignIcon"
                            remixicon="RiAddLine"
                            className="size-3"
                          />
                        </Button>
                        <Button
                          type="button"
                          variant="ghost"
                          size="icon-xs"
                          onClick={() => setShowInspector(false)}
                        >
                          <IconPlaceholder
                            lucide="X"
                            hugeicons="Cancel01Icon"
                            remixicon="RiCloseLine"
                            className="size-3"
                          />
                        </Button>
                      </div>
                    ) : null}
                  </div>

                  {!activeItem ? (
                    <div className="flex flex-1 items-center justify-center p-4 text-center text-xs text-muted-foreground">
                      {t("inspectorEmpty")}
                    </div>
                  ) : (
                    <>
                      <div className="shrink-0 space-y-1.5 border-b p-2">
                        <div className="flex items-center gap-1.5">
                          <Input
                            value={inspectorSearch}
                            onChange={(e) => setInspectorSearch(e.target.value)}
                            placeholder={t("inspectorSearchPlaceholder")}
                            className="flex-1 text-xs"
                          />
                          <span className="shrink-0 font-mono text-[10px] text-muted-foreground">
                            {t("propCount", { count: activeInspectorProps.length })}
                          </span>
                        </div>

                        {addingInspectorProp ? (
                          <div className="flex items-center gap-1 pt-0.5">
                            <Input
                              value={newInspectorPropName}
                              onChange={(e) => setNewInspectorPropName(e.target.value)}
                              placeholder={t("propNamePlaceholder")}
                              className="w-24 text-xs"
                            />
                            <Input
                              value={newInspectorPropValue}
                              onChange={(e) => setNewInspectorPropValue(e.target.value)}
                              placeholder={t("propValuePlaceholder")}
                              className="min-w-0 flex-1 text-xs"
                              onKeyDown={(e) => {
                                if (e.key === "Enter") {
                                  e.preventDefault();
                                  const clean = newInspectorPropName.trim();
                                  if (!clean) return;
                                  stageCellEdits([
                                    { item: activeItem, propName: clean, value: newInspectorPropValue }
                                  ]);
                                  setCustomColumns((prev) =>
                                    prev.some((c) => c.toLowerCase() === clean.toLowerCase())
                                      ? prev
                                      : [...prev, clean]
                                  );
                                  setNewInspectorPropName("");
                                  setNewInspectorPropValue("");
                                  setAddingInspectorProp(false);
                                }
                              }}
                            />
                            <Button
                              type="button"
                              variant="outline"
                              className="shrink-0 px-2 text-xs"
                              disabled={!newInspectorPropName.trim()}
                              onClick={() => {
                                const clean = newInspectorPropName.trim();
                                if (!clean) return;
                                stageCellEdits([
                                  { item: activeItem, propName: clean, value: newInspectorPropValue }
                                ]);
                                setCustomColumns((prev) =>
                                  prev.some((c) => c.toLowerCase() === clean.toLowerCase())
                                    ? prev
                                    : [...prev, clean]
                                );
                                setNewInspectorPropName("");
                                setNewInspectorPropValue("");
                                setAddingInspectorProp(false);
                              }}
                            >
                              {t("confirmAddProp")}
                            </Button>
                          </div>
                        ) : null}
                      </div>

                      <ScrollArea
                        className="min-h-0 flex-1"
                        viewportClassName="[&>div]:!block"
                      >
                        <div className="divide-y">
                        {activeInspectorProps.map((prop) => {
                          const isEditing = inspectorEditingProp === prop.name;
                          return (
                            <div
                              key={prop.name}
                              className="group flex items-center gap-2 px-2.5 py-1.5 text-xs hover:bg-muted/40"
                              style={
                                prop.dirty
                                  ? { backgroundColor: "rgba(245, 158, 11, 0.12)" }
                                  : undefined
                              }
                            >
                              <div
                                className="flex shrink-0 items-center gap-1 overflow-hidden"
                                style={{ width: 108 }}
                              >
                                <Label
                                  title={prop.name}
                                  className={cn(
                                    "truncate text-[11px] font-normal",
                                    prop.readOnly ? "text-muted-foreground" : "text-foreground/85"
                                  )}
                                >
                                  {prop.name}
                                </Label>
                                {prop.readOnly ? (
                                  <IconPlaceholder
                                    lucide="Lock"
                                    hugeicons="LockIcon"
                                    remixicon="RiLockLine"
                                    className="size-2.5 shrink-0 text-muted-foreground/70"
                                  />
                                ) : null}
                              </div>

                              {isEditing ? (
                                <div className="flex min-w-0 flex-1 items-center gap-1">
                                  <Input
                                    autoFocus
                                    value={inspectorEditingValue}
                                    onChange={(e) => setInspectorEditingValue(e.target.value)}
                                    className="min-w-0 flex-1 px-1.5 text-xs"
                                    onKeyDown={(e) => {
                                      if (e.key === "Enter") {
                                        e.preventDefault();
                                        stageCellEdits([
                                          {
                                            item: activeItem,
                                            propName: prop.name,
                                            value: inspectorEditingValue
                                          }
                                        ]);
                                        setInspectorEditingProp(null);
                                      } else if (e.key === "Escape") {
                                        setInspectorEditingProp(null);
                                      }
                                    }}
                                  />
                                  <Button
                                    type="button"
                                    variant="outline"
                                    size="icon"
                                    className="shrink-0"
                                    title={t("saveProp")}
                                    onClick={() => {
                                      stageCellEdits([
                                        {
                                          item: activeItem,
                                          propName: prop.name,
                                          value: inspectorEditingValue
                                        }
                                      ]);
                                      setInspectorEditingProp(null);
                                    }}
                                  >
                                    <IconPlaceholder
                                      lucide="Check"
                                      hugeicons="Tick02Icon"
                                      remixicon="RiCheckLine"
                                      className="size-3"
                                    />
                                  </Button>
                                  <Button
                                    type="button"
                                    variant="ghost"
                                    size="icon"
                                    className="shrink-0"
                                    title={t("cancelEdit")}
                                    onClick={() => setInspectorEditingProp(null)}
                                  >
                                    <IconPlaceholder
                                      lucide="X"
                                      hugeicons="Cancel01Icon"
                                      remixicon="RiCloseLine"
                                      className="size-3"
                                    />
                                  </Button>
                                </div>
                              ) : (
                                <>
                                  <div
                                    title={prop.value || t("emptyValue")}
                                    onDoubleClick={() => {
                                      if (!prop.readOnly) {
                                        setInspectorEditingProp(prop.name);
                                        setInspectorEditingValue(prop.value);
                                      }
                                    }}
                                    className={cn(
                                      "min-w-0 flex-1 truncate",
                                      prop.readOnly
                                        ? "italic text-muted-foreground"
                                        : "cursor-text font-mono text-[11px]",
                                      !prop.value && "text-muted-foreground/45"
                                    )}
                                  >
                                    {prop.value || "-"}
                                  </div>
                                  <div className="pointer-events-none flex shrink-0 items-center gap-0.5 opacity-0 transition-opacity group-hover:pointer-events-auto group-hover:opacity-100">
                                    {prop.value ? (
                                      <Button
                                        type="button"
                                        variant="ghost"
                                        size="icon-xs"
                                        title={t("copyValue")}
                                        onClick={() => handleCopyValue(prop.name, prop.value)}
                                      >
                                        <IconPlaceholder
                                          lucide="Copy"
                                          hugeicons="Copy01Icon"
                                          remixicon="RiFileCopyLine"
                                          className="size-3"
                                        />
                                      </Button>
                                    ) : null}
                                    {!prop.readOnly ? (
                                      <Button
                                        type="button"
                                        variant="ghost"
                                        size="icon-xs"
                                        title={t("editProp")}
                                        onClick={() => {
                                          setInspectorEditingProp(prop.name);
                                          setInspectorEditingValue(prop.value);
                                        }}
                                      >
                                        <IconPlaceholder
                                          lucide="Pencil"
                                          hugeicons="PencilEdit01Icon"
                                          remixicon="RiEditLine"
                                          className="size-3"
                                        />
                                      </Button>
                                    ) : null}
                                    {prop.deletable ? (
                                      <Button
                                        type="button"
                                        variant="ghost"
                                        size="icon-xs"
                                        className="text-destructive/80 hover:text-destructive"
                                        title={t("deleteProp")}
                                        disabled={deletingProp}
                                        onClick={() => void handleDeleteInspectorProperty(prop.name)}
                                      >
                                        <IconPlaceholder
                                          lucide="Trash2"
                                          hugeicons="Delete02Icon"
                                          remixicon="RiDeleteBinLine"
                                          className="size-3"
                                        />
                                      </Button>
                                    ) : null}
                                  </div>
                                </>
                              )}
                            </div>
                          );
                        })}
                        </div>
                      </ScrollArea>
                    </>
                  )}
                </div>
              ) : null}
            </div>

            {/* Pending dirty edits action bar pinned below table so editing never shifts table Y */}
            {dirtyCount > 0 ? (
              <div
                className={cn(
                  "flex shrink-0 flex-wrap items-center justify-between gap-2 border px-2.5 py-1.5",
                  SHADCN_PANEL_RADIUS
                )}
                style={{
                  backgroundColor: "rgba(245, 158, 11, 0.10)",
                  borderColor: "rgba(245, 158, 11, 0.35)"
                }}
              >
                <div className="flex items-center gap-1.5 text-xs font-medium">
                  <span
                    className="inline-block size-2 rounded-full"
                    style={{ backgroundColor: "rgb(217, 119, 6)" }}
                  />
                  <span>{t("dirtySummary", { count: dirtyCount })}</span>
                </div>
                <div className="flex flex-wrap items-center gap-1.5">
                  <Button
                    type="button"
                    variant="outline"
                    size="sm"
                    className="gap-1 px-2 text-xs"
                    disabled={undoStack.length === 0 || applyingEdits}
                    onClick={handleUndo}
                    title="Ctrl+Z"
                  >
                    <IconPlaceholder
                      lucide="Undo2"
                      hugeicons="Undo02Icon"
                      remixicon="RiArrowGoBackLine"
                      className="size-3"
                    />
                    <span>{t("undo")}</span>
                  </Button>
                  <Button
                    type="button"
                    variant="ghost"
                    size="sm"
                    className="gap-1 px-2 text-xs"
                    disabled={applyingEdits}
                    onClick={handleDiscardAll}
                  >
                    <IconPlaceholder
                      lucide="RotateCcw"
                      hugeicons="RefreshIcon"
                      remixicon="RiRestartLine"
                      className="size-3"
                    />
                    <span>{t("discard")}</span>
                  </Button>
                  <Button
                    type="button"
                    size="sm"
                    className="gap-1 px-2.5 text-xs"
                    disabled={applyingEdits}
                    onClick={() => void handleApplyAllEdits()}
                    title="Ctrl+S"
                  >
                    <IconPlaceholder
                      lucide="Save"
                      hugeicons="FloppyDiskIcon"
                      remixicon="RiSave3Line"
                      className="size-3"
                    />
                    <span>{applyingEdits ? t("applyingEdits") : t("applyEdits")}</span>
                  </Button>
                </div>
              </div>
            ) : null}
          </>
        )}
          </CardContent>
        </div>
      </div>

      <CaptureBomExportDialog
        open={bomDialogOpen}
        onOpenChange={setBomDialogOpen}
        allItems={data?.items ?? []}
        filteredItems={filteredItems}
        designName={data?.designName ?? ""}
        designPath={captureBridgeStatus?.selectedDesign ?? ""}
        rootSchematicName={data?.rootSchematicName ?? ""}
        availableColumns={selectableColumns}
        defaultVisibleColumns={effectivePropColumns}
        getCellDisplayValue={getCellDisplayValue}
        dirtyCount={dirtyCount}
        onLocatePart={(item) => {
          void handleLocatePart(item, true);
        }}
      />
    </Card>
  );
}
