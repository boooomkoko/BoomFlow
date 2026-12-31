import { useCallback, useMemo, useState } from "react";
import { useTranslation } from "react-i18next";
import { invoke } from "@tauri-apps/api/core";
import { toast } from "sonner";

import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle
} from "@/components/ui/dialog";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuTrigger
} from "@/components/ui/dropdown-menu";
import { IconPlaceholder } from "@/components/ui/icons/icon-placeholder";
import { ScrollArea } from "@/components/ui/scroll-area";
import { Input } from "@/components/ui/input";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { Tabs, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { boomflowApi } from "@/features/boomflow/api/boomflow-api";
import {
  MultiKeywordFilterChips,
  MultiKeywordSearchInput
} from "@/features/boomflow/components/multi-keyword-search-bar";
import { SHADCN_PANEL_RADIUS } from "@/features/boomflow/constants";
import {
  adaptBomTemplateAsset,
  usePluginSlotAssets,
  type PluginBomTemplateModel
} from "@/features/boomflow/hooks/use-plugin-slot-assets";
import {
  buildBomPreviewRows,
  buildBomTableMatrix,
  buildCsvContent,
  buildJlcpcbPresetConfig,
  buildTsvContent,
  buildXlsxBytes,
  type BomExportFormat,
  type BomExportMode,
  type BomFormatPreset,
  type BomMatrixColumn,
  type BomNcMode
} from "@/features/boomflow/lib/bom-export";
import {
  matchesMultiKeywordQuery,
  parseMultiKeywordQuery,
  type SearchableRecord
} from "@/features/boomflow/lib/multi-keyword-filter";
import { useAppStore } from "@/features/boomflow/store";
import type { CapturePropertyManagerItem } from "@/features/boomflow/types";
import { cn } from "@/lib/utils";

const BOM_PREFS_STORAGE_KEY = "boomflow.captureBomExportPrefs.v1";
const REFDES_COLLAPSE_LIMIT = 10;
const BOM_FIXED_COL_INDEX = "__index__";
const BOM_FIXED_COL_QTY = "__qty__";
const BOM_FIXED_COL_REFDES = "__refdes__";

interface BomDefaultSnapshot {
  mode: BomExportMode;
  ncMode: BomNcMode;
  separator: string;
  includeIndex: boolean;
  includeQty: boolean;
  headerAliases: Record<string, string>;
  customColumns: string[] | null;
}

interface StoredBomPrefs {
  preset?: BomFormatPreset;
  mode: BomExportMode;
  ncMode: BomNcMode;
  format: BomExportFormat;
  separator: string;
  includeIndex: boolean;
  includeQty: boolean;
  outputDir: string;
  headerAliases?: Record<string, string>;
  customColumns?: string[] | null;
  defaultSnapshot?: BomDefaultSnapshot;
}

function sanitizeHeaderAliases(raw: unknown): Record<string, string> {
  if (!raw || typeof raw !== "object") return {};
  const result: Record<string, string> = {};
  for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
    if (typeof v === "string") {
      const trimmed = v.trim();
      if (trimmed) result[k] = trimmed;
    }
  }
  return result;
}

function loadBomPrefs(): Partial<StoredBomPrefs> {
  try {
    const raw = window.localStorage.getItem(BOM_PREFS_STORAGE_KEY);
    if (!raw) return {};
    const parsed = JSON.parse(raw) as Partial<StoredBomPrefs>;
    return parsed && typeof parsed === "object" ? parsed : {};
  } catch {
    return {};
  }
}

function saveBomPrefs(prefs: StoredBomPrefs) {
  try {
    window.localStorage.setItem(BOM_PREFS_STORAGE_KEY, JSON.stringify(prefs));
  } catch {
    // Ignore storage quota errors
  }
}

function getParentDir(filePath: string): string {
  const normalized = filePath.replace(/\\/g, "/");
  const lastSlash = normalized.lastIndexOf("/");
  return lastSlash > 0 ? normalized.slice(0, lastSlash) : "";
}

function getErrorMessage(error: unknown): string {
  if (error instanceof Error && error.message) return error.message;
  if (typeof error === "string" && error) return error;
  return "Unknown error";
}

function triggerBrowserDownload(filename: string, content: Uint8Array | string, mimeType: string) {
  const blobPart: BlobPart =
    typeof content === "string" ? content : new Uint8Array(content);
  const blob = new Blob([blobPart], { type: mimeType });
  const url = URL.createObjectURL(blob);
  const anchor = document.createElement("a");
  anchor.href = url;
  anchor.download = filename;
  document.body.appendChild(anchor);
  anchor.click();
  document.body.removeChild(anchor);
  URL.revokeObjectURL(url);
}

export interface CaptureBomExportDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  allItems: CapturePropertyManagerItem[];
  filteredItems: CapturePropertyManagerItem[];
  designName: string;
  designPath: string;
  rootSchematicName: string;
  availableColumns: string[];
  defaultVisibleColumns: string[];
  getCellDisplayValue: (item: CapturePropertyManagerItem, propName: string) => string;
  dirtyCount: number;
  onLocatePart: (item: CapturePropertyManagerItem) => void;
}

