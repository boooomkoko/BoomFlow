import { useCallback, useEffect, useMemo, useState } from "react";
import { toast } from "sonner";

import { Alert, AlertDescription } from "@/components/ui/alert";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import {
  Empty,
  EmptyDescription,
  EmptyHeader,
  EmptyMedia,
  EmptyTitle,
} from "@/components/ui/empty";
import { IconPlaceholder } from "@/components/ui/icons/icon-placeholder";
import { Input } from "@/components/ui/input";
import { ScrollArea } from "@/components/ui/scroll-area";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { Textarea } from "@/components/ui/textarea";
import { boomflowApi } from "@/features/boomflow/api/boomflow-api";
import {
  MultiKeywordFilterChips,
  MultiKeywordSearchInput,
} from "@/features/boomflow/components/multi-keyword-search-bar";
import {
  COMPACT_WINDOW_WIDTH,
  SHADCN_ITEM_RADIUS,
  SHADCN_PANEL_RADIUS,
} from "@/features/boomflow/constants";
import { useResponsiveWide } from "@/features/boomflow/hooks/use-responsive-wide";
import {
  matchesMultiKeywordQuery,
  parseMultiKeywordQuery,
  type SearchableRecord,
} from "@/features/boomflow/lib/multi-keyword-filter";
import { useAppStore } from "@/features/boomflow/store";
import type { ExternalComponentSearchResult } from "@/features/boomflow/types";
import { cn } from "@/lib/utils";

const PAGE_SIZE = 50;
const FILTER_ALL = "__ALL__";

type SortMode = "relevance" | "price_asc" | "price_desc" | "stock_desc";

const SORT_LABELS: Record<SortMode, string> = {
  relevance: "默认相关度",
  price_asc: "价格升序",
  price_desc: "价格降序",
  stock_desc: "库存降序",
};

export interface LcscQueueItemView {
  lcscCode: string;
  mpn: string;
  manufacturer: string;
  packageName: string;
  datasheetUrl: string;
  checked: boolean;
}

export interface LcscAdvancedSearchDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  initialQuery?: string;
  initialResults?: ExternalComponentSearchResult[];
  queueItems: LcscQueueItemView[];
  queueCodeSet: Set<string>;
  queueCount: number;
  onBatchAddToQueue: (
    items: ExternalComponentSearchResult[],
    options?: { openGenerate?: boolean; switchToQueue?: boolean }
  ) => number;
  onBatchAddCodesDirect: (
    codes: string[],
    options?: { openGenerate?: boolean; switchToQueue?: boolean }
  ) => number;
  onToggleQueueCheck: (code: string, checked: boolean) => void;
  onToggleAllQueue: (checked: boolean) => void;
  onRemoveFromQueue: (code: string) => void;
  onClearQueue: () => void;
  onGenerateQueue: () => void;
  onPreviewComponent?: (item: ExternalComponentSearchResult) => void;
  onSyncMainResults?: (query: string, results: ExternalComponentSearchResult[]) => void;
}

/** Extracts unique uppercase LCSC part codes (`C\d{4,}`) from arbitrary BOM/CSV/text input. */
export function extractLcscCodesFromText(text: string): string[] {
  const matches = text.toUpperCase().match(/\bC\d{4,}\b/g);
  if (!matches) return [];
  const seen = new Set<string>();
  const ordered: string[] = [];
  for (const code of matches) {
    if (!seen.has(code)) {
      seen.add(code);
      ordered.push(code);
    }
  }
  return ordered;
}

function buildResultSearchRecord(item: ExternalComponentSearchResult): SearchableRecord {
  const code = (item.lcscCode || "").toUpperCase();
  const mpn = item.mpn || "";
  const pkg = item.packageName || "";
  const mfr = item.manufacturer || "";
  const cat = item.category || "";
  const desc = item.description || "";
  const partClass = item.partClass || "";

  const values = [code, mpn, pkg, mfr, cat, desc, partClass].filter(Boolean);
  const fields: Record<string, string[]> = {
    "part reference": [code],
    code: [code],
    lcsc: [code],
    value: [mpn],
    mpn: [mpn],
    "pcb footprint": [pkg],
    manufacturer: [mfr],
    brand: [mfr],
    品牌: [mfr],
    厂商: [mfr],
    category: [cat],
    类目: [cat],
    description: [desc],
    desc: [desc],
    class: [partClass],
  };
  return { values, fields };
}

const KNOWN_SEARCH_FIELDS = [
  "code",
  "lcsc",
  "mpn",
  "manufacturer",
  "brand",
  "品牌",
  "厂商",
  "category",
  "类目",
  "description",
  "desc",
  "class",
];

