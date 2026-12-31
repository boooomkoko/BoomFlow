import { useCallback, useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { toast } from "sonner";

import { Alert, AlertDescription } from "@/components/ui/alert";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { ButtonGroup } from "@/components/ui/button-group";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { IconPlaceholder } from "@/components/ui/icons/icon-placeholder";
import { Label } from "@/components/ui/label";
import { ScrollArea } from "@/components/ui/scroll-area";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Switch } from "@/components/ui/switch";
import { Tabs, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { boomflowApi } from "@/features/boomflow/api/boomflow-api";
import { SHADCN_ITEM_RADIUS } from "@/features/boomflow/constants";
import { useCaptureBridgeEvents } from "@/features/boomflow/hooks/use-capture-bridge-events";
import { useAppStore } from "@/features/boomflow/store";
import type {
  CaptureOffpageAuditOrphanItem,
  CaptureOffpageAuditResult,
  CaptureOffpageAuditScope,
  CaptureOffpageDirection,
  CaptureOffpageResult,
  CaptureOffpageSelectionResult
} from "@/features/boomflow/types";
import { cn } from "@/lib/utils";

type OffpageTab = "offpage" | "wire-net" | "audit";

const PREFS_STORAGE_KEY = "boomflow:capture-offpage:prefs:v1";

interface OffpagePrefs {
  expandPartPins: boolean;
  wireLengthDoc: number;
  auditDirection: CaptureOffpageDirection;
}

const DEFAULT_PREFS: OffpagePrefs = {
  expandPartPins: true,
  wireLengthDoc: 0,
  auditDirection: "input"
};

function loadPrefs(): OffpagePrefs {
  try {
    const raw = window.localStorage.getItem(PREFS_STORAGE_KEY);
    if (!raw) return DEFAULT_PREFS;
    const parsed = JSON.parse(raw) as Partial<OffpagePrefs>;
    const auditDirection: CaptureOffpageDirection =
      parsed.auditDirection === "output" || parsed.auditDirection === "bidirectional"
        ? parsed.auditDirection
        : "input";
    return {
      expandPartPins: typeof parsed.expandPartPins === "boolean" ? parsed.expandPartPins : DEFAULT_PREFS.expandPartPins,
      wireLengthDoc: typeof parsed.wireLengthDoc === "number" && parsed.wireLengthDoc >= 0 ? parsed.wireLengthDoc : 0,
      auditDirection
    };
  } catch {
    return DEFAULT_PREFS;
  }
}

const DIRECTIONS: Array<{
  key: CaptureOffpageDirection;
  lucide: string;
  hugeicons: string;
  remixicon: string;
}> = [
  { key: "input", lucide: "ArrowLeftToLine", hugeicons: "ArrowLeft01Icon", remixicon: "RiArrowLeftLine" },
  { key: "output", lucide: "ArrowRightFromLine", hugeicons: "ArrowRight01Icon", remixicon: "RiArrowRightLine" },
  { key: "bidirectional", lucide: "ArrowLeftRight", hugeicons: "ArrowLeftRightIcon", remixicon: "RiArrowLeftRightLine" }
];

const WIRE_LENGTH_OPTIONS: Array<{ value: string; labelKey: string }> = [
  { value: "0", labelKey: "wireLengthAuto" },
  { value: "100", labelKey: "wireLengthStandard" },
  { value: "120", labelKey: "wireLengthMedium" },
  { value: "150", labelKey: "wireLengthLong" },
  { value: "200", labelKey: "wireLengthExtra" }
];

function getShortPageLabel(pageName?: string, rawPageName?: string): string {
  if (rawPageName && rawPageName.trim()) return rawPageName.trim();
  if (!pageName) return "";
  const idx = pageName.lastIndexOf("/");
  return idx >= 0 ? pageName.slice(idx + 1) : pageName;
}

const KIND_LABEL_KEYS: Record<string, string> = {
  offpage: "kindOffpage",
  wire: "kindWire",
  pin: "kindPin",
  port: "kindPort",
  part: "kindPart"
};

export function CaptureOffpageView() {
  const { t } = useTranslation("capture-offpage");
  const busy = useAppStore((s) => s.busy);
  const captureBridgeStatus = useAppStore((s) => s.captureBridgeStatus);

  const [activeTab, setActiveTab] = useState<OffpageTab>("offpage");
  const [prefs, setPrefs] = useState<OffpagePrefs>(loadPrefs);
  const [runningKey, setRunningKey] = useState<string | null>(null);
  const [inspecting, setInspecting] = useState(false);
  const [selectionInfo, setSelectionInfo] = useState<CaptureOffpageSelectionResult | null>(null);
  const [lastResult, setLastResult] = useState<CaptureOffpageResult | null>(null);
  const [auditResult, setAuditResult] = useState<CaptureOffpageAuditResult | null>(null);
  const [auditError, setAuditError] = useState<string | null>(null);
  const inspectingRef = useRef(false);
  const queuedInspectRef = useRef(false);
  const auditingRef = useRef(false);
  const autoAuditAttemptedRef = useRef(false);
  const busyRef = useRef(busy);
  busyRef.current = busy;
  const runningKeyRef = useRef<string | null>(runningKey);
  runningKeyRef.current = runningKey;
  const activeTabRef = useRef<OffpageTab>(activeTab);
  activeTabRef.current = activeTab;
  const auditResultRef = useRef<CaptureOffpageAuditResult | null>(auditResult);
  auditResultRef.current = auditResult;

  useEffect(() => {
    try {
      window.localStorage.setItem(PREFS_STORAGE_KEY, JSON.stringify(prefs));
    } catch {
      // Ignore storage quota errors
    }
  }, [prefs]);

  const updatePref = useCallback(<K extends keyof OffpagePrefs>(key: K, value: OffpagePrefs[K]) => {
    setPrefs((prev) => ({ ...prev, [key]: value }));
  }, []);

  const bridgeReady = Boolean(captureBridgeStatus?.bridgeReady);
  const bridgeChecked = captureBridgeStatus !== null;
  const disabled = busy || runningKey !== null || !bridgeReady;

  const inspectSelection = useCallback(
    async (silent = false) => {
      if (!bridgeReady) return;
      if (inspectingRef.current) {
        queuedInspectRef.current = true;
        return;
      }
      inspectingRef.current = true;
      setInspecting(true);
      try {
        const result = await boomflowApi.inspectCaptureOffpageSelection();
        setSelectionInfo(result);
        if (!silent && result.selectedCount === 0) {
          toast.info(t("noSelection"));
        }
      } catch (err) {
        if (!silent) {
          toast.error(t("toastFailed"), {
            description: err instanceof Error ? err.message : undefined
          });
        }
      } finally {
        inspectingRef.current = false;
        setInspecting(false);
        if (queuedInspectRef.current) {
          queuedInspectRef.current = false;
          void inspectSelection(true);
        }
      }
    },
    [bridgeReady, t]
  );

  useEffect(() => {
    if (!bridgeReady) return;
    if (activeTabRef.current !== "audit") {
      void inspectSelection(true);
    }
    const handleFocus = () => {
      if (activeTabRef.current !== "audit" && !busyRef.current && runningKeyRef.current === null) {
        void inspectSelection(true);
      }
    };
    window.addEventListener("focus", handleFocus);
    return () => {
      window.removeEventListener("focus", handleFocus);
    };
  }, [bridgeReady, inspectSelection]);

  const showResultToast = useCallback(
    (result: CaptureOffpageResult) => {
      const failureDesc = result.failures?.slice(0, 3).map((f) => `${f.netName}: ${f.error}`).join("; ");
      const created = result.createdCount ?? result.placedCount;
      const replaced = result.replacedCount ?? 0;

      if (result.failedCount > 0 && result.placedCount > 0) {
        toast.warning(t("toastPartial", { placed: result.placedCount, failed: result.failedCount }), {
          description: failureDesc
        });
      } else if (replaced > 0) {
        toast.success(t("toastReplaced", { created, replaced }));
      } else if (result.placedCount > 0) {
        toast.success(t("toastSuccess", { count: result.placedCount }));
      } else if (result.failedCount > 0) {
        toast.error(t("toastFailed"), { description: failureDesc });
      } else {
        toast.info(result.message || t("noSelection"));
      }
    },
    [t]
  );

  const handlePlaceOffpage = useCallback(
    async (direction: CaptureOffpageDirection) => {
      setRunningKey(direction);
      try {
        const result = await boomflowApi.createCaptureOffpage({
          direction,
          mode: "offpage",
          expandPartPins: prefs.expandPartPins
        });
        setLastResult(result);
        showResultToast(result);
        void inspectSelection(true);
      } catch (err) {
        toast.error(t("toastFailed"), {
          description: err instanceof Error ? err.message : undefined
        });
      } finally {
        setRunningKey(null);
      }
    },
    [inspectSelection, prefs.expandPartPins, showResultToast, t]
  );

  const handleFlipDirection = useCallback(async () => {
    setRunningKey("flip");
    try {
      const result = await boomflowApi.flipCaptureOffpageDirection();
      setLastResult(result);
      if (result.failedCount > 0 && result.placedCount > 0) {
        toast.warning(t("toastPartial", { placed: result.placedCount, failed: result.failedCount }));
      } else if (result.placedCount > 0) {
        toast.success(t("toastFlipped", { count: result.placedCount }));
      } else if (result.failedCount > 0) {
        toast.error(t("toastFailed"), { description: result.failures?.[0]?.error });
      } else {
        toast.info(t("toastFlipEmpty"));
      }
      void inspectSelection(true);
    } catch (err) {
      toast.error(t("toastFailed"), {
        description: err instanceof Error ? err.message : undefined
      });
    } finally {
      setRunningKey(null);
    }
  }, [inspectSelection, t]);

  const handleAlignNames = useCallback(async () => {
    setRunningKey("align");
    try {
      const result = await boomflowApi.realignCaptureOffpageNames({ scope: "selection", fallbackToPage: true });
      if (result.alignedCount > 0) {
        toast.success(t("toastAligned", { count: result.alignedCount }));
      } else {
        toast.info(t("toastAlignEmpty"));
      }
    } catch (err) {
      toast.error(t("toastFailed"), {
        description: err instanceof Error ? err.message : undefined
      });
    } finally {
      setRunningKey(null);
    }
  }, [t]);

  const handleWireNet = useCallback(async () => {
    setRunningKey("wire-net");
    try {
      const result = await boomflowApi.createCaptureOffpage({
        direction: "input",
        mode: "wire-net",
        expandPartPins: true,
        wireLengthDoc: prefs.wireLengthDoc
      });
      setLastResult(result);
      showResultToast(result);
      void inspectSelection(true);
    } catch (err) {
      toast.error(t("toastFailed"), {
        description: err instanceof Error ? err.message : undefined
      });
    } finally {
      setRunningKey(null);
    }
  }, [inspectSelection, prefs.wireLengthDoc, showResultToast, t]);

  const formatAuditError = useCallback(
    (err: unknown): string => {
      const raw = err instanceof Error ? err.message : String(err ?? "");
      if (/Unable to resolve active design|Unable to resolve the active schematic page|DboSession_s_pDboSession/i.test(raw)) {
        return t("auditNoActivePage");
      }
      return raw || t("toastAuditFailed");
    },
    [t]
  );

  const handleAudit = useCallback(
    async (scope: CaptureOffpageAuditScope, silent = false) => {
      if (!bridgeReady || auditingRef.current) return;
      auditingRef.current = true;
      setRunningKey(`audit:${scope}`);
      setAuditError(null);
      try {
        const result = await boomflowApi.auditCaptureOffpage({ scope });
        setAuditResult(result);
        setAuditError(null);
        if (!silent) {
          toast.success(
            t("toastAuditDone", {
              connected: result.connectedCount,
              missing: result.missingItems.length,
              orphan: result.orphanItems.length
            })
          );
        }
      } catch (err) {
        const description = formatAuditError(err);
        setAuditError(description);
        if (!silent) {
          toast.error(t("toastAuditFailed"), { description });
        }
      } finally {
        auditingRef.current = false;
        setRunningKey(null);
      }
    },
    [bridgeReady, formatAuditError, t]
  );

  // Auto-run active-page audit at most once per Audit tab entry / bridge connect when no result is loaded yet
  useEffect(() => {
    if (!bridgeReady || activeTab !== "audit") {
      autoAuditAttemptedRef.current = false;
      if (!bridgeReady) {
        setAuditError(null);
      }
      return;
    }
    if (auditResultRef.current !== null || autoAuditAttemptedRef.current) {
      return;
    }
    if (busyRef.current || runningKeyRef.current !== null || auditingRef.current) {
      return;
    }
    autoAuditAttemptedRef.current = true;
    void handleAudit("page", true);
  }, [activeTab, bridgeReady, handleAudit]);

  // Proactive Capture event push (zero polling): selection, page switch, design switch, connectivity edits
  useCaptureBridgeEvents({
    enabled: bridgeReady,
    events: [
      "capture.selection.changed",
      "capture.page.changed",
      "capture.design.changed",
      "capture.schematic.modified"
    ],
    coalesceMs: 80,
    onEvent: (envelope) => {
      if (busyRef.current || runningKeyRef.current !== null || auditingRef.current) return;
      const tab = activeTabRef.current;
      const curAudit = auditResultRef.current;

      if (envelope.event === "capture.design.changed") {
        setLastResult(null);
        setAuditResult(null);
        setAuditError(null);
        if (tab === "audit") {
          autoAuditAttemptedRef.current = true;
          void handleAudit(curAudit?.scope === "design" ? "design" : "page", true);
        } else {
          autoAuditAttemptedRef.current = false;
          void inspectSelection(true);
        }
        return;
      }

      if (envelope.event === "capture.page.changed") {
        if (tab === "audit") {
          if (!curAudit || curAudit.scope === "page") {
            autoAuditAttemptedRef.current = true;
            void handleAudit("page", true);
          }
        } else {
          void inspectSelection(true);
        }
        return;
      }

      if (envelope.event === "capture.schematic.modified") {
        if (tab === "audit" && curAudit) {
          void handleAudit(curAudit.scope === "design" ? "design" : "page", true);
        } else if (tab !== "audit") {
          void inspectSelection(true);
        }
        return;
      }

      if (envelope.event === "capture.selection.changed" && tab !== "audit") {
        void inspectSelection(true);
      }
    }
  });

  const handleLocateOrphan = useCallback(
    async (item: CaptureOffpageAuditOrphanItem) => {
      setRunningKey(`locate:${item.pageName || ""}:${item.netName}`);
      try {
        const result = await boomflowApi.selectCaptureOffpageByNet({
          netName: item.netName,
          pageName: item.pageName,
          schematicName: item.schematicName,
          rawPageName: item.rawPageName
        });
        if (result.selectedCount > 0) {
          toast.success(t("toastLocateSuccess", { netName: item.netName }));
          void inspectSelection(true);
        } else {
          toast.info(t("toastLocateEmpty", { netName: item.netName }));
        }
      } catch (err) {
        toast.error(t("toastFailed"), {
          description: err instanceof Error ? err.message : undefined
        });
      } finally {
        setRunningKey(null);
      }
    },
    [inspectSelection, t]
  );

  const handleApplyMissing = useCallback(
    async (items: Array<{ netName: string; pageName: string }>, key: string) => {
      if (items.length === 0) return;
      const currentScope: CaptureOffpageAuditScope = auditResult?.scope === "design" ? "design" : "page";
      setRunningKey(key);
      try {
        const result = await boomflowApi.applyCaptureOffpageMissing({
          scope: currentScope,
          direction: prefs.auditDirection,
          selectedItems: items
        });
        showResultToast(result);
        void handleAudit(currentScope, true);
      } catch (err) {
        toast.error(t("toastFailed"), {
          description: err instanceof Error ? err.message : undefined
        });
      } finally {
        setRunningKey(null);
      }
    },
    [auditResult?.scope, handleAudit, prefs.auditDirection, showResultToast, t]
  );

  const directionLabel = (dir: string) => {
    if (dir === "input") return t("input");
    if (dir === "output") return t("output");
    if (dir === "bidirectional") return t("bidirectional");
    return "";
  };

  return (
    <div className="space-y-4">
      <Card>
        <CardHeader className="space-y-1">
          <CardTitle>{t("title")}</CardTitle>
          <CardDescription>{t("description")}</CardDescription>
        </CardHeader>
        <CardContent className="space-y-4">
          {bridgeChecked && !bridgeReady ? (
            <Alert variant="destructive">
              <AlertDescription>{t("bridgeNotConnected")}</AlertDescription>
            </Alert>
          ) : null}

          <Tabs
            value={activeTab}
            onValueChange={(v) => setActiveTab(v === "wire-net" || v === "audit" ? v : "offpage")}
          >
            <TabsList className="w-full">
              <TabsTrigger value="offpage" className="flex-1">
                {t("offpageTab")}
              </TabsTrigger>
              <TabsTrigger value="wire-net" className="flex-1">
                {t("wireNetTab")}
              </TabsTrigger>
              <TabsTrigger value="audit" className="flex-1">
                {t("auditTab")}
              </TabsTrigger>
            </TabsList>
          </Tabs>

          {/* Shared Live Selection Strip for Off-Page & Wire+Net tabs */}
          {activeTab !== "audit" ? (
            <div className={cn("space-y-2 border bg-muted/20 p-2.5", SHADCN_ITEM_RADIUS)}>
              <div className="flex items-center justify-between gap-2">
                <span className="truncate text-xs font-medium text-muted-foreground">
                  {selectionInfo && selectionInfo.selectedCount > 0
                    ? t("selectedCount", { count: selectionInfo.selectedCount })
                    : t("noSelection")}
                </span>
                <Button
                  type="button"
                  variant="ghost"
                  size="xs"
                  onClick={() => void inspectSelection(false)}
                  disabled={disabled || inspecting}
                  className="shrink-0 px-2 text-xs text-muted-foreground hover:text-foreground"
                >
                  <IconPlaceholder
                    lucide="RefreshCw"
                    hugeicons="Refresh01Icon"
                    remixicon="RiRefreshLine"
                    className={cn("mr-1 size-3", inspecting && "animate-spin")}
                  />
                  {inspecting ? t("inspecting") : t("refreshSelection")}
                </Button>
              </div>

              {selectionInfo && selectionInfo.items.length > 0 ? (
                <div className="flex flex-wrap gap-1.5">
                  {selectionInfo.items.slice(0, 12).map((item, idx) => {
                    const dirText = directionLabel(item.direction);
                    return (
                      <div
                        key={`${item.kind}-${item.netName}-${idx}`}
                        className={cn(
                          "inline-flex items-center gap-1.5 border bg-background px-2 py-0.5 text-xs",
                          SHADCN_ITEM_RADIUS
                        )}
                      >
                        <Badge variant="outline" className="h-4 px-1 text-[10px]">
                          {t(KIND_LABEL_KEYS[item.kind] || "kindWire")}
                        </Badge>
                        <span className="max-w-28 truncate font-mono font-medium">
                          {item.netName || t("unnamedNet")}
                        </span>
                        {item.kind === "part" ? (
                          <span className="text-[10px] text-muted-foreground">
                            {t("unconnectedPins", { count: item.pinCount })}
                          </span>
                        ) : dirText ? (
                          <Badge variant="secondary" className="h-4 px-1 text-[10px]">
                            {dirText}
                          </Badge>
                        ) : item.hasExistingOffpage ? (
                          <Badge variant="secondary" className="h-4 px-1 text-[10px]">
                            {t("hasOffpageTag")}
                          </Badge>
                        ) : null}
                      </div>
                    );
                  })}
                  {selectionInfo.items.length > 12 ? (
                    <Badge variant="outline" className="text-xs">
                      {t("moreItems", { count: selectionInfo.items.length - 12 })}
                    </Badge>
                  ) : null}
                </div>
              ) : null}
            </div>
          ) : null}

          {/* Tab 1: Off-Page Connector */}
          {activeTab === "offpage" ? (
            <div className="space-y-3">
              <ButtonGroup className="w-full">
                {DIRECTIONS.map((dir) => (
                  <Button
                    key={dir.key}
                    type="button"
                    variant="outline"
                    className="flex h-auto flex-1 flex-col items-center gap-1.5 px-3 py-3.5 text-sm font-medium"
                    onClick={() => void handlePlaceOffpage(dir.key)}
                    disabled={disabled}
                  >
                    <IconPlaceholder
                      lucide={dir.lucide}
                      hugeicons={dir.hugeicons}
                      remixicon={dir.remixicon}
                      className="size-4.5"
                    />
                    <span>{runningKey === dir.key ? t("creating") : t(dir.key)}</span>
                  </Button>
                ))}
              </ButtonGroup>

              <div className="grid grid-cols-2 gap-2">
                <Button
                  type="button"
                  variant="outline"
                  onClick={() => void handleFlipDirection()}
                  disabled={disabled}
                >
                  <IconPlaceholder
                    lucide="Repeat"
                    hugeicons="RepeatIcon"
                    remixicon="RiRepeatLine"
                    className="mr-1.5 size-3.5"
                  />
                  {runningKey === "flip" ? t("creating") : t("flipDirection")}
                </Button>
                <Button
                  type="button"
                  variant="outline"
                  onClick={() => void handleAlignNames()}
                  disabled={disabled}
                >
                  <IconPlaceholder
                    lucide="AlignLeft"
                    hugeicons="TextAlignLeftIcon"
                    remixicon="RiAlignLeft"
                    className="mr-1.5 size-3.5"
                  />
                  {runningKey === "align" ? t("creating") : t("alignNames")}
                </Button>
              </div>

              <div className={cn("flex items-center justify-between gap-3 border p-3", SHADCN_ITEM_RADIUS)}>
                <div className="space-y-0.5">
                  <Label htmlFor="expand-part-pins" className="cursor-pointer text-xs">
                    {t("expandPartPins")}
                  </Label>
                  <p className="text-xs text-muted-foreground">{t("expandPartPinsHint")}</p>
                </div>
                <Switch
                  id="expand-part-pins"
                  checked={prefs.expandPartPins}
                  onCheckedChange={(checked) => updatePref("expandPartPins", checked)}
                  disabled={disabled}
                />
              </div>

              <p className="text-xs text-muted-foreground">{t("offpageHint")}</p>
            </div>
          ) : null}

          {/* Tab 2: Wire + Net Alias */}
          {activeTab === "wire-net" ? (
            <div className="space-y-3">
              <div className={cn("flex items-center justify-between gap-3 border p-3", SHADCN_ITEM_RADIUS)}>
                <Label htmlFor="wire-length" className="shrink-0 text-xs">
                  {t("wireLength")}
                </Label>
                <Select
                  value={String(prefs.wireLengthDoc)}
                  onValueChange={(value) => updatePref("wireLengthDoc", Number(value) || 0)}
                  disabled={disabled}
                >
                  <SelectTrigger id="wire-length" size="sm" className="w-36 text-xs">
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    {WIRE_LENGTH_OPTIONS.map((opt) => (
                      <SelectItem key={opt.value} value={opt.value}>
                        {t(opt.labelKey)}
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
              </div>

              <Button
                type="button"
                variant="default"
                className="flex h-auto w-full flex-col items-center gap-1.5 px-4 py-4 text-sm font-medium"
                onClick={() => void handleWireNet()}
                disabled={disabled}
              >
                <IconPlaceholder lucide="Cable" hugeicons="ElectricWireIcon" remixicon="RiLink" className="size-5" />
                <span>{runningKey === "wire-net" ? t("creating") : t("wireNetAction")}</span>
              </Button>

              <p className="text-xs text-muted-foreground">{t("wireNetHint")}</p>
            </div>
          ) : null}

          {/* Tab 3: Cross-Page Connectivity Audit */}
          {activeTab === "audit" ? (
            <div className="space-y-3">
              <ButtonGroup className="w-full">
                <Button
                  type="button"
                  variant="outline"
                  className="flex h-auto flex-1 flex-col items-center gap-1.5 px-3 py-3 text-xs font-medium"
                  onClick={() => void handleAudit("page", false)}
                  disabled={disabled}
                >
                  <IconPlaceholder
                    lucide="FileSearch"
                    hugeicons="FileSearchIcon"
                    remixicon="RiFileSearchLine"
                    className="size-4.5"
                  />
                  <span>{runningKey === "audit:page" ? t("auditScanning") : t("auditScanPage")}</span>
                </Button>
                <Button
                  type="button"
                  variant="outline"
                  className="flex h-auto flex-1 flex-col items-center gap-1.5 px-3 py-3 text-xs font-medium"
                  onClick={() => void handleAudit("design", false)}
                  disabled={disabled}
                >
                  <IconPlaceholder
                    lucide="FolderSearch"
                    hugeicons="FolderSearchIcon"
                    remixicon="RiFolderOpenLine"
                    className="size-4.5"
                  />
                  <span>{runningKey === "audit:design" ? t("auditScanning") : t("auditScanDesign")}</span>
                </Button>
              </ButtonGroup>

              {!auditResult ? (
                <div className="space-y-2">
                  {auditError ? (
                    <Alert>
                      <AlertDescription>{auditError}</AlertDescription>
                    </Alert>
                  ) : null}
                  <p className="text-xs text-muted-foreground">{t("auditHint")}</p>
                </div>
              ) : (
                <div className="space-y-3">
                  <div className="flex items-center justify-between gap-2 text-xs text-muted-foreground">
                    <span className="truncate font-mono">
                      {auditResult.scope === "design"
                        ? t("auditRootBadge", {
                            name: auditResult.rootSchematicName || auditResult.designName || "Root",
                            pages: auditResult.scannedPageCount ?? 0
                          })
                        : auditResult.activePageName}
                    </span>
                    <Badge variant="outline" className="shrink-0 font-mono text-[10px]">
                      {auditResult.totalOffpages} Off-Page
                    </Badge>
                  </div>

                  <div className="grid grid-cols-3 gap-2">
                    <div className={cn("border bg-muted/20 px-2 py-1.5 text-center", SHADCN_ITEM_RADIUS)}>
                      <div className="text-[11px] text-muted-foreground">{t("auditConnected")}</div>
                      <div className="mt-0.5 text-base font-semibold tabular-nums">{auditResult.connectedCount}</div>
                    </div>
                    <div className={cn("border bg-muted/20 px-2 py-1.5 text-center", SHADCN_ITEM_RADIUS)}>
                      <div className="text-[11px] text-muted-foreground">{t("auditMissing")}</div>
                      <div className="mt-0.5 text-base font-semibold tabular-nums">
                        {auditResult.missingItems.length}
                      </div>
                    </div>
                    <div className={cn("border bg-muted/20 px-2 py-1.5 text-center", SHADCN_ITEM_RADIUS)}>
                      <div className="text-[11px] text-muted-foreground">{t("auditOrphan")}</div>
                      <div className="mt-0.5 text-base font-semibold tabular-nums">
                        {auditResult.orphanItems.length}
                      </div>
                    </div>
                  </div>

                  {auditResult.missingItems.length === 0 && auditResult.orphanItems.length === 0 ? (
                    <div
                      className={cn(
                        "flex items-center gap-2 border bg-muted/20 p-3 text-xs text-muted-foreground",
                        SHADCN_ITEM_RADIUS
                      )}
                    >
                      <IconPlaceholder
                        lucide="CheckCircle2"
                        hugeicons="CheckmarkCircle02Icon"
                        remixicon="RiCheckboxCircleLine"
                        className="size-4 shrink-0 text-emerald-500"
                      />
                      <span>{t("auditAllGood")}</span>
                    </div>
                  ) : null}

                  {/* Orphan Off-Pages (potential typos) */}
                  {auditResult.orphanItems.length > 0 ? (
                    <div className="space-y-1.5">
                      <div className="flex items-center gap-1.5 text-xs font-medium text-amber-600 dark:text-amber-400">
                        <IconPlaceholder
                          lucide="AlertTriangle"
                          hugeicons="Alert02Icon"
                          remixicon="RiAlertLine"
                          className="size-3.5"
                        />
                        <span>{t("auditOrphanTitle")}</span>
                      </div>
                      <ScrollArea
                        className={cn("overflow-hidden border", SHADCN_ITEM_RADIUS)}
                        viewportClassName="max-h-52 [&>div]:!block"
                      >
                        <div className="divide-y">
                        {auditResult.orphanItems.map((item, idx) => {
                          const pageLabel = getShortPageLabel(item.pageName, item.rawPageName);
                          return (
                            <div
                              key={`${item.pageName || ""}-${item.netName}-${idx}`}
                              className="flex items-center justify-between gap-2 px-2.5 py-1.5 text-xs"
                            >
                              <div className="min-w-0 space-y-0.5">
                                <div className="flex items-center gap-1.5">
                                  <span className="truncate font-mono font-medium">{item.netName}</span>
                                  {directionLabel(item.direction) ? (
                                    <Badge variant="secondary" className="h-4 shrink-0 px-1 text-[10px]">
                                      {directionLabel(item.direction)}
                                    </Badge>
                                  ) : null}
                                </div>
                                {auditResult.scope === "design" && pageLabel ? (
                                  <div className="truncate font-mono text-[10px] text-muted-foreground">
                                    {t("auditOnPage", { page: pageLabel })}
                                  </div>
                                ) : null}
                              </div>
                              <Button
                                type="button"
                                variant="ghost"
                                size="xs"
                                className="shrink-0 px-2 text-xs"
                                disabled={disabled}
                                onClick={() => void handleLocateOrphan(item)}
                              >
                                <IconPlaceholder
                                  lucide="Crosshair"
                                  hugeicons="Target01Icon"
                                  remixicon="RiFocus3Line"
                                  className="mr-1 size-3"
                                />
                                {t("auditLocate")}
                              </Button>
                            </div>
                          );
                        })}
                        </div>
                      </ScrollArea>
                    </div>
                  ) : null}

                  {/* Missing Off-Pages (cross-page nets lacking connector here) */}
                  {auditResult.missingItems.length > 0 ? (
                    <div className="space-y-2">
                      <div className="text-xs font-medium">{t("auditMissingTitle")}</div>

                      <div className="flex items-center gap-2">
                        <Select
                          value={prefs.auditDirection}
                          onValueChange={(v) =>
                            updatePref(
                              "auditDirection",
                              v === "output" || v === "bidirectional" ? v : "input"
                            )
                          }
                          disabled={disabled}
                        >
                          <SelectTrigger size="sm" className="w-24 text-xs">
                            <SelectValue />
                          </SelectTrigger>
                          <SelectContent>
                            <SelectItem value="input">{t("input")}</SelectItem>
                            <SelectItem value="output">{t("output")}</SelectItem>
                            <SelectItem value="bidirectional">{t("bidirectional")}</SelectItem>
                          </SelectContent>
                        </Select>

                        <Button
                          type="button"
                          variant="outline"
                          size="sm"
                          className="flex-1 text-xs"
                          disabled={disabled}
                          onClick={() =>
                            void handleApplyMissing(
                              auditResult.missingItems.map((m) => ({
                                netName: m.netName,
                                pageName: m.pageName
                              })),
                              "apply-all"
                            )
                          }
                        >
                          <IconPlaceholder
                            lucide="Plus"
                            hugeicons="PlusSignIcon"
                            remixicon="RiAddLine"
                            className="mr-1 size-3.5"
                          />
                          {runningKey === "apply-all"
                            ? t("creating")
                            : t("auditFillAll", { count: auditResult.missingItems.length })}
                        </Button>
                      </div>

                      <ScrollArea
                        className={cn("overflow-hidden border", SHADCN_ITEM_RADIUS)}
                        viewportClassName="max-h-52 [&>div]:!block"
                      >
                        <div className="divide-y">
                        {auditResult.missingItems.map((item, idx) => {
                          const pageLabel = getShortPageLabel(item.pageName, item.rawPageName);
                          const shortRefs = item.referencePages
                            .slice(0, 3)
                            .map((rp) => getShortPageLabel(rp))
                            .join(", ");
                          return (
                            <div
                              key={`${item.pageName}-${item.netName}-${idx}`}
                              className="flex items-center justify-between gap-2 px-2.5 py-1.5 text-xs"
                            >
                              <div className="min-w-0 space-y-0.5">
                                <div className="truncate font-mono font-medium">{item.netName}</div>
                                <div className="truncate text-[10px] text-muted-foreground">
                                  {auditResult.scope === "design" && pageLabel
                                    ? `${t("auditOnPage", { page: pageLabel })} · ${t("auditRefPages", { pages: shortRefs })}`
                                    : shortRefs}
                                </div>
                              </div>
                              <Button
                                type="button"
                                variant="ghost"
                                size="xs"
                                className="shrink-0 px-2 text-xs"
                                disabled={disabled}
                                onClick={() =>
                                  void handleApplyMissing(
                                    [{ netName: item.netName, pageName: item.pageName }],
                                    `apply:${item.pageName}:${item.netName}`
                                  )
                                }
                              >
                                {t("auditFillOne")}
                              </Button>
                            </div>
                          );
                        })}
                        </div>
                      </ScrollArea>
                    </div>
                  ) : null}
                </div>
              )}
            </div>
          ) : null}
        </CardContent>
      </Card>

      {/* Last Action Result Card */}
      {lastResult && activeTab !== "audit" ? (
        <Card>
          <CardHeader className="pb-3">
            <CardTitle className="text-sm">{t("resultTitle")}</CardTitle>
            <CardDescription className="text-xs">{lastResult.message}</CardDescription>
          </CardHeader>
          <CardContent className="space-y-3">
            <div className="grid grid-cols-3 gap-2">
              <div className={cn("border bg-muted/20 px-2 py-1.5 text-center", SHADCN_ITEM_RADIUS)}>
                <div className="text-[11px] text-muted-foreground">{t("created")}</div>
                <div className="mt-0.5 text-base font-semibold tabular-nums">
                  {lastResult.createdCount ?? lastResult.placedCount}
                </div>
              </div>
              <div className={cn("border bg-muted/20 px-2 py-1.5 text-center", SHADCN_ITEM_RADIUS)}>
                <div className="text-[11px] text-muted-foreground">{t("replaced")}</div>
                <div className="mt-0.5 text-base font-semibold tabular-nums">{lastResult.replacedCount ?? 0}</div>
              </div>
              <div className={cn("border bg-muted/20 px-2 py-1.5 text-center", SHADCN_ITEM_RADIUS)}>
                <div className="text-[11px] text-muted-foreground">{t("failed")}</div>
                <div className="mt-0.5 text-base font-semibold tabular-nums">{lastResult.failedCount}</div>
              </div>
            </div>

            {lastResult.items && lastResult.items.length > 0 ? (
              <ScrollArea
                className={cn("overflow-hidden border", SHADCN_ITEM_RADIUS)}
                viewportClassName="max-h-44 [&>div]:!block"
              >
                <div className="divide-y">
                {lastResult.items.map((item, idx) => {
                  const badgeText =
                    item.action === "failed"
                      ? t("badgeFailed")
                      : item.action === "replaced"
                        ? t("badgeReplaced")
                        : t("badgePlaced");
                  return (
                    <div
                      key={`${item.netName}-${idx}`}
                      className="flex items-center justify-between gap-2 px-2.5 py-1.5 text-xs"
                    >
                      <div className="flex min-w-0 items-center gap-1.5">
                        <span className="truncate font-mono font-medium">{item.netName}</span>
                        <Badge
                          variant={
                            item.action === "failed"
                              ? "destructive"
                              : item.action === "replaced"
                                ? "secondary"
                                : "default"
                          }
                          className="h-4.5 shrink-0 px-1.5 text-[10px]"
                        >
                          {badgeText}
                        </Badge>
                      </div>
                      <span className="shrink-0 font-mono text-[11px] text-muted-foreground">
                        {item.action === "failed" && item.error
                          ? item.error
                          : directionLabel(item.direction || "") || item.symbolName || ""}
                      </span>
                    </div>
                  );
                })}
                </div>
              </ScrollArea>
            ) : null}
          </CardContent>
        </Card>
      ) : null}
    </div>
  );
}
