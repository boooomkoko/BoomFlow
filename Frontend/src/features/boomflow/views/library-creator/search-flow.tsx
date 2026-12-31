import { useCallback, useEffect, useMemo, useState } from "react";
import { toast } from "sonner";
import { IconPlaceholder } from "@/components/ui/icons/icon-placeholder";
import { Alert, AlertDescription } from "@/components/ui/alert";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import {
  Card,
  CardAction,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from "@/components/ui/card";
import { Checkbox } from "@/components/ui/checkbox";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { ScrollArea } from "@/components/ui/scroll-area";
import {
  Empty,
  EmptyDescription,
  EmptyHeader,
  EmptyMedia,
  EmptyTitle,
} from "@/components/ui/empty";
import {
  InputGroup,
  InputGroupAddon,
  InputGroupButton,
  InputGroupInput,
} from "@/components/ui/input-group";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { boomflowApi } from "@/features/boomflow/api/boomflow-api";
import {
  COMPACT_WINDOW_WIDTH,
  SHADCN_ITEM_RADIUS,
  SHADCN_PANEL_RADIUS,
} from "@/features/boomflow/constants";
import { CadencePathWarningBanner } from "@/features/boomflow/components/cadence-path-warning-banner";
import { ToolActionLayout } from "@/features/boomflow/components/tool-action-layout";
import { useAppStore } from "@/features/boomflow/store";
import {
  CADENCE_PATH_RULE_HINT_ZH,
  checkCadencePathSafety,
  formatCadencePathWarning,
  getLogicalWindowWidth,
} from "@/features/boomflow/utils";
import { cn } from "@/lib/utils";
import type {
  ExternalComponentSearchResult,
  LcscComponentIr,
  LcscModel3dMesh,
  LcscProgressEvent,
} from "@/features/boomflow/types";
import { LcscSymbolPreviewSvg } from "./lcsc-symbol-preview-svg";
import { LcscFootprintPreviewSvg } from "./lcsc-footprint-preview-svg";
import { LcscModel3dPreview } from "./lcsc-model-3d-preview";
import { LcscPhotoPreview } from "./lcsc-photo-preview";
import { LcscAdvancedSearchDialog } from "./lcsc-advanced-search-dialog";
import { LcscQuickPreviewDialog } from "./lcsc-quick-preview-dialog";
import { LcscGenerateDialog } from "./lcsc-generate-dialog";
import { LcscProgressPanel, type LcscStageId } from "./lcsc-progress-panel";
import {
  buildQuickPlaceGeneratePayload,
  hasConfiguredOutputTarget,
  loadLcscPrefs,
  resolveDatasheetDir,
  saveLcscPrefs,
  type LcscPersistedPrefs,
} from "./lcsc-prefs";

interface QueueEntry {
  lcscCode: string;
  mpn: string;
  manufacturer: string;
  packageName: string;
  datasheetUrl: string;
  checked: boolean;
}

const QUICK_PLACE_STAGES: LcscStageId[] = ["fetch", "olb", "capture"];

export function SearchFlow() {
  const bridgeAvailable = useAppStore((s) => s.bridgeAvailable);
  const captureBridgeReady = useAppStore((s) =>
    Boolean(s.captureBridgeStatus?.bridgeReady)
  );
  const cadenceEnv = useAppStore((s) => s.cadenceEnv);
  const refreshCadenceEnv = useAppStore((s) => s.refreshCadenceEnv);
  const [query, setQuery] = useState("");
  const [results, setResults] = useState<ExternalComponentSearchResult[]>([]);
  const [loading, setLoading] = useState(false);
  const [searchFailed, setSearchFailed] = useState(false);
  const [searched, setSearched] = useState(false);

  // Results vs download queue tab
  const [activeTab, setActiveTab] = useState<"results" | "queue">("results");
  const [queue, setQueue] = useState<QueueEntry[]>([]);
  const [selectedResultCodes, setSelectedResultCodes] = useState<Set<string>>(() => new Set());
  const [advancedSearchOpen, setAdvancedSearchOpen] = useState(false);
  const [quickPreviewItem, setQuickPreviewItem] =
    useState<ExternalComponentSearchResult | null>(null);
  const [generateCodesOverride, setGenerateCodesOverride] = useState<string[] | null>(
    null
  );
  const [extraMetaByCode, setExtraMetaByCode] = useState<
    Record<string, { mpn: string; packageName: string }>
  >({});

  // Component IR preview cache (keyed by lcscCode)
  const [activePreviewCode, setActivePreviewCode] = useState<string | null>(null);
  const [previewCache, setPreviewCache] = useState<Record<string, LcscComponentIr>>({});
  const [previewLoadingCode, setPreviewLoadingCode] = useState<string | null>(null);
  const [previewError, setPreviewError] = useState<string | null>(null);

  // 3D OBJ mesh preview cache (keyed by stepModel.uuid)
  const [meshCache, setMeshCache] = useState<Record<string, LcscModel3dMesh>>({});
  const [meshLoadingUuid, setMeshLoadingUuid] = useState<string | null>(null);
  const [meshErrorByUuid, setMeshErrorByUuid] = useState<Record<string, string>>({});

  // Dialogs & Phase 3.1 quick place
  const [symbolUnitIndex, setSymbolUnitIndex] = useState(0);
  const [expandedPreview, setExpandedPreview] = useState<
    "photo" | "model3d" | "symbol" | "footprint" | null
  >(null);
  const [generateDialogOpen, setGenerateDialogOpen] = useState(false);
  const [quickPlacePathOpen, setQuickPlacePathOpen] = useState(false);
  const [quickPlaceTargetCode, setQuickPlaceTargetCode] = useState<string | null>(null);
  const [quickPlacePathMode, setQuickPlacePathMode] = useState<"new" | "append">("new");
  const [quickPlacePathValue, setQuickPlacePathValue] = useState("");
  const [quickPlacing, setQuickPlacing] = useState(false);
  const [quickPlaceProgress, setQuickPlaceProgress] =
    useState<LcscProgressEvent | null>(null);
  const [pdfLoading, setPdfLoading] = useState(false);

  useEffect(() => {
    void refreshCadenceEnv({ silent: true });
  }, [refreshCadenceEnv]);

  useEffect(() => {
    if (!quickPlacing) return;
    const unlisten = boomflowApi.onLcscProgress((entry) => {
      if (!entry || typeof entry !== "object") return;
      const evt = entry as LcscProgressEvent;
      if (evt.stage === "capture") {
        setQuickPlaceProgress({
          ...evt,
          percent: Math.max(85, evt.percent ?? 85),
        });
        return;
      }
      if (evt.stage === "done") {
        setQuickPlaceProgress({
          stage: "olb",
          current: 1,
          total: 1,
          percent: 82,
          lcscCode: evt.lcscCode,
          message: "原理图符号 (.olb) 编译完成，正在连接 OrCAD Capture...",
        });
        return;
      }
      const scaled = Math.max(2, Math.min(78, Math.round((evt.percent ?? 0) * 0.78)));
      setQuickPlaceProgress({
        ...evt,
        percent: scaled,
      });
    });
    return unlisten;
  }, [quickPlacing]);

  const loadPreview = useCallback(
    async (lcscCode: string, forceRefresh = false) => {
      const code = lcscCode.trim().toUpperCase();
      if (!code) return;
      setActivePreviewCode(code);
      setSymbolUnitIndex(0);
      setPreviewError(null);

      if (!forceRefresh && previewCache[code]) {
        return;
      }

      setPreviewLoadingCode(code);
      try {
        const ir = await boomflowApi.lcscFetchComponent({
          lcscCode: code,
          forceRefresh,
        });
        setPreviewCache((prev) => ({ ...prev, [code]: ir }));
      } catch (err: unknown) {
        const meta = (err as { meta?: { message?: string; detail?: string } })?.meta;
        const msg =
          meta?.message ||
          (err instanceof Error ? err.message : "加载立创器件封装数据失败");
        setPreviewError(msg);
      } finally {
        setPreviewLoadingCode((curr) => (curr === code ? null : curr));
      }
    },
    [previewCache]
  );

  const handleSearch = useCallback(async () => {
    const trimmed = query.trim();
    if (!trimmed) {
      toast.warning("请输入立创编号或型号关键词");
      return;
    }

    setLoading(true);
    setSearchFailed(false);
    setResults([]);
    setSearched(true);
    setActiveTab("results");

    try {
      const response = await boomflowApi.searchExternal({
        query: trimmed,
        sources: ["szlcsc"],
        limit: 20,
      });
      const list = (response.results ?? []).filter(
        (r) => r.source === "szlcsc" && Boolean(r.lcscCode)
      );
      setResults(list);
      setSelectedResultCodes(new Set());

      const firstLcsc = list[0];
      if (firstLcsc?.lcscCode) {
        void loadPreview(firstLcsc.lcscCode);
      }
    } catch (err: unknown) {
      const meta = (err as { meta?: { code?: string; message?: string } })?.meta;
      setSearchFailed(true);
      toast.error("搜索失败", {
        description: meta?.message ?? (err instanceof Error ? err.message : undefined),
      });
    } finally {
      setLoading(false);
    }
  }, [query, loadPreview]);

  const handleKeyDown = useCallback(
    (e: React.KeyboardEvent) => {
      if (e.key === "Enter" && !loading) {
        void handleSearch();
      }
    },
    [handleSearch, loading]
  );

  const toggleInQueue = useCallback(
    (result: ExternalComponentSearchResult) => {
      const code = result.lcscCode?.trim().toUpperCase();
      if (!code) return;
      setQueue((prev) => {
        if (prev.some((q) => q.lcscCode === code)) {
          return prev.filter((q) => q.lcscCode !== code);
        }
        return [
          ...prev,
          {
            lcscCode: code,
            mpn: result.mpn,
            manufacturer: result.manufacturer,
            packageName: result.packageName || "",
            datasheetUrl: result.datasheetUrl || "",
            checked: true,
          },
        ];
      });
      void loadPreview(code);
    },
    [loadPreview]
  );

  const queueCodeSet = useMemo(
    () => new Set(queue.map((q) => q.lcscCode)),
    [queue]
  );

  const handleBatchAddToQueue = useCallback(
    (
      items: ExternalComponentSearchResult[],
      options?: { openGenerate?: boolean; switchToQueue?: boolean }
    ) => {
      const seenInput = new Set<string>();
      const valid: Array<{ item: ExternalComponentSearchResult; code: string }> = [];
      for (const item of items) {
        const code = item.lcscCode?.trim().toUpperCase() || "";
        if (!code || seenInput.has(code)) continue;
        seenInput.add(code);
        valid.push({ item, code });
      }
      if (valid.length === 0) return 0;

      const targetSet = new Set(valid.map((v) => v.code));
      const newItems = valid.filter((v) => !queueCodeSet.has(v.code));
      const addedCount = newItems.length;
      const skippedCount = valid.length - addedCount;

      setQueue((prev) => {
        const existingSet = new Set(prev.map((q) => q.lcscCode));
        const next = prev.map((q) =>
          options?.openGenerate && targetSet.has(q.lcscCode)
            ? { ...q, checked: true }
            : q
        );
        for (const { item, code } of valid) {
          if (existingSet.has(code)) continue;
          existingSet.add(code);
          next.push({
            lcscCode: code,
            mpn: item.mpn || code,
            manufacturer: item.manufacturer || "",
            packageName: item.packageName || "",
            datasheetUrl: item.datasheetUrl || "",
            checked: true,
          });
        }
        return next;
      });

      if (addedCount > 0) {
        toast.success(
          skippedCount > 0
            ? `已批量加入 ${addedCount} 个器件到待转换清单（跳过 ${skippedCount} 个已在清单中）`
            : `已批量加入 ${addedCount} 个器件到待转换清单`
        );
      } else if (!options?.openGenerate) {
        toast.info("所选器件均已在待转换清单中");
      }

      if (options?.switchToQueue) {
        setActiveTab("queue");
      }
      if (options?.openGenerate) {
        setGenerateCodesOverride(null);
        setGenerateDialogOpen(true);
      }
      return addedCount;
    },
    [queueCodeSet]
  );

  const handleBatchAddCodesDirect = useCallback(
    (
      codes: string[],
      options?: { openGenerate?: boolean; switchToQueue?: boolean }
    ) => {
      const normalized = Array.from(
        new Set(codes.map((c) => c.trim().toUpperCase()).filter(Boolean))
      );
      if (normalized.length === 0) return 0;

      const targetSet = new Set(normalized);
      const addedCount = normalized.filter((c) => !queueCodeSet.has(c)).length;
      const skippedCount = normalized.length - addedCount;

      setQueue((prev) => {
        const existingSet = new Set(prev.map((q) => q.lcscCode));
        const next = prev.map((q) =>
          options?.openGenerate && targetSet.has(q.lcscCode)
            ? { ...q, checked: true }
            : q
        );
        for (const code of normalized) {
          if (existingSet.has(code)) continue;
          existingSet.add(code);
          next.push({
            lcscCode: code,
            mpn: code,
            manufacturer: "",
            packageName: "",
            datasheetUrl: "",
            checked: true,
          });
        }
        return next;
      });

      if (addedCount > 0) {
        toast.success(
          skippedCount > 0
            ? `已直接加入 ${addedCount} 个立创编号到待转换清单（跳过 ${skippedCount} 个重复）`
            : `已直接加入 ${addedCount} 个立创编号到待转换清单`
        );
      } else if (!options?.openGenerate) {
        toast.info("这些编号均已在待转换清单中");
      }

      if (options?.switchToQueue) {
        setActiveTab("queue");
      }
      if (options?.openGenerate) {
        setGenerateCodesOverride(null);
        setGenerateDialogOpen(true);
      }
      return addedCount;
    },
    [queueCodeSet]
  );

  const toggleResultSelect = useCallback((code: string) => {
    const norm = code.trim().toUpperCase();
    if (!norm) return;
    setSelectedResultCodes((prev) => {
      const next = new Set(prev);
      if (next.has(norm)) {
        next.delete(norm);
      } else {
        next.add(norm);
      }
      return next;
    });
  }, []);

  const toggleAllResultsSelect = useCallback(
    (checked: boolean) => {
      if (!checked) {
        setSelectedResultCodes(new Set());
        return;
      }
      setSelectedResultCodes(
        new Set(
          results
            .map((r) => r.lcscCode?.trim().toUpperCase() || "")
            .filter(Boolean)
        )
      );
    },
    [results]
  );

  const handleBatchAddMainResults = useCallback(() => {
    const targetItems =
      selectedResultCodes.size > 0
        ? results.filter((r) =>
            selectedResultCodes.has(r.lcscCode?.trim().toUpperCase() || "")
          )
        : results;
    handleBatchAddToQueue(targetItems, { switchToQueue: false });
    setSelectedResultCodes(new Set());
  }, [handleBatchAddToQueue, results, selectedResultCodes]);

  const handleSyncFromAdvancedSearch = useCallback(
    (syncedQuery: string, syncedResults: ExternalComponentSearchResult[]) => {
      setQuery(syncedQuery);
      setResults(syncedResults);
      setSelectedResultCodes(new Set());
      setSearched(true);
      setSearchFailed(false);
    },
    []
  );

  const handlePreviewFromAdvancedSearch = useCallback(
    (item: ExternalComponentSearchResult) => {
      const code = item.lcscCode?.trim().toUpperCase();
      if (!code) return;
      setExtraMetaByCode((prev) => ({
        ...prev,
        [code]: { mpn: item.mpn || code, packageName: item.packageName || "" },
      }));
      setQuickPreviewItem(item);
      void loadPreview(code);
    },
    [loadPreview]
  );

  const handleExportSingleFromPreview = useCallback(
    (item: ExternalComponentSearchResult) => {
      const code = item.lcscCode?.trim().toUpperCase();
      if (!code) return;
      setExtraMetaByCode((prev) => ({
        ...prev,
        [code]: { mpn: item.mpn || code, packageName: item.packageName || "" },
      }));
      setGenerateCodesOverride([code]);
      setGenerateDialogOpen(true);
    },
    []
  );

  const removeFromQueue = useCallback((code: string) => {
    setQueue((prev) => prev.filter((item) => item.lcscCode !== code));
  }, []);

  const clearQueue = useCallback(() => {
    setQueue([]);
  }, []);

  const toggleQueueCheck = useCallback((code: string, checked: boolean) => {
    setQueue((prev) =>
      prev.map((item) =>
        item.lcscCode === code ? { ...item, checked } : item
      )
    );
  }, []);

  const toggleAllQueue = useCallback((checked: boolean) => {
    setQueue((prev) => prev.map((item) => ({ ...item, checked })));
  }, []);

  const handleOpenDatasheet = useCallback(
    async (lcscCode: string, symbolName: string, url: string) => {
      if (!url) {
        toast.warning("该器件暂无数据手册链接");
        return;
      }
      if (pdfLoading) return;

      let prefs = loadLcscPrefs();
      let targetDir = resolveDatasheetDir(prefs);
      if (!targetDir) {
        toast.info("请先选择封装库保存目录，数据手册将保存到该路径下的 Datasheet 文件夹");
        const picked = await boomflowApi.pickDirectory();
        if (!picked) {
          return;
        }
        const safety = checkCadencePathSafety(picked);
        if (!safety.safe) {
          toast.warning(formatCadencePathWarning(safety, "封装库保存目录"), {
            duration: 6000,
          });
        }
        prefs = { ...prefs, outputDir: picked };
        saveLcscPrefs(prefs);
        targetDir = resolveDatasheetDir(prefs);
        if (!targetDir) return;
      }

      setPdfLoading(true);
      const toastId = toast.loading(`正在保存 ${lcscCode} 数据手册到封装库路径...`);
      try {
        const res = await boomflowApi.lcscOpenDatasheet({
          lcscCode,
          symbolName,
          datasheetUrl: url,
          targetDir,
        });
        toast.success("已打开数据手册", {
          id: toastId,
          description: res.localPath,
        });
        await boomflowApi.openLocalPath({ path: res.localPath });
      } catch (err: unknown) {
        const meta = (err as { meta?: { code?: string; message?: string; detail?: string } })?.meta;
        if (meta?.code === "LCSC_DATASHEET_NOT_PDF") {
          toast.info("该数据手册为网页链接，已在浏览器中打开", { id: toastId });
          window.open(url, "_blank", "noopener,noreferrer");
        } else {
          toast.error(meta?.message || "打开数据手册失败", {
            id: toastId,
            description: meta?.detail || (err instanceof Error ? err.message : undefined),
          });
        }
      } finally {
        setPdfLoading(false);
      }
    },
    [pdfLoading]
  );

  const checkedCodes = useMemo(
    () => queue.filter((q) => q.checked).map((q) => q.lcscCode),
    [queue]
  );
  const targetGenerateCodes = useMemo(
    () =>
      checkedCodes.length > 0
        ? checkedCodes
        : activePreviewCode
          ? [activePreviewCode]
          : [],
    [checkedCodes, activePreviewCode]
  );

  const componentMetaByCode = useMemo(() => {
    const map: Record<string, { mpn: string; packageName: string }> = {
      ...extraMetaByCode,
    };
    for (const r of results) {
      const code = r.lcscCode?.trim().toUpperCase();
      if (code) {
        map[code] = { mpn: r.mpn || "", packageName: r.packageName || "" };
      }
    }
    for (const q of queue) {
      const code = q.lcscCode.trim().toUpperCase();
      if (code) {
        map[code] = { mpn: q.mpn || "", packageName: q.packageName || "" };
      }
    }
    return map;
  }, [extraMetaByCode, queue, results]);

  const quickPlaceCode = activePreviewCode || checkedCodes[0] || null;

  const executeQuickGenerateAndPlace = useCallback(
    async (code: string, prefs: LcscPersistedPrefs) => {
      if (quickPlacing) return;
      setQuickPlacing(true);
      setQuickPlaceProgress({
        stage: "init",
        current: 0,
        total: 1,
        percent: 3,
        lcscCode: code,
        message: `正在准备下载 ${code} 并生成原理图符号 (.olb)...`,
      });
      const toastId = toast.loading(`正在生成 ${code} 原理图符号 (.olb) 并准备放入 Capture...`);
      try {
        const payload = buildQuickPlaceGeneratePayload(code, prefs, cadenceEnv?.root);
        const res = await boomflowApi.lcscGenerateCadenceLib(payload);
        const first = res.components[0];
        const resolvedOlbPath = first?.olbPath || res.olbPath;
        if (
          !resolvedOlbPath ||
          !first ||
          first.olbStatus === "failed" ||
          first.olbStatus === "fallback_edif"
        ) {
          const warnMsg = res.warnings[0] || "";
          const isLockedInCapture = warnMsg.includes("正在 OrCAD Capture 中打开");
          toast.error(
            isLockedInCapture
              ? "目标 .olb 正在 Capture 中打开"
              : "未能生成可用 .olb 原理图库",
            {
              id: toastId,
              description:
                warnMsg || "请点击「生成封装库」检查本机 Cadence 路径配置。",
            }
          );
          return;
        }

        setQuickPlaceProgress({
          stage: "capture",
          current: 1,
          total: 1,
          percent: 84,
          lcscCode: code,
          message: `正在连接 OrCAD Capture 加载 ${first.symbolName}...`,
        });
        toast.info(
          `已调起 OrCAD Capture 放置 ${first.symbolName}，请切换到原理图点击放置（多 Part 器件将自动切换下一 Part，Esc 结束）`,
          { id: toastId }
        );
        const placeRes = await boomflowApi.lcscPlaceInCapture({
          olbPath: resolvedOlbPath,
          symbolName: first.symbolName,
          lcscCode: code,
        });
        if (placeRes.placed === false) {
          toast.info(`已取消放置：${first.symbolName}`);
        } else {
          toast.success(
            `已进入 OrCAD Capture 交互放置：${first.symbolName}（点击放置后自动切换下一 Part，Esc 结束）`
          );
        }
      } catch (err: unknown) {
        const meta = (err as { meta?: { message?: string; detail?: string } })?.meta;
        toast.error(meta?.message || "生成并放置到 Capture 失败", {
          id: toastId,
          description:
            meta?.detail || (err instanceof Error ? err.message : undefined),
        });
      } finally {
        setQuickPlacing(false);
        setQuickPlaceProgress(null);
      }
    },
    [quickPlacing, cadenceEnv?.root]
  );

  const handleQuickGenerateAndPlace = useCallback(
    async (codeOverride?: string) => {
      const targetCode =
        (codeOverride ?? quickPlaceCode)?.trim().toUpperCase() || null;
      if (!targetCode || quickPlacing) return;
      if (!captureBridgeReady) {
        toast.info("请先启动 OrCAD Capture 并打开原理图页面");
        return;
      }

      const prefs = loadLcscPrefs();
      if (!hasConfiguredOutputTarget(prefs)) {
        setQuickPlaceTargetCode(targetCode);
        setQuickPlacePathMode(prefs.mode);
        setQuickPlacePathValue(
          prefs.mode === "append" ? prefs.appendOlbFile : prefs.outputDir
        );
        setQuickPlacePathOpen(true);
        return;
      }

      const configuredPath =
        prefs.mode === "append"
          ? prefs.appendOlbFile.trim() || prefs.appendPcbDir.trim()
          : prefs.outputDir.trim();
      const configuredSafety = checkCadencePathSafety(configuredPath);
      if (!configuredSafety.safe) {
        toast.warning(
          formatCadencePathWarning(
            configuredSafety,
            prefs.mode === "append" ? "目标原理图库路径" : "封装库输出目录"
          ),
          { duration: 6000 }
        );
      }

      await executeQuickGenerateAndPlace(targetCode, prefs);
    },
    [quickPlaceCode, quickPlacing, captureBridgeReady, executeQuickGenerateAndPlace]
  );

  const quickPlacePathSafety = useMemo(
    () => checkCadencePathSafety(quickPlacePathValue),
    [quickPlacePathValue]
  );

  const handlePickQuickPlacePath = useCallback(async () => {
    const picked =
      quickPlacePathMode === "append"
        ? await boomflowApi.pickOlbFile()
        : await boomflowApi.pickDirectory();
    if (picked) {
      setQuickPlacePathValue(picked);
      const safety = checkCadencePathSafety(picked);
      if (!safety.safe) {
        toast.warning(
          formatCadencePathWarning(
            safety,
            quickPlacePathMode === "append" ? "目标 .olb 文件" : "封装库输出目录"
          ),
          { duration: 6000 }
        );
      }
    }
  }, [quickPlacePathMode]);

  const handleConfirmQuickPlacePath = useCallback(async () => {
    const trimmed = quickPlacePathValue.trim();
    const targetCode = quickPlaceTargetCode;
    if (!trimmed || !targetCode) return;

    const safety = checkCadencePathSafety(trimmed);
    if (!safety.safe) {
      toast.warning(
        formatCadencePathWarning(
          safety,
          quickPlacePathMode === "append" ? "目标 .olb 文件" : "封装库输出目录"
        ),
        { duration: 6000 }
      );
    }

    const latest = loadLcscPrefs();
    const nextPrefs: LcscPersistedPrefs =
      quickPlacePathMode === "append"
        ? { ...latest, mode: "append", appendOlbFile: trimmed }
        : { ...latest, mode: "new", outputDir: trimmed };
    saveLcscPrefs(nextPrefs);
    setQuickPlacePathOpen(false);
    setQuickPlaceTargetCode(null);

    if (!captureBridgeReady) {
      toast.info("已保存输出路径，请先启动 OrCAD Capture 并打开原理图页面");
      return;
    }
    await executeQuickGenerateAndPlace(targetCode, nextPrefs);
  }, [
    quickPlacePathValue,
    quickPlaceTargetCode,
    quickPlacePathMode,
    captureBridgeReady,
    executeQuickGenerateAndPlace,
  ]);

  const allQueueChecked = queue.length > 0 && checkedCodes.length === queue.length;
  const activePreviewIr = activePreviewCode ? previewCache[activePreviewCode] : null;
  const activeStepUuid = activePreviewIr?.stepModel?.uuid ?? null;
  const active3dMesh = activeStepUuid ? meshCache[activeStepUuid] ?? null : null;
  const active3dError = activeStepUuid ? meshErrorByUuid[activeStepUuid] ?? null : null;

  useEffect(() => {
    const code = activePreviewIr?.lcscCode;
    const uuid = activePreviewIr?.stepModel?.uuid;
    if (!code || !uuid || meshCache[uuid] || meshErrorByUuid[uuid]) {
      return;
    }
    let cancelled = false;
    queueMicrotask(() => {
      if (!cancelled) setMeshLoadingUuid(uuid);
    });
    boomflowApi
      .lcscFetch3dMesh({ lcscCode: code, modelUuid: uuid })
      .then((mesh) => {
        if (!cancelled) {
          setMeshCache((prev) => ({ ...prev, [uuid]: mesh }));
        }
      })
      .catch((err: unknown) => {
        if (!cancelled) {
          const msg =
            (err as { meta?: { message?: string } })?.meta?.message ||
            (err instanceof Error ? err.message : "3D 预览加载失败");
          setMeshErrorByUuid((prev) => ({ ...prev, [uuid]: msg }));
        }
      })
      .finally(() => {
        if (!cancelled) {
          setMeshLoadingUuid((curr) => (curr === uuid ? null : curr));
        }
      });
    return () => {
      cancelled = true;
    };
  }, [activePreviewIr?.lcscCode, activePreviewIr?.stepModel?.uuid, meshCache, meshErrorByUuid]);

  const allResultsSelected =
    results.length > 0 && selectedResultCodes.size === results.length;
  const unqueuedResultsCount = useMemo(
    () =>
      results.filter((r) => {
        const c = r.lcscCode?.trim().toUpperCase() || "";
        return Boolean(c) && !queueCodeSet.has(c);
      }).length,
    [results, queueCodeSet]
  );
  const selectedUnqueuedResultsCount = useMemo(() => {
    if (selectedResultCodes.size === 0) return unqueuedResultsCount;
    let cnt = 0;
    for (const c of selectedResultCodes) {
      if (!queueCodeSet.has(c)) cnt += 1;
    }
    return cnt;
  }, [selectedResultCodes, queueCodeSet, unqueuedResultsCount]);

  const isLoadingActivePreview = Boolean(
    previewLoadingCode && previewLoadingCode === activePreviewCode
  );
  const quickPreviewCode =
    quickPreviewItem?.lcscCode?.trim().toUpperCase() || null;
  const quickPreviewIr = quickPreviewCode
    ? previewCache[quickPreviewCode] ?? null
    : null;
  const quickPreviewStepUuid = quickPreviewIr?.stepModel?.uuid ?? null;
  const quickPreviewMesh = quickPreviewStepUuid
    ? meshCache[quickPreviewStepUuid] ?? null
    : null;
  const quickPreviewMeshError = quickPreviewStepUuid
    ? meshErrorByUuid[quickPreviewStepUuid] ?? null
    : null;
  const totalSymbolPins = activePreviewIr
    ? activePreviewIr.symbol.units.reduce((acc, u) => acc + u.pins.length, 0)
    : 0;

  const footerActions = (
    <div className="space-y-2">
      {quickPlacing && quickPlaceProgress && (
        <LcscProgressPanel
          progress={quickPlaceProgress}
          stages={QUICK_PLACE_STAGES}
          className="bg-muted/35"
        />
      )}
      <div className="flex items-center gap-2">
        <Button
          type="button"
          variant="outline"
          className="flex-1"
          disabled={!quickPlaceCode || !captureBridgeReady || quickPlacing}
          title={
            !quickPlaceCode
              ? "请先选择器件"
              : captureBridgeReady
                ? `仅生成 ${quickPlaceCode} 原理图符号 (.olb) 并直接放入当前 OrCAD 原理图（不编译 PCB 封装与 3D）`
                : "请先启动 OrCAD Capture 并打开原理图页面"
          }
          onClick={() => void handleQuickGenerateAndPlace()}
        >
          {quickPlacing ? (
            <IconPlaceholder
              lucide="Loader2"
              hugeicons="Loading01Icon"
              remixicon="RiLoader4Line"
              className="animate-spin"
            />
          ) : (
            <IconPlaceholder
              lucide="Component"
              hugeicons="Chip01Icon"
              remixicon="RiCpuLine"
            />
          )}
          <span>{quickPlacing ? "处理中..." : "放入 Capture"}</span>
        </Button>
        <Button
          type="button"
          className="flex-1"
          disabled={targetGenerateCodes.length === 0 || quickPlacing}
          onClick={() => {
            setGenerateCodesOverride(null);
            setGenerateDialogOpen(true);
          }}
        >
          <IconPlaceholder
            lucide="Download"
            hugeicons="Download01Icon"
            remixicon="RiDownloadLine"
          />
          <span>
            生成封装库
            {targetGenerateCodes.length > 1
              ? ` (${targetGenerateCodes.length})`
              : ""}
          </span>
        </Button>
      </div>
    </div>
  );

  const handleOpenAdvancedSearch = useCallback(() => {
    setAdvancedSearchOpen(true);
    const currentWidth = getLogicalWindowWidth();
    if (currentWidth < 768) {
      const canToggleToWide =
        bridgeAvailable && currentWidth <= COMPACT_WINDOW_WIDTH + 80;
      toast.info("建议宽屏使用", {
        id: "lcsc-advanced-search-wide-tip",
        description: canToggleToWide
          ? "当前窗口较窄，切换至宽屏模式可左右分栏浏览筛选与搜索结果。"
          : "当前窗口较窄，拉宽窗口至 768px 以上可启用左右分栏工作台。",
        action: canToggleToWide
          ? {
              label: "切换宽屏",
              onClick: () => {
                void useAppStore.getState().toggleWindowWidth();
              },
            }
          : undefined,
      });
    }
  }, [bridgeAvailable]);

  return (
    <ToolActionLayout contentClassName="space-y-4" actions={footerActions}>
      {/* Search Bar (matches BoomFlow HomeView InputGroup + Button height) */}
      <div className="flex items-center gap-2">
        <InputGroup className="flex-1">
          <InputGroupAddon>
            <IconPlaceholder
              lucide="SearchIcon"
              hugeicons="Search01Icon"
              remixicon="RiSearchLine"
            />
          </InputGroupAddon>
          <InputGroupInput
            placeholder="搜索立创型号或编号，如 C207642（逗号可批量）"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            onKeyDown={handleKeyDown}
            disabled={loading}
          />
          {query && !loading && (
            <InputGroupAddon align="inline-end">
              <InputGroupButton
                variant="ghost"
                size="icon-xs"
                onClick={() => setQuery("")}
                title="清空"
              >
                <IconPlaceholder
                  lucide="X"
                  hugeicons="Cancel01Icon"
                  remixicon="RiCloseLine"
                />
              </InputGroupButton>
            </InputGroupAddon>
          )}
        </InputGroup>
        <Button
          type="button"
          variant={targetGenerateCodes.length > 0 ? "secondary" : "default"}
          onClick={() => void handleSearch()}
          disabled={loading}
          className="shrink-0"
        >
          {loading ? (
            <IconPlaceholder
              lucide="Loader2"
              hugeicons="Loading01Icon"
              remixicon="RiLoader4Line"
              className="animate-spin"
            />
          ) : (
            "搜索"
          )}
        </Button>
        <Button
          type="button"
          variant="outline"
          onClick={handleOpenAdvancedSearch}
          disabled={loading}
          className="shrink-0 gap-1"
          title="高级搜索、多维度筛选与 BOM 批量编号导入"
        >
          <IconPlaceholder
            lucide="SlidersHorizontal"
            hugeicons="SlidersHorizontalIcon"
            remixicon="RiEqualizerLine"
            className="size-3.5"
          />
          <span className="hidden sm:inline">高级搜索</span>
        </Button>
      </div>

      {/* Main Content: 1-column on BoomFlow's standard narrow window, 2-column on wide screens */}
      <div className="grid grid-cols-1 gap-4 lg:grid-cols-12">
        {/* Results & Download Queue Card */}
        <Card size="sm" className="lg:col-span-6">
          <Tabs
            value={activeTab}
            onValueChange={(v) => setActiveTab(v as "results" | "queue")}
            className="flex flex-1 flex-col"
          >
            <CardHeader className="pb-2">
              <TabsList className="grid w-full grid-cols-2">
                <TabsTrigger value="results" className="gap-1.5">
                  <span>搜索结果</span>
                  {results.length > 0 && (
                    <Badge variant="secondary" className="h-4 px-1.5 text-[10px]">
                      {results.length}
                    </Badge>
                  )}
                </TabsTrigger>
                <TabsTrigger value="queue" className="gap-1.5">
                  <span>待转换清单</span>
                  {queue.length > 0 && (
                    <Badge variant="secondary" className="h-4 px-1.5 text-[10px]">
                      {queue.length}
                    </Badge>
                  )}
                </TabsTrigger>
              </TabsList>
            </CardHeader>

            <CardContent className="flex-1 pt-0">
              {/* Tab 1: Search Results */}
              <TabsContent value="results" className="mt-0">
                {loading && (
                  <div className="flex items-center justify-center gap-2 py-10 text-xs text-muted-foreground">
                    <IconPlaceholder
                      lucide="Loader2"
                      hugeicons="Loading01Icon"
                      remixicon="RiLoader4Line"
                      className="size-4 animate-spin"
                    />
                    <span>正在搜索立创商城...</span>
                  </div>
                )}

                {!loading && !searched && (
                  <Empty className="py-8">
                    <EmptyHeader>
                      <EmptyMedia variant="icon">
                        <IconPlaceholder
                          lucide="SearchIcon"
                          hugeicons="Search01Icon"
                          remixicon="RiSearchLine"
                        />
                      </EmptyMedia>
                      <EmptyTitle className="text-sm">搜索立创商城器件</EmptyTitle>
                      <EmptyDescription className="text-xs">
                        支持型号、关键词或立创编号（如 C165948、SY8368），多个编号可用逗号分隔。
                      </EmptyDescription>
                    </EmptyHeader>
                  </Empty>
                )}

                {!loading && searched && searchFailed && (
                  <Alert variant="destructive" className="my-2">
                    <AlertDescription className="text-xs">
                      立创商城搜索请求失败，请检查网络连接后重试。
                    </AlertDescription>
                  </Alert>
                )}

                {!loading && searched && !searchFailed && results.length === 0 && (
                  <Empty className="py-8">
                    <EmptyHeader>
                      <EmptyTitle className="text-sm">未找到匹配器件</EmptyTitle>
                      <EmptyDescription className="text-xs">
                        尝试输入完整的立创编号（以 C 开头）或缩短型号关键词。
                      </EmptyDescription>
                    </EmptyHeader>
                  </Empty>
                )}

                {!loading && results.length > 0 && (
                  <div className="space-y-2">
                    <div className="flex flex-wrap items-center justify-between gap-1.5 border-b pb-2 text-xs">
                      <label className="flex cursor-pointer items-center gap-1.5 font-medium">
                        <Checkbox
                          checked={allResultsSelected}
                          onCheckedChange={(v) => toggleAllResultsSelect(Boolean(v))}
                        />
                        <span>
                          {selectedResultCodes.size > 0
                            ? `已选 ${selectedResultCodes.size}/${results.length}`
                            : `全选 (${results.length})`}
                        </span>
                      </label>
                      <div className="flex items-center gap-1">
                        <Button
                          type="button"
                          size="xs"
                          variant="secondary"
                          disabled={selectedUnqueuedResultsCount === 0}
                          onClick={handleBatchAddMainResults}
                        >
                          {selectedResultCodes.size > 0
                            ? `批量加入清单 (+${selectedUnqueuedResultsCount})`
                            : `全部加入清单 (+${unqueuedResultsCount})`}
                        </Button>
                        <Button
                          type="button"
                          size="xs"
                          variant="outline"
                          onClick={handleOpenAdvancedSearch}
                          title="打开高级筛选弹窗进一步按类目、3D、基础库、库存筛选"
                        >
                          筛选
                        </Button>
                      </div>
                    </div>

                    <ScrollArea
                      className="-ml-0.5 -mr-2.5"
                      viewportClassName="max-h-[clamp(220px,34vh,520px)] lg:max-h-[clamp(340px,54vh,720px)] [&>div]:!block"
                    >
                      <div className="space-y-2 p-0.5 pr-2.5">
                      {results.map((result, idx) => {
                        const code = result.lcscCode?.toUpperCase() || "";
                        const inQueue = Boolean(code && queueCodeSet.has(code));
                        const isChecked = Boolean(code && selectedResultCodes.has(code));
                        const isSelected = Boolean(code && activePreviewCode === code);

                        return (
                          <div
                            key={`${code}-${idx}`}
                            role="button"
                            tabIndex={0}
                            onClick={() => code && void loadPreview(code)}
                            onKeyDown={(e) => {
                              if ((e.key === "Enter" || e.key === " ") && code) {
                                e.preventDefault();
                                void loadPreview(code);
                              }
                            }}
                            className={cn(
                              "flex items-start gap-2 border p-2.5 transition-colors cursor-pointer outline-none focus-visible:ring-2 focus-visible:ring-ring",
                              SHADCN_ITEM_RADIUS,
                              isSelected
                                ? "border-primary/50 bg-accent/40"
                                : "border-border/80 hover:bg-muted/40"
                            )}
                          >
                            <div
                              className="pt-0.5"
                              onClick={(e) => e.stopPropagation()}
                            >
                              <Checkbox
                                checked={isChecked}
                                onCheckedChange={() => code && toggleResultSelect(code)}
                              />
                            </div>
                            <div className="min-w-0 flex-1">
                              <div className="flex items-center justify-between gap-2">
                                <div className="flex min-w-0 flex-wrap items-center gap-1.5">
                                  <span className="truncate text-sm font-medium">
                                    {result.mpn}
                                  </span>
                                  <Badge
                                    variant="secondary"
                                    className="shrink-0 font-mono text-[10px] font-normal"
                                  >
                                    {code}
                                  </Badge>
                                  {result.has3dModel && (
                                    <Badge
                                      variant="outline"
                                      className="shrink-0 text-[10px] font-normal text-emerald-700 dark:text-emerald-400"
                                    >
                                      3D
                                    </Badge>
                                  )}
                                  {result.partClass === "Basic Part" && (
                                    <Badge
                                      variant="outline"
                                      className="shrink-0 text-[10px] font-normal text-blue-700 dark:text-blue-400"
                                    >
                                      基础库
                                    </Badge>
                                  )}
                                </div>
                                <Button
                                  type="button"
                                  size="xs"
                                  variant={inQueue ? "secondary" : "outline"}
                                  onClick={(e) => {
                                    e.stopPropagation();
                                    toggleInQueue(result);
                                  }}
                                  className="shrink-0"
                                >
                                  {inQueue ? "已加入" : "+ 清单"}
                                </Button>
                              </div>

                              <div className="mt-1 flex flex-wrap items-center gap-x-2 gap-y-0.5 text-xs text-muted-foreground">
                                {result.packageName && (
                                  <span className="truncate font-mono text-[11px] text-foreground/80">
                                    {result.packageName}
                                  </span>
                                )}
                                {result.manufacturer && (
                                  <span className="truncate">{result.manufacturer}</span>
                                )}
                                {typeof result.price === "number" && (
                                  <span>¥{result.price.toFixed(4)}</span>
                                )}
                                {typeof result.stock === "number" && (
                                  <span>库存 {result.stock.toLocaleString()}</span>
                                )}
                              </div>

                              {result.description && (
                                <p className="mt-1 line-clamp-1 text-xs text-muted-foreground/80">
                                  {result.description}
                                </p>
                              )}
                            </div>
                          </div>
                        );
                      })}
                      </div>
                    </ScrollArea>
                  </div>
                )}
              </TabsContent>

              {/* Tab 2: Download Queue */}
              <TabsContent value="queue" className="mt-0">
                {queue.length === 0 ? (
                  <Empty className="py-8">
                    <EmptyHeader>
                      <EmptyMedia variant="icon">
                        <IconPlaceholder
                          lucide="Package"
                          hugeicons="PackageIcon"
                          remixicon="RiArchiveLine"
                        />
                      </EmptyMedia>
                      <EmptyTitle className="text-sm">待转换清单为空</EmptyTitle>
                      <EmptyDescription className="text-xs">
                        在「搜索结果」中勾选器件批量加入，或点顶部「高级搜索」按条件筛选 / 批量粘贴 BOM 立创编号导入。
                      </EmptyDescription>
                    </EmptyHeader>
                  </Empty>
                ) : (
                  <div className="space-y-2">
                    <div className="flex items-center justify-between border-b pb-2 text-xs">
                      <label className="flex cursor-pointer items-center gap-2 font-medium">
                        <Checkbox
                          checked={allQueueChecked}
                          onCheckedChange={(v) => toggleAllQueue(Boolean(v))}
                        />
                        <span>
                          全选 ({checkedCodes.length}/{queue.length})
                        </span>
                      </label>
                      <Button
                        type="button"
                        variant="ghost"
                        size="xs"
                        onClick={clearQueue}
                      >
                        清空
                      </Button>
                    </div>

                    <ScrollArea
                      className="-ml-0.5 -mr-2.5"
                      viewportClassName="max-h-[clamp(220px,34vh,520px)] lg:max-h-[clamp(340px,54vh,720px)] [&>div]:!block"
                    >
                      <div className="space-y-1.5 p-0.5 pr-2.5">
                      {queue.map((item) => {
                        const cached = previewCache[item.lcscCode];
                        const isSelected = activePreviewCode === item.lcscCode;
                        return (
                          <div
                            key={item.lcscCode}
                            onClick={() => void loadPreview(item.lcscCode)}
                            className={cn(
                              "flex cursor-pointer items-center gap-2 border px-2.5 py-2 transition-colors",
                              SHADCN_ITEM_RADIUS,
                              isSelected
                                ? "border-primary/50 bg-accent/40"
                                : "border-border/70 hover:bg-muted/40"
                            )}
                          >
                            <div onClick={(e) => e.stopPropagation()}>
                              <Checkbox
                                checked={item.checked}
                                onCheckedChange={(v) =>
                                  toggleQueueCheck(item.lcscCode, Boolean(v))
                                }
                              />
                            </div>
                            <div className="min-w-0 flex-1">
                              <div className="flex items-center gap-1.5">
                                <span className="truncate text-xs font-medium">
                                  {cached?.mpn || item.mpn}
                                </span>
                                <span className="shrink-0 font-mono text-[11px] text-muted-foreground">
                                  {item.lcscCode}
                                </span>
                              </div>
                              <p className="truncate text-[11px] text-muted-foreground">
                                {cached?.footprintName || item.packageName || "-"}
                              </p>
                            </div>
                            <Button
                              type="button"
                              variant="ghost"
                              size="icon-xs"
                              title="移除"
                              onClick={(e) => {
                                e.stopPropagation();
                                removeFromQueue(item.lcscCode);
                              }}
                            >
                              <IconPlaceholder
                                lucide="X"
                                hugeicons="Cancel01Icon"
                                remixicon="RiCloseLine"
                              />
                            </Button>
                          </div>
                        );
                      })}
                      </div>
                    </ScrollArea>
                  </div>
                )}
              </TabsContent>
            </CardContent>
          </Tabs>
        </Card>

        {/* Right / Bottom Card: Component Preview & 4-Quadrant Inspector */}
        {(activePreviewCode || searched) && (
          <Card size="sm" className="lg:col-span-6">
            <CardHeader className="pb-2">
              <CardTitle className="flex min-w-0 items-center gap-1.5 text-sm">
                <span className="truncate">
                  {activePreviewIr?.mpn || activePreviewCode || "器件预览"}
                </span>
                {activePreviewCode && (
                  <Badge
                    variant="outline"
                    className="shrink-0 font-mono text-[10px] font-normal"
                  >
                    {activePreviewCode}
                  </Badge>
                )}
              </CardTitle>
              {activePreviewIr && (
                <CardDescription className="truncate text-xs">
                  {activePreviewIr.footprintName} ·{" "}
                  {activePreviewIr.footprint.dimensions.padCount} 焊盘
                  {activePreviewIr.footprint.dimensions.typicalPitchMm
                    ? ` · 间距 ${activePreviewIr.footprint.dimensions.typicalPitchMm.toFixed(2)}mm`
                    : ""}
                </CardDescription>
              )}
              {activePreviewCode && (
                <CardAction className="flex items-center gap-1">
                  {activePreviewIr?.datasheetUrl && (
                    <Button
                      type="button"
                      variant="outline"
                      size="xs"
                      disabled={pdfLoading}
                      onClick={() =>
                        void handleOpenDatasheet(
                          activePreviewIr.lcscCode,
                          activePreviewIr.symbolName,
                          activePreviewIr.datasheetUrl
                        )
                      }
                    >
                      {pdfLoading ? "..." : "PDF"}
                    </Button>
                  )}
                  <Button
                    type="button"
                    variant="ghost"
                    size="icon-xs"
                    title="刷新器件数据"
                    disabled={isLoadingActivePreview}
                    onClick={() => void loadPreview(activePreviewCode, true)}
                  >
                    <IconPlaceholder
                      lucide="RefreshCw"
                      hugeicons="RefreshIcon"
                      remixicon="RiRefreshLine"
                      className={cn(isLoadingActivePreview && "animate-spin")}
                    />
                  </Button>
                </CardAction>
              )}
            </CardHeader>

            <CardContent className="space-y-3 pt-0">
              {isLoadingActivePreview && (
                <div className="flex items-center justify-center gap-2 py-14 text-xs text-muted-foreground">
                  <IconPlaceholder
                    lucide="Loader2"
                    hugeicons="Loading01Icon"
                    remixicon="RiLoader4Line"
                    className="size-4 animate-spin"
                  />
                  <span>正在拉取符号、封装与 3D 数据...</span>
                </div>
              )}

              {!isLoadingActivePreview && previewError && (
                <Alert variant="destructive">
                  <AlertDescription className="text-xs">{previewError}</AlertDescription>
                </Alert>
              )}

              {!isLoadingActivePreview && !previewError && !activePreviewIr && (
                <Empty className="py-10">
                  <EmptyHeader>
                    <EmptyTitle className="text-sm">点击器件查看预览</EmptyTitle>
                    <EmptyDescription className="text-xs">
                      可预览实物图、交互 3D 模型、原理图符号与 PCB 封装尺寸。
                    </EmptyDescription>
                  </EmptyHeader>
                </Empty>
              )}

              {activePreviewIr && !isLoadingActivePreview && (
                <>
                  {/* 2x2 Preview Grid */}
                  <div className="grid grid-cols-2 gap-2.5">
                    {/* Q1: Product Photo */}
                    <div className={cn("flex flex-col overflow-hidden border bg-card", SHADCN_PANEL_RADIUS)}>
                      <div className="flex items-center justify-between border-b bg-muted/40 px-2.5 py-1 text-[11px] font-medium text-muted-foreground">
                        <span>实物图</span>
                        {activePreviewIr.productImageUrl && (
                          <ExpandIconButton
                            title="放大查看实物图"
                            onClick={() => setExpandedPreview("photo")}
                          />
                        )}
                      </div>
                      <div className="flex h-32 items-center justify-center overflow-hidden bg-white">
                        {activePreviewIr.productImageUrl ? (
                          <LcscPhotoPreview
                            src={activePreviewIr.productImageUrl}
                            alt={activePreviewIr.mpn}
                          />
                        ) : (
                          <span className="text-xs text-muted-foreground">暂无图片</span>
                        )}
                      </div>
                    </div>

                    {/* Q2: Interactive 3D Model */}
                    <div className={cn("flex flex-col overflow-hidden border bg-card", SHADCN_PANEL_RADIUS)}>
                      <div className="flex items-center justify-between border-b bg-muted/40 px-2.5 py-1 text-[11px] font-medium text-muted-foreground">
                        <span>3D 模型</span>
                        {active3dMesh && (
                          <ExpandIconButton
                            title="放大查看 3D 模型"
                            onClick={() => setExpandedPreview("model3d")}
                          />
                        )}
                      </div>
                      <div className="flex h-32 items-center justify-center overflow-hidden bg-muted/20">
                        {!activePreviewIr.stepModel ? (
                          <span className="text-xs text-muted-foreground">暂无 3D 模型</span>
                        ) : active3dMesh ? (
                          <LcscModel3dPreview
                            mesh={active3dMesh}
                            rotationDeg={[
                              activePreviewIr.stepModel.rotationXDeg,
                              activePreviewIr.stepModel.rotationYDeg,
                              activePreviewIr.stepModel.rotationZDeg,
                            ]}
                            compact
                          />
                        ) : meshLoadingUuid === activePreviewIr.stepModel.uuid ? (
                          <div className="flex items-center gap-1.5 text-xs text-muted-foreground">
                            <IconPlaceholder
                              lucide="Loader2"
                              hugeicons="Loading01Icon"
                              remixicon="RiLoader4Line"
                              className="size-3.5 animate-spin"
                            />
                            <span>加载 3D...</span>
                          </div>
                        ) : (
                          <div className="space-y-1 px-2 text-center">
                            <Badge variant="secondary" className="text-[10px]">
                              支持 STEP 绑定
                            </Badge>
                            {active3dError && (
                              <p className="text-[10px] text-muted-foreground">
                                预览暂不可用
                              </p>
                            )}
                          </div>
                        )}
                      </div>
                    </div>

                    {/* Q3: Schematic Symbol */}
                    <div className={cn("flex flex-col overflow-hidden border bg-card", SHADCN_PANEL_RADIUS)}>
                      <div className="flex items-center justify-between border-b bg-muted/40 px-2.5 py-1 text-[11px] font-medium text-muted-foreground">
                        <span className="truncate">
                          原理图{" "}
                          <span className="font-mono text-[10px] text-muted-foreground/80">
                            {totalSymbolPins}P
                            {activePreviewIr.symbol.units.length > 1
                              ? ` · ${activePreviewIr.symbol.units.length} Part`
                              : ""}
                          </span>
                        </span>
                        <ExpandIconButton
                          title="放大查看原理图符号"
                          onClick={() => setExpandedPreview("symbol")}
                        />
                      </div>
                      <div className="h-40 overflow-hidden">
                        <LcscSymbolPreviewSvg
                          symbol={activePreviewIr.symbol}
                          partName={activePreviewIr.symbolName}
                          compact
                          unitIndex={symbolUnitIndex}
                          onUnitIndexChange={setSymbolUnitIndex}
                        />
                      </div>
                    </div>

                    {/* Q4: PCB Footprint */}
                    <div className={cn("flex flex-col overflow-hidden border bg-card", SHADCN_PANEL_RADIUS)}>
                      <div className="flex items-center justify-between border-b bg-muted/40 px-2.5 py-1 text-[11px] font-medium text-muted-foreground">
                        <span>PCB 封装</span>
                        <ExpandIconButton
                          title="放大查看 PCB 封装"
                          onClick={() => setExpandedPreview("footprint")}
                        />
                      </div>
                      <div className="h-40 overflow-hidden">
                        <LcscFootprintPreviewSvg footprint={activePreviewIr.footprint} />
                      </div>
                    </div>
                  </div>

                  {/* Compact Specs Summary */}
                  <div className={cn("grid grid-cols-2 gap-2 bg-muted/40 px-3 py-2 text-xs", SHADCN_ITEM_RADIUS)}>
                    <div className="min-w-0">
                      <span className="text-muted-foreground">符号名</span>
                      <p className="truncate font-mono text-[11px]">
                        {activePreviewIr.symbolName}
                      </p>
                    </div>
                    <div className="min-w-0">
                      <span className="text-muted-foreground">封装名</span>
                      <p className="truncate font-mono text-[11px]">
                        {activePreviewIr.footprintName}
                      </p>
                    </div>
                  </div>

                  {/* Auto-repair notes */}
                  {activePreviewIr.repairs.length > 0 && (
                    <div className={cn("space-y-1 border bg-muted/20 px-3 py-2 text-xs", SHADCN_ITEM_RADIUS)}>
                      <p className="font-medium text-foreground">
                        已自动规范 ({activePreviewIr.repairs.length})
                      </p>
                      {activePreviewIr.repairs.map((r, i) => (
                        <p
                          key={i}
                          className={cn(
                            "text-[11px] leading-relaxed",
                            r.severity === "warning"
                              ? "text-amber-600 dark:text-amber-400"
                              : "text-muted-foreground"
                          )}
                        >
                          · {r.message}
                        </p>
                      ))}
                    </div>
                  )}

                  <p className="text-center text-[11px] text-muted-foreground/75">
                    {activePreviewIr.sourceAttribution}
                  </p>
                </>
              )}
            </CardContent>
          </Card>
        )}
      </div>

      {/* Advanced Search, Multi-Facet Filter, Batch C-Code Import & Live Queue Dialog */}
      <LcscAdvancedSearchDialog
        open={advancedSearchOpen}
        onOpenChange={setAdvancedSearchOpen}
        initialQuery={query}
        initialResults={results}
        queueItems={queue}
        queueCodeSet={queueCodeSet}
        queueCount={queue.length}
        onBatchAddToQueue={handleBatchAddToQueue}
        onBatchAddCodesDirect={handleBatchAddCodesDirect}
        onToggleQueueCheck={toggleQueueCheck}
        onToggleAllQueue={toggleAllQueue}
        onRemoveFromQueue={removeFromQueue}
        onClearQueue={clearQueue}
        onGenerateQueue={() => {
          setGenerateCodesOverride(null);
          setGenerateDialogOpen(true);
        }}
        onPreviewComponent={handlePreviewFromAdvancedSearch}
        onSyncMainResults={handleSyncFromAdvancedSearch}
      />

      {/* Secondary Quick Preview Dialog (stacks above Advanced Search) */}
      <LcscQuickPreviewDialog
        open={quickPreviewItem !== null}
        onOpenChange={(next) => {
          if (!next) setQuickPreviewItem(null);
        }}
        item={quickPreviewItem}
        ir={quickPreviewIr}
        loading={Boolean(
          quickPreviewCode && previewLoadingCode === quickPreviewCode
        )}
        error={quickPreviewCode === activePreviewCode ? previewError : null}
        mesh={quickPreviewMesh}
        meshLoading={Boolean(
          quickPreviewStepUuid && meshLoadingUuid === quickPreviewStepUuid
        )}
        meshError={quickPreviewMeshError}
        inQueue={Boolean(quickPreviewCode && queueCodeSet.has(quickPreviewCode))}
        captureBridgeReady={captureBridgeReady}
        quickPlacing={quickPlacing}
        quickPlaceProgress={quickPlaceProgress}
        pdfLoading={pdfLoading}
        onRefresh={(code) => void loadPreview(code, true)}
        onOpenDatasheet={(code, symbolName, url) =>
          void handleOpenDatasheet(code, symbolName, url)
        }
        onExpandPreview={(pane) => {
          if (quickPreviewCode) setActivePreviewCode(quickPreviewCode);
          setExpandedPreview(pane);
        }}
        onAddToQueue={(item) =>
          handleBatchAddToQueue([item], { switchToQueue: false })
        }
        onQuickPlaceInCapture={(code) => void handleQuickGenerateAndPlace(code)}
        onExportFootprint={handleExportSingleFromPreview}
      />

      {/* Unified Enlarged Preview Dialog (Photo / 3D / SCH / PCB — stacks above Quick Preview) */}
      <Dialog
        open={expandedPreview !== null}
        onOpenChange={(open) => {
          if (!open) setExpandedPreview(null);
        }}
      >
        <DialogContent className="flex max-h-[88vh] w-[calc(100vw-1.5rem)] max-w-3xl flex-col overflow-hidden sm:max-w-3xl">
          <DialogHeader className="shrink-0">
            <DialogTitle className="flex flex-wrap items-center gap-2 text-sm">
              <span>
                {expandedPreview === "photo"
                  ? "实物图预览"
                  : expandedPreview === "model3d"
                    ? "3D 模型预览"
                    : expandedPreview === "symbol"
                      ? "原理图符号预览"
                      : "PCB 封装预览"}
              </span>
              {activePreviewIr && (
                <Badge variant="secondary" className="font-mono text-xs font-normal">
                  {activePreviewIr.lcscCode} ·{" "}
                  {expandedPreview === "footprint"
                    ? activePreviewIr.footprintName
                    : expandedPreview === "model3d" && activePreviewIr.stepModel
                      ? activePreviewIr.stepModel.fileName
                      : activePreviewIr.mpn}
                </Badge>
              )}
            </DialogTitle>
          </DialogHeader>

          <ScrollArea viewportClassName="max-h-[calc(88vh-6.5rem)] [&>div]:!block">
            <div className="space-y-3 pr-2">
          {activePreviewIr && expandedPreview === "photo" && (
            <div className={cn("flex h-[380px] items-center justify-center overflow-hidden border bg-white sm:h-[440px]", SHADCN_PANEL_RADIUS)}>
              {activePreviewIr.productImageUrl ? (
                <LcscPhotoPreview
                  src={activePreviewIr.productImageUrl}
                  alt={activePreviewIr.mpn}
                />
              ) : (
                <span className="text-xs text-muted-foreground">暂无图片</span>
              )}
            </div>
          )}

          {activePreviewIr?.stepModel && active3dMesh && expandedPreview === "model3d" && (
            <div className="space-y-3">
              <div className={cn("h-[360px] overflow-hidden border sm:h-[420px]", SHADCN_PANEL_RADIUS)}>
                <LcscModel3dPreview
                  mesh={active3dMesh}
                  rotationDeg={[
                    activePreviewIr.stepModel.rotationXDeg,
                    activePreviewIr.stepModel.rotationYDeg,
                    activePreviewIr.stepModel.rotationZDeg,
                  ]}
                />
              </div>
              <div className="grid grid-cols-2 gap-2 sm:grid-cols-4">
                <MetricBox
                  label="外廓尺寸 (X × Y)"
                  value={`${active3dMesh.bounds.size[0].toFixed(2)} × ${active3dMesh.bounds.size[1].toFixed(2)} mm`}
                />
                <MetricBox
                  label="本体高度 (Z)"
                  value={`${active3dMesh.heightMm.toFixed(2)} mm`}
                />
                <MetricBox
                  label="Allegro 对齐偏移"
                  value={`${activePreviewIr.stepModel.offsetXMm.toFixed(2)}, ${activePreviewIr.stepModel.offsetYMm.toFixed(2)}, ${activePreviewIr.stepModel.offsetZMm.toFixed(2)}`}
                />
                <MetricBox
                  label="旋转角度 (X, Y, Z)"
                  value={`${activePreviewIr.stepModel.rotationXDeg}°, ${activePreviewIr.stepModel.rotationYDeg}°, ${activePreviewIr.stepModel.rotationZDeg}°`}
                />
              </div>
            </div>
          )}

          {activePreviewIr && expandedPreview === "symbol" && (
            <div className="space-y-3">
              <div className={cn("h-[380px] overflow-hidden border sm:h-[440px]", SHADCN_PANEL_RADIUS)}>
                <LcscSymbolPreviewSvg
                  symbol={activePreviewIr.symbol}
                  partName={activePreviewIr.symbolName}
                  unitIndex={symbolUnitIndex}
                  onUnitIndexChange={setSymbolUnitIndex}
                />
              </div>
              <div className="grid grid-cols-2 gap-2 sm:grid-cols-3">
                <MetricBox label="符号名称" value={activePreviewIr.symbolName} />
                <MetricBox label="引脚总数" value={`${totalSymbolPins} Pin`} />
                <MetricBox
                  label="单元数量"
                  value={
                    activePreviewIr.symbol.units.length > 1
                      ? `${activePreviewIr.symbol.units.length} Part（当前 Part ${
                          activePreviewIr.symbol.units[
                            Math.min(
                              symbolUnitIndex,
                              activePreviewIr.symbol.units.length - 1
                            )
                          ]?.unitLabel ?? "A"
                        } · ${
                          activePreviewIr.symbol.units[
                            Math.min(
                              symbolUnitIndex,
                              activePreviewIr.symbol.units.length - 1
                            )
                          ]?.pins.length ?? 0
                        }P）`
                      : "1 Part"
                  }
                />
              </div>
            </div>
          )}

          {activePreviewIr && expandedPreview === "footprint" && (
            <div className="space-y-3">
              <div className={cn("h-[380px] overflow-hidden border sm:h-[440px]", SHADCN_PANEL_RADIUS)}>
                <LcscFootprintPreviewSvg footprint={activePreviewIr.footprint} />
              </div>
              <div className="grid grid-cols-2 gap-2 sm:grid-cols-4">
                <MetricBox
                  label="总外廓 (W × H)"
                  value={`${activePreviewIr.footprint.dimensions.totalWidthMm.toFixed(2)} × ${activePreviewIr.footprint.dimensions.totalHeightMm.toFixed(2)} mm`}
                />
                <MetricBox
                  label="丝印外框 (W × H)"
                  value={`${activePreviewIr.footprint.dimensions.silkWidthMm.toFixed(2)} × ${activePreviewIr.footprint.dimensions.silkHeightMm.toFixed(2)} mm`}
                />
                <MetricBox
                  label="典型引脚间距"
                  value={
                    activePreviewIr.footprint.dimensions.typicalPitchMm
                      ? `${activePreviewIr.footprint.dimensions.typicalPitchMm.toFixed(2)} mm`
                      : "-"
                  }
                />
                <MetricBox
                  label="典型焊盘尺寸"
                  value={
                    activePreviewIr.footprint.dimensions.typicalPadWidthMm &&
                    activePreviewIr.footprint.dimensions.typicalPadHeightMm
                      ? `${activePreviewIr.footprint.dimensions.typicalPadWidthMm.toFixed(2)} × ${activePreviewIr.footprint.dimensions.typicalPadHeightMm.toFixed(2)} mm`
                      : "-"
                  }
                />
              </div>
            </div>
          )}
            </div>
          </ScrollArea>
        </DialogContent>
      </Dialog>

      {/* Standalone Output Path Dialog for Quick Place in Capture (stacks above Quick Preview) */}
      <Dialog
        open={quickPlacePathOpen}
        onOpenChange={(next) => {
          setQuickPlacePathOpen(next);
          if (!next) {
            setQuickPlaceTargetCode(null);
          }
        }}
      >
        <DialogContent className="sm:max-w-md">
          <DialogHeader>
            <DialogTitle>
              {quickPlacePathMode === "append" ? "选择目标原理图库" : "选择输出目录"}
            </DialogTitle>
            <DialogDescription>
              {quickPlacePathMode === "append"
                ? `当前为追加到已有库模式，确认后将保存路径并仅生成 ${quickPlaceTargetCode ?? "所选器件"} 的 .olb 符号放入 OrCAD Capture。`
                : `保存后将仅生成 ${quickPlaceTargetCode ?? "所选器件"} 的 .olb 符号并直接放入 OrCAD Capture（不编译 PCB 封装与 3D），后续默认沿用此路径。`}
            </DialogDescription>
          </DialogHeader>
          <form
            className="grid gap-4"
            onSubmit={(e) => {
              e.preventDefault();
              void handleConfirmQuickPlacePath();
            }}
          >
            <div className="space-y-1.5">
              <Label htmlFor="quick-place-output-path" className="text-xs">
                {quickPlacePathMode === "append" ? "目标 .olb 文件" : "封装库输出目录"}
              </Label>
              <div className="flex gap-1.5">
                <Input
                  id="quick-place-output-path"
                  value={quickPlacePathValue}
                  onChange={(e) => setQuickPlacePathValue(e.target.value)}
                  placeholder={
                    quickPlacePathMode === "append"
                      ? "选择已有 .olb 原理图库文件（纯英文无空格路径）..."
                      : "选择纯英文无空格文件夹..."
                  }
                  className={cn(
                    !quickPlacePathSafety.safe &&
                      "border-amber-500/70 focus-visible:border-amber-500"
                  )}
                />
                <Button
                  type="button"
                  variant="outline"
                  onClick={() => void handlePickQuickPlacePath()}
                >
                  浏览
                </Button>
              </div>
              <p className="text-[11px] text-muted-foreground">
                {CADENCE_PATH_RULE_HINT_ZH}
              </p>
              <CadencePathWarningBanner
                issues={[
                  {
                    label:
                      quickPlacePathMode === "append"
                        ? "目标 .olb 文件"
                        : "封装库输出目录",
                    result: quickPlacePathSafety,
                  },
                ]}
              />
            </div>
            <DialogFooter>
              <Button
                type="button"
                variant="outline"
                onClick={() => setQuickPlacePathOpen(false)}
              >
                取消
              </Button>
              <Button
                type="submit"
                disabled={!quickPlacePathValue.trim() || !quickPlaceTargetCode || quickPlacing}
              >
                确认并放入
              </Button>
            </DialogFooter>
          </form>
        </DialogContent>
      </Dialog>

      {/* Generate Cadence Library Dialog (reused for batch queue & single-part export from Quick Preview) */}
      <LcscGenerateDialog
        open={generateDialogOpen}
        onOpenChange={(next) => {
          setGenerateDialogOpen(next);
          if (!next) setGenerateCodesOverride(null);
        }}
        lcscCodes={generateCodesOverride ?? targetGenerateCodes}
        cadenceEnv={cadenceEnv}
        previewCache={previewCache}
        componentMetaByCode={componentMetaByCode}
      />
    </ToolActionLayout>
  );
}

function ExpandIconButton({
  title,
  onClick,
}: {
  title: string;
  onClick: () => void;
}) {
  return (
    <Button
      type="button"
      variant="ghost"
      size="icon-xs"
      title={title}
      aria-label={title}
      onClick={onClick}
      className="text-muted-foreground hover:text-foreground"
    >
      <IconPlaceholder
        lucide="Maximize2"
        hugeicons="ArrowExpand01Icon"
        remixicon="RiFullscreenLine"
        className="size-3"
      />
    </Button>
  );
}

function MetricBox({ label, value }: { label: string; value: string }) {
  return (
    <div className={cn("border bg-muted/30 px-2.5 py-2", SHADCN_ITEM_RADIUS)}>
      <div className="text-[11px] text-muted-foreground">{label}</div>
      <div className="mt-0.5 font-mono text-xs font-medium">{value}</div>
    </div>
  );
}
