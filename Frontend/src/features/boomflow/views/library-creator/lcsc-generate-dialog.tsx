import { useCallback, useEffect, useMemo, useState } from "react";
import { toast } from "sonner";
import { IconPlaceholder } from "@/components/ui/icons/icon-placeholder";
import { Alert, AlertDescription } from "@/components/ui/alert";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import {
  Collapsible,
  CollapsibleContent,
  CollapsibleTrigger,
} from "@/components/ui/collapsible";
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
  Select,
  SelectContent,
  SelectGroup,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { Tabs, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { boomflowApi } from "@/features/boomflow/api/boomflow-api";
import {
  SHADCN_ITEM_RADIUS,
  SHADCN_PANEL_RADIUS,
} from "@/features/boomflow/constants";
import { CadencePathWarningBanner } from "@/features/boomflow/components/cadence-path-warning-banner";
import { useAppStore } from "@/features/boomflow/store";
import {
  CADENCE_PATH_RULE_HINT_ZH,
  checkCadencePathSafety,
  formatCadencePathWarning,
  resolveError,
} from "@/features/boomflow/utils";
import { cn } from "@/lib/utils";
import type {
  LcscCadenceEnv,
  LcscComponentIr,
  LcscComponentNameOverride,
  LcscGenerateResult,
  LcscProgressEvent,
} from "@/features/boomflow/types";
import {
  buildLcscGeneratePayload,
  defaultLcscLibName,
  loadLcscPrefs,
  sanitizeCadenceIdentifierPreview,
  saveLcscPrefs,
  type LcscPersistedPrefs,
} from "./lcsc-prefs";
import { LcscProgressPanel, type LcscStageId } from "./lcsc-progress-panel";

interface LcscGenerateDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  lcscCodes: string[];
  cadenceEnv: LcscCadenceEnv | null;
  autoPlaceAfterGenerate?: boolean;
  previewCache?: Record<string, LcscComponentIr>;
  componentMetaByCode?: Record<string, { mpn: string; packageName: string }>;
}