export function CaptureBomExportDialog({
  open,
  onOpenChange,
  allItems,
  filteredItems,
  designName,
  designPath,
  rootSchematicName,
  availableColumns,
  defaultVisibleColumns,
  getCellDisplayValue,
  dirtyCount,
  onLocatePart
}: CaptureBomExportDialogProps) {
  const { t } = useTranslation("capture-property-manager");
  const pickDirectory = useAppStore((s) => s.pickDirectory);

  const initialPrefs = useMemo(() => loadBomPrefs(), []);

  const [preset, setPreset] = useState<BomFormatPreset>(
    initialPrefs.preset === "jlcpcb" ? "jlcpcb" : "default"
  );
  const [defaultSnapshot, setDefaultSnapshot] = useState<BomDefaultSnapshot | undefined>(
    initialPrefs.defaultSnapshot
  );
  const [mode, setMode] = useState<BomExportMode>(
    initialPrefs.mode === "flat" ? "flat" : "grouped"
  );
  const [sourceScope, setSourceScope] = useState<"all" | "filtered">("all");
  const [ncMode, setNcMode] = useState<BomNcMode>(
    initialPrefs.ncMode === "exclude" || initialPrefs.ncMode === "bottom"
      ? initialPrefs.ncMode
      : "keep"
  );
  const [format, setFormat] = useState<BomExportFormat>(
    initialPrefs.format === "csv" || initialPrefs.format === "tsv"
      ? initialPrefs.format
      : "xlsx"
  );
  const [separator, setSeparator] = useState<string>(
    typeof initialPrefs.separator === "string" ? initialPrefs.separator : ", "
  );
  const [includeIndex, setIncludeIndex] = useState<boolean>(
    initialPrefs.includeIndex !== false
  );
  const [includeQty, setIncludeQty] = useState<boolean>(
    initialPrefs.includeQty !== false
  );
  const [outputDir, setOutputDir] = useState<string>(
    typeof initialPrefs.outputDir === "string" ? initialPrefs.outputDir : ""
  );
  const [headerAliases, setHeaderAliases] = useState<Record<string, string>>(() =>
    sanitizeHeaderAliases(initialPrefs.headerAliases)
  );
  const [editingHeaderKey, setEditingHeaderKey] = useState<string | null>(null);
  const [editingHeaderValue, setEditingHeaderValue] = useState("");
  const [popoverEditingKey, setPopoverEditingKey] = useState<string | null>(null);
  const [popoverEditingValue, setPopoverEditingValue] = useState("");
  // null means live-synced with Property Manager's current visible columns
  const [customColumns, setCustomColumns] = useState<string[] | null>(
    Array.isArray(initialPrefs.customColumns) ? initialPrefs.customColumns : null
  );
  const [bomSearch, setBomSearch] = useState("");
  const [expandedRowKeys, setExpandedRowKeys] = useState<Record<string, boolean>>({});
  const [lastLocatedRef, setLastLocatedRef] = useState<string>("");
  const [exporting, setExporting] = useState(false);
  const [activePluginBomKey, setActivePluginBomKey] = useState<string | null>(null);

  const { assets: rawBomTemplateAssets } = usePluginSlotAssets("bomTemplate");
  const pluginBomTemplates = useMemo(
    () =>
      rawBomTemplateAssets
        .map(adaptBomTemplateAsset)
        .filter((item): item is PluginBomTemplateModel => item !== null),
    [rawBomTemplateAssets]
  );

  // Stop native wheel/touchmove propagation before document so Radix Dialog's
  // react-remove-scroll does not block scrolling inside portaled Popovers.
  const scrollablePopoverListRef = useCallback((el: HTMLDivElement | null) => {
    if (!el) return;
    const stopPropagation = (event: Event) => {
      event.stopPropagation();
    };
    el.addEventListener("wheel", stopPropagation, { passive: true });
    el.addEventListener("touchmove", stopPropagation, { passive: true });
    return () => {
      el.removeEventListener("wheel", stopPropagation);
      el.removeEventListener("touchmove", stopPropagation);
    };
  }, []);

  const persistPrefs = useCallback(
    (patch: Partial<StoredBomPrefs>) => {
      saveBomPrefs({
        preset: patch.preset ?? preset,
        mode: patch.mode ?? mode,
        ncMode: patch.ncMode ?? ncMode,
        format: patch.format ?? format,
        separator: patch.separator ?? separator,
        includeIndex: patch.includeIndex ?? includeIndex,
        includeQty: patch.includeQty ?? includeQty,
        outputDir: patch.outputDir ?? outputDir,
        headerAliases: patch.headerAliases ?? headerAliases,
        customColumns: patch.customColumns !== undefined ? patch.customColumns : customColumns,
        defaultSnapshot: patch.defaultSnapshot !== undefined ? patch.defaultSnapshot : defaultSnapshot
      });
    },
    [
      customColumns,
      defaultSnapshot,
      format,
      headerAliases,
      includeIndex,
      includeQty,
      mode,
      ncMode,
      outputDir,
      preset,
      separator
    ]
  );

  const getDefaultHeaderLabel = useCallback((key: string): string => {
    if (key === BOM_FIXED_COL_INDEX) return "Item";
    if (key === BOM_FIXED_COL_QTY) return "Quantity";
    if (key === BOM_FIXED_COL_REFDES) return "Reference";
    return key;
  }, []);

  const getHeaderLabel = useCallback(
    (key: string): string => {
      const custom = headerAliases[key]?.trim();
      return custom || getDefaultHeaderLabel(key);
    },
    [getDefaultHeaderLabel, headerAliases]
  );

  const setHeaderAlias = useCallback(
    (key: string, nextRaw: string) => {
      const trimmed = nextRaw.trim();
      const defaultLabel = getDefaultHeaderLabel(key);
      setHeaderAliases((prev) => {
        const next = { ...prev };
        if (!trimmed || trimmed === defaultLabel) {
          delete next[key];
        } else {
          next[key] = trimmed;
        }
        persistPrefs({ headerAliases: next });
        return next;
      });
    },
    [getDefaultHeaderLabel, persistPrefs]
  );

  const handleResetHeaderAliases = useCallback(() => {
    setHeaderAliases({});
    setEditingHeaderKey(null);
    setPopoverEditingKey(null);
    persistPrefs({ headerAliases: {} });
  }, [persistPrefs]);

  const startTableHeaderEdit = useCallback(
    (key: string) => {
      setEditingHeaderKey(key);
      setEditingHeaderValue(getHeaderLabel(key));
    },
    [getHeaderLabel]
  );

  const commitTableHeaderEdit = useCallback(() => {
    if (!editingHeaderKey) return;
    setHeaderAlias(editingHeaderKey, editingHeaderValue);
    setEditingHeaderKey(null);
  }, [editingHeaderKey, editingHeaderValue, setHeaderAlias]);

  const startPopoverHeaderEdit = useCallback(
    (key: string) => {
      setPopoverEditingKey(key);
      setPopoverEditingValue(getHeaderLabel(key));
    },
    [getHeaderLabel]
  );

  const commitPopoverHeaderEdit = useCallback(() => {
    if (!popoverEditingKey) return;
    setHeaderAlias(popoverEditingKey, popoverEditingValue);
    setPopoverEditingKey(null);
  }, [popoverEditingKey, popoverEditingValue, setHeaderAlias]);

  const hasCustomHeaders = Object.keys(headerAliases).length > 0;

  const defaultOutputDir = useMemo(() => {
    return designPath ? getParentDir(designPath) : "";
  }, [designPath]);

  const effectiveColumns = useMemo(() => {
    const availableSet = new Set(availableColumns);
    const base = customColumns ?? defaultVisibleColumns;
    const valid = base.filter((c) => availableSet.has(c));
    if (valid.length > 0) return valid;
    if (defaultVisibleColumns.length > 0) return defaultVisibleColumns;
    return availableColumns.slice(0, 3);
  }, [availableColumns, customColumns, defaultVisibleColumns]);

  const orderedColumns = useMemo<BomMatrixColumn[]>(() => {
    const prefix: BomMatrixColumn[] = [];
    if (includeIndex) {
      prefix.push({
        kind: "index",
        key: BOM_FIXED_COL_INDEX,
        header: getHeaderLabel(BOM_FIXED_COL_INDEX)
      });
    }
    if (includeQty) {
      prefix.push({
        kind: "qty",
        key: BOM_FIXED_COL_QTY,
        header: getHeaderLabel(BOM_FIXED_COL_QTY)
      });
    }

    const refCol: BomMatrixColumn = {
      kind: "refdes",
      key: BOM_FIXED_COL_REFDES,
      header: getHeaderLabel(BOM_FIXED_COL_REFDES)
    };
    const propCols: BomMatrixColumn[] = effectiveColumns.map((col) => ({
      kind: "prop",
      key: col,
      propName: col,
      header: getHeaderLabel(col)
    }));

    // JLCPCB official SMT order: Comment | Designator | Footprint | LCSC Part # ...
    if (preset === "jlcpcb" && propCols.length > 0) {
      return [...prefix, propCols[0], refCol, ...propCols.slice(1)];
    }
    return [...prefix, refCol, ...propCols];
  }, [effectiveColumns, getHeaderLabel, includeIndex, includeQty, preset]);

  const handleSwitchPreset = useCallback(
    (nextPreset: BomFormatPreset) => {
      if (nextPreset === preset && !activePluginBomKey) return;
      setActivePluginBomKey(null);
      setEditingHeaderKey(null);
      setPopoverEditingKey(null);

      if (nextPreset === "jlcpcb") {
        const snapshot: BomDefaultSnapshot = {
          mode,
          ncMode,
          separator,
          includeIndex,
          includeQty,
          headerAliases,
          customColumns
        };
        const jlc = buildJlcpcbPresetConfig(availableColumns);
        setDefaultSnapshot(snapshot);
        setPreset("jlcpcb");
        setMode(jlc.mode);
        setNcMode(jlc.ncMode);
        setSeparator(jlc.separator);
        setIncludeIndex(jlc.includeIndex);
        setIncludeQty(jlc.includeQty);
        setHeaderAliases(jlc.headerAliases);
        setCustomColumns(jlc.columns);
        persistPrefs({
          preset: "jlcpcb",
          mode: jlc.mode,
          ncMode: jlc.ncMode,
          separator: jlc.separator,
          includeIndex: jlc.includeIndex,
          includeQty: jlc.includeQty,
          headerAliases: jlc.headerAliases,
          customColumns: jlc.columns,
          defaultSnapshot: snapshot
        });
      } else {
        const restored: BomDefaultSnapshot = defaultSnapshot ?? {
          mode: "grouped",
          ncMode: "keep",
          separator: ", ",
          includeIndex: true,
          includeQty: true,
          headerAliases: {},
          customColumns: null
        };
        setPreset("default");
        setMode(restored.mode);
        setNcMode(restored.ncMode);
        setSeparator(restored.separator);
        setIncludeIndex(restored.includeIndex);
        setIncludeQty(restored.includeQty);
        setHeaderAliases(restored.headerAliases);
        setCustomColumns(restored.customColumns);
        persistPrefs({
          preset: "default",
          mode: restored.mode,
          ncMode: restored.ncMode,
          separator: restored.separator,
          includeIndex: restored.includeIndex,
          includeQty: restored.includeQty,
          headerAliases: restored.headerAliases,
          customColumns: restored.customColumns,
          defaultSnapshot: restored
        });
      }
    },
    [
      availableColumns,
      customColumns,
      defaultSnapshot,
      headerAliases,
      includeIndex,
      includeQty,
      mode,
      ncMode,
      persistPrefs,
      preset,
      separator,
      activePluginBomKey
    ]
  );

  const handleApplyPluginBomTemplate = useCallback(
    (tpl: PluginBomTemplateModel) => {
      const patch = tpl.buildApplyPatch(availableColumns);
      setEditingHeaderKey(null);
      setPopoverEditingKey(null);
      setActivePluginBomKey(tpl.assetKey);
      setPreset("default");
      setMode(patch.mode);
      setNcMode(patch.ncMode);
      setFormat(patch.format);
      setSeparator(patch.separator);
      setIncludeIndex(patch.includeIndex);
      setIncludeQty(patch.includeQty);
      setHeaderAliases(patch.headerAliases);
      setCustomColumns(patch.columns);
      persistPrefs({
        preset: "default",
        mode: patch.mode,
        ncMode: patch.ncMode,
        format: patch.format,
        separator: patch.separator,
        includeIndex: patch.includeIndex,
        includeQty: patch.includeQty,
        headerAliases: patch.headerAliases,
        customColumns: patch.columns
      });
      toast.success(`已应用插件 BOM 模板：${tpl.name}`, {
        description: `${tpl.vendor} · ${patch.columns.length} 列 · ${patch.format.toUpperCase()}`
      });
    },
    [availableColumns, persistPrefs]
  );

  const isFilteredSubset = filteredItems.length > 0 && filteredItems.length < allItems.length;
  const activeSourceItems = useMemo(() => {
    if (isFilteredSubset && sourceScope === "filtered") {
      return filteredItems;
    }
    return allItems;
  }, [allItems, filteredItems, isFilteredSubset, sourceScope]);

  const bomResult = useMemo(() => {
    return buildBomPreviewRows({
      items: activeSourceItems,
      getDisplayValue: getCellDisplayValue,
      columns: effectiveColumns,
      mode,
      ncMode,
      separator
    });
  }, [activeSourceItems, effectiveColumns, getCellDisplayValue, mode, ncMode, separator]);

  const knownBomSearchFields = useMemo(() => {
    const names = new Set<string>([
      ...effectiveColumns,
      getHeaderLabel(BOM_FIXED_COL_REFDES),
      getHeaderLabel(BOM_FIXED_COL_QTY)
    ]);
    for (const col of effectiveColumns) {
      names.add(getHeaderLabel(col));
    }
    return Array.from(names);
  }, [effectiveColumns, getHeaderLabel]);

  const parsedBomSearch = useMemo(
    () => parseMultiKeywordQuery(bomSearch, knownBomSearchFields),
    [bomSearch, knownBomSearchFields]
  );

  const displayRows = useMemo(() => {
    if (parsedBomSearch.branches.length === 0) return bomResult.rows;
    const refHeaderLow = getHeaderLabel(BOM_FIXED_COL_REFDES).toLowerCase();
    const qtyHeaderLow = getHeaderLabel(BOM_FIXED_COL_QTY).toLowerCase();

    return bomResult.rows.filter((row) => {
      const individualRefs = row.refdesEntries.map((entry) => entry.refdes);
      const refCandidates = [...individualRefs, row.refdesText];
      const values: string[] = [...individualRefs, row.refdesText];
      const fields: Record<string, string[]> = {
        "part reference": refCandidates,
        [refHeaderLow]: refCandidates,
        quantity: [String(row.quantity)],
        [qtyHeaderLow]: [String(row.quantity)]
      };
      for (const col of effectiveColumns) {
        const val = row.values[col] ?? "";
        if (val) values.push(val);
        const colLow = col.toLowerCase();
        fields[colLow] = [val];
        const aliasLow = getHeaderLabel(col).toLowerCase();
        if (!(aliasLow in fields)) {
          fields[aliasLow] = [val];
        }
      }
      const record: SearchableRecord = { values, fields };
      return matchesMultiKeywordQuery(record, parsedBomSearch);
    });
  }, [bomResult.rows, effectiveColumns, getHeaderLabel, parsedBomSearch]);

  const handleToggleColumn = useCallback(
    (colName: string) => {
      setCustomColumns((prev) => {
        const current = prev ?? effectiveColumns;
        const next = current.includes(colName)
          ? current.length > 1
            ? current.filter((c) => c !== colName)
            : current
          : [...current, colName];
        persistPrefs({ customColumns: next });
        return next;
      });
    },
    [effectiveColumns, persistPrefs]
  );

  const handleMoveColumnStep = useCallback(
    (colName: string, delta: -1 | 1) => {
      setCustomColumns((prev) => {
        const current = [...(prev ?? effectiveColumns)];
        const idx = current.indexOf(colName);
        if (idx < 0) return current;
        const nextIdx = idx + delta;
        if (nextIdx < 0 || nextIdx >= current.length) return current;
        const [moved] = current.splice(idx, 1);
        current.splice(nextIdx, 0, moved);
        persistPrefs({ customColumns: current });
        return current;
      });
    },
    [effectiveColumns, persistPrefs]
  );

  const handlePickDirectory = useCallback(async () => {
    const selected = await pickDirectory();
    if (selected) {
      setOutputDir(selected);
      persistPrefs({ outputDir: selected });
    }
  }, [persistPrefs, pickDirectory]);

  const buildCurrentMatrix = useCallback(() => {
    return buildBomTableMatrix({
      rows: displayRows,
      columns: effectiveColumns,
      orderedColumns,
      includeIndex,
      includeQty,
      labels: {
        index: getHeaderLabel(BOM_FIXED_COL_INDEX),
        qty: getHeaderLabel(BOM_FIXED_COL_QTY),
        refdes: getHeaderLabel(BOM_FIXED_COL_REFDES)
      }
    });
  }, [displayRows, effectiveColumns, getHeaderLabel, includeIndex, includeQty, orderedColumns]);

  const handleCopyBomTsv = useCallback(async () => {
    if (displayRows.length === 0) return;
    const { headers, dataRows } = buildCurrentMatrix();
    const tsv = buildTsvContent(headers, dataRows);
    try {
      await navigator.clipboard.writeText(tsv);
      toast.success(t("bomCopiedToast", { rows: displayRows.length }));
    } catch (error) {
      toast.error(t("bomExportFailed", { message: getErrorMessage(error) }));
    }
  }, [buildCurrentMatrix, displayRows.length, t]);

  const handleExportBom = useCallback(async () => {
    if (displayRows.length === 0) {
      toast.warning(t("bomEmptyPreview"));
      return;
    }

    const { headers, dataRows } = buildCurrentMatrix();
    const rawName = (designName || rootSchematicName || "BOM").trim();
    const baseName = rawName.split(/[/\\]/).pop() || "BOM";
    const cleanDesignName = baseName.replace(/\.[^.]+$/, "").replace(/[/\\:*?"<>|]/g, "_") || "BOM";
    const dateStamp = new Date().toISOString().slice(0, 10).replace(/-/g, "");
    const suffix = preset === "jlcpcb" ? "JLCPCB_BOM" : mode === "flat" ? "Parts" : "BOM";
    const fileName = `${cleanDesignName}_${suffix}_${dateStamp}.${format}`;

    const isTauriEnv =
      typeof window !== "undefined" &&
      Boolean((window as unknown as Record<string, unknown>).__TAURI_INTERNALS__);

    if (!isTauriEnv) {
      if (format === "xlsx") {
        const bytes = buildXlsxBytes(rootSchematicName || "BOM", headers, dataRows);
        triggerBrowserDownload(
          fileName,
          bytes,
          "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"
        );
      } else if (format === "tsv") {
        triggerBrowserDownload(
          fileName,
          buildTsvContent(headers, dataRows),
          "text/tab-separated-values;charset=utf-8"
        );
      } else {
        triggerBrowserDownload(
          fileName,
          buildCsvContent(headers, dataRows),
          "text/csv;charset=utf-8"
        );
      }
      toast.success(t("bomExportSuccess", { rows: displayRows.length }), {
        description: fileName
      });
      return;
    }

    let targetDir = outputDir.trim() || defaultOutputDir;
    if (!targetDir) {
      const selected = await pickDirectory();
      if (!selected) return;
      targetDir = selected;
      setOutputDir(selected);
      persistPrefs({ outputDir: selected });
    }

    const cleanDir = targetDir.replace(/[\\/]+$/, "");
    const openDir = (/^[A-Za-z]:$/.test(cleanDir) ? `${cleanDir}\\` : cleanDir).replace(
      /\//g,
      "\\"
    );
    const filePath = `${cleanDir}/${fileName}`.replace(/\\/g, "/");

    setExporting(true);
    try {
      // Run managed plugin `before:bom.export` hooks (non-blocking if none registered).
      try {
        const hookReport = await boomflowApi.pluginTriggerHooks({
          event: "before:bom.export",
          payload: {
            designName: cleanDesignName,
            designPath,
            rootSchematicName,
            format,
            mode,
            preset,
            rowCount: displayRows.length,
            fileName
          }
        });
        if (hookReport?.blocked) {
          toast.error(
            hookReport.blockReason ||
              t("bomExportFailed", { message: "Blocked by plugin hook (before:bom.export)" })
          );
          return;
        }
      } catch {
        // Ignore hook check error when extension runtime is disabled or unavailable
      }

      if (format === "xlsx") {
        const bytes = buildXlsxBytes(rootSchematicName || "BOM", headers, dataRows);
        await invoke("write_binary_file", {
          path: filePath,
          bytes: Array.from(bytes)
        });
      } else if (format === "tsv") {
        await invoke("write_text_file", {
          path: filePath,
          content: buildTsvContent(headers, dataRows)
        });
      } else {
        await invoke("write_text_file", {
          path: filePath,
          content: buildCsvContent(headers, dataRows)
        });
      }

      toast.success(t("bomExportSuccess", { rows: displayRows.length }), {
        description: filePath,
        action: {
          label: t("bomOpenFolder"),
          onClick: () => {
            void boomflowApi.openLocalPath({ path: openDir }).catch((error) => {
              toast.error(getErrorMessage(error));
            });
          }
        }
      });
    } catch (error) {
      toast.error(t("bomExportFailed", { message: getErrorMessage(error) }));
    } finally {
      setExporting(false);
    }
  }, [
    buildCurrentMatrix,
    defaultOutputDir,
    designName,
    displayRows.length,
    format,
    mode,
    outputDir,
    persistPrefs,
    pickDirectory,
    preset,
    rootSchematicName,
    t
  ]);

  const handleClickRefDes = useCallback(
    (refdes: string, item: CapturePropertyManagerItem) => {
      setLastLocatedRef(`${item.occId ? `occ:${item.occId}` : item.objectId || item.objectKey || refdes}::${refdes}`);
      onLocatePart(item);
    },
    [onLocatePart]
  );

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent
        style={{
          width: "min(94vw, 920px)",
          maxWidth: "min(94vw, 920px)",
          height: "min(86vh, 660px)",
          display: "flex",
          flexDirection: "column",
          padding: 16,
          gap: 10
        }}
        className="min-w-0"
      >
        <DialogHeader className="shrink-0 space-y-1 pr-8">
          <DialogTitle className="flex flex-wrap items-center gap-1.5 text-sm font-semibold">
            <span>{t("bomDialogTitle")}</span>
            {rootSchematicName ? (
              <Badge variant="secondary" className="font-mono text-[10px] font-normal">
                {t("rootBadge", { name: rootSchematicName })}
              </Badge>
            ) : null}
          </DialogTitle>
          <DialogDescription className="text-xs">
            {t("bomDialogDesc")}
          </DialogDescription>
        </DialogHeader>

        {dirtyCount > 0 ? (
          <div
            className={cn(
              "flex shrink-0 items-center gap-1.5 border border-amber-500/35 bg-amber-500/10 px-2.5 py-1 text-[11px] text-amber-700 dark:text-amber-300",
              SHADCN_PANEL_RADIUS
            )}
          >
            <IconPlaceholder
              lucide="AlertCircle"
              hugeicons="AlertCircleIcon"
              remixicon="RiErrorWarningLine"
              className="size-3.5 shrink-0"
            />
            <span className="min-w-0 truncate">{t("bomDirtyHint", { count: dirtyCount })}</span>
          </div>
        ) : null}

        {/* Controls Bar — unified native shadcn Tabs, Button(outline), Popover, Input */}
        <div className="flex min-w-0 shrink-0 flex-wrap items-center gap-1.5">
          {/* Quick Format Preset: Default vs JLCPCB */}
          <Tabs
            value={preset}
            onValueChange={(v) => handleSwitchPreset(v as BomFormatPreset)}
            className="shrink-0"
          >
            <TabsList>
              <TabsTrigger value="default" className="px-2.5 text-xs">
                {t("bomPresetDefault")}
              </TabsTrigger>
              <TabsTrigger value="jlcpcb" className="px-2.5 text-xs">
                {t("bomPresetJlcpcb")}
              </TabsTrigger>
            </TabsList>
          </Tabs>

          {pluginBomTemplates.length > 0 ? (
            <DropdownMenu>
              <DropdownMenuTrigger asChild>
                <Button
                  type="button"
                  variant={activePluginBomKey ? "secondary" : "outline"}
                  className="gap-1 px-2.5 text-xs"
                >
                  <IconPlaceholder
                    lucide="Package"
                    hugeicons="PackageIcon"
                    remixicon="RiArchiveLine"
                    className="size-3.5"
                  />
                  <span>
                    {activePluginBomKey
                      ? pluginBomTemplates.find((p) => p.assetKey === activePluginBomKey)
                          ?.name ?? "插件模板"
                      : `插件模板 (${pluginBomTemplates.length})`}
                  </span>
                </Button>
              </DropdownMenuTrigger>
              <DropdownMenuContent align="start">
                <DropdownMenuLabel>已安装 BOM 模板插件</DropdownMenuLabel>
                <DropdownMenuSeparator />
                {pluginBomTemplates.map((tpl) => (
                  <DropdownMenuItem
                    key={tpl.assetKey}
                    onClick={() => handleApplyPluginBomTemplate(tpl)}
                  >
                    <div className="flex min-w-0 flex-col">
                      <span className="truncate font-medium">{tpl.name}</span>
                      <span className="truncate text-xs text-muted-foreground">
                        {tpl.vendor} · {tpl.columnCount} 列
                      </span>
                    </div>
                  </DropdownMenuItem>
                ))}
              </DropdownMenuContent>
            </DropdownMenu>
          ) : null}

          {/* Grouped vs Flat Mode */}
          <Tabs
            value={mode}
            onValueChange={(v) => {
              const next = v as BomExportMode;
              setMode(next);
              persistPrefs({ mode: next });
            }}
            className="shrink-0"
          >
            <TabsList>
              <TabsTrigger value="grouped" className="px-2.5 text-xs">
                {t("bomModeGrouped")}
              </TabsTrigger>
              <TabsTrigger value="flat" className="px-2.5 text-xs">
                {t("bomModeFlat")}
              </TabsTrigger>
            </TabsList>
          </Tabs>

          {/* All vs Filtered scope (shown only when search/page filter is active) */}
          {isFilteredSubset ? (
            <Tabs
              value={sourceScope}
              onValueChange={(v) => setSourceScope(v as "all" | "filtered")}
              className="shrink-0"
            >
              <TabsList>
                <TabsTrigger value="all" className="px-2 text-xs">
                  {t("bomScopeAll", { count: allItems.length })}
                </TabsTrigger>
                <TabsTrigger value="filtered" className="px-2 text-xs">
                  {t("bomScopeFiltered", { count: filteredItems.length })}
                </TabsTrigger>
              </TabsList>
            </Tabs>
          ) : null}

          {/* Export / Grouping Columns Popover */}
          <Popover modal={false}>
            <PopoverTrigger asChild>
              <Button type="button" variant="outline" className="gap-1 px-2.5 text-xs">
                <IconPlaceholder
                  lucide="Columns3"
                  hugeicons="ColumnInsertIcon"
                  remixicon="RiLayoutColumnLine"
                  className="size-3.5"
                />
                <span>{t("bomColumnsBtn", { count: effectiveColumns.length })}</span>
              </Button>
            </PopoverTrigger>
            <PopoverContent align="start" className="w-72 p-3">
              <div className="mb-2 flex items-center justify-between gap-2">
                <span className="text-xs font-medium">{t("bomColumnsTitle")}</span>
                <div className="flex items-center gap-1">
                  {hasCustomHeaders ? (
                    <Button
                      type="button"
                      variant="ghost"
                      size="xs"
                      className="px-1.5 text-[11px] text-muted-foreground"
                      onClick={handleResetHeaderAliases}
                    >
                      {t("bomResetHeaders")}
                    </Button>
                  ) : null}
                  <Button
                    type="button"
                    variant="ghost"
                    size="xs"
                    className="px-1.5 text-[11px]"
                    onClick={() => {
                      setCustomColumns(null);
                      persistPrefs({ customColumns: null });
                    }}
                  >
                    {t("bomSyncTableCols")}
                  </Button>
                </div>
              </div>
              <ScrollArea
                viewportRef={scrollablePopoverListRef}
                viewportStyle={{ maxHeight: 280 }}
                viewportClassName="overscroll-contain [&>div]:!block"
              >
                <div className="space-y-0.5 pr-2">
                {[
                  {
                    key: BOM_FIXED_COL_INDEX,
                    checked: includeIndex,
                    locked: false,
                    onToggle: () => {
                      const next = !includeIndex;
                      setIncludeIndex(next);
                      persistPrefs({ includeIndex: next });
                    }
                  },
                  {
                    key: BOM_FIXED_COL_QTY,
                    checked: includeQty,
                    locked: false,
                    onToggle: () => {
                      const next = !includeQty;
                      setIncludeQty(next);
                      persistPrefs({ includeQty: next });
                    }
                  },
                  {
                    key: BOM_FIXED_COL_REFDES,
                    checked: true,
                    locked: true,
                    onToggle: () => {}
                  }
                ].map((fixed) => {
                  const defaultLabel = getDefaultHeaderLabel(fixed.key);
                  const displayLabel = getHeaderLabel(fixed.key);
                  const isRenamed = displayLabel !== defaultLabel;
                  const isEditingThis = popoverEditingKey === fixed.key;

                  return (
                    <div
                      key={fixed.key}
                      className="group/row flex min-h-7 items-center gap-2 px-1.5 py-0.5 text-xs text-foreground hover:bg-muted"
                    >
                      <Checkbox
                        checked={fixed.checked}
                        disabled={fixed.locked}
                        onCheckedChange={fixed.onToggle}
                      />
                      {isEditingThis ? (
                        <Input
                          autoFocus
                          value={popoverEditingValue}
                          placeholder={defaultLabel}
                          onFocus={(e) => e.currentTarget.select()}
                          onChange={(e) => setPopoverEditingValue(e.target.value)}
                          onBlur={commitPopoverHeaderEdit}
                          onKeyDown={(e) => {
                            if (e.key === "Enter") {
                              e.preventDefault();
                              commitPopoverHeaderEdit();
                            } else if (e.key === "Escape") {
                              e.preventDefault();
                              setPopoverEditingKey(null);
                            }
                          }}
                          className="min-w-0 flex-1 px-1.5 text-xs"
                        />
                      ) : (
                        <>
                          <div className="flex min-w-0 flex-1 items-center gap-1">
                            <span className="truncate font-medium">{displayLabel}</span>
                            {isRenamed ? (
                              <span className="shrink-0 text-[10px] text-muted-foreground">
                                ({defaultLabel})
                              </span>
                            ) : null}
                          </div>
                          <button
                            type="button"
                            title={t("bomRenameHeaderAction")}
                            onClick={() => startPopoverHeaderEdit(fixed.key)}
                            className="inline-flex size-5 shrink-0 items-center justify-center text-muted-foreground opacity-60 transition-opacity hover:bg-accent hover:text-foreground group-hover/row:opacity-100"
                          >
                            <IconPlaceholder
                              lucide="Pencil"
                              hugeicons="Edit02Icon"
                              remixicon="RiEditLine"
                              className="size-3"
                            />
                          </button>
                        </>
                      )}
                    </div>
                  );
                })}
                <div className="my-1 border-t" />
                {effectiveColumns.map((col, idx) => {
                  const displayLabel = getHeaderLabel(col);
                  const isRenamed = displayLabel !== col;
                  const isEditingThis = popoverEditingKey === col;

                  return (
                    <div
                      key={col}
                      className="group/row flex min-h-7 items-center gap-2 px-1.5 py-0.5 text-xs text-foreground hover:bg-muted"
                    >
                      <Checkbox checked={true} onCheckedChange={() => handleToggleColumn(col)} />
                      {isEditingThis ? (
                        <Input
                          autoFocus
                          value={popoverEditingValue}
                          placeholder={col}
                          onFocus={(e) => e.currentTarget.select()}
                          onChange={(e) => setPopoverEditingValue(e.target.value)}
                          onBlur={commitPopoverHeaderEdit}
                          onKeyDown={(e) => {
                            if (e.key === "Enter") {
                              e.preventDefault();
                              commitPopoverHeaderEdit();
                            } else if (e.key === "Escape") {
                              e.preventDefault();
                              setPopoverEditingKey(null);
                            }
                          }}
                          className="min-w-0 flex-1 px-1.5 text-xs"
                        />
                      ) : (
                        <>
                          <div className="flex min-w-0 flex-1 items-center gap-1">
                            <span className="truncate">{displayLabel}</span>
                            {isRenamed ? (
                              <span className="shrink-0 text-[10px] text-muted-foreground">
                                ({col})
                              </span>
                            ) : null}
                          </div>
                          <button
                            type="button"
                            title={t("bomRenameHeaderAction")}
                            onClick={() => startPopoverHeaderEdit(col)}
                            className="inline-flex size-5 shrink-0 items-center justify-center text-muted-foreground opacity-60 transition-opacity hover:bg-accent hover:text-foreground group-hover/row:opacity-100"
                          >
                            <IconPlaceholder
                              lucide="Pencil"
                              hugeicons="Edit02Icon"
                              remixicon="RiEditLine"
                              className="size-3"
                            />
                          </button>
                          <div className="flex shrink-0 items-center">
                            <button
                              type="button"
                              disabled={idx === 0}
                              onClick={() => handleMoveColumnStep(col, -1)}
                              className="inline-flex size-5 items-center justify-center text-muted-foreground hover:bg-accent hover:text-foreground disabled:opacity-30"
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
                              disabled={idx === effectiveColumns.length - 1}
                              onClick={() => handleMoveColumnStep(col, 1)}
                              className="inline-flex size-5 items-center justify-center text-muted-foreground hover:bg-accent hover:text-foreground disabled:opacity-30"
                            >
                              <IconPlaceholder
                                lucide="ChevronDown"
                                hugeicons="ArrowDown01Icon"
                                remixicon="RiArrowDownSLine"
                                className="size-3"
                              />
                            </button>
                          </div>
                        </>
                      )}
                    </div>
                  );
                })}
                {availableColumns
                  .filter((col) => !effectiveColumns.includes(col))
                  .map((col) => (
                    <label
                      key={col}
                      className="flex h-7 cursor-pointer items-center gap-2 px-1.5 text-xs text-foreground/85 hover:bg-muted hover:text-foreground"
                    >
                      <Checkbox checked={false} onCheckedChange={() => handleToggleColumn(col)} />
                      <span className="min-w-0 flex-1 truncate">{getHeaderLabel(col)}</span>
                    </label>
                  ))}
                </div>
              </ScrollArea>
            </PopoverContent>
          </Popover>

          {/* Grouping Options Popover (Separator + NC Handling) */}
          <Popover modal={false}>
            <PopoverTrigger asChild>
              <Button type="button" variant="outline" className="gap-1 px-2.5 text-xs">
                <IconPlaceholder
                  lucide="SlidersHorizontal"
                  hugeicons="SlidersHorizontalIcon"
                  remixicon="RiEqualizerLine"
                  className="size-3.5"
                />
                <span>{t("bomOptionsBtn")}</span>
              </Button>
            </PopoverTrigger>
            <PopoverContent align="start" className="w-64 space-y-3 p-3">
              <div className="space-y-1.5">
                <div className="text-xs font-medium">{t("bomSeparatorLabel")}</div>
                <div className="flex items-center gap-1.5">
                  <Input
                    value={separator}
                    onChange={(e) => {
                      setSeparator(e.target.value);
                      persistPrefs({ separator: e.target.value });
                    }}
                    className="flex-1 font-mono text-xs"
                  />
                  {[
                    { label: ",", val: ", " },
                    { label: ";", val: ";" },
                    { label: "␣", val: " " }
                  ].map((preset) => (
                    <Button
                      key={preset.label}
                      type="button"
                      variant={separator === preset.val ? "secondary" : "outline"}
                      className="px-2 font-mono text-[11px]"
                      onClick={() => {
                        setSeparator(preset.val);
                        persistPrefs({ separator: preset.val });
                      }}
                    >
                      {preset.label}
                    </Button>
                  ))}
                </div>
              </div>

              <div className="space-y-1.5 border-t pt-2.5">
                <div className="text-xs font-medium">{t("bomNcHandlingLabel")}</div>
                <Tabs
                  value={ncMode}
                  onValueChange={(v) => {
                    const next = v as BomNcMode;
                    setNcMode(next);
                    persistPrefs({ ncMode: next });
                  }}
                  className="w-full"
                >
                  <TabsList className="grid w-full grid-cols-3">
                    <TabsTrigger value="keep" className="px-1 text-[11px]">
                      {t("bomNcKeep")}
                    </TabsTrigger>
                    <TabsTrigger value="bottom" className="px-1 text-[11px]">
                      {t("bomNcBottom")}
                    </TabsTrigger>
                    <TabsTrigger value="exclude" className="px-1 text-[11px]">
                      {t("bomNcExclude")}
                    </TabsTrigger>
                  </TabsList>
                </Tabs>
              </div>
            </PopoverContent>
          </Popover>

          {/* Search inside BOM preview */}
          <MultiKeywordSearchInput
            value={bomSearch}
            onChange={setBomSearch}
            placeholder={t("bomSearchPlaceholder")}
            minWidth={110}
          />
        </div>

        {/* Active multi-keyword filter chips for BOM preview */}
        <MultiKeywordFilterChips
          parsed={parsedBomSearch}
          onChangeQuery={setBomSearch}
          className="shrink-0"
        />

        {/* Interactive Grouped BOM Preview Table */}
        <div
          className={cn(
            "flex min-h-0 flex-1 flex-col overflow-hidden border",
            SHADCN_PANEL_RADIUS
          )}
        >
          <ScrollArea type="auto" orientation="both" className="min-h-0 flex-1">
            {displayRows.length === 0 ? (
              <div className="flex min-h-40 items-center justify-center p-6 text-xs text-muted-foreground">
                {t("bomEmptyPreview")}
              </div>
            ) : (
              <table className="w-max min-w-full border-collapse text-xs">
                <thead className="sticky top-0 z-10 bg-muted">
                  <tr>
                    {orderedColumns.map((colDef) => {
                      const align: "center" | "left" =
                        colDef.kind === "index" || colDef.kind === "qty" ? "center" : "left";
                      const thClassName =
                        colDef.kind === "index"
                          ? "w-14 border-b border-r px-2 py-1.5 font-medium text-muted-foreground"
                          : colDef.kind === "qty"
                            ? "w-20 border-b border-r px-2 py-1.5 font-medium"
                            : colDef.kind === "refdes"
                              ? "border-b border-r px-2 py-1.5 text-left font-medium"
                              : "whitespace-nowrap border-b border-r px-2 py-1.5 text-left font-medium";
                      const thStyle: React.CSSProperties | undefined =
                        colDef.kind === "refdes" ? { minWidth: 168 } : undefined;
                      const isEditingThis = editingHeaderKey === colDef.key;
                      const label = colDef.header;
                      const defaultLabel = getDefaultHeaderLabel(colDef.key);

                      return (
                        <th
                          key={colDef.key}
                          title={isEditingThis ? undefined : t("bomHeaderEditHint")}
                          onDoubleClick={() => startTableHeaderEdit(colDef.key)}
                          style={thStyle}
                          className={cn("group/th relative select-none", thClassName)}
                        >
                          {isEditingThis ? (
                            <input
                              autoFocus
                              value={editingHeaderValue}
                              placeholder={defaultLabel}
                              onFocus={(e) => e.currentTarget.select()}
                              onChange={(e) => setEditingHeaderValue(e.target.value)}
                              onBlur={commitTableHeaderEdit}
                              onKeyDown={(e) => {
                                if (e.key === "Enter") {
                                  e.preventDefault();
                                  commitTableHeaderEdit();
                                } else if (e.key === "Escape") {
                                  e.preventDefault();
                                  setEditingHeaderKey(null);
                                }
                              }}
                              style={{
                                width: "100%",
                                minWidth: 44,
                                height: 22,
                                padding: "0 4px",
                                fontSize: 12,
                                textAlign: align,
                                background: "var(--background)",
                                color: "var(--foreground)",
                                outline: "1px solid var(--primary)"
                              }}
                            />
                          ) : (
                            <div
                              className={cn(
                                "flex items-center gap-1",
                                align === "center" ? "justify-center" : "pr-4"
                              )}
                            >
                              <span className="truncate">{label}</span>
                              <button
                                type="button"
                                title={t("bomRenameHeaderAction")}
                                onClick={(e) => {
                                  e.stopPropagation();
                                  startTableHeaderEdit(colDef.key);
                                }}
                                style={
                                  align === "center"
                                    ? { position: "absolute", right: 2, top: "50%", transform: "translateY(-50%)" }
                                    : { position: "absolute", right: 4, top: "50%", transform: "translateY(-50%)" }
                                }
                                className="inline-flex size-4 items-center justify-center text-muted-foreground opacity-0 transition-opacity hover:text-foreground group-hover/th:opacity-100"
                              >
                                <IconPlaceholder
                                  lucide="Pencil"
                                  hugeicons="Edit02Icon"
                                  remixicon="RiEditLine"
                                  className="size-2.5"
                                />
                              </button>
                            </div>
                          )}
                        </th>
                      );
                    })}
                  </tr>
                </thead>
                <tbody>
                  {displayRows.map((row) => {
                    const isExpanded = Boolean(expandedRowKeys[row.rowKey]);
                    const totalRefs = row.refdesEntries.length;
                    const visibleRefs =
                      isExpanded || totalRefs <= REFDES_COLLAPSE_LIMIT
                        ? row.refdesEntries
                        : row.refdesEntries.slice(0, REFDES_COLLAPSE_LIMIT);
                    const hiddenCount = totalRefs - visibleRefs.length;

                    return (
                      <tr
                        key={row.rowKey}
                        className={cn(
                          "hover:bg-muted/35",
                          row.isNc && "bg-muted/25 text-muted-foreground"
                        )}
                      >
                        {orderedColumns.map((colDef) => {
                          if (colDef.kind === "index") {
                            return (
                              <td
                                key={colDef.key}
                                className="border-b border-r px-2 py-1.5 text-center font-mono text-[11px] text-muted-foreground align-top"
                              >
                                {row.index}
                              </td>
                            );
                          }
                          if (colDef.kind === "qty") {
                            return (
                              <td
                                key={colDef.key}
                                className="border-b border-r px-2 py-1.5 text-center font-mono font-medium align-top"
                              >
                                {row.quantity}
                              </td>
                            );
                          }
                          if (colDef.kind === "refdes") {
                            return (
                              <td
                                key={colDef.key}
                                className="border-b border-r px-2 py-1 align-top"
                                style={{ maxWidth: 280 }}
                              >
                                <div className="flex flex-wrap items-center gap-x-1 gap-y-0.5">
                                  {visibleRefs.map((entry, idx) => {
                                    const chipKey = `${entry.item.occId ? `occ:${entry.item.occId}` : entry.item.objectId || entry.item.objectKey || entry.refdes}::${entry.refdes}`;
                                    const isHighlighted = lastLocatedRef === chipKey;
                                    return (
                                      <button
                                        key={`${chipKey}::${idx}`}
                                        type="button"
                                        title={t("bomClickRefLocate", { refdes: entry.refdes })}
                                        onClick={() => handleClickRefDes(entry.refdes, entry.item)}
                                        className={cn(
                                          "inline-flex items-center px-1 py-0.5 font-mono text-[11px] transition-colors",
                                          isHighlighted
                                            ? "bg-accent font-semibold text-primary underline underline-offset-2"
                                            : "text-foreground hover:bg-accent hover:text-primary"
                                        )}
                                      >
                                        {entry.refdes}
                                        {idx < visibleRefs.length - 1 ? "," : ""}
                                      </button>
                                    );
                                  })}
                                  {hiddenCount > 0 ? (
                                    <button
                                      type="button"
                                      onClick={() =>
                                        setExpandedRowKeys((prev) => ({
                                          ...prev,
                                          [row.rowKey]: true
                                        }))
                                      }
                                      className="px-1 py-0.5 font-mono text-[11px] text-primary hover:bg-accent"
                                    >
                                      +{hiddenCount}
                                    </button>
                                  ) : isExpanded && totalRefs > REFDES_COLLAPSE_LIMIT ? (
                                    <button
                                      type="button"
                                      onClick={() =>
                                        setExpandedRowKeys((prev) => ({
                                          ...prev,
                                          [row.rowKey]: false
                                        }))
                                      }
                                      className="px-1 py-0.5 text-[11px] text-muted-foreground hover:bg-accent hover:text-foreground"
                                    >
                                      {t("bomCollapseRefs")}
                                    </button>
                                  ) : null}
                                </div>
                              </td>
                            );
                          }
                          return (
                            <td
                              key={colDef.key}
                              className="whitespace-nowrap border-b border-r px-2 py-1.5 align-top"
                            >
                              {row.values[colDef.propName] || (
                                <span className="text-muted-foreground/40">-</span>
                              )}
                            </td>
                          );
                        })}
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            )}
          </ScrollArea>
          <div
            style={{ height: 28 }}
            className="flex shrink-0 items-center justify-between gap-2 border-t bg-muted/40 px-2.5 text-[11px] text-muted-foreground"
          >
            <span className="min-w-0 truncate">{t("bomLocateFooterHint")}</span>
            <span className="shrink-0 font-mono">
              {t("bomSummaryShort", {
                lines: displayRows.length,
                count: bomResult.totalComponents
              })}
              {bomResult.ncComponents > 0
                ? ` · ${
                    ncMode === "exclude"
                      ? t("bomNcExcludedBadge", { count: bomResult.excludedNcComponents })
                      : t("bomNcCountBadge", { count: bomResult.ncComponents })
                  }`
                : ""}
            </span>
          </div>
        </div>

        {/* Export Footer — unified shadcn Input, Button, Tabs */}
        <div className="flex min-w-0 shrink-0 flex-wrap items-center gap-1.5">
          <div className="flex min-w-0 flex-1 items-center gap-1.5" style={{ minWidth: 160 }}>
            <Input
              value={outputDir}
              onChange={(e) => {
                setOutputDir(e.target.value);
                persistPrefs({ outputDir: e.target.value });
              }}
              placeholder={defaultOutputDir || t("bomOutputDirPlaceholder")}
              disabled={exporting}
              className="min-w-0 flex-1 text-xs"
            />
            <Button
              type="button"
              variant="outline"
              className="shrink-0 px-2.5 text-xs"
              disabled={exporting}
              onClick={() => void handlePickDirectory()}
            >
              {t("bomBrowse")}
            </Button>
          </div>

          <Tabs
            value={format}
            onValueChange={(v) => {
              const next = v as BomExportFormat;
              setFormat(next);
              persistPrefs({ format: next });
            }}
            className="shrink-0"
          >
            <TabsList>
              <TabsTrigger value="xlsx" disabled={exporting} className="px-2 font-mono text-[11px]">
                XLSX
              </TabsTrigger>
              <TabsTrigger value="csv" disabled={exporting} className="px-2 font-mono text-[11px]">
                CSV
              </TabsTrigger>
              <TabsTrigger value="tsv" disabled={exporting} className="px-2 font-mono text-[11px]">
                TSV
              </TabsTrigger>
            </TabsList>
          </Tabs>

          <div className="ml-auto flex shrink-0 items-center gap-1.5">
            <Button
              type="button"
              variant="outline"
              className="gap-1 px-2.5 text-xs"
              disabled={displayRows.length === 0 || exporting}
              onClick={() => void handleCopyBomTsv()}
            >
              <IconPlaceholder
                lucide="Copy"
                hugeicons="Copy01Icon"
                remixicon="RiFileCopyLine"
                className="size-3.5"
              />
              <span>{t("bomCopyTable")}</span>
            </Button>
            <Button
              type="button"
              className="gap-1 px-3 text-xs"
              disabled={displayRows.length === 0 || exporting}
              onClick={() => void handleExportBom()}
            >
              <IconPlaceholder
                lucide="Download"
                hugeicons="Download01Icon"
                remixicon="RiDownloadLine"
                className="size-3.5"
              />
              <span>{exporting ? t("bomExporting") : t("bomExportAction")}</span>
            </Button>
          </div>
        </div>
      </DialogContent>
    </Dialog>
  );
}