export function LcscAdvancedSearchDialog({
  open,
  onOpenChange,
  initialQuery = "",
  initialResults,
  queueItems,
  queueCodeSet,
  queueCount,
  onBatchAddToQueue,
  onBatchAddCodesDirect,
  onToggleQueueCheck,
  onToggleAllQueue,
  onRemoveFromQueue,
  onClearQueue,
  onGenerateQueue,
  onPreviewComponent,
  onSyncMainResults,
}: LcscAdvancedSearchDialogProps) {
  const isWide = useResponsiveWide(768);
  const isExpandedWindow = useResponsiveWide(COMPACT_WINDOW_WIDTH + 81);
  const bridgeAvailable = useAppStore((s) => s.bridgeAvailable);
  const toggleWindowWidth = useAppStore((s) => s.toggleWindowWidth);

  const [activeTab, setActiveTab] = useState<"search" | "batch" | "queue">("search");
  const [filtersOpen, setFiltersOpen] = useState(false);

  // Remote query composer fields
  const [keyword, setKeyword] = useState(initialQuery);
  const [pkgKeyword, setPkgKeyword] = useState("");
  const [brandKeyword, setBrandKeyword] = useState("");
  const [lastSubmittedQuery, setLastSubmittedQuery] = useState("");

  // Remote results & pagination state
  const [rawResults, setRawResults] = useState<ExternalComponentSearchResult[]>([]);
  const [totalHits, setTotalHits] = useState<number | null>(null);
  const [currentPage, setCurrentPage] = useState(1);
  const [canLoadMore, setCanLoadMore] = useState(false);
  const [searching, setSearching] = useState(false);
  const [loadingMore, setLoadingMore] = useState(false);
  const [searchError, setSearchError] = useState<string | null>(null);
  const [hasSearched, setHasSearched] = useState(false);

  // Local multi-dimensional filters & sort
  const [localFilterQuery, setLocalFilterQuery] = useState("");
  const [categoryFilter, setCategoryFilter] = useState<string>(FILTER_ALL);
  const [packageFilter, setPackageFilter] = useState<string>(FILTER_ALL);
  const [brandFilter, setBrandFilter] = useState<string>(FILTER_ALL);
  const [maxPriceFilter, setMaxPriceFilter] = useState<string>(FILTER_ALL);
  const [sortMode, setSortMode] = useState<SortMode>("relevance");

  const [onlyInStock, setOnlyInStock] = useState(false);
  const [onlyHas3d, setOnlyHas3d] = useState(false);
  const [onlyBasicPart, setOnlyBasicPart] = useState(false);
  const [onlySmt, setOnlySmt] = useState(false);
  const [onlyHasPdf, setOnlyHasPdf] = useState(false);
  const [hideQueued, setHideQueued] = useState(false);

  // Batch multi-selection (keyed by uppercase LCSC code)
  const [selectedCodes, setSelectedCodes] = useState<Set<string>>(() => new Set());

  // Tab 2: Batch C-code paste importer
  const [batchText, setBatchText] = useState("");
  const [batchSearching, setBatchSearching] = useState(false);

  // Seed dialog with current main search query/results on open if dialog hasn't run its own search yet
  useEffect(() => {
    if (!open) return;
    if (!hasSearched && initialQuery.trim() && !keyword.trim()) {
      setKeyword(initialQuery.trim());
    }
    if (!hasSearched && initialResults && initialResults.length > 0 && rawResults.length === 0) {
      setRawResults(initialResults);
      setTotalHits(initialResults.length);
      setHasSearched(true);
      setCanLoadMore(false);
    }
  }, [open, hasSearched, initialQuery, initialResults, keyword, rawResults.length]);

  const composeQueryString = useCallback(() => {
    return [keyword.trim(), pkgKeyword.trim(), brandKeyword.trim()]
      .filter(Boolean)
      .join(" ");
  }, [keyword, pkgKeyword, brandKeyword]);

  const resetLocalFilters = useCallback(() => {
    setLocalFilterQuery("");
    setCategoryFilter(FILTER_ALL);
    setPackageFilter(FILTER_ALL);
    setBrandFilter(FILTER_ALL);
    setMaxPriceFilter(FILTER_ALL);
    setSortMode("relevance");
    setOnlyInStock(false);
    setOnlyHas3d(false);
    setOnlyBasicPart(false);
    setOnlySmt(false);
    setOnlyHasPdf(false);
    setHideQueued(false);
  }, []);

  const executeRemoteSearch = useCallback(
    async (
      queryOverride?: string,
      opts?: { page?: number; append?: boolean; autoSelectAll?: boolean }
    ) => {
      const q = (queryOverride ?? composeQueryString()).trim();
      if (!q) {
        toast.warning("请输入型号、封装、品牌关键词或立创编号");
        return;
      }

      const targetPage = opts?.page ?? 1;
      const append = Boolean(opts?.append);
      if (append) {
        setLoadingMore(true);
      } else {
        setSearching(true);
        setSearchError(null);
      }

      try {
        const resp = await boomflowApi.searchExternal({
          query: q,
          sources: ["szlcsc"],
          limit: PAGE_SIZE,
          page: targetPage,
        });
        const fetched = (resp.results ?? []).filter(
          (r) => r.source === "szlcsc" && Boolean(r.lcscCode)
        );

        let mergedList: ExternalComponentSearchResult[];
        if (append) {
          const seen = new Set(rawResults.map((r) => (r.lcscCode || "").toUpperCase()));
          const additions = fetched.filter(
            (r) => !seen.has((r.lcscCode || "").toUpperCase())
          );
          mergedList = [...rawResults, ...additions];
        } else {
          mergedList = fetched;
          setSelectedCodes(() => {
            if (opts?.autoSelectAll) {
              return new Set(
                fetched
                  .map((r) => (r.lcscCode || "").toUpperCase())
                  .filter(Boolean)
              );
            }
            return new Set();
          });
          setCategoryFilter(FILTER_ALL);
          setPackageFilter(FILTER_ALL);
          setBrandFilter(FILTER_ALL);
        }

        const reportedTotal =
          typeof resp.totalHits === "number" ? resp.totalHits : mergedList.length;
        setRawResults(mergedList);
        setTotalHits(reportedTotal);
        setCurrentPage(targetPage);
        setLastSubmittedQuery(q);
        setHasSearched(true);
        setCanLoadMore(
          fetched.length >= PAGE_SIZE && mergedList.length < reportedTotal
        );

        // In compact sidebar mode, auto-collapse filter drawer once search results arrive so results take center stage
        if (!append && fetched.length > 0 && !isWide) {
          setFiltersOpen(false);
        }

        if (!append && onSyncMainResults && fetched.length > 0) {
          onSyncMainResults(q, fetched.slice(0, 30));
        }
      } catch (err: unknown) {
        const msg =
          (err as { meta?: { message?: string } })?.meta?.message ||
          (err instanceof Error ? err.message : "立创商城搜索失败，请检查网络连接");
        setSearchError(msg);
        toast.error("搜索失败", { description: msg });
      } finally {
        setSearching(false);
        setLoadingMore(false);
      }
    },
    [composeQueryString, isWide, onSyncMainResults, rawResults]
  );

  // Faceted dropdown options derived dynamically from currently loaded results
  const facets = useMemo(() => {
    const catCounts = new Map<string, number>();
    const pkgCounts = new Map<string, number>();
    const brandCounts = new Map<string, number>();

    for (const r of rawResults) {
      if (r.category) {
        catCounts.set(r.category, (catCounts.get(r.category) ?? 0) + 1);
      }
      if (r.packageName) {
        pkgCounts.set(r.packageName, (pkgCounts.get(r.packageName) ?? 0) + 1);
      }
      if (r.manufacturer) {
        brandCounts.set(r.manufacturer, (brandCounts.get(r.manufacturer) ?? 0) + 1);
      }
    }

    const toSorted = (m: Map<string, number>) =>
      Array.from(m.entries()).sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]));

    return {
      categories: toSorted(catCounts),
      packages: toSorted(pkgCounts),
      brands: toSorted(brandCounts),
    };
  }, [rawResults]);

  const parsedLocalFilter = useMemo(
    () => parseMultiKeywordQuery(localFilterQuery, KNOWN_SEARCH_FIELDS),
    [localFilterQuery]
  );

  const activeFilterTags = useMemo(() => {
    const tags: Array<{ key: string; label: string; onClear: () => void }> = [];
    if (pkgKeyword.trim()) {
      tags.push({
        key: "pkgKw",
        label: `封装词: ${pkgKeyword.trim()}`,
        onClear: () => setPkgKeyword(""),
      });
    }
    if (brandKeyword.trim()) {
      tags.push({
        key: "brandKw",
        label: `品牌词: ${brandKeyword.trim()}`,
        onClear: () => setBrandKeyword(""),
      });
    }
    if (localFilterQuery.trim()) {
      tags.push({
        key: "localQ",
        label: `筛词: ${localFilterQuery.trim()}`,
        onClear: () => setLocalFilterQuery(""),
      });
    }
    if (sortMode !== "relevance") {
      tags.push({
        key: "sort",
        label: SORT_LABELS[sortMode],
        onClear: () => setSortMode("relevance"),
      });
    }
    if (categoryFilter !== FILTER_ALL) {
      tags.push({
        key: "cat",
        label: categoryFilter,
        onClear: () => setCategoryFilter(FILTER_ALL),
      });
    }
    if (packageFilter !== FILTER_ALL) {
      tags.push({
        key: "pkg",
        label: `封装: ${packageFilter}`,
        onClear: () => setPackageFilter(FILTER_ALL),
      });
    }
    if (brandFilter !== FILTER_ALL) {
      tags.push({
        key: "brand",
        label: brandFilter,
        onClear: () => setBrandFilter(FILTER_ALL),
      });
    }
    if (maxPriceFilter !== FILTER_ALL) {
      tags.push({
        key: "price",
        label: `≤ ¥${maxPriceFilter}`,
        onClear: () => setMaxPriceFilter(FILTER_ALL),
      });
    }
    if (onlyInStock) {
      tags.push({ key: "stock", label: "有库存", onClear: () => setOnlyInStock(false) });
    }
    if (onlyHas3d) {
      tags.push({ key: "3d", label: "有 3D", onClear: () => setOnlyHas3d(false) });
    }
    if (onlyBasicPart) {
      tags.push({ key: "basic", label: "基础库", onClear: () => setOnlyBasicPart(false) });
    }
    if (onlySmt) {
      tags.push({ key: "smt", label: "SMT", onClear: () => setOnlySmt(false) });
    }
    if (onlyHasPdf) {
      tags.push({ key: "pdf", label: "含手册", onClear: () => setOnlyHasPdf(false) });
    }
    if (hideQueued) {
      tags.push({ key: "hideQ", label: "隐藏已入清单", onClear: () => setHideQueued(false) });
    }
    return tags;
  }, [
    pkgKeyword,
    brandKeyword,
    localFilterQuery,
    sortMode,
    categoryFilter,
    packageFilter,
    brandFilter,
    maxPriceFilter,
    onlyInStock,
    onlyHas3d,
    onlyBasicPart,
    onlySmt,
    onlyHasPdf,
    hideQueued,
  ]);

  const hasActiveLocalFilter =
    Boolean(localFilterQuery.trim()) ||
    categoryFilter !== FILTER_ALL ||
    packageFilter !== FILTER_ALL ||
    brandFilter !== FILTER_ALL ||
    maxPriceFilter !== FILTER_ALL ||
    sortMode !== "relevance" ||
    onlyInStock ||
    onlyHas3d ||
    onlyBasicPart ||
    onlySmt ||
    onlyHasPdf ||
    hideQueued;

  const filteredResults = useMemo(() => {
    const maxPrice =
      maxPriceFilter === FILTER_ALL ? null : Number.parseFloat(maxPriceFilter);

    const list = rawResults.filter((item) => {
      const code = (item.lcscCode || "").toUpperCase();
      if (hideQueued && code && queueCodeSet.has(code)) return false;
      if (onlyInStock && !(typeof item.stock === "number" && item.stock > 0)) return false;
      if (onlyHas3d && !item.has3dModel) return false;
      if (onlyBasicPart && item.partClass !== "Basic Part") return false;
      if (onlySmt && item.canPaster !== true) return false;
      if (onlyHasPdf && !item.datasheetUrl) return false;
      if (categoryFilter !== FILTER_ALL && item.category !== categoryFilter) return false;
      if (packageFilter !== FILTER_ALL && item.packageName !== packageFilter) return false;
      if (brandFilter !== FILTER_ALL && item.manufacturer !== brandFilter) return false;
      if (maxPrice !== null && Number.isFinite(maxPrice)) {
        if (typeof item.price !== "number" || item.price > maxPrice) return false;
      }
      if (parsedLocalFilter.branches.length > 0) {
        if (!matchesMultiKeywordQuery(buildResultSearchRecord(item), parsedLocalFilter)) {
          return false;
        }
      }
      return true;
    });

    if (sortMode === "relevance") return list;

    return [...list].sort((a, b) => {
      if (sortMode === "price_asc") {
        const pa = typeof a.price === "number" ? a.price : Number.POSITIVE_INFINITY;
        const pb = typeof b.price === "number" ? b.price : Number.POSITIVE_INFINITY;
        return pa - pb;
      }
      if (sortMode === "price_desc") {
        const pa = typeof a.price === "number" ? a.price : -1;
        const pb = typeof b.price === "number" ? b.price : -1;
        return pb - pa;
      }
      if (sortMode === "stock_desc") {
        const sa = typeof a.stock === "number" ? a.stock : -1;
        const sb = typeof b.stock === "number" ? b.stock : -1;
        return sb - sa;
      }
      return 0;
    });
  }, [
    rawResults,
    hideQueued,
    queueCodeSet,
    onlyInStock,
    onlyHas3d,
    onlyBasicPart,
    onlySmt,
    onlyHasPdf,
    categoryFilter,
    packageFilter,
    brandFilter,
    maxPriceFilter,
    parsedLocalFilter,
    sortMode,
  ]);

  const resultByCode = useMemo(() => {
    const map = new Map<string, ExternalComponentSearchResult>();
    for (const r of rawResults) {
      const code = (r.lcscCode || "").toUpperCase();
      if (code) map.set(code, r);
    }
    return map;
  }, [rawResults]);

  const filteredSelectedCount = useMemo(
    () =>
      filteredResults.filter((r) =>
        selectedCodes.has((r.lcscCode || "").toUpperCase())
      ).length,
    [filteredResults, selectedCodes]
  );

  const allFilteredSelected =
    filteredResults.length > 0 && filteredSelectedCount === filteredResults.length;

  const selectedItems = useMemo(() => {
    const items: ExternalComponentSearchResult[] = [];
    for (const code of selectedCodes) {
      const item = resultByCode.get(code);
      if (item) items.push(item);
    }
    return items;
  }, [selectedCodes, resultByCode]);

  const selectedNewCount = useMemo(
    () =>
      selectedItems.filter(
        (item) => !queueCodeSet.has((item.lcscCode || "").toUpperCase())
      ).length,
    [selectedItems, queueCodeSet]
  );

  const toggleSelectCode = useCallback((code: string) => {
    const norm = code.toUpperCase();
    if (!norm) return;
    setSelectedCodes((prev) => {
      const next = new Set(prev);
      if (next.has(norm)) {
        next.delete(norm);
      } else {
        next.add(norm);
      }
      return next;
    });
  }, []);

  const toggleSelectAllFiltered = useCallback(
    (checked: boolean) => {
      setSelectedCodes((prev) => {
        const next = new Set(prev);
        for (const r of filteredResults) {
          const code = (r.lcscCode || "").toUpperCase();
          if (!code) continue;
          if (checked) {
            next.add(code);
          } else {
            next.delete(code);
          }
        }
        return next;
      });
    },
    [filteredResults]
  );

  const selectOnlyUnqueuedFiltered = useCallback(() => {
    const next = new Set<string>();
    for (const r of filteredResults) {
      const code = (r.lcscCode || "").toUpperCase();
      if (code && !queueCodeSet.has(code)) {
        next.add(code);
      }
    }
    setSelectedCodes(next);
  }, [filteredResults, queueCodeSet]);

  const invertFilteredSelection = useCallback(() => {
    setSelectedCodes((prev) => {
      const next = new Set(prev);
      for (const r of filteredResults) {
        const code = (r.lcscCode || "").toUpperCase();
        if (!code) continue;
        if (next.has(code)) {
          next.delete(code);
        } else {
          next.add(code);
        }
      }
      return next;
    });
  }, [filteredResults]);

  const handleConfirmBatchAdd = useCallback(
    (openGenerate = false) => {
      if (selectedItems.length === 0) return;
      onBatchAddToQueue(selectedItems, {
        openGenerate,
        switchToQueue: true,
      });
      if (openGenerate) {
        onOpenChange(false);
      }
    },
    [onBatchAddToQueue, onOpenChange, selectedItems]
  );

  // Tab 2: Batch C-code parsing
  const extractedBatchCodes = useMemo(
    () => extractLcscCodesFromText(batchText),
    [batchText]
  );
  const extractedNewBatchCodes = useMemo(
    () => extractedBatchCodes.filter((c) => !queueCodeSet.has(c)),
    [extractedBatchCodes, queueCodeSet]
  );

  // Tab 3: Live queue summary
  const checkedQueueCount = useMemo(
    () => queueItems.filter((q) => q.checked).length,
    [queueItems]
  );
  const allQueueChecked =
    queueItems.length > 0 && checkedQueueCount === queueItems.length;

  const handlePreviewQueueItem = useCallback(
    (entry: LcscQueueItemView) => {
      if (!onPreviewComponent) return;
      const code = entry.lcscCode.trim().toUpperCase();
      const fromResults = resultByCode.get(code);
      if (fromResults) {
        onPreviewComponent(fromResults);
        return;
      }
      onPreviewComponent({
        source: "szlcsc",
        mpn: entry.mpn || code,
        manufacturer: entry.manufacturer || "",
        packageName: entry.packageName || "",
        description: "",
        lcscCode: code,
        datasheetUrl: entry.datasheetUrl || "",
        detailUrl: "",
        hasSymbol: true,
        hasFootprint: true,
        has3dModel: false,
      });
    },
    [onPreviewComponent, resultByCode]
  );

  const handleBatchLookupAndReview = useCallback(async () => {
    if (extractedBatchCodes.length === 0) {
      toast.warning("未识别到立创编号（格式如 C165948、C2836609）");
      return;
    }
    const capped = extractedBatchCodes.slice(0, 100);
    if (extractedBatchCodes.length > 100) {
      toast.info("单次检索最多支持 100 个编号，已截取前 100 个进行查询");
    }
    setBatchSearching(true);
    setActiveTab("search");
    resetLocalFilters();
    setKeyword(capped.join(" "));
    setPkgKeyword("");
    setBrandKeyword("");
    try {
      await executeRemoteSearch(capped.join(" "), {
        page: 1,
        append: false,
        autoSelectAll: true,
      });
    } finally {
      setBatchSearching(false);
    }
  }, [extractedBatchCodes, executeRemoteSearch, resetLocalFilters]);

  const handleBatchDirectAdd = useCallback(
    (openGenerate = false) => {
      if (extractedBatchCodes.length === 0) {
        toast.warning("未识别到立创编号（格式如 C165948、C2836609）");
        return;
      }
      onBatchAddCodesDirect(extractedBatchCodes, {
        openGenerate,
        switchToQueue: true,
      });
      if (openGenerate) {
        onOpenChange(false);
      }
    },
    [extractedBatchCodes, onBatchAddCodesDirect, onOpenChange]
  );

  const handleSubFieldEnter = useCallback(
    (e: React.KeyboardEvent<HTMLInputElement>) => {
      if (e.key === "Enter") {
        e.preventDefault();
        void executeRemoteSearch(undefined, { page: 1, append: false });
      }
    },
    [executeRemoteSearch]
  );

  const renderFilterControls = (mode: "sidebar" | "drawer") => (
    <div className="space-y-2.5">
      {/* Remote query sub-conditions */}
      <div className="space-y-1.5">
        <div className="flex items-center justify-between text-[11px] font-medium text-muted-foreground">
          <span>组合检索条件（回车发起远程搜索）</span>
        </div>
        <div className="grid grid-cols-2 gap-1.5">
          <Input
            value={pkgKeyword}
            onChange={(e) => setPkgKeyword(e.target.value)}
            onKeyDown={handleSubFieldEnter}
            placeholder="封装（0402/QFN）"
            className="text-xs"
            disabled={searching}
          />
          <Input
            value={brandKeyword}
            onChange={(e) => setBrandKeyword(e.target.value)}
            onKeyDown={handleSubFieldEnter}
            placeholder="品牌（ST/TI）"
            className="text-xs"
            disabled={searching}
          />
        </div>
      </div>

      {/* Local secondary multi-keyword filter */}
      <div className="space-y-1.5 border-t border-border/70 pt-2">
        <div className="text-[11px] font-medium text-muted-foreground">
          结果内二次筛选与排序
        </div>
        <MultiKeywordSearchInput
          value={localFilterQuery}
          onChange={setLocalFilterQuery}
          placeholder="多关键词（如 X7R -0201、0402|0603）"
          minWidth={0}
          className="w-full"
        />
        <MultiKeywordFilterChips
          parsed={parsedLocalFilter}
          onChangeQuery={setLocalFilterQuery}
        />

        {/* Sort & Price */}
        <div className="grid grid-cols-2 gap-1.5">
          <Select
            value={sortMode}
            onValueChange={(v) => setSortMode(v as SortMode)}
          >
            <SelectTrigger size="sm" className="w-full text-xs">
              <SelectValue placeholder="排序方式" />
            </SelectTrigger>
            <SelectContent>
              <SelectItem value="relevance">默认相关度</SelectItem>
              <SelectItem value="price_asc">价格从低到高</SelectItem>
              <SelectItem value="price_desc">价格从高到低</SelectItem>
              <SelectItem value="stock_desc">库存从高到低</SelectItem>
            </SelectContent>
          </Select>

          <Select value={maxPriceFilter} onValueChange={setMaxPriceFilter}>
            <SelectTrigger size="sm" className="w-full text-xs">
              <SelectValue placeholder="价格不限" />
            </SelectTrigger>
            <SelectContent>
              <SelectItem value={FILTER_ALL}>价格不限</SelectItem>
              <SelectItem value="0.1">单价 ≤ ¥0.1</SelectItem>
              <SelectItem value="1">单价 ≤ ¥1</SelectItem>
              <SelectItem value="5">单价 ≤ ¥5</SelectItem>
              <SelectItem value="20">单价 ≤ ¥20</SelectItem>
              <SelectItem value="50">单价 ≤ ¥50</SelectItem>
            </SelectContent>
          </Select>
        </div>

        {/* Faceted dropdowns */}
        <div
          className={cn(
            "grid gap-1.5",
            mode === "drawer" ? "grid-cols-2" : "grid-cols-1"
          )}
        >
          <Select
            value={categoryFilter}
            onValueChange={setCategoryFilter}
            disabled={facets.categories.length === 0}
          >
            <SelectTrigger
              size="sm"
              className={cn("w-full text-xs", mode === "drawer" && "col-span-2")}
            >
              <SelectValue placeholder="全部类目" />
            </SelectTrigger>
            <SelectContent>
              <SelectItem value={FILTER_ALL}>
                全部类目 ({facets.categories.length})
              </SelectItem>
              {facets.categories.map(([cat, cnt]) => (
                <SelectItem key={cat} value={cat}>
                  {cat} ({cnt})
                </SelectItem>
              ))}
            </SelectContent>
          </Select>

          <Select
            value={packageFilter}
            onValueChange={setPackageFilter}
            disabled={facets.packages.length === 0}
          >
            <SelectTrigger size="sm" className="w-full text-xs">
              <SelectValue placeholder="全部封装" />
            </SelectTrigger>
            <SelectContent>
              <SelectItem value={FILTER_ALL}>
                全部封装 ({facets.packages.length})
              </SelectItem>
              {facets.packages.map(([pkg, cnt]) => (
                <SelectItem key={pkg} value={pkg}>
                  {pkg} ({cnt})
                </SelectItem>
              ))}
            </SelectContent>
          </Select>

          <Select
            value={brandFilter}
            onValueChange={setBrandFilter}
            disabled={facets.brands.length === 0}
          >
            <SelectTrigger size="sm" className="w-full text-xs">
              <SelectValue placeholder="全部品牌" />
            </SelectTrigger>
            <SelectContent>
              <SelectItem value={FILTER_ALL}>
                全部品牌 ({facets.brands.length})
              </SelectItem>
              {facets.brands.map(([brand, cnt]) => (
                <SelectItem key={brand} value={brand}>
                  {brand} ({cnt})
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        </div>
      </div>

      {/* Quick boolean switches */}
      <div className="space-y-1.5 border-t border-border/70 pt-2">
        <div className="text-[11px] font-medium text-muted-foreground">快速属性开关</div>
        <div className="grid grid-cols-2 gap-x-2 gap-y-1.5 text-xs">
          <label className="flex cursor-pointer items-center gap-1.5">
            <Checkbox
              checked={onlyInStock}
              onCheckedChange={(v) => setOnlyInStock(Boolean(v))}
            />
            <span className="truncate">仅看有库存</span>
          </label>
          <label className="flex cursor-pointer items-center gap-1.5">
            <Checkbox
              checked={onlyHas3d}
              onCheckedChange={(v) => setOnlyHas3d(Boolean(v))}
            />
            <span className="truncate">仅看有 3D</span>
          </label>
          <label className="flex cursor-pointer items-center gap-1.5">
            <Checkbox
              checked={onlyBasicPart}
              onCheckedChange={(v) => setOnlyBasicPart(Boolean(v))}
            />
            <span className="truncate">嘉立创基础库</span>
          </label>
          <label className="flex cursor-pointer items-center gap-1.5">
            <Checkbox
              checked={onlySmt}
              onCheckedChange={(v) => setOnlySmt(Boolean(v))}
            />
            <span className="truncate">支持 SMT 贴片</span>
          </label>
          <label className="flex cursor-pointer items-center gap-1.5">
            <Checkbox
              checked={onlyHasPdf}
              onCheckedChange={(v) => setOnlyHasPdf(Boolean(v))}
            />
            <span className="truncate">含数据手册</span>
          </label>
          <label className="flex cursor-pointer items-center gap-1.5">
            <Checkbox
              checked={hideQueued}
              onCheckedChange={(v) => setHideQueued(Boolean(v))}
            />
            <span className="truncate">隐藏已在清单</span>
          </label>
        </div>
      </div>
    </div>
  );

  const renderResultsList = () => (
    <div
      className={cn(
        "flex min-h-[200px] flex-1 flex-col overflow-hidden border",
        SHADCN_PANEL_RADIUS
      )}
    >
      {searching || batchSearching ? (
        <div className="flex flex-1 items-center justify-center gap-2 text-xs text-muted-foreground">
          <IconPlaceholder
            lucide="Loader2"
            hugeicons="Loading01Icon"
            remixicon="RiLoader4Line"
            className="size-4 animate-spin"
          />
          <span>正在检索立创商城器件数据...</span>
        </div>
      ) : searchError ? (
        <div className="p-3">
          <Alert variant="destructive">
            <AlertDescription className="text-xs">{searchError}</AlertDescription>
          </Alert>
        </div>
      ) : !hasSearched ? (
        <Empty className="my-auto py-8">
          <EmptyHeader>
            <EmptyMedia variant="icon">
              <IconPlaceholder
                lucide="Search"
                hugeicons="Search01Icon"
                remixicon="RiSearchLine"
              />
            </EmptyMedia>
            <EmptyTitle className="text-sm">组合条件搜索立创器件</EmptyTitle>
            <EmptyDescription className="text-xs">
              输入型号、封装或品牌发起检索（单页返回 50 条并支持翻页），再通过类目、3D 模型、基础库、库存与价格条件快速筛出目标器件批量加入待转换清单。
            </EmptyDescription>
          </EmptyHeader>
        </Empty>
      ) : filteredResults.length === 0 ? (
        <Empty className="my-auto py-8">
          <EmptyHeader>
            <EmptyTitle className="text-sm">
              {rawResults.length === 0
                ? "未搜索到匹配器件"
                : "当前筛选条件下无匹配结果"}
            </EmptyTitle>
            <EmptyDescription className="text-xs">
              {rawResults.length === 0
                ? "请尝试缩短关键词或切换到「批量编号导入」直接按 C 编号查询。"
                : "可放宽类目、封装、3D 模型、基础库或价格上限筛选条件。"}
            </EmptyDescription>
          </EmptyHeader>
          {rawResults.length > 0 && hasActiveLocalFilter && (
            <Button
              type="button"
              size="sm"
              variant="outline"
              onClick={resetLocalFilters}
            >
              重置筛选条件
            </Button>
          )}
        </Empty>
      ) : (
        <ScrollArea className="min-h-0 flex-1" viewportClassName="[&>div]:!block">
          <div className="space-y-1.5 p-2">
            {filteredResults.map((item, idx) => {
              const code = (item.lcscCode || "").toUpperCase();
              const checked = selectedCodes.has(code);
              const inQueue = queueCodeSet.has(code);
              const isBasic = item.partClass === "Basic Part";

              return (
                <div
                  key={`${code}-${idx}`}
                  onClick={() => toggleSelectCode(code)}
                  className={cn(
                    "flex cursor-pointer items-start gap-2 border p-2 transition-colors",
                    SHADCN_ITEM_RADIUS,
                    checked
                      ? "border-primary/60 bg-accent/40"
                      : "border-border/80 hover:bg-muted/40"
                  )}
                >
                  <div className="pt-0.5" onClick={(e) => e.stopPropagation()}>
                    <Checkbox
                      checked={checked}
                      onCheckedChange={() => toggleSelectCode(code)}
                    />
                  </div>

                  {item.thumbUrl && (
                    <div
                      className={cn(
                        "hidden size-10 shrink-0 items-center justify-center overflow-hidden border bg-white sm:flex",
                        SHADCN_ITEM_RADIUS
                      )}
                    >
                      <img
                        src={item.thumbUrl}
                        alt={item.mpn}
                        loading="lazy"
                        className="max-h-full max-w-full object-contain"
                      />
                    </div>
                  )}

                  <div className="min-w-0 flex-1 space-y-1">
                    {/* Line 1: MPN + C-code on left, inline quick actions on right */}
                    <div className="flex items-start justify-between gap-1.5">
                      <div className="flex min-w-0 flex-wrap items-center gap-1">
                        <span
                          className="truncate text-xs font-semibold text-foreground"
                          title={item.mpn}
                        >
                          {item.mpn}
                        </span>
                        <Badge
                          variant="secondary"
                          className="shrink-0 font-mono text-[10px] font-normal"
                        >
                          {code}
                        </Badge>
                        {item.has3dModel && (
                          <Badge
                            variant="outline"
                            className="shrink-0 text-[10px] font-normal text-emerald-700 dark:text-emerald-400"
                          >
                            3D
                          </Badge>
                        )}
                        {isBasic && (
                          <Badge
                            variant="outline"
                            className="shrink-0 text-[10px] font-normal text-blue-700 dark:text-blue-400"
                          >
                            基础库
                          </Badge>
                        )}
                        {item.canPaster === true && (
                          <Badge
                            variant="outline"
                            className="shrink-0 text-[10px] font-normal"
                          >
                            SMT
                          </Badge>
                        )}
                        {inQueue && (
                          <Badge
                            variant="secondary"
                            className="shrink-0 text-[10px] font-normal"
                          >
                            已在清单
                          </Badge>
                        )}
                      </div>

                      <div
                        className="flex shrink-0 items-center gap-1"
                        onClick={(e) => e.stopPropagation()}
                      >
                        {onPreviewComponent && (
                          <Button
                            type="button"
                            size="xs"
                            variant="ghost"
                            onClick={() => onPreviewComponent(item)}
                            title="弹窗快速预览符号/封装/3D，并支持直接放入 Capture 或导出封装"
                          >
                            预览
                          </Button>
                        )}
                        <Button
                          type="button"
                          size="xs"
                          variant={inQueue ? "secondary" : "outline"}
                          disabled={inQueue}
                          onClick={() =>
                            onBatchAddToQueue([item], { switchToQueue: false })
                          }
                        >
                          {inQueue ? "已加入" : "+ 清单"}
                        </Button>
                      </div>
                    </div>

                    {/* Line 2: Key engineering metadata using full width */}
                    <div className="flex flex-wrap items-center gap-x-2.5 gap-y-0.5 text-[11px] text-muted-foreground">
                      {item.packageName && (
                        <span className="font-mono text-foreground/85">
                          {item.packageName}
                        </span>
                      )}
                      {item.manufacturer && (
                        <span className="truncate">{item.manufacturer}</span>
                      )}
                      {item.category && (
                        <span className="truncate text-muted-foreground/80">
                          {item.category}
                        </span>
                      )}
                      {typeof item.price === "number" && (
                        <span className="font-mono text-foreground/80">
                          ¥{item.price.toFixed(4)}
                        </span>
                      )}
                      {typeof item.stock === "number" && (
                        <span>库存 {item.stock.toLocaleString()}</span>
                      )}
                    </div>

                    {item.description && (
                      <p className="line-clamp-1 text-[11px] text-muted-foreground/80">
                        {item.description}
                      </p>
                    )}
                  </div>
                </div>
              );
            })}

            {canLoadMore && (
              <div className="flex justify-center pt-1.5">
                <Button
                  type="button"
                  size="sm"
                  variant="outline"
                  disabled={loadingMore}
                  onClick={() =>
                    void executeRemoteSearch(lastSubmittedQuery, {
                      page: currentPage + 1,
                      append: true,
                    })
                  }
                >
                  {loadingMore ? (
                    <IconPlaceholder
                      lucide="Loader2"
                      hugeicons="Loading01Icon"
                      remixicon="RiLoader4Line"
                      className="size-3.5 animate-spin"
                    />
                  ) : null}
                  <span>
                    {loadingMore
                      ? "正在加载下一页..."
                      : `加载更多结果（第 ${currentPage + 1} 页）`}
                  </span>
                </Button>
              </div>
            )}
          </div>
        </ScrollArea>
      )}
    </div>
  );

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="flex h-[calc(100vh-1.5rem)] max-h-[900px] w-[calc(100vw-1rem)] max-w-[min(96vw,1080px)] flex-col gap-0 overflow-hidden p-0 sm:max-w-[min(96vw,1080px)]">
        {/* Compact full-bleed header with optional 1-click wide workbench toggle */}
        <DialogHeader className="shrink-0 border-b border-border px-3.5 py-2.5 pr-11 text-left sm:px-5 sm:py-3 sm:pr-12">
          <div className="flex items-center justify-between gap-2">
            <DialogTitle className="flex min-w-0 flex-wrap items-center gap-1.5 text-sm sm:text-base">
              <span className="truncate">立创高级搜索与批量选型</span>
              <Button
                type="button"
                size="xs"
                variant={activeTab === "queue" ? "default" : "secondary"}
                className="shrink-0 font-normal"
                onClick={() => setActiveTab("queue")}
                title="点击查看并管理待转换清单"
              >
                清单 {queueCount}
              </Button>
            </DialogTitle>
            {bridgeAvailable && (
              <Button
                type="button"
                size="xs"
                variant="outline"
                className="shrink-0"
                onClick={() => void toggleWindowWidth()}
                title={
                  isExpandedWindow
                    ? "收起为紧凑侧边栏宽度"
                    : "展开为宽屏工作台（1120px），左右分栏浏览筛选与结果"
                }
              >
                <IconPlaceholder
                  lucide={isExpandedWindow ? "PanelLeftClose" : "PanelLeftOpen"}
                  hugeicons={isExpandedWindow ? "PanelLeftOpenIcon" : "PanelLeftCloseIcon"}
                  remixicon={isExpandedWindow ? "RiSidebarFoldLine" : "RiSidebarUnfoldLine"}
                  className="size-3.5"
                />
                <span>{isExpandedWindow ? "窄屏" : "展开宽屏"}</span>
              </Button>
            )}
          </div>
          <DialogDescription className="sr-only text-xs sm:not-sr-only">
            支持型号/封装/品牌组合检索、多维度本地筛选、分页加载及 BOM 批量编号导入，一键批量加入待转换清单。
          </DialogDescription>
        </DialogHeader>

        {/* Main body */}
        <Tabs
          value={activeTab}
          onValueChange={(v) => setActiveTab(v as "search" | "batch" | "queue")}
          className="flex min-h-0 flex-1 flex-col gap-2.5 px-3.5 py-2.5 sm:px-5 sm:py-3"
        >
          <TabsList className="grid w-full shrink-0 grid-cols-3">
            <TabsTrigger value="search" className="gap-1 text-xs sm:gap-1.5">
              <IconPlaceholder
                lucide="SlidersHorizontal"
                hugeicons="SlidersHorizontalIcon"
                remixicon="RiEqualizerLine"
                className="size-3.5 shrink-0"
              />
              <span className="sm:hidden">高级搜索</span>
              <span className="hidden sm:inline">高级搜索与筛选</span>
              {rawResults.length > 0 && (
                <Badge variant="secondary" className="px-1.5 text-[10px]">
                  {filteredResults.length}/{rawResults.length}
                </Badge>
              )}
            </TabsTrigger>
            <TabsTrigger value="batch" className="gap-1 text-xs sm:gap-1.5">
              <IconPlaceholder
                lucide="ClipboardList"
                hugeicons="Task01Icon"
                remixicon="RiFileList3Line"
                className="size-3.5 shrink-0"
              />
              <span className="sm:hidden">批量导入</span>
              <span className="hidden sm:inline">批量编号导入</span>
              {extractedBatchCodes.length > 0 && (
                <Badge variant="secondary" className="px-1.5 text-[10px]">
                  {extractedBatchCodes.length}
                </Badge>
              )}
            </TabsTrigger>
            <TabsTrigger value="queue" className="gap-1 text-xs sm:gap-1.5">
              <IconPlaceholder
                lucide="ListChecks"
                hugeicons="CheckListIcon"
                remixicon="RiListCheck2"
                className="size-3.5 shrink-0"
              />
              <span className="sm:hidden">清单</span>
              <span className="hidden sm:inline">待转换清单</span>
              <Badge
                variant={queueCount > 0 ? "default" : "secondary"}
                className="px-1.5 text-[10px]"
              >
                {queueCount}
              </Badge>
            </TabsTrigger>
          </TabsList>

          {/* Tab 1: Structured Search & Faceted Filtering */}
          <TabsContent
            value="search"
            className="mt-0 flex min-h-0 flex-1 flex-col gap-2"
          >
            {isWide ? (
              /* Wide Desktop (>= 768px): Spacious 2-Column Workbench (Left Filter Sidebar + Right Full-Height Results) */
              <div className="flex min-h-0 flex-1 gap-3">
                {/* Left Filter Sidebar */}
                <div
                  className={cn(
                    "flex w-[288px] shrink-0 flex-col overflow-hidden border bg-muted/20",
                    SHADCN_PANEL_RADIUS
                  )}
                >
                  <div className="flex shrink-0 items-center justify-between gap-2 border-b border-border/70 px-3 py-2">
                    <div className="flex items-center gap-1.5 text-xs font-medium">
                      <IconPlaceholder
                        lucide="SlidersHorizontal"
                        hugeicons="SlidersHorizontalIcon"
                        remixicon="RiEqualizerLine"
                        className="size-3.5 text-muted-foreground"
                      />
                      <span>条件与筛选</span>
                      {activeFilterTags.length > 0 && (
                        <Badge variant="secondary" className="px-1.5 text-[10px]">
                          {activeFilterTags.length}
                        </Badge>
                      )}
                    </div>
                    {hasActiveLocalFilter && (
                      <Button
                        type="button"
                        size="xs"
                        variant="ghost"
                        onClick={resetLocalFilters}
                      >
                        <IconPlaceholder
                          lucide="RotateCcw"
                          hugeicons="RefreshIcon"
                          remixicon="RiRestartLine"
                          className="size-3"
                        />
                        <span>重置</span>
                      </Button>
                    )}
                  </div>
                  <ScrollArea
                    className="min-h-0 flex-1"
                    viewportClassName="[&>div]:!block"
                  >
                    <div className="p-3">{renderFilterControls("sidebar")}</div>
                  </ScrollArea>
                </div>

                {/* Right Main Search & Results Pane */}
                <div className="flex min-h-0 min-w-0 flex-1 flex-col gap-2">
                  {/* Single-row top search bar (default tier) */}
                  <form
                    className="flex shrink-0 items-center gap-1.5"
                    onSubmit={(e) => {
                      e.preventDefault();
                      void executeRemoteSearch(undefined, { page: 1, append: false });
                    }}
                  >
                    <Input
                      value={keyword}
                      onChange={(e) => setKeyword(e.target.value)}
                      placeholder="输入型号 / 参数关键词 / 立创编号（如 STM32F103、100nF 16V、Type-C）"
                      className="min-w-0 flex-1 text-xs"
                      disabled={searching}
                    />
                    <Button
                      type="submit"
                      className="shrink-0 text-xs"
                      disabled={searching}
                    >
                      {searching ? (
                        <IconPlaceholder
                          lucide="Loader2"
                          hugeicons="Loading01Icon"
                          remixicon="RiLoader4Line"
                          className="size-3.5 animate-spin"
                        />
                      ) : (
                        <IconPlaceholder
                          lucide="Search"
                          hugeicons="Search01Icon"
                          remixicon="RiSearchLine"
                          className="size-3.5"
                        />
                      )}
                      <span>{searching ? "搜索中" : "搜索"}</span>
                    </Button>
                  </form>

                  {/* Batch Selection Bar (xs tier) */}
                  {rawResults.length > 0 && (
                    <div className="flex shrink-0 flex-wrap items-center justify-between gap-2 text-xs">
                      <div className="flex flex-wrap items-center gap-2.5">
                        <label className="flex cursor-pointer items-center gap-1.5 font-medium">
                          <Checkbox
                            checked={allFilteredSelected}
                            onCheckedChange={(v) => toggleSelectAllFiltered(Boolean(v))}
                            disabled={filteredResults.length === 0}
                          />
                          <span>
                            全选当前筛出 ({filteredSelectedCount}/{filteredResults.length})
                          </span>
                        </label>
                        <span className="text-[11px] text-muted-foreground">
                          已载入 {rawResults.length}
                          {typeof totalHits === "number" && totalHits > rawResults.length
                            ? ` / 共约 ${totalHits.toLocaleString()} 条`
                            : " 条"}
                        </span>
                      </div>
                      <div className="flex items-center gap-1">
                        <Button
                          type="button"
                          size="xs"
                          variant="ghost"
                          onClick={selectOnlyUnqueuedFiltered}
                          disabled={filteredResults.length === 0}
                        >
                          勾选未入清单
                        </Button>
                        <Button
                          type="button"
                          size="xs"
                          variant="ghost"
                          onClick={invertFilteredSelection}
                          disabled={filteredResults.length === 0}
                        >
                          反选
                        </Button>
                        <Button
                          type="button"
                          size="xs"
                          variant="ghost"
                          onClick={() => setSelectedCodes(new Set())}
                          disabled={selectedCodes.size === 0}
                        >
                          清空勾选
                        </Button>
                      </div>
                    </div>
                  )}

                  {renderResultsList()}
                </div>
              </div>
            ) : (
              /* Compact Sidebar (< 768px): Single-row search + collapsible filter drawer + generous results viewport */
              <>
                {/* Single-row top search & filter toggle bar (unified default tier) */}
                <form
                  className="flex shrink-0 items-center gap-1.5"
                  onSubmit={(e) => {
                    e.preventDefault();
                    void executeRemoteSearch(undefined, { page: 1, append: false });
                  }}
                >
                  <Input
                    value={keyword}
                    onChange={(e) => setKeyword(e.target.value)}
                    placeholder="型号 / 参数 / 立创编号..."
                    className="min-w-0 flex-1 text-xs"
                    disabled={searching}
                  />
                  <Button
                    type="submit"
                    className="shrink-0 text-xs"
                    disabled={searching}
                  >
                    {searching ? (
                      <IconPlaceholder
                        lucide="Loader2"
                        hugeicons="Loading01Icon"
                        remixicon="RiLoader4Line"
                        className="size-3.5 animate-spin"
                      />
                    ) : (
                      <IconPlaceholder
                        lucide="Search"
                        hugeicons="Search01Icon"
                        remixicon="RiSearchLine"
                        className="size-3.5"
                      />
                    )}
                    <span>{searching ? "中" : "搜索"}</span>
                  </Button>
                  <Button
                    type="button"
                    variant={
                      filtersOpen || activeFilterTags.length > 0
                        ? "secondary"
                        : "outline"
                    }
                    className="shrink-0 gap-1 text-xs"
                    onClick={() => setFiltersOpen((prev) => !prev)}
                    aria-expanded={filtersOpen}
                    title="展开或收起封装/品牌组合条件与多维筛选"
                  >
                    <IconPlaceholder
                      lucide={filtersOpen ? "ChevronUp" : "SlidersHorizontal"}
                      hugeicons={
                        filtersOpen ? "ArrowUp01Icon" : "SlidersHorizontalIcon"
                      }
                      remixicon={
                        filtersOpen ? "RiArrowUpSLine" : "RiEqualizerLine"
                      }
                      className="size-3.5"
                    />
                    <span>筛选</span>
                    {activeFilterTags.length > 0 && (
                      <Badge variant="default" className="px-1 text-[10px]">
                        {activeFilterTags.length}
                      </Badge>
                    )}
                  </Button>
                </form>

                {/* Collapsible Filter Drawer (capped at 36vh so results remain spacious below) */}
                {filtersOpen ? (
                  <div
                    className={cn(
                      "shrink-0 overflow-hidden border bg-muted/20",
                      SHADCN_PANEL_RADIUS
                    )}
                  >
                    <ScrollArea
                      viewportClassName="max-h-[36vh] [&>div]:!block"
                    >
                      <div className="p-2.5">{renderFilterControls("drawer")}</div>
                    </ScrollArea>
                    <div className="flex items-center justify-between gap-2 border-t border-border/70 bg-muted/30 px-2.5 py-1.5">
                      <span className="text-[11px] text-muted-foreground">
                        {rawResults.length > 0
                          ? `当前筛出 ${filteredResults.length} / ${rawResults.length} 条`
                          : "填完条件后点上方「搜索」"}
                      </span>
                      <div className="flex items-center gap-1">
                        {hasActiveLocalFilter && (
                          <Button
                            type="button"
                            size="xs"
                            variant="ghost"
                            onClick={resetLocalFilters}
                          >
                            重置
                          </Button>
                        )}
                        <Button
                          type="button"
                          size="xs"
                          variant="secondary"
                          onClick={() => setFiltersOpen(false)}
                        >
                          收起查看结果
                        </Button>
                      </div>
                    </div>
                  </div>
                ) : activeFilterTags.length > 0 ? (
                  /* Compact removable active-filter summary strip when drawer is collapsed */
                  <div className="flex shrink-0 flex-wrap items-center gap-1">
                    {activeFilterTags.map((tag) => (
                      <Badge
                        key={tag.key}
                        variant="secondary"
                        className="gap-1 pr-1 text-[10px] font-normal"
                      >
                        <span className="max-w-[140px] truncate">{tag.label}</span>
                        <button
                          type="button"
                          onClick={tag.onClear}
                          className="rounded-xs p-0.5 hover:bg-background/60"
                          aria-label={`移除筛选 ${tag.label}`}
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
                    {hasActiveLocalFilter && (
                      <Button
                        type="button"
                        size="xs"
                        variant="ghost"
                        onClick={resetLocalFilters}
                      >
                        清空
                      </Button>
                    )}
                  </div>
                ) : null}

                {/* Compact single-line Batch Selection Bar (xs tier) */}
                {rawResults.length > 0 && (
                  <div className="flex shrink-0 flex-wrap items-center justify-between gap-1.5 text-xs">
                    <label className="flex cursor-pointer items-center gap-1.5 font-medium">
                      <Checkbox
                        checked={allFilteredSelected}
                        onCheckedChange={(v) => toggleSelectAllFiltered(Boolean(v))}
                        disabled={filteredResults.length === 0}
                      />
                      <span>
                        全选 ({filteredSelectedCount}/{filteredResults.length})
                      </span>
                      {typeof totalHits === "number" && totalHits > rawResults.length && (
                        <span className="font-normal text-[11px] text-muted-foreground">
                          · 共 {totalHits.toLocaleString()}
                        </span>
                      )}
                    </label>
                    <div className="flex items-center gap-0.5">
                      <Button
                        type="button"
                        size="xs"
                        variant="ghost"
                        onClick={selectOnlyUnqueuedFiltered}
                        disabled={filteredResults.length === 0}
                      >
                        未入清单
                      </Button>
                      <Button
                        type="button"
                        size="xs"
                        variant="ghost"
                        onClick={invertFilteredSelection}
                        disabled={filteredResults.length === 0}
                      >
                        反选
                      </Button>
                      <Button
                        type="button"
                        size="xs"
                        variant="ghost"
                        onClick={() => setSelectedCodes(new Set())}
                        disabled={selectedCodes.size === 0}
                      >
                        清空
                      </Button>
                    </div>
                  </div>
                )}

                {renderResultsList()}
              </>
            )}
          </TabsContent>

          {/* Tab 2: Batch C-Code Importer (2-column on wide desktop, stacked on compact) */}
          <TabsContent
            value="batch"
            className={cn(
              "mt-0 flex min-h-0 flex-1 gap-3",
              isWide ? "flex-row" : "flex-col"
            )}
          >
            <div
              className={cn(
                "flex flex-col gap-1.5",
                isWide ? "min-h-0 w-1/2" : "shrink-0"
              )}
            >
              <p className="text-xs text-muted-foreground">
                直接粘贴 BOM 表格列、Excel 选区、CSV 或任意包含立创编号（如{" "}
                <code className="font-mono">C165948</code>、
                <code className="font-mono">C2836609</code>）的文本，系统自动提取去重。
              </p>
              <Textarea
                value={batchText}
                onChange={(e) => setBatchText(e.target.value)}
                rows={isWide ? 14 : 6}
                placeholder={
                  "可直接粘贴一整列立创编号或整段 BOM 文本，例如：\nC8734 STM32F103C8T6\nC165948, C2836609, C2913202\nC55381750"
                }
                className={cn("font-mono text-xs", isWide && "min-h-0 flex-1 resize-none")}
              />
            </div>

            <div
              className={cn(
                "flex min-h-0 flex-1 flex-col gap-2 border bg-muted/20 p-3",
                SHADCN_PANEL_RADIUS
              )}
            >
              <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
                <div className="flex flex-wrap items-center gap-1.5">
                  <span className="font-medium">已识别立创编号</span>
                  <Badge variant="secondary">{extractedBatchCodes.length} 个</Badge>
                  {extractedBatchCodes.length > 0 && (
                    <span className="text-[11px] text-muted-foreground">
                      新增 {extractedNewBatchCodes.length} · 已在清单{" "}
                      {extractedBatchCodes.length - extractedNewBatchCodes.length}
                    </span>
                  )}
                </div>
                {batchText && (
                  <Button
                    type="button"
                    size="xs"
                    variant="ghost"
                    onClick={() => setBatchText("")}
                  >
                    清空文本
                  </Button>
                )}
              </div>

              {extractedBatchCodes.length === 0 ? (
                <div className="flex flex-1 items-center justify-center text-center text-xs text-muted-foreground">
                  粘贴文本后，识别到的立创编号（C 开头）会实时显示在这里。
                </div>
              ) : (
                <ScrollArea className="min-h-0 flex-1" viewportClassName="[&>div]:!block">
                  <div className="flex flex-wrap gap-1.5 p-0.5 pr-2">
                    {extractedBatchCodes.map((code) => {
                      const already = queueCodeSet.has(code);
                      return (
                        <Badge
                          key={code}
                          variant={already ? "outline" : "secondary"}
                          className="font-mono text-[11px] font-normal"
                        >
                          {code}
                          {already ? " (已在清单)" : ""}
                        </Badge>
                      );
                    })}
                  </div>
                </ScrollArea>
              )}

              <div className="flex flex-wrap items-center gap-1.5 border-t pt-2.5">
                <Button
                  type="button"
                  size="sm"
                  disabled={extractedBatchCodes.length === 0 || batchSearching}
                  onClick={() => void handleBatchLookupAndReview()}
                >
                  <IconPlaceholder
                    lucide="Search"
                    hugeicons="Search01Icon"
                    remixicon="RiSearchLine"
                    className="size-3.5"
                  />
                  <span>检索核对 ({extractedBatchCodes.length})</span>
                </Button>
                <Button
                  type="button"
                  size="sm"
                  variant="secondary"
                  disabled={extractedNewBatchCodes.length === 0}
                  onClick={() => handleBatchDirectAdd(false)}
                >
                  <IconPlaceholder
                    lucide="Plus"
                    hugeicons="PlusSignIcon"
                    remixicon="RiAddLine"
                    className="size-3.5"
                  />
                  <span>直接加入 (+{extractedNewBatchCodes.length})</span>
                </Button>
                <Button
                  type="button"
                  size="sm"
                  variant="outline"
                  disabled={extractedBatchCodes.length === 0}
                  onClick={() => handleBatchDirectAdd(true)}
                >
                  <span>加入并生成</span>
                </Button>
              </div>
            </div>
          </TabsContent>

          {/* Tab 3: Live Pending Conversion Queue (no need to leave dialog to inspect/edit/generate) */}
          <TabsContent
            value="queue"
            className="mt-0 flex min-h-0 flex-1 flex-col gap-2"
          >
            {queueItems.length > 0 && (
              <div className="flex shrink-0 flex-wrap items-center justify-between gap-2 text-xs">
                <div className="flex flex-wrap items-center gap-2.5">
                  <label className="flex cursor-pointer items-center gap-1.5 font-medium">
                    <Checkbox
                      checked={allQueueChecked}
                      onCheckedChange={(v) => onToggleAllQueue(Boolean(v))}
                    />
                    <span>
                      全选 ({checkedQueueCount}/{queueItems.length})
                    </span>
                  </label>
                  <span className="hidden text-[11px] text-muted-foreground sm:inline">
                    勾选的器件将在点击「生成封装库」时批量导出，也可单独点击预览或移除
                  </span>
                </div>
                <Button
                  type="button"
                  size="xs"
                  variant="ghost"
                  className="text-muted-foreground hover:text-destructive"
                  onClick={onClearQueue}
                >
                  清空清单
                </Button>
              </div>
            )}

            <div
              className={cn(
                "flex min-h-0 flex-1 flex-col overflow-hidden border",
                SHADCN_PANEL_RADIUS
              )}
            >
              {queueItems.length === 0 ? (
                <Empty className="my-auto py-10">
                  <EmptyHeader>
                    <EmptyMedia variant="icon">
                      <IconPlaceholder
                        lucide="ListChecks"
                        hugeicons="CheckListIcon"
                        remixicon="RiListCheck2"
                      />
                    </EmptyMedia>
                    <EmptyTitle className="text-sm">待转换清单为空</EmptyTitle>
                    <EmptyDescription className="text-xs">
                      可在「高级搜索与筛选」中勾选或点击「+ 清单」添加器件，或在「批量编号导入」中粘贴 BOM 立创编号一键加入。
                    </EmptyDescription>
                  </EmptyHeader>
                  <div className="flex flex-wrap items-center justify-center gap-2">
                    <Button
                      type="button"
                      size="sm"
                      variant="outline"
                      onClick={() => setActiveTab("search")}
                    >
                      去高级搜索选型
                    </Button>
                    <Button
                      type="button"
                      size="sm"
                      variant="secondary"
                      onClick={() => setActiveTab("batch")}
                    >
                      去批量导入编号
                    </Button>
                  </div>
                </Empty>
              ) : (
                <ScrollArea className="min-h-0 flex-1" viewportClassName="[&>div]:!block">
                  <div className="space-y-1.5 p-2">
                    {queueItems.map((entry) => {
                      const code = entry.lcscCode.trim().toUpperCase();
                      return (
                        <div
                          key={code}
                          onClick={() => onToggleQueueCheck(code, !entry.checked)}
                          className={cn(
                            "flex cursor-pointer items-center gap-2.5 border p-2.5 transition-colors",
                            SHADCN_ITEM_RADIUS,
                            entry.checked
                              ? "border-primary/50 bg-accent/35"
                              : "border-border/80 hover:bg-muted/40"
                          )}
                        >
                          <div onClick={(e) => e.stopPropagation()}>
                            <Checkbox
                              checked={entry.checked}
                              onCheckedChange={(v) =>
                                onToggleQueueCheck(code, Boolean(v))
                              }
                            />
                          </div>

                          <div className="min-w-0 flex-1 space-y-0.5">
                            <div className="flex flex-wrap items-center gap-1.5">
                              <span
                                className="truncate text-xs font-semibold text-foreground"
                                title={entry.mpn}
                              >
                                {entry.mpn || code}
                              </span>
                              <Badge
                                variant="secondary"
                                className="shrink-0 font-mono text-[10px] font-normal"
                              >
                                {code}
                              </Badge>
                            </div>
                            <div className="flex flex-wrap items-center gap-x-2.5 gap-y-0.5 text-[11px] text-muted-foreground">
                              {entry.packageName && (
                                <span className="font-mono text-foreground/85">
                                  {entry.packageName}
                                </span>
                              )}
                              {entry.manufacturer && (
                                <span className="truncate">{entry.manufacturer}</span>
                              )}
                            </div>
                          </div>

                          <div
                            className="flex shrink-0 items-center gap-1"
                            onClick={(e) => e.stopPropagation()}
                          >
                            {onPreviewComponent && (
                              <Button
                                type="button"
                                size="xs"
                                variant="ghost"
                                onClick={() => handlePreviewQueueItem(entry)}
                                title="弹窗快速预览符号/封装/3D，并支持放入 Capture 或导出"
                              >
                                预览
                              </Button>
                            )}
                            <Button
                              type="button"
                              size="icon-xs"
                              variant="ghost"
                              className="text-muted-foreground hover:text-destructive"
                              onClick={() => onRemoveFromQueue(code)}
                              title="从待转换清单移除"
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
                      );
                    })}
                  </div>
                </ScrollArea>
              )}
            </div>
          </TabsContent>
        </Tabs>

        {/* Full-bleed structured footer (neutralizes theme negative margins across all 6 themes) */}
        <DialogFooter className="mx-0 mb-0 shrink-0 flex-row flex-wrap items-center justify-between gap-2 rounded-none border-t border-border bg-muted/40 px-3.5 py-2.5 sm:justify-between sm:px-5">
          <div className="text-xs text-muted-foreground">
            {activeTab === "search" ? (
              <span>
                已选 <strong className="text-foreground">{selectedItems.length}</strong>
                <span className="hidden sm:inline">
                  {" "}
                  个器件{selectedItems.length > 0 ? `（新增 ${selectedNewCount} 个）` : ""}
                </span>
              </span>
            ) : activeTab === "queue" ? (
              <span>
                待生成 <strong className="text-foreground">{checkedQueueCount}</strong> /{" "}
                {queueItems.length} 个
              </span>
            ) : (
              <span>
                待转换清单{" "}
                <strong className="text-foreground">{queueCount}</strong> 个
              </span>
            )}
          </div>
          <div className="flex items-center gap-1.5 sm:gap-2">
            <Button
              type="button"
              size="sm"
              variant="outline"
              onClick={() => onOpenChange(false)}
            >
              关闭
            </Button>
            {activeTab === "search" && (
              <>
                <Button
                  type="button"
                  size="sm"
                  disabled={selectedNewCount === 0}
                  onClick={() => handleConfirmBatchAdd(false)}
                >
                  <span className="sm:hidden">
                    加入清单{selectedNewCount > 0 ? ` (+${selectedNewCount})` : ""}
                  </span>
                  <span className="hidden sm:inline">
                    批量加入待转换清单
                    {selectedNewCount > 0 ? ` (+${selectedNewCount})` : ""}
                  </span>
                </Button>
                <Button
                  type="button"
                  size="sm"
                  variant="secondary"
                  disabled={selectedItems.length === 0}
                  onClick={() => handleConfirmBatchAdd(true)}
                >
                  加入并生成
                </Button>
              </>
            )}
            {activeTab === "batch" && queueCount > 0 && (
              <Button
                type="button"
                size="sm"
                variant="secondary"
                onClick={() => setActiveTab("queue")}
              >
                查看清单 ({queueCount})
              </Button>
            )}
            {activeTab === "queue" && (
              <Button
                type="button"
                size="sm"
                disabled={checkedQueueCount === 0}
                onClick={onGenerateQueue}
              >
                <IconPlaceholder
                  lucide="Download"
                  hugeicons="Download01Icon"
                  remixicon="RiDownloadLine"
                  className="size-3.5"
                />
                <span>
                  生成封装库{checkedQueueCount > 0 ? ` (${checkedQueueCount})` : ""}
                </span>
              </Button>
            )}
          </div>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