export function LcscGenerateDialog({
  open,
  onOpenChange,
  lcscCodes,
  cadenceEnv,
  autoPlaceAfterGenerate = false,
  previewCache,
  componentMetaByCode,
}: LcscGenerateDialogProps) {
  const captureBridgeReady = useAppStore(
    (s) => Boolean(s.captureBridgeStatus?.bridgeReady)
  );
  const storeCadenceEnv = useAppStore((s) => s.cadenceEnv);
  const cadenceEnvLoading = useAppStore((s) => s.cadenceEnvLoading);
  const refreshCadenceEnv = useAppStore((s) => s.refreshCadenceEnv);
  const switchCadenceVersion = useAppStore((s) => s.switchCadenceVersion);
  const effectiveCadenceEnv = storeCadenceEnv ?? cadenceEnv;
  const installations = effectiveCadenceEnv?.installations ?? [];
  const [prefs, setPrefs] = useState<LcscPersistedPrefs>(loadLcscPrefs);
  const [libraryName, setLibraryName] = useState(defaultLcscLibName);
  const [autoPlace, setAutoPlace] = useState(autoPlaceAfterGenerate);
  const [namingOpen, setNamingOpen] = useState(false);
  const [nameOverrides, setNameOverrides] = useState<Record<string, LcscComponentNameOverride>>({});
  const [hydratedIrMap, setHydratedIrMap] = useState<Record<string, LcscComponentIr>>({});
  const [hydratingNames, setHydratingNames] = useState(false);
  const [advancedOpen, setAdvancedOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const [progress, setProgress] = useState<LcscProgressEvent | null>(null);
  const [result, setResult] = useState<LcscGenerateResult | null>(null);
  const [placingCode, setPlacingCode] = useState<string | null>(null);
  const [placeProgress, setPlaceProgress] = useState<LcscProgressEvent | null>(null);

  const normalizedCodes = useMemo(
    () => lcscCodes.map((c) => c.trim().toUpperCase()).filter(Boolean),
    [lcscCodes]
  );

  // Drop stale overrides when the selected component list changes
  useEffect(() => {
    const activeSet = new Set(normalizedCodes);
    setNameOverrides((prev) => {
      let changed = false;
      const next: Record<string, LcscComponentNameOverride> = {};
      for (const [k, v] of Object.entries(prev)) {
        if (activeSet.has(k)) {
          next[k] = v;
        } else {
          changed = true;
        }
      }
      return changed ? next : prev;
    });
  }, [normalizedCodes]);

  // Lazily hydrate missing IR metadata when the naming panel is expanded so default footprint/symbol names are exact
  useEffect(() => {
    if (!open || !namingOpen || normalizedCodes.length === 0) return;
    const missing = normalizedCodes.filter(
      (code) => !previewCache?.[code] && !hydratedIrMap[code]
    );
    if (missing.length === 0) return;

    let cancelled = false;
    setHydratingNames(true);
    void (async () => {
      for (const code of missing) {
        if (cancelled) break;
        try {
          const ir = await boomflowApi.lcscFetchComponent({
            lcscCode: code,
            forceRefresh: false,
          });
          if (!cancelled) {
            setHydratedIrMap((prev) => ({ ...prev, [code]: ir }));
          }
        } catch {
          // Keep fallback metadata if a single component fails to fetch
        }
      }
      if (!cancelled) {
        setHydratingNames(false);
      }
    })();

    return () => {
      cancelled = true;
    };
  }, [open, namingOpen, normalizedCodes, previewCache, hydratedIrMap]);

  const maxIdentLen = prefs.nameCompat31 ? 31 : 64;

  const namingRows = useMemo(() => {
    const rows = normalizedCodes.map((code) => {
      const ir = previewCache?.[code] ?? hydratedIrMap[code];
      const meta = componentMetaByCode?.[code];
      const mpn = ir?.mpn || meta?.mpn || code;
      const packageRaw = ir?.packageRaw || meta?.packageName || "";
      const defaultSymbol = sanitizeCadenceIdentifierPreview(
        ir?.symbolName || mpn || code,
        maxIdentLen,
        code
      );
      const defaultFootprint = sanitizeCadenceIdentifierPreview(
        ir?.footprintName || packageRaw || mpn || code,
        maxIdentLen,
        `FP_${code}`
      );
      const ov = nameOverrides[code];
      const customFp = ov?.footprintName ?? "";
      const customSym = ov?.symbolName ?? "";
      const fpTrim = customFp.trim();
      const symTrim = customSym.trim();
      const effectiveFp = fpTrim
        ? sanitizeCadenceIdentifierPreview(fpTrim, maxIdentLen, defaultFootprint)
        : defaultFootprint;
      const effectiveSym = symTrim
        ? sanitizeCadenceIdentifierPreview(symTrim, maxIdentLen, defaultSymbol)
        : defaultSymbol;
      const fpSanitizedDiff = Boolean(fpTrim) && effectiveFp !== fpTrim;
      const symSanitizedDiff = Boolean(symTrim) && effectiveSym !== symTrim;
      const fpTooLong = Boolean(fpTrim) && fpTrim.length > maxIdentLen;
      const symTooLong = Boolean(symTrim) && symTrim.length > maxIdentLen;
      const hasOverride =
        (Boolean(fpTrim) && effectiveFp !== defaultFootprint) ||
        (Boolean(symTrim) && effectiveSym !== defaultSymbol);

      return {
        code,
        mpn,
        packageRaw,
        padCount: ir ? ir.footprint.pads.length : null,
        defaultSymbol,
        defaultFootprint,
        customFp,
        customSym,
        effectiveFp,
        effectiveSym,
        fpSanitizedDiff,
        symSanitizedDiff,
        fpTooLong,
        symTooLong,
        hasOverride,
      };
    });

    // Detect duplicate effective footprint names across the batch (distinguishing shared vs pad-count conflict)
    const fpGroups = new Map<string, { count: number; padCounts: Set<number> }>();
    for (const row of rows) {
      const key = row.effectiveFp.toUpperCase();
      let grp = fpGroups.get(key);
      if (!grp) {
        grp = { count: 0, padCounts: new Set<number>() };
        fpGroups.set(key, grp);
      }
      grp.count += 1;
      if (row.padCount !== null) {
        grp.padCounts.add(row.padCount);
      }
    }

    return rows.map((row) => {
      const grp = fpGroups.get(row.effectiveFp.toUpperCase());
      const sharedFootprint = (grp?.count ?? 0) > 1;
      const padConflict = sharedFootprint && (grp?.padCounts.size ?? 0) > 1;
      return { ...row, sharedFootprint, padConflict };
    });
  }, [
    normalizedCodes,
    previewCache,
    hydratedIrMap,
    componentMetaByCode,
    maxIdentLen,
    nameOverrides,
  ]);

  const overrideCount = useMemo(
    () => namingRows.filter((r) => r.hasOverride).length,
    [namingRows]
  );
  const padConflictCount = useMemo(
    () => namingRows.filter((r) => r.padConflict).length,
    [namingRows]
  );

  const patchNameOverride = useCallback(
    (code: string, field: "footprintName" | "symbolName", value: string) => {
      setNameOverrides((prev) => {
        const cur = prev[code] ?? {};
        const nextEntry: LcscComponentNameOverride = { ...cur, [field]: value };
        if (!nextEntry.footprintName?.trim() && !nextEntry.symbolName?.trim()) {
          const rest = { ...prev };
          delete rest[code];
          return rest;
        }
        return { ...prev, [code]: nextEntry };
      });
    },
    []
  );

  const clearNameOverride = useCallback((code: string) => {
    setNameOverrides((prev) => {
      if (!(code in prev)) return prev;
      const rest = { ...prev };
      delete rest[code];
      return rest;
    });
  }, []);

  const willAutoPlace =
    autoPlace && captureBridgeReady && lcscCodes.length === 1 && prefs.generateOlb;

  const plannedStages = useMemo<LcscStageId[]>(() => {
    const stages: LcscStageId[] = ["fetch"];
    if (prefs.downloadStep) stages.push("step");
    if (prefs.downloadDatasheet) stages.push("datasheet");
    if (prefs.generateOlb) stages.push("olb");
    if (prefs.generateAllegro) stages.push("allegro");
    stages.push("finalize");
    if (willAutoPlace) stages.push("capture");
    return stages;
  }, [
    prefs.downloadStep,
    prefs.downloadDatasheet,
    prefs.generateOlb,
    prefs.generateAllegro,
    willAutoPlace,
  ]);

  useEffect(() => {
    if (open) {
      const loaded = loadLcscPrefs();
      setPrefs(
        autoPlaceAfterGenerate ? { ...loaded, generateOlb: true } : loaded
      );
      setAutoPlace(autoPlaceAfterGenerate && captureBridgeReady);
      setResult(null);
      setProgress(null);
      setPlaceProgress(null);
      void refreshCadenceEnv({ silent: true });
    }
  }, [open, autoPlaceAfterGenerate, captureBridgeReady, refreshCadenceEnv]);

  useEffect(() => {
    saveLcscPrefs(prefs);
  }, [prefs]);

  useEffect(() => {
    if (!open) return;
    const unlisten = boomflowApi.onLcscProgress((entry) => {
      if (!entry || typeof entry !== "object") return;
      const evt = entry as LcscProgressEvent;
      if (evt.stage === "capture") {
        setPlaceProgress(evt);
        if (busy) {
          setProgress(evt);
        }
        return;
      }
      if (willAutoPlace && busy) {
        const scaled =
          evt.stage === "done"
            ? 84
            : Math.max(2, Math.min(82, Math.round((evt.percent ?? 0) * 0.82)));
        setProgress({
          ...evt,
          stage: evt.stage === "done" ? "finalize" : evt.stage,
          percent: scaled,
          message:
            evt.stage === "done"
              ? "封装库编译完成，正在准备调起 OrCAD Capture..."
              : evt.message,
        });
      } else {
        setProgress(evt);
      }
    });
    return unlisten;
  }, [open, busy, willAutoPlace]);

  const patch = useCallback(
    <K extends keyof LcscPersistedPrefs>(key: K, value: LcscPersistedPrefs[K]) => {
      setPrefs((prev) => ({ ...prev, [key]: value }));
    },
    []
  );

  const libraryNameSafety = useMemo(
    () => checkCadencePathSafety(libraryName, { allowPathSeparators: false }),
    [libraryName]
  );
  const outputDirSafety = useMemo(
    () => checkCadencePathSafety(prefs.outputDir),
    [prefs.outputDir]
  );
  const appendOlbSafety = useMemo(
    () => checkCadencePathSafety(prefs.appendOlbFile),
    [prefs.appendOlbFile]
  );
  const appendPcbSafety = useMemo(
    () => checkCadencePathSafety(prefs.appendPcbDir),
    [prefs.appendPcbDir]
  );
  const appendStepSafety = useMemo(
    () => checkCadencePathSafety(prefs.appendStepDir),
    [prefs.appendStepDir]
  );

  const activePathIssues = useMemo(
    () =>
      prefs.mode === "new"
        ? [
            { label: "库名称", result: libraryNameSafety },
            { label: "输出根目录", result: outputDirSafety },
          ]
        : [
            { label: "OrCAD 原理图库 (.olb)", result: appendOlbSafety },
            { label: "Allegro PCB 封装目录", result: appendPcbSafety },
            { label: "3D STEP 模型目录", result: appendStepSafety },
          ],
    [
      prefs.mode,
      libraryNameSafety,
      outputDirSafety,
      appendOlbSafety,
      appendPcbSafety,
      appendStepSafety,
    ]
  );

  const pickDir = useCallback(
    async (field: "outputDir" | "appendPcbDir" | "appendStepDir" | "appendDevicesDir") => {
      const dir = await boomflowApi.pickDirectory();
      if (dir) {
        patch(field, dir);
        const safety = checkCadencePathSafety(dir);
        if (!safety.safe) {
          const fieldLabels: Record<typeof field, string> = {
            outputDir: "输出根目录",
            appendPcbDir: "Allegro PCB 封装目录",
            appendStepDir: "3D STEP 模型目录",
            appendDevicesDir: "Devices 目录",
          };
          toast.warning(formatCadencePathWarning(safety, fieldLabels[field]), {
            duration: 6000,
          });
        }
      }
    },
    [patch]
  );

  const pickOlb = useCallback(async () => {
    const file = await boomflowApi.pickOlbFile();
    if (file) {
      patch("appendOlbFile", file);
      const safety = checkCadencePathSafety(file);
      if (!safety.safe) {
        toast.warning(
          formatCadencePathWarning(safety, "OrCAD 原理图库 (.olb)"),
          { duration: 6000 }
        );
      }
    }
  }, [patch]);

  const handlePlaceInCapture = useCallback(
    async (olbPath: string, symbolName: string, lcscCode: string) => {
      setPlacingCode(lcscCode);
      setPlaceProgress({
        stage: "capture",
        current: 1,
        total: 1,
        percent: 35,
        lcscCode,
        message: `正在连接 OrCAD Capture 并加载 ${symbolName}，请切换到原理图点击放置（Esc 结束）...`,
      });
      toast.info(
        `已调起 OrCAD Capture 放置 ${symbolName}，请切换到原理图点击放置（多 Part 器件将自动切换下一 Part，Esc 结束）`
      );
      try {
        const res = await boomflowApi.lcscPlaceInCapture({
          olbPath,
          symbolName,
          lcscCode,
        });
        if (res.placed === false) {
          toast.info(`已取消放置：${symbolName}`);
        } else {
          toast.success(
            `已进入 OrCAD Capture 交互放置：${symbolName}（点击放置后自动切换下一 Part，Esc 结束）`
          );
        }
      } catch (err: unknown) {
        const meta = (err as { meta?: { message?: string; detail?: string } })?.meta;
        toast.error(meta?.message || "放置到 Capture 失败", {
          description: meta?.detail || (err instanceof Error ? err.message : undefined),
        });
      } finally {
        setPlacingCode(null);
        setPlaceProgress(null);
      }
    },
    []
  );

  const handleSwitchCadenceVersion = useCallback(
    async (root: string) => {
      if (!root || root === effectiveCadenceEnv?.root) return;
      try {
        const nextEnv = await switchCadenceVersion(root);
        if (nextEnv) {
          toast.success(`已切换 Cadence 版本：${nextEnv.version || nextEnv.root}`);
        }
      } catch (err: unknown) {
        const resolved = resolveError(err, "SWITCH_CADENCE_VERSION_ERROR");
        toast.error("切换 Cadence 版本失败", {
          description: resolved.message,
        });
      }
    },
    [effectiveCadenceEnv?.root, switchCadenceVersion]
  );

  const handleGenerate = useCallback(async () => {
    if (lcscCodes.length === 0) {
      toast.warning("请先勾选至少一个立创器件。");
      return;
    }
    if (prefs.mode === "new" && !prefs.outputDir.trim()) {
      toast.warning("请先选择输出目录。");
      return;
    }
    if (
      prefs.mode === "append" &&
      !prefs.appendOlbFile.trim() &&
      !prefs.appendPcbDir.trim()
    ) {
      toast.warning("追加模式请至少指定一个已有 .olb 文件或 PCB 封装目录。");
      return;
    }

    const unsafeItems = activePathIssues.filter((item) => !item.result.safe);
    if (unsafeItems.length > 0) {
      const summary = unsafeItems
        .map((item) => `${item.label}含${item.result.reasons.join("、")}`)
        .join("；");
      toast.warning(`路径兼容提醒：${summary}，可能导致 OrCAD/Allegro 异常`, {
        duration: 6000,
      });
    }

    setBusy(true);
    setResult(null);
    setProgress({
      stage: "init",
      current: 0,
      total: lcscCodes.length,
      percent: 2,
      lcscCode: "",
      message: "正在准备生成任务...",
    });

    const payload = buildLcscGeneratePayload(
      lcscCodes,
      libraryName,
      prefs,
      undefined,
      effectiveCadenceEnv?.root,
      nameOverrides
    );

    try {
      const res = await boomflowApi.lcscGenerateCadenceLib(payload);
      setResult(res);
      if (res.ok) {
        toast.success(
          `封装库生成完成（${res.components.length} 个器件，耗时 ${(res.elapsedMs / 1000).toFixed(1)}s）`
        );
      } else {
        toast.warning("生成已完成，但部分器件存在告警，请查看结果详情。");
      }

      // Phase 3.1: Auto-place directly into OrCAD Capture if requested
      const first = res.components[0];
      const firstOlbPath = first?.olbPath || res.olbPath;
      if (autoPlace && captureBridgeReady && firstOlbPath && first) {
        if (first.olbStatus !== "failed" && first.olbStatus !== "fallback_edif") {
          void handlePlaceInCapture(firstOlbPath, first.symbolName, first.lcscCode);
        }
      }
    } catch (err: unknown) {
      const meta = (err as { meta?: { message?: string; detail?: string } })?.meta;
      toast.error(meta?.message || "封装库生成失败", {
        description: meta?.detail || (err instanceof Error ? err.message : undefined),
      });
    } finally {
      setBusy(false);
    }
  }, [
    lcscCodes,
    libraryName,
    prefs,
    effectiveCadenceEnv?.root,
    nameOverrides,
    autoPlace,
    captureBridgeReady,
    handlePlaceInCapture,
    activePathIssues,
  ]);

  const handleOpenFolder = useCallback(async (targetPath?: string | null) => {
    if (!targetPath) return;
    try {
      await boomflowApi.openLocalPath({ path: targetPath });
    } catch (err: unknown) {
      toast.error("无法打开目录", {
        description: err instanceof Error ? err.message : undefined,
      });
    }
  }, []);

  return (
    <Dialog open={open} onOpenChange={(next) => !busy && onOpenChange(next)}>
      <DialogContent className="flex max-h-[88vh] w-[calc(100vw-1.5rem)] max-w-xl flex-col overflow-hidden">
        <DialogHeader className="min-w-0 shrink-0 pr-6 text-left">
          <DialogTitle className="flex flex-wrap items-center gap-2 text-base">
            <span>生成 Cadence 封装库</span>
            <Badge variant="secondary" className="font-normal">
              {lcscCodes.length} 个器件
            </Badge>
          </DialogTitle>
          <DialogDescription className="text-xs">
            {prefs.encryptedEnvMode
              ? "已启用加密环境可见窗口模式编译 OrCAD / Allegro 封装与 3D STEP。"
              : "后台无头编译 OrCAD 原理图库、Allegro 封装与 3D STEP 模型。"}
          </DialogDescription>
        </DialogHeader>

        <ScrollArea
          className="min-h-0 flex-auto"
          viewportClassName="[&>div]:!block"
        >
          <div className="p-0.5 pr-2">
          {!result ? (
            <div className="space-y-3 py-0.5">
              {effectiveCadenceEnv && !effectiveCadenceEnv.detected ? (
                <Alert variant="destructive">
                  <AlertDescription className="text-xs">
                    未检测到本机 Cadence 安装路径，请先在设置页配置路径；否则仅可降级输出 EDIF 文件。
                  </AlertDescription>
                </Alert>
              ) : effectiveCadenceEnv?.detected ? (
                <div
                  className={cn(
                    "flex items-center justify-between gap-2 border bg-muted/30 px-2.5 py-1.5 text-xs",
                    SHADCN_ITEM_RADIUS
                  )}
                >
                  <span className="shrink-0 font-medium text-muted-foreground">Cadence</span>
                  {installations.length > 1 ? (
                    <Select
                      value={effectiveCadenceEnv.root}
                      onValueChange={(value) => void handleSwitchCadenceVersion(value)}
                      disabled={busy || cadenceEnvLoading}
                    >
                      <SelectTrigger size="sm" className="min-w-0 flex-1 text-xs">
                        <SelectValue placeholder="选择 Cadence 版本" />
                      </SelectTrigger>
                      <SelectContent>
                        <SelectGroup>
                          {installations.map((inst) => (
                            <SelectItem key={inst.root} value={inst.root}>
                              <div className="flex items-center gap-1.5 text-xs">
                                <span className="font-medium">{inst.version}</span>
                                {inst.isSystemDefault && (
                                  <Badge variant="secondary" className="h-4 px-1 text-[10px] font-normal">
                                    CDSROOT
                                  </Badge>
                                )}
                                <span className="truncate font-mono text-[10px] text-muted-foreground">
                                  {inst.root}
                                </span>
                              </div>
                            </SelectItem>
                          ))}
                        </SelectGroup>
                      </SelectContent>
                    </Select>
                  ) : (
                    <div className="flex min-w-0 flex-1 items-center gap-1.5">
                      <Badge variant="secondary" className="shrink-0 font-mono text-[10px] font-medium">
                        {effectiveCadenceEnv.version || "Custom"}
                      </Badge>
                      <span
                        className="truncate font-mono text-[11px] text-muted-foreground"
                        title={effectiveCadenceEnv.root}
                      >
                        {effectiveCadenceEnv.root}
                      </span>
                    </div>
                  )}
                  <Button
                    type="button"
                    size="icon-sm"
                    variant="ghost"
                    className="shrink-0"
                    disabled={busy || cadenceEnvLoading}
                    onClick={() => void refreshCadenceEnv()}
                    title={
                      installations.length > 1
                        ? `已识别 ${installations.length} 个版本（编译自动隔离 CDSROOT/PATH）· 点击重新扫描`
                        : "重新扫描本机 Cadence 多版本安装"
                    }
                  >
                    <IconPlaceholder
                      lucide="RefreshCw"
                      hugeicons="Refresh01Icon"
                      remixicon="RiRefreshLine"
                      className={cn("size-3.5", cadenceEnvLoading && "animate-spin")}
                    />
                  </Button>
                </div>
              ) : null}

              {/* Mode Switch using standard shadcn Tabs */}
              <Tabs
                value={prefs.mode}
                onValueChange={(v) => !busy && patch("mode", v as "new" | "append")}
              >
                <TabsList className="grid w-full grid-cols-2">
                  <TabsTrigger value="new" disabled={busy}>
                    新建封装库目录
                  </TabsTrigger>
                  <TabsTrigger value="append" disabled={busy}>
                    追加到已有封装库
                  </TabsTrigger>
                </TabsList>
              </Tabs>

              {prefs.mode === "new" ? (
                <div className={cn("space-y-2.5 border p-2.5", SHADCN_PANEL_RADIUS)}>
                  <div className="flex items-center justify-between gap-2 border-b pb-2 text-xs">
                    <span className="font-medium">目录结构</span>
                    <div className="flex gap-1">
                      <Button
                        type="button"
                        size="xs"
                        variant={prefs.outputLayout === "standard" ? "secondary" : "ghost"}
                        onClick={() => patch("outputLayout", "standard")}
                        disabled={busy}
                      >
                        标准分层
                      </Button>
                      <Button
                        type="button"
                        size="xs"
                        variant={prefs.outputLayout === "flat" ? "secondary" : "ghost"}
                        onClick={() => patch("outputLayout", "flat")}
                        disabled={busy}
                      >
                        一级扁平
                      </Button>
                    </div>
                  </div>
                  <div className="grid gap-2.5 sm:grid-cols-2">
                    <div className="space-y-1">
                      <Label htmlFor="lcsc-lib-name" className="text-xs">
                        {prefs.outputLayout === "flat" ? "OLB 库文件名" : "库名称"}
                      </Label>
                      <Input
                        id="lcsc-lib-name"
                        value={libraryName}
                        onChange={(e) => setLibraryName(e.target.value)}
                        placeholder={
                          prefs.outputLayout === "flat"
                            ? "仅用作合并 .olb 文件名，不建子目录"
                            : "留空则直接输出到下方根目录"
                        }
                        className={cn(
                          !libraryNameSafety.safe &&
                            "border-amber-500/70 focus-visible:border-amber-500"
                        )}
                        disabled={busy}
                      />
                    </div>
                    <div className="space-y-1">
                      <Label htmlFor="lcsc-out-dir" className="text-xs">
                        {prefs.outputLayout === "flat" ? "输出目录（一级）" : "输出根目录"}
                      </Label>
                      <div className="flex gap-1.5">
                        <Input
                          id="lcsc-out-dir"
                          value={prefs.outputDir}
                          onChange={(e) => patch("outputDir", e.target.value)}
                          placeholder="选择纯英文无空格文件夹..."
                          className={cn(
                            !outputDirSafety.safe &&
                              "border-amber-500/70 focus-visible:border-amber-500"
                          )}
                          disabled={busy}
                        />
                        <Button
                          type="button"
                          variant="outline"
                          onClick={() => pickDir("outputDir")}
                          disabled={busy}
                        >
                          浏览
                        </Button>
                      </div>
                    </div>
                  </div>
                  <p className="text-[11px] text-muted-foreground">
                    {prefs.outputLayout === "flat"
                      ? "一级扁平模式：.olb、.dra/.psm/.pad/.ssm、.step 与 footprint_map.csv 全部直接输出到所选目录，Allegro 三个库路径填同一目录即可。"
                      : "标准分层模式：在所选目录下按 Cadence/pcb、3D、Datasheet 分类存放；若已存在同名 .olb 将自动备份并追加。"}
                  </p>
                  <p className="text-[11px] text-muted-foreground">
                    {CADENCE_PATH_RULE_HINT_ZH}
                  </p>
                  <CadencePathWarningBanner issues={activePathIssues} />
                </div>
              ) : (
                <div className={cn("space-y-2.5 border p-2.5", SHADCN_PANEL_RADIUS)}>
                  <p className="text-[11px] text-muted-foreground">
                    {prefs.olbMode === "per_component"
                      ? "当前为独立 OLB 模式：每个器件将以器件名单独输出到所选 .olb 所在目录（未填则输出到 PCB 目录）。"
                      : "追加前自动备份原 .olb（生成 .olb.bak），默认跳过同名已有器件。"}
                  </p>
                  <p className="text-[11px] text-muted-foreground">
                    {CADENCE_PATH_RULE_HINT_ZH}
                  </p>
                  <div className="space-y-1">
                    <Label className="text-xs">OrCAD 原理图库 (.olb)</Label>
                    <div className="flex gap-1.5">
                      <Input
                        value={prefs.appendOlbFile}
                        onChange={(e) => patch("appendOlbFile", e.target.value)}
                        placeholder="选择已有 .olb 文件（纯英文无空格路径）..."
                        className={cn(
                          !appendOlbSafety.safe &&
                            "border-amber-500/70 focus-visible:border-amber-500"
                        )}
                        disabled={busy}
                      />
                      <Button type="button" variant="outline" onClick={pickOlb} disabled={busy}>
                        浏览
                      </Button>
                    </div>
                  </div>
                  <div className="space-y-1">
                    <Label className="text-xs">Allegro PCB 封装目录</Label>
                    <div className="flex gap-1.5">
                      <Input
                        value={prefs.appendPcbDir}
                        onChange={(e) => patch("appendPcbDir", e.target.value)}
                        placeholder="选择已有 Allegro 封装文件夹..."
                        className={cn(
                          !appendPcbSafety.safe &&
                            "border-amber-500/70 focus-visible:border-amber-500"
                        )}
                        disabled={busy}
                      />
                      <Button
                        type="button"
                        variant="outline"
                        onClick={() => pickDir("appendPcbDir")}
                        disabled={busy}
                      >
                        浏览
                      </Button>
                    </div>
                  </div>
                  <div className="space-y-1">
                    <Label className="text-xs">3D STEP 模型目录（可选）</Label>
                    <div className="flex gap-1.5">
                      <Input
                        value={prefs.appendStepDir}
                        onChange={(e) => patch("appendStepDir", e.target.value)}
                        placeholder="留空则自动建 3D 子目录"
                        className={cn(
                          !appendStepSafety.safe &&
                            "border-amber-500/70 focus-visible:border-amber-500"
                        )}
                        disabled={busy}
                      />
                      <Button
                        type="button"
                        variant="outline"
                        onClick={() => pickDir("appendStepDir")}
                        disabled={busy}
                      >
                        浏览
                      </Button>
                    </div>
                  </div>
                  <CadencePathWarningBanner issues={activePathIssues} />
                </div>
              )}

              {/* Core Output Options (compact 2-col grid) */}
              <div className={cn("space-y-2 border p-2.5", SHADCN_PANEL_RADIUS)}>
                <p className="text-xs font-medium">输出内容</p>
                <div className="grid grid-cols-2 gap-x-2 gap-y-2 text-xs">
                  <label className="flex items-center gap-2 cursor-pointer">
                    <Checkbox
                      checked={prefs.generateOlb}
                      onCheckedChange={(v) => patch("generateOlb", Boolean(v))}
                      disabled={busy}
                    />
                    <span className="truncate">OrCAD 原理图 (.olb)</span>
                  </label>
                  <label className="flex items-center gap-2 cursor-pointer">
                    <Checkbox
                      checked={prefs.generateAllegro}
                      onCheckedChange={(v) => patch("generateAllegro", Boolean(v))}
                      disabled={busy}
                    />
                    <span className="truncate">Allegro PCB 封装</span>
                  </label>
                  <label className="flex items-center gap-2 cursor-pointer">
                    <Checkbox
                      checked={prefs.downloadStep}
                      onCheckedChange={(v) => patch("downloadStep", Boolean(v))}
                      disabled={busy}
                    />
                    <span className="truncate">3D STEP 模型</span>
                  </label>
                  <label className="flex items-center gap-2 cursor-pointer">
                    <Checkbox
                      checked={prefs.downloadDatasheet}
                      onCheckedChange={(v) => patch("downloadDatasheet", Boolean(v))}
                      disabled={busy}
                    />
                    <span className="truncate">PDF 数据手册</span>
                  </label>
                </div>

                {lcscCodes.length === 1 && prefs.generateOlb && (
                  <label
                    className="flex items-center gap-2 border-t pt-2 text-xs cursor-pointer"
                    title={
                      captureBridgeReady
                        ? undefined
                        : "请先启动 OrCAD Capture 并打开原理图页面"
                    }
                  >
                    <Checkbox
                      checked={autoPlace && captureBridgeReady}
                      onCheckedChange={(v) => setAutoPlace(Boolean(v))}
                      disabled={busy || !captureBridgeReady}
                    />
                    <span className={!captureBridgeReady ? "text-muted-foreground" : "font-medium"}>
                      生成后直接放入当前 Capture 原理图
                      {!captureBridgeReady ? "（未连接）" : ""}
                    </span>
                  </label>
                )}
              </div>

              {/* Pre-generation Footprint / Symbol Rename Editor (Collapsible) */}
              {namingRows.length > 0 && (
                <Collapsible open={namingOpen} onOpenChange={setNamingOpen}>
                  <CollapsibleTrigger asChild>
                    <Button
                      type="button"
                      variant="outline"
                      size="sm"
                      className="h-auto w-full justify-between py-1.5 text-xs font-normal"
                    >
                      <span className="flex min-w-0 flex-wrap items-center gap-1.5">
                        <span className="font-medium">封装与符号命名（生成前可改名）</span>
                        <Badge variant="secondary" className="px-1.5 text-[10px] font-normal">
                          {namingRows.length} 个
                        </Badge>
                        {overrideCount > 0 && (
                          <Badge variant="default" className="px-1.5 text-[10px] font-normal">
                            已改 {overrideCount} 项
                          </Badge>
                        )}
                        {padConflictCount > 0 && (
                          <Badge variant="destructive" className="px-1.5 text-[10px] font-normal">
                            封装重名冲突
                          </Badge>
                        )}
                      </span>
                      <IconPlaceholder
                        lucide={namingOpen ? "ChevronDown" : "ChevronRight"}
                        hugeicons={namingOpen ? "ArrowDown01Icon" : "ArrowRight01Icon"}
                        remixicon={namingOpen ? "RiArrowDownSLine" : "RiArrowRightSLine"}
                        className="size-3.5 text-muted-foreground"
                      />
                    </Button>
                  </CollapsibleTrigger>
                  <CollapsibleContent
                    className={cn("mt-2 space-y-2 border bg-muted/20 p-2.5 text-xs", SHADCN_PANEL_RADIUS)}
                  >
                    <div className="flex items-center justify-between gap-2">
                      <p className="text-[11px] text-muted-foreground">
                        留空使用默认名；改名后自动同步 .olb 的 PCB Footprint、.dra/.psm、3D 文件名及 footprint_map.csv。
                      </p>
                      {overrideCount > 0 && (
                        <Button
                          type="button"
                          size="xs"
                          variant="ghost"
                          className="shrink-0"
                          onClick={() => setNameOverrides({})}
                          disabled={busy}
                        >
                          全部还原
                        </Button>
                      )}
                    </div>
                    {hydratingNames && (
                      <p className="text-[11px] text-muted-foreground">
                        正在读取队列器件默认封装名...
                      </p>
                    )}
                    <ScrollArea viewportClassName="max-h-56 [&>div]:!block">
                      <div className="space-y-2 p-1 pr-2">
                        {namingRows.map((row) => (
                          <div
                            key={row.code}
                            className={cn(
                              "space-y-1.5 border bg-background p-2",
                              SHADCN_ITEM_RADIUS,
                              row.padConflict && "border-destructive/60"
                            )}
                          >
                            <div className="flex items-center justify-between gap-1.5">
                              <div className="flex min-w-0 flex-wrap items-center gap-1.5">
                                <Badge
                                  variant="secondary"
                                  className="shrink-0 font-mono text-[10px] font-normal"
                                >
                                  {row.code}
                                </Badge>
                                <span className="truncate font-medium" title={row.mpn}>
                                  {row.mpn}
                                </span>
                                {row.padConflict ? (
                                  <Badge variant="destructive" className="text-[10px] font-normal">
                                    重名且焊盘数不同
                                  </Badge>
                                ) : row.sharedFootprint ? (
                                  <Badge variant="outline" className="text-[10px] font-normal">
                                    共用封装
                                  </Badge>
                                ) : null}
                              </div>
                              {row.hasOverride && (
                                <Button
                                  type="button"
                                  size="xs"
                                  variant="ghost"
                                  className="shrink-0 text-[11px] text-muted-foreground"
                                  onClick={() => clearNameOverride(row.code)}
                                  disabled={busy}
                                >
                                  还原
                                </Button>
                              )}
                            </div>

                            {row.packageRaw && (
                              <p
                                className="truncate font-mono text-[10px] text-muted-foreground"
                                title={row.packageRaw}
                              >
                                原立创封装：{row.packageRaw}
                              </p>
                            )}

                            <div className="grid grid-cols-1 gap-1.5 sm:grid-cols-2">
                              <div className="space-y-0.5">
                                <Label className="text-[11px] text-muted-foreground">
                                  封装名 (PCB Footprint)
                                </Label>
                                <Input
                                  value={row.customFp}
                                  onChange={(e) =>
                                    patchNameOverride(row.code, "footprintName", e.target.value)
                                  }
                                  placeholder={row.defaultFootprint}
                                  disabled={busy}
                                  className={cn(
                                    "font-mono text-xs",
                                    (row.fpSanitizedDiff || row.fpTooLong) &&
                                      "border-amber-500/70 focus-visible:border-amber-500"
                                  )}
                                />
                                {(row.fpSanitizedDiff || row.fpTooLong) && (
                                  <p className="truncate font-mono text-[10px] text-amber-600 dark:text-amber-400">
                                    将规范为：{row.effectiveFp}
                                  </p>
                                )}
                              </div>
                              <div className="space-y-0.5">
                                <Label className="text-[11px] text-muted-foreground">
                                  符号名 (Symbol，可选)
                                </Label>
                                <Input
                                  value={row.customSym}
                                  onChange={(e) =>
                                    patchNameOverride(row.code, "symbolName", e.target.value)
                                  }
                                  placeholder={row.defaultSymbol}
                                  disabled={busy}
                                  className={cn(
                                    "font-mono text-xs",
                                    (row.symSanitizedDiff || row.symTooLong) &&
                                      "border-amber-500/70 focus-visible:border-amber-500"
                                  )}
                                />
                                {(row.symSanitizedDiff || row.symTooLong) && (
                                  <p className="truncate font-mono text-[10px] text-amber-600 dark:text-amber-400">
                                    将规范为：{row.effectiveSym}
                                  </p>
                                )}
                              </div>
                            </div>
                          </div>
                        ))}
                      </div>
                    </ScrollArea>
                  </CollapsibleContent>
                </Collapsible>
              )}

              {/* Advanced & Compatibility Options (Collapsible) */}
              <Collapsible open={advancedOpen} onOpenChange={setAdvancedOpen}>
                <CollapsibleTrigger asChild>
                  <Button
                    type="button"
                    variant="outline"
                    size="sm"
                    className="h-auto w-full justify-between py-1.5 text-xs font-normal"
                  >
                    <span className="flex min-w-0 flex-wrap items-center gap-1.5">
                      <span className="font-medium">高级与兼容选项</span>
                      {prefs.olbMode === "per_component" && (
                        <Badge variant="outline" className="h-4 px-1 text-[10px] font-normal">
                          独立 OLB
                        </Badge>
                      )}
                      {prefs.duplicatePolicy === "overwrite" && (
                        <Badge variant="outline" className="h-4 px-1 text-[10px] font-normal">
                          覆盖更新
                        </Badge>
                      )}
                      {prefs.encryptedEnvMode && (
                        <Badge variant="secondary" className="h-4 px-1 text-[10px] font-normal">
                          加密兼容
                        </Badge>
                      )}
                      {prefs.nameCompat31 && (
                        <Badge variant="outline" className="h-4 px-1 text-[10px] font-normal">
                          16.6 兼容
                        </Badge>
                      )}
                    </span>
                    <IconPlaceholder
                      lucide={advancedOpen ? "ChevronDown" : "ChevronRight"}
                      hugeicons={advancedOpen ? "ArrowDown01Icon" : "ArrowRight01Icon"}
                      remixicon={advancedOpen ? "RiArrowDownSLine" : "RiArrowRightSLine"}
                      className="size-3.5 text-muted-foreground"
                    />
                  </Button>
                </CollapsibleTrigger>
                <CollapsibleContent
                  className={cn("mt-2 space-y-2 border bg-muted/20 p-2.5 text-xs", SHADCN_PANEL_RADIUS)}
                >
                  <div className="space-y-1 border-b pb-2">
                    <div className="flex items-center justify-between gap-2">
                      <span className={!prefs.generateOlb ? "text-muted-foreground" : "font-medium"}>
                        OLB 输出方式
                      </span>
                      <div className="flex gap-1">
                        <Button
                          type="button"
                          size="xs"
                          variant={prefs.olbMode === "merged" ? "secondary" : "ghost"}
                          onClick={() => patch("olbMode", "merged")}
                          disabled={busy || !prefs.generateOlb}
                        >
                          合并单库
                        </Button>
                        <Button
                          type="button"
                          size="xs"
                          variant={prefs.olbMode === "per_component" ? "secondary" : "ghost"}
                          onClick={() => patch("olbMode", "per_component")}
                          disabled={busy || !prefs.generateOlb}
                        >
                          独立文件
                        </Button>
                      </div>
                    </div>
                    <p className="text-[11px] text-muted-foreground">
                      {prefs.olbMode === "per_component"
                        ? "每个器件单独生成 <器件名>.olb，同批重名时自动附加立创编号。"
                        : "所有器件合并写入同一个 .olb 原理图库文件。"}
                    </p>
                  </div>
                  <div className="flex items-center justify-between gap-2 border-b pb-2">
                    <span className="font-medium">同名器件策略</span>
                    <div className="flex gap-1">
                      <Button
                        type="button"
                        size="xs"
                        variant={prefs.duplicatePolicy === "skip" ? "secondary" : "ghost"}
                        onClick={() => patch("duplicatePolicy", "skip")}
                        disabled={busy}
                      >
                        跳过已有
                      </Button>
                      <Button
                        type="button"
                        size="xs"
                        variant={prefs.duplicatePolicy === "overwrite" ? "secondary" : "ghost"}
                        onClick={() => patch("duplicatePolicy", "overwrite")}
                        disabled={busy}
                      >
                        覆盖更新
                      </Button>
                    </div>
                  </div>
                  <label
                    className="flex items-center gap-2 cursor-pointer"
                    title="忽略立创原始引脚电气属性（如 Input、Output、Power 等），导出 OrCAD 原理图符号时统一设为 Passive。"
                  >
                    <Checkbox
                      checked={prefs.forcePassivePins}
                      onCheckedChange={(v) => patch("forcePassivePins", Boolean(v))}
                      disabled={busy || !prefs.generateOlb}
                    />
                    <span className={!prefs.generateOlb ? "text-muted-foreground" : undefined}>
                      原理图引脚属性统一设为 Passive
                    </span>
                  </label>
                  <label
                    className="flex items-center gap-2 cursor-pointer"
                    title="跨多 Part 单元忽略大小写检测重名引脚，同名组内所有引脚均自动追加 _引脚号 后缀。"
                  >
                    <Checkbox
                      checked={prefs.deduplicatePinNames}
                      onCheckedChange={(v) => patch("deduplicatePinNames", Boolean(v))}
                      disabled={busy || !prefs.generateOlb}
                    />
                    <span className={!prefs.generateOlb ? "text-muted-foreground" : undefined}>
                      原理图重名引脚自动追加 _引脚号 后缀
                    </span>
                  </label>
                  <label className="flex items-center gap-2 cursor-pointer">
                    <Checkbox
                      checked={prefs.bindStep3d}
                      onCheckedChange={(v) => patch("bindStep3d", Boolean(v))}
                      disabled={busy || !prefs.downloadStep || !prefs.generateAllegro}
                    />
                    <span>Allegro 自动绑定 3D STEP (axlStepSet)</span>
                  </label>
                  <label className="flex items-center gap-2 cursor-pointer">
                    <Checkbox
                      checked={prefs.stripLcedaLogo}
                      onCheckedChange={(v) => patch("stripLcedaLogo", Boolean(v))}
                      disabled={busy || !prefs.downloadStep}
                    />
                    <span>自动去除 3D 中的 LCEDA / EasyEDA Logo</span>
                  </label>
                  <label className="flex items-center gap-2 cursor-pointer">
                    <Checkbox
                      checked={prefs.thermalPasteWindowing}
                      onCheckedChange={(v) => patch("thermalPasteWindowing", Boolean(v))}
                      disabled={busy || !prefs.generateAllegro}
                    />
                    <span>大散热焊盘钢网分窗开孔 (~65%)</span>
                  </label>
                  <label className="flex items-center gap-2 cursor-pointer">
                    <Checkbox
                      checked={prefs.generateDevicesTxt}
                      onCheckedChange={(v) => patch("generateDevicesTxt", Boolean(v))}
                      disabled={busy}
                    />
                    <span>导出 devices/*.txt 描述文件</span>
                  </label>
                  <label className="flex items-center gap-2 cursor-pointer">
                    <Checkbox
                      checked={prefs.nameCompat31}
                      onCheckedChange={(v) => patch("nameCompat31", Boolean(v))}
                      disabled={busy}
                    />
                    <span>31 字符封装名兼容（Cadence 16.6 老工程）</span>
                  </label>
                  <div className="space-y-0.5 border-t pt-2">
                    <label
                      className="flex items-center gap-2 cursor-pointer"
                      title="适用于安装了透明加密软件导致无头模式崩溃 (0xC0000005) 的电脑；开启后将保留真实 HOME 并弹出 Allegro 窗口自动执行编译后关闭，若仍失败会保留一键脚本供手动运行。"
                    >
                      <Checkbox
                        checked={prefs.encryptedEnvMode}
                        onCheckedChange={(v) => patch("encryptedEnvMode", Boolean(v))}
                        disabled={busy || !prefs.generateAllegro}
                      />
                      <span className={!prefs.generateAllegro ? "text-muted-foreground" : "font-medium"}>
                        加密环境兼容模式（可见 Allegro 窗口）
                      </span>
                    </label>
                    <p className="pl-6 text-[11px] text-muted-foreground">
                      规避透明加密软件无头崩溃 (0xC0000005)，失败自动保留脚本。
                    </p>
                  </div>
                </CollapsibleContent>
              </Collapsible>
            </div>
          ) : (
          /* Result View */
          <div className="min-w-0 space-y-3 py-1">
            {/* Compact Summary Banner */}
            <div className={cn("space-y-2 border border-emerald-500/30 bg-emerald-500/10 p-3 text-xs", SHADCN_PANEL_RADIUS)}>
              <div className="flex flex-wrap items-center justify-between gap-2">
                <p className="min-w-0 truncate font-semibold text-emerald-700 dark:text-emerald-400">
                  生成完成 · {result.components.length} 个器件 ·{" "}
                  {(result.elapsedMs / 1000).toFixed(1)}s
                  {result.cadenceVersion ? ` · ${result.cadenceVersion}` : ""}
                </p>
                <div className="flex shrink-0 items-center gap-1.5">
                  {result.footprintMapPath && (
                    <Button
                      type="button"
                      size="xs"
                      variant="outline"
                      className="shrink-0 bg-background/80"
                      onClick={() => handleOpenFolder(result.footprintMapPath)}
                      title={result.footprintMapPath}
                    >
                      <IconPlaceholder
                        lucide="FileSpreadsheet"
                        hugeicons="Invoice01Icon"
                        remixicon="RiFileExcel2Line"
                      />
                      <span>映射表 CSV</span>
                    </Button>
                  )}
                  <Button
                    type="button"
                    size="xs"
                    variant="outline"
                    className="shrink-0 bg-background/80"
                    onClick={() => handleOpenFolder(result.outputRoot)}
                  >
                    <IconPlaceholder
                      lucide="FolderOpen"
                      hugeicons="Folder02Icon"
                      remixicon="RiFolderOpenLine"
                    />
                    <span>打开目录</span>
                  </Button>
                </div>
              </div>
              <div className="space-y-1 text-[11px] leading-snug text-muted-foreground">
                <p className="break-all font-mono">{result.outputRoot}</p>
                {result.olbPath ? (
                  <p className="break-all border-t border-emerald-500/20 pt-1 font-mono">
                    <span className="mr-1 font-sans font-medium text-foreground/80">
                      OLB
                    </span>
                    {result.olbPath}
                  </p>
                ) : (
                  result.olbPaths &&
                  result.olbPaths.length > 0 && (
                    <p className="border-t border-emerald-500/20 pt-1">
                      <span className="mr-1 font-medium text-foreground/80">OLB</span>
                      已按器件名生成 {result.olbPaths.length} 个独立 .olb 文件
                    </p>
                  )
                )}
              </div>
            </div>

            {/* Per-component Result Cards (narrow-window friendly, zero horizontal scroll) */}
            <ScrollArea viewportClassName="max-h-60 [&>div]:!block">
              <div className="space-y-2 pr-2">
              {result.components.map((c) => (
                <div
                  key={c.lcscCode}
                  className={cn("space-y-2 border bg-card p-2.5 text-xs", SHADCN_ITEM_RADIUS)}
                >
                  <div className="flex items-start justify-between gap-2">
                    <div className="min-w-0 flex-1 space-y-0.5">
                      <div className="flex flex-wrap items-center gap-1.5">
                        <span
                          className="truncate font-medium text-foreground"
                          title={c.symbolName}
                        >
                          {c.symbolName}
                        </span>
                        <Badge
                          variant="secondary"
                          className="shrink-0 font-mono text-[10px] font-normal"
                        >
                          {c.lcscCode}
                        </Badge>
                        {c.nameNote && (
                          <Badge
                            variant="outline"
                            className="shrink-0 text-[10px] font-normal"
                          >
                            {c.nameNote}
                          </Badge>
                        )}
                      </div>
                      <p
                        className="truncate font-mono text-[11px] text-muted-foreground"
                        title={
                          c.packageRaw && c.packageRaw !== c.footprintName
                            ? `${c.footprintName}（原: ${c.packageRaw}）`
                            : c.footprintName
                        }
                      >
                        {c.footprintName}
                        {c.packageRaw && c.packageRaw !== c.footprintName ? (
                          <span className="ml-1.5 font-sans text-[10px] opacity-75">
                            ← {c.packageRaw}
                          </span>
                        ) : null}
                      </p>
                    </div>
                    {(c.olbPath || result.olbPath) && (
                      <Button
                        type="button"
                        size="xs"
                        variant="outline"
                        className="shrink-0 whitespace-nowrap"
                        disabled={
                          !captureBridgeReady ||
                          placingCode === c.lcscCode ||
                          c.olbStatus === "failed" ||
                          c.olbStatus === "fallback_edif"
                        }
                        title={
                          captureBridgeReady
                            ? "放置到当前 OrCAD Capture 原理图"
                            : "请先启动 OrCAD Capture 并打开原理图页面"
                        }
                        onClick={() =>
                          handlePlaceInCapture(
                            (c.olbPath || result.olbPath)!,
                            c.symbolName,
                            c.lcscCode
                          )
                        }
                      >
                        {placingCode === c.lcscCode ? "放置中..." : "放入 Capture"}
                      </Button>
                    )}
                  </div>

                  <div className="flex flex-wrap items-center gap-1.5">
                    <StatusPill prefix="OrCAD" status={c.olbStatus} />
                    <StatusPill prefix="Allegro" status={c.allegroStatus} />
                    <StatusPill prefix="3D" status={c.stepStatus} />
                  </div>
                </div>
              ))}
              </div>
            </ScrollArea>

            {result.warnings.length > 0 && (
              <div className={cn("space-y-1.5 border border-amber-500/40 bg-amber-500/10 p-2.5 text-xs", SHADCN_PANEL_RADIUS)}>
                <div className="flex items-center justify-between gap-2">
                  <p className="font-medium text-amber-700 dark:text-amber-400">提示与告警</p>
                  {result.allegroScriptPath && (
                    <Button
                      type="button"
                      size="xs"
                      variant="outline"
                      className="bg-background/80 text-[11px]"
                      onClick={() => {
                        const scriptDir = result.allegroScriptPath?.replace(/[\\/][^\\/]+$/, "");
                        void handleOpenFolder(scriptDir || result.pcbDir || result.outputRoot);
                      }}
                    >
                      打开编译脚本目录
                    </Button>
                  )}
                </div>
                {result.warnings.map((w, i) => (
                  <p key={i} className="break-words text-[11px] leading-relaxed text-muted-foreground">
                    · {w}
                  </p>
                ))}
              </div>
            )}
          </div>
        )}
          </div>
        </ScrollArea>

        {/* Pinned live progress bar: always visible above footer without scrolling */}
        {!result && busy && progress && (
          <LcscProgressPanel
            progress={progress}
            stages={plannedStages}
            className="shrink-0"
          />
        )}
        {result && placingCode && placeProgress && (
          <LcscProgressPanel
            progress={placeProgress}
            stages={["capture"]}
            className="shrink-0"
          />
        )}

        <DialogFooter className="shrink-0 flex-row justify-end gap-2">
          {result ? (
            <>
              <Button type="button" size="sm" variant="outline" onClick={() => setResult(null)}>
                返回配置
              </Button>
              <Button type="button" size="sm" onClick={() => onOpenChange(false)}>
                完成
              </Button>
            </>
          ) : (
            <>
              <Button
                type="button"
                size="sm"
                variant="outline"
                onClick={() => onOpenChange(false)}
                disabled={busy}
              >
                取消
              </Button>
              <Button type="button" size="sm" onClick={handleGenerate} disabled={busy}>
                {busy ? "正在生成..." : "开始生成封装库"}
              </Button>
            </>
          )}
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

function StatusPill({ prefix, status }: { prefix: string; status: string }) {
  const map: Record<string, { label: string; cls: string }> = {
    created: { label: "已生成", cls: "bg-emerald-500/15 text-emerald-700 dark:text-emerald-400" },
    created_with_3d: { label: "已绑3D", cls: "bg-emerald-500/15 text-emerald-700 dark:text-emerald-400" },
    appended: { label: "已追加", cls: "bg-emerald-500/15 text-emerald-700 dark:text-emerald-400" },
    downloaded: { label: "已下载", cls: "bg-emerald-500/15 text-emerald-700 dark:text-emerald-400" },
    downloaded_cleaned: { label: "已去Logo", cls: "bg-emerald-500/15 text-emerald-700 dark:text-emerald-400" },
    skipped_exists: { label: "已存在", cls: "bg-blue-500/15 text-blue-700 dark:text-blue-400" },
    skipped_duplicate: { label: "同批去重", cls: "bg-blue-500/15 text-blue-700 dark:text-blue-400" },
    reused_in_batch: { label: "同批复用", cls: "bg-blue-500/15 text-blue-700 dark:text-blue-400" },
    fallback_edif: { label: "EDIF降级", cls: "bg-amber-500/15 text-amber-700 dark:text-amber-400" },
    partial_dra_only: { label: "仅.dra", cls: "bg-amber-500/15 text-amber-700 dark:text-amber-400" },
    unavailable: { label: "无数据", cls: "bg-muted text-muted-foreground" },
    disabled: { label: "未勾选", cls: "bg-muted text-muted-foreground" },
    failed: { label: "失败", cls: "bg-red-500/15 text-red-700 dark:text-red-400" },
  };
  const info = map[status] ?? { label: status, cls: "bg-muted text-muted-foreground" };
  return (
    <Badge
      variant="secondary"
      className={cn("h-auto shrink-0 gap-1 px-1.5 py-0.5 text-[10px] font-medium", info.cls)}
    >
      <span className="opacity-70">{prefix}</span>
      <span>{info.label}</span>
    </Badge>
  );
}
