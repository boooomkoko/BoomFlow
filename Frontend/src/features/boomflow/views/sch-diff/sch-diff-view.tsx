import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { toast } from "sonner";

import { useTheme } from "@/components/theme-provider";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle
} from "@/components/ui/dialog";
import { IconPlaceholder } from "@/components/ui/icons/icon-placeholder";
import { Input } from "@/components/ui/input";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { ScrollArea } from "@/components/ui/scroll-area";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue
} from "@/components/ui/select";
import { Separator } from "@/components/ui/separator";
import { Tabs, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { ToggleGroup, ToggleGroupItem } from "@/components/ui/toggle-group";
import { boomflowApi, isNativeBridgeAvailable } from "@/features/boomflow/api/boomflow-api";
import {
  COMPACT_WINDOW_WIDTH,
  SHADCN_CONTROL_RADIUS,
  SHADCN_ITEM_RADIUS,
  SHADCN_PANEL_RADIUS
} from "@/features/boomflow/constants";
import type {
  SchDesignDocument,
  SchDiffFileItem,
  SchDiffResult,
  SchPage
} from "@/features/boomflow/generated";
import { useAppStore } from "@/features/boomflow/store";
import {
  formatMiddleEllipsisPath,
  getLogicalWindowWidth,
  loadWideModePref,
  saveWideModePref,
  setWindowExpandedByTool
} from "@/features/boomflow/utils";
import { cn } from "@/lib/utils";

import {
  SchDiffCanvas,
  type SchDiffCanvasHandle,
  type SchDiffViewMode
} from "./sch-diff-canvas";
import { SchDiffConfigDialog, type SchDiffConfig } from "./sch-diff-config-dialog";
import { buildStandaloneSchDiffHtml } from "./sch-diff-html-exporter";

const SCH_DIFF_CONFIG_KEY = "boomflow.schDiff.config.v1";
const WIDE_WINDOW_WIDTH = 1280;
const WIDE_BREAKPOINT_PX = 860;
const WIDE_PREF_TOOL_ID = "sch-diff";
const DEFAULT_VARIANT_SENTINEL = "__DEFAULT__";

type SlotId = "A" | "B";
type LeftTab = "comps" | "nets" | "pages";
type NarrowPane = "list" | "canvas" | "inspector";
type StatusFilter = "all" | "added" | "removed" | "modified";

interface SlotSpec {
  path: string;
  password: string;
  variant: string;
  doc: SchDesignDocument;
}

const COMP_CHANGE_LABEL: Record<string, string> = {
  value: "改值",
  footprint: "换封装",
  partName: "换器件",
  dnp: "DNP",
  pins: "引脚改网",
  property: "属性变更",
  page: "跨页移动",
  moved: "移位",
  rotated: "旋转",
  mirrored: "镜像"
};

function loadStoredConfig(): SchDiffConfig {
  const fallback: SchDiffConfig = {
    dsnDirs: [],
    includeSubdirs: true,
    enableNearRename: true,
    defaultPassword: ""
  };
  if (typeof window === "undefined") return fallback;
  try {
    const raw = window.localStorage.getItem(SCH_DIFF_CONFIG_KEY);
    if (!raw) return fallback;
    const parsed = JSON.parse(raw) as Partial<SchDiffConfig>;
    return {
      dsnDirs: Array.isArray(parsed.dsnDirs) ? parsed.dsnDirs : [],
      includeSubdirs: parsed.includeSubdirs ?? true,
      enableNearRename: parsed.enableNearRename ?? true,
      defaultPassword: typeof parsed.defaultPassword === "string" ? parsed.defaultPassword : ""
    };
  } catch {
    return fallback;
  }
}

function saveStoredConfig(cfg: SchDiffConfig) {
  if (typeof window === "undefined") return;
  try {
    window.localStorage.setItem(SCH_DIFF_CONFIG_KEY, JSON.stringify(cfg));
  } catch {
    // ignore storage errors
  }
}

function buildDefaultReportPath(slotA: SlotSpec | null, slotB: SlotSpec | null): string {
  const nameA = (slotA?.doc.designName || "A").replace(/[\\/:*?"<>|]+/g, "_");
  const nameB = (slotB?.doc.designName || "B").replace(/[\\/:*?"<>|]+/g, "_");
  const fileName = `${nameA}_vs_${nameB}_sch_diff.html`;
  const src = (slotB?.path || slotA?.path || "").trim();
  if (!src) return fileName;
  const idx = Math.max(src.lastIndexOf("\\"), src.lastIndexOf("/"));
  if (idx <= 0) return fileName;
  return `${src.slice(0, idx)}\\${fileName}`;
}

function extractErrorCode(err: unknown): string {
  if (err && typeof err === "object" && "code" in err) {
    return String((err as { code?: unknown }).code || "");
  }
  const msg = err instanceof Error ? err.message : String(err);
  if (msg.includes("DSN_PASSWORD_REQUIRED")) return "DSN_PASSWORD_REQUIRED";
  if (msg.includes("DSN_PASSWORD_INVALID")) return "DSN_PASSWORD_INVALID";
  return "";
}

export function SchDiffView() {
  const { resolvedTheme } = useTheme();
  const isDark = resolvedTheme
    ? resolvedTheme === "dark"
    : typeof document !== "undefined" && document.documentElement.classList.contains("dark");

  const captureBridgeStatus = useAppStore((s) => s.captureBridgeStatus);

  const canvasRef = useRef<SchDiffCanvasHandle | null>(null);
  const resizingWindowRef = useRef(false);
  const windowTransitionSeqRef = useRef(0);
  const revealTimerRef = useRef<number | null>(null);

  const [isWide, setIsWide] = useState(() =>
    typeof window !== "undefined" ? getLogicalWindowWidth() >= WIDE_BREAKPOINT_PX : false
  );
  const [windowTransition, setWindowTransition] = useState<"expanding" | "collapsing" | null>(null);
  const [justRevealed, setJustRevealed] = useState(false);
  const [narrowPane, setNarrowPane] = useState<NarrowPane>("canvas");

  const [config, setConfig] = useState<SchDiffConfig>(() => loadStoredConfig());
  const [configOpen, setConfigOpen] = useState(false);
  const [dsnFiles, setDsnFiles] = useState<SchDiffFileItem[]>([]);

  const [pickerSlot, setPickerSlot] = useState<SlotId | null>(null);
  const [pickerSearch, setPickerSearch] = useState("");

  // Password prompt for SYENCRYPT01 encrypted DSNs
  const [passwordPrompt, setPasswordPrompt] = useState<{
    slot: SlotId;
    path: string;
    variant: string;
    message: string;
  } | null>(null);
  const [passwordInput, setPasswordInput] = useState("");

  // Loaded A & B schematics + computed Diff result
  const [slotA, setSlotA] = useState<SlotSpec | null>(null);
  const [slotB, setSlotB] = useState<SlotSpec | null>(null);
  const [diff, setDiff] = useState<SchDiffResult | null>(null);
  const [loadingLabel, setLoadingLabel] = useState<string | null>(null);

  // Visual diff & display options
  const [viewMode, setViewMode] = useState<SchDiffViewMode>("overlay");
  const [activePageKey, setActivePageKey] = useState<string>("");
  const [showUnchanged, setShowUnchanged] = useState(true);
  const [showChangeBoxes, setShowChangeBoxes] = useState(true);
  const [showMoveVectors, setShowMoveVectors] = useState(true);
  const [showPinLabels, setShowPinLabels] = useState(true);
  const [electricalOnly, setElectricalOnly] = useState(true);

  // Blink controls
  const [blinkPlaying, setBlinkPlaying] = useState(true);
  const [blinkIntervalMs, setBlinkIntervalMs] = useState(500);
  const [blinkForceSide, setBlinkForceSide] = useState<"A" | "B" | null>(null);

  // Explorer sidebar state
  const [leftTab, setLeftTab] = useState<LeftTab>("comps");
  const [searchQuery, setSearchQuery] = useState("");
  const [statusFilter, setStatusFilter] = useState<StatusFilter>("all");
  const [includeUnchangedList, setIncludeUnchangedList] = useState(false);
  const [selectedRef, setSelectedRef] = useState<string | null>(null);
  const [selectedNet, setSelectedNet] = useState<string | null>(null);

  // Window width transition (same exact pattern as PcbDiffView / FootprintHub)
  useEffect(() => {
    const onResize = () => {
      if (resizingWindowRef.current) return;
      setIsWide(getLogicalWindowWidth() >= WIDE_BREAKPOINT_PX);
    };
    window.addEventListener("resize", onResize);
    return () => window.removeEventListener("resize", onResize);
  }, []);

  const runWindowWidthTransition = useCallback(async (nextWide: boolean, persistPref: boolean) => {
    const seq = ++windowTransitionSeqRef.current;
    const backgroundHex = document.documentElement.classList.contains("dark")
      ? "#0a0a0a"
      : "#ffffff";
    if (revealTimerRef.current !== null) {
      window.clearTimeout(revealTimerRef.current);
      revealTimerRef.current = null;
    }
    setJustRevealed(false);
    if (persistPref) saveWideModePref(WIDE_PREF_TOOL_ID, nextWide);
    setWindowExpandedByTool(nextWide);
    resizingWindowRef.current = true;
    setWindowTransition(nextWide ? "expanding" : "collapsing");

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
      // ignore in browser preview
    }
    if (windowTransitionSeqRef.current !== seq) return;
    resizingWindowRef.current = false;
    setIsWide(
      nextWide ? isNativeBridgeAvailable() || getLogicalWindowWidth() >= WIDE_BREAKPOINT_PX : false
    );
    setWindowTransition(null);
    setJustRevealed(true);
    revealTimerRef.current = window.setTimeout(() => {
      revealTimerRef.current = null;
      setJustRevealed(false);
    }, 180);
  }, []);

  useEffect(() => {
    if (loadWideModePref(WIDE_PREF_TOOL_ID) && getLogicalWindowWidth() < WIDE_BREAKPOINT_PX) {
      void runWindowWidthTransition(true, false);
    } else if (getLogicalWindowWidth() >= WIDE_BREAKPOINT_PX) {
      setWindowExpandedByTool(true);
      setIsWide(true);
    }
    return () => {
      windowTransitionSeqRef.current += 1;
      if (revealTimerRef.current !== null) {
        window.clearTimeout(revealTimerRef.current);
        revealTimerRef.current = null;
      }
    };
  }, [runWindowWidthTransition]);

  const handleToggleWide = useCallback(async () => {
    const effectiveWide =
      windowTransition === "expanding"
        ? true
        : windowTransition === "collapsing"
          ? false
          : isWide;
    await runWindowWidthTransition(!effectiveWide, true);
  }, [isWide, windowTransition, runWindowWidthTransition]);

  // Scan configured DSN directories
  const runScanDirs = useCallback(async (cfg: SchDiffConfig) => {
    if (cfg.dsnDirs.length === 0) {
      setDsnFiles([]);
      return;
    }
    try {
      const res = await boomflowApi.schDiffScanDirs({
        dirs: cfg.dsnDirs,
        includeSubdirs: cfg.includeSubdirs
      });
      setDsnFiles(res.items);
    } catch (err) {
      toast.error(err instanceof Error ? err.message : String(err));
    }
  }, []);

  useEffect(() => {
    void runScanDirs(config);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // Run backend Rust diff whenever both slots (or near-rename option) are ready
  const runCompare = useCallback(
    async (a: SlotSpec, b: SlotSpec, enableNearRename: boolean, force = false) => {
      setLoadingLabel("正在执行原理图语义与图形差异比对...");
      try {
        const res = await boomflowApi.schDiffCompare({
          pathA: a.path,
          pathB: b.path,
          passwordA: a.password || undefined,
          passwordB: b.password || undefined,
          variantA: a.variant || undefined,
          variantB: b.variant || undefined,
          enableNearRename,
          force
        });
        setDiff(res);
        setSlotA((prev) => (prev ? { ...prev, doc: res.designA } : prev));
        setSlotB((prev) => (prev ? { ...prev, doc: res.designB } : prev));
        setSelectedRef(null);
        setSelectedNet(null);

        // Auto-focus first page with electrical changes, else first changed page, else first page
        const firstElec = res.pages.find(
          (p) => p.status === "modified" || p.status === "added" || p.status === "removed"
        );
        const firstAny = res.pages.find((p) => p.status !== "unchanged") ?? res.pages[0];
        const target = firstElec ?? firstAny;
        if (target) {
          setActivePageKey(target.key);
        }

        toast.success("原理图对比完成", {
          description: `器件 +${res.counts.compAdded} -${res.counts.compRemoved} ~${res.counts.compModified} · 网络变动 ${
            res.counts.netAdded + res.counts.netRemoved + res.counts.netModified
          } (${res.elapsedMs.toFixed(0)}ms)`
        });
      } catch (err) {
        toast.error(err instanceof Error ? err.message : String(err));
      } finally {
        setLoadingLabel(null);
      }
    },
    []
  );

  // Load a single .DSN into Slot A or B
  const handleLoadSlot = useCallback(
    async (
      slot: SlotId,
      filePath: string,
      opts?: { password?: string; variant?: string; force?: boolean }
    ) => {
      setPickerSlot(null);
      const base = filePath.split(/[\\/]/).pop() || filePath;
      const pwd = opts?.password ?? config.defaultPassword;
      const variant = opts?.variant ?? "";
      setLoadingLabel(`正在解析 ${base} 到 ${slot} 槽位...`);
      try {
        const doc = await boomflowApi.schDiffLoadDesign({
          path: filePath,
          password: pwd || undefined,
          variant: variant || undefined,
          force: Boolean(opts?.force)
        });
        const nextSpec: SlotSpec = {
          path: filePath,
          password: pwd,
          variant,
          doc
        };
        const nextA = slot === "A" ? nextSpec : slotA;
        const nextB = slot === "B" ? nextSpec : slotB;

        if (slot === "A") setSlotA(nextSpec);
        else setSlotB(nextSpec);

        toast.success(
          `${slot === "A" ? "基准旧版 A" : "目标新版 B"} 已载入：${doc.designName}`,
          {
            description: `v${doc.formatVersion} · ${doc.pageCount} 页 · ${doc.componentCount} 器件 · ${doc.netCount} 网络 (${doc.elapsedMs.toFixed(
              0
            )}ms)`
          }
        );

        if (nextA && nextB) {
          await runCompare(nextA, nextB, config.enableNearRename, false);
        } else {
          setDiff(null);
          if (doc.pages.length > 0) {
            setActivePageKey(doc.pages[0].id);
          }
        }
      } catch (err) {
        const code = extractErrorCode(err);
        if (code === "DSN_PASSWORD_REQUIRED" || code === "DSN_PASSWORD_INVALID") {
          setPasswordInput("");
          setPasswordPrompt({
            slot,
            path: filePath,
            variant,
            message:
              code === "DSN_PASSWORD_INVALID"
                ? "密码不正确，请重新输入该 .DSN 的保护密码。"
                : "该 .DSN 文件启用了 OrCAD 密码保护 (SYENCRYPT01)，请输入密码解锁。"
          });
        } else {
          toast.error(err instanceof Error ? err.message : String(err));
        }
      } finally {
        setLoadingLabel(null);
      }
    },
    [config.defaultPassword, config.enableNearRename, slotA, slotB, runCompare]
  );

  const handlePickLocalDsn = useCallback(
    async (slot: SlotId) => {
      setPickerSlot(null);
      const picked = await boomflowApi.pickDsnFile();
      if (!picked) return;
      await handleLoadSlot(slot, picked);
    },
    [handleLoadSlot]
  );

  const handleSwapSlots = useCallback(() => {
    const nextA = slotB;
    const nextB = slotA;
    setSlotA(nextA);
    setSlotB(nextB);
    setSelectedRef(null);
    setSelectedNet(null);
    if (nextA && nextB) {
      void runCompare(nextA, nextB, config.enableNearRename, false);
    } else {
      setDiff(null);
    }
  }, [slotA, slotB, config.enableNearRename, runCompare]);

  // Keyboard shortcuts
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      const tag = (e.target as HTMLElement | null)?.tagName;
      if (tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT") return;
      const k = e.key.toLowerCase();
      if (k === "f") {
        e.preventDefault();
        canvasRef.current?.fitView();
      } else if (e.key === " " && viewMode === "blink") {
        e.preventDefault();
        setBlinkForceSide(null);
        setBlinkPlaying((p) => !p);
      } else if (k === "escape") {
        setSelectedRef(null);
        setSelectedNet(null);
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [viewMode]);

  // Resolve active page A and page B for rendering
  const activePageDiff = useMemo(() => {
    if (!diff) return null;
    return diff.pages.find((p) => p.key === activePageKey) ?? diff.pages[0] ?? null;
  }, [diff, activePageKey]);

  const activePageA: SchPage | null = useMemo(() => {
    if (diff && activePageDiff) {
      if (!activePageDiff.pageIdA) return null;
      return diff.designA.pages.find((p) => p.id === activePageDiff.pageIdA) ?? null;
    }
    if (slotA) {
      return slotA.doc.pages.find((p) => p.id === activePageKey) ?? slotA.doc.pages[0] ?? null;
    }
    return null;
  }, [diff, activePageDiff, slotA, activePageKey]);

  const activePageB: SchPage | null = useMemo(() => {
    if (diff && activePageDiff) {
      if (!activePageDiff.pageIdB) return null;
      return diff.designB.pages.find((p) => p.id === activePageDiff.pageIdB) ?? null;
    }
    if (!slotA && slotB) {
      return slotB.doc.pages.find((p) => p.id === activePageKey) ?? slotB.doc.pages[0] ?? null;
    }
    return null;
  }, [diff, activePageDiff, slotA, slotB, activePageKey]);

  // Filtered Explorer lists
  const filteredComponents = useMemo(() => {
    if (!diff) return [];
    const q = searchQuery.trim().toLowerCase();
    return diff.components.filter((c) => {
      if (!includeUnchangedList && c.status === "unchanged") return false;
      if (electricalOnly && c.status === "cosmetic") return false;
      if (statusFilter !== "all") {
        if (statusFilter === "modified") {
          if (c.status !== "modified" && c.status !== "cosmetic") return false;
        } else if (c.status !== statusFilter) {
          return false;
        }
      }
      if (q) {
        const hay = `${c.refdes} ${c.valueA} ${c.valueB} ${c.footprintA} ${c.footprintB} ${c.partNameA} ${c.partNameB} ${c.primaryPageKey}`.toLowerCase();
        if (!hay.includes(q)) return false;
      }
      return true;
    });
  }, [diff, searchQuery, statusFilter, includeUnchangedList, electricalOnly]);

  const filteredNets = useMemo(() => {
    if (!diff) return [];
    const q = searchQuery.trim().toLowerCase();
    return diff.nets.filter((n) => {
      if (!includeUnchangedList && n.status === "unchanged") return false;
      if (electricalOnly && n.status === "n-drift") return false;
      if (statusFilter !== "all") {
        if (statusFilter === "modified") {
          if (
            n.status !== "modified" &&
            n.status !== "renamed" &&
            n.status !== "renamed-approx" &&
            n.status !== "n-drift"
          ) {
            return false;
          }
        } else if (n.status !== statusFilter) {
          return false;
        }
      }
      if (q) {
        const hay = `${n.name} ${n.oldName} ${n.addedPins.join(" ")} ${n.removedPins.join(" ")}`.toLowerCase();
        if (!hay.includes(q)) return false;
      }
      return true;
    });
  }, [diff, searchQuery, statusFilter, includeUnchangedList, electricalOnly]);

  const filteredPages = useMemo(() => {
    if (!diff) return [];
    const q = searchQuery.trim().toLowerCase();
    return diff.pages.filter((p) => {
      if (electricalOnly && p.status === "cosmetic" && !includeUnchangedList) return false;
      if (q && !p.label.toLowerCase().includes(q)) return false;
      return true;
    });
  }, [diff, searchQuery, electricalOnly, includeUnchangedList]);

  const selectedCompItem = useMemo(
    () => (diff && selectedRef ? diff.components.find((c) => c.refdes === selectedRef) ?? null : null),
    [diff, selectedRef]
  );

  const selectedNetItem = useMemo(
    () => (diff && selectedNet ? diff.nets.find((n) => n.name === selectedNet) ?? null : null),
    [diff, selectedNet]
  );

  const popoverDsnFiles = useMemo(() => {
    const q = pickerSearch.trim().toLowerCase();
    if (!q) return dsnFiles;
    return dsnFiles.filter(
      (f) => f.name.toLowerCase().includes(q) || f.dir.toLowerCase().includes(q)
    );
  }, [dsnFiles, pickerSearch]);

  // Export Standalone Offline HTML Report
  const handleExportHtmlReport = useCallback(async () => {
    if (!diff) {
      toast.info("请先载入 A、B 两份 .DSN 原理图后再导出报告");
      return;
    }
    try {
      const html = buildStandaloneSchDiffHtml(diff, { isDark });
      const defaultPath = buildDefaultReportPath(slotA, slotB);
      const savePath = await boomflowApi.pickSaveHtmlPath(defaultPath);
      if (!savePath) return;
      await boomflowApi.writeTextFile({ path: savePath, content: html });
      toast.success("独立离线原理图对比报告已导出", {
        description: formatMiddleEllipsisPath(savePath, 52),
        action: {
          label: "打开报告",
          onClick: () => {
            void boomflowApi.openLocalPath({ path: savePath });
          }
        }
      });
    } catch (err) {
      toast.error(err instanceof Error ? err.message : String(err));
    }
  }, [diff, isDark, slotA, slotB]);

  // Locate in Live OrCAD Capture
  const handleLocateInCapturePart = useCallback(async (refdes: string, pageName: string) => {
    try {
      const res = await boomflowApi.locateCapturePart({
        refdes,
        pageName,
        zoom: true,
        zoomOutSteps: 1
      });
      if (res.located) {
        toast.success(`已在 Capture 中定位 ${refdes}`);
      } else {
        toast.warning(res.message || `未在当前 Capture 工程中找到 ${refdes}`);
      }
    } catch (err) {
      toast.error(err instanceof Error ? err.message : String(err));
    }
  }, []);

  const handleLocateInCaptureNet = useCallback(async (netName: string, pageName: string) => {
    try {
      const res = await boomflowApi.selectCaptureOffpageByNet({
        netName,
        pageName
      });
      if (res.selectedCount > 0) {
        toast.success(`已在 Capture 中选中网络 ${netName}`);
      } else {
        toast.warning(res.message || `当前页未找到 ${netName} 的跨页连接符`);
      }
    } catch (err) {
      toast.error(err instanceof Error ? err.message : String(err));
    }
  }, []);

  // Status Badge Helper
  const statusBadge = (st: string) => {
    if (st === "added") {
      return (
        <Badge
          variant="outline"
          className="h-4 border-emerald-500/40 bg-emerald-500/10 px-1 text-[9.5px] text-emerald-600 dark:text-emerald-400"
        >
          新增
        </Badge>
      );
    }
    if (st === "removed") {
      return (
        <Badge
          variant="outline"
          className="h-4 border-rose-500/40 bg-rose-500/10 px-1 text-[9.5px] text-rose-600 dark:text-rose-400"
        >
          删除
        </Badge>
      );
    }
    if (st === "modified") {
      return (
        <Badge
          variant="outline"
          className="h-4 border-amber-500/40 bg-amber-500/10 px-1 text-[9.5px] text-amber-600 dark:text-amber-400"
        >
          变更
        </Badge>
      );
    }
    if (st === "renamed") {
      return (
        <Badge
          variant="outline"
          className="h-4 border-sky-500/40 bg-sky-500/10 px-1 text-[9.5px] text-sky-600 dark:text-sky-400"
        >
          重命名
        </Badge>
      );
    }
    if (st === "renamed-approx") {
      return (
        <Badge
          variant="outline"
          className="h-4 border-amber-500/40 bg-amber-500/10 px-1 text-[9.5px] text-amber-600 dark:text-amber-400"
        >
          疑似重命名
        </Badge>
      );
    }
    if (st === "n-drift") {
      return (
        <Badge variant="secondary" className="h-4 px-1 text-[9.5px] text-muted-foreground">
          N号漂移
        </Badge>
      );
    }
    if (st === "cosmetic") {
      return (
        <Badge variant="secondary" className="h-4 px-1 text-[9.5px] text-muted-foreground">
          纯排版
        </Badge>
      );
    }
    return (
      <Badge variant="secondary" className="h-4 px-1 text-[9.5px]">
        一致
      </Badge>
    );
  };

  // Slot Picker Popover (A = baseline, B = target)
  const captureDesigns = captureBridgeStatus?.designs ?? [];
  const captureReady = Boolean(captureBridgeStatus?.bridgeReady);

  const renderSlotPicker = (slot: SlotId, loaded: SlotSpec | null) => {
    const isA = slot === "A";
    const isOpen = pickerSlot === slot;
    return (
      <Popover
        open={isOpen}
        onOpenChange={(open) => {
          setPickerSlot(open ? slot : null);
          if (open) setPickerSearch("");
        }}
      >
        <PopoverTrigger asChild>
          <Button
            type="button"
            variant="outline"
            size="sm"
            disabled={Boolean(loadingLabel)}
            title={
              loaded
                ? `${loaded.doc.designName} (${loaded.path})`
                : isA
                  ? "选择基准旧版 .DSN 原理图"
                  : "选择对比新版 .DSN 原理图"
            }
            className={cn(
              "min-w-0 flex-1 justify-start gap-1 px-1.5 text-xs font-normal",
              isWide && "max-w-52",
              loaded
                ? isA
                  ? "border-rose-500/45 bg-rose-500/5"
                  : "border-emerald-500/45 bg-emerald-500/5"
                : ""
            )}
          >
            <span
              className={cn(
                "inline-flex size-4 shrink-0 items-center justify-center font-mono text-[10px] font-bold text-white",
                SHADCN_CONTROL_RADIUS,
                isA ? "bg-rose-500" : "bg-emerald-500"
              )}
            >
              {slot}
            </span>
            <span className="min-w-0 flex-1 truncate text-left font-mono text-[11px]">
              {loaded ? loaded.doc.designName : isA ? "基准 A (.DSN)..." : "新版 B (.DSN)..."}
            </span>
            <IconPlaceholder
              lucide="ChevronDown"
              hugeicons="ArrowDown01Icon"
              remixicon="RiArrowDownSLine"
              className="size-3 shrink-0 opacity-60"
            />
          </Button>
        </PopoverTrigger>
        <PopoverContent align="start" className="w-80 space-y-2 p-2.5 text-xs">
          <div className="flex items-center justify-between">
            <span className="font-medium">
              {isA ? "A 槽位 · 基准旧版原理图" : "B 槽位 · 目标新版原理图"}
            </span>
            {loaded && (
              <button
                type="button"
                className="cursor-pointer text-[11px] text-muted-foreground hover:text-destructive"
                onClick={() => {
                  if (isA) setSlotA(null);
                  else setSlotB(null);
                  setDiff(null);
                  setPickerSlot(null);
                }}
              >
                清空
              </button>
            )}
          </div>

          <Button
            type="button"
            size="sm"
            variant="outline"
            className="w-full justify-start gap-1.5 text-[11px]"
            onClick={() => void handlePickLocalDsn(slot)}
          >
            <IconPlaceholder
              lucide="FolderOpen"
              hugeicons="FolderOpenIcon"
              remixicon="RiFolderOpenLine"
              className="size-3.5"
            />
            选择本地 .DSN 原理图文件 (免装 OrCAD 离线直读)
          </Button>

          {/* Open designs from live OrCAD Capture bridge */}
          {captureDesigns.length > 0 && (
            <div className="space-y-1">
              <div className="text-[10.5px] font-medium text-muted-foreground">
                当前 OrCAD Capture 已打开设计
              </div>
              <div className="space-y-1">
                {captureDesigns.map((d) => (
                  <button
                    key={d.path}
                    type="button"
                    onClick={() => void handleLoadSlot(slot, d.path)}
                    className={cn(
                      "flex w-full cursor-pointer flex-col gap-0.5 border border-border/70 bg-muted/30 px-2 py-1 text-left hover:border-primary/50 hover:bg-muted/60",
                      SHADCN_CONTROL_RADIUS
                    )}
                  >
                    <div className="flex items-center justify-between gap-1.5">
                      <span className="truncate font-mono text-[11px] font-medium">{d.name}</span>
                      {d.isActive && (
                        <Badge variant="secondary" className="h-4 shrink-0 px-1 text-[9px]">
                          当前活动
                        </Badge>
                      )}
                    </div>
                    <span className="truncate font-mono text-[10px] text-muted-foreground">
                      {formatMiddleEllipsisPath(d.path, 40)}
                    </span>
                  </button>
                ))}
              </div>
            </div>
          )}

          {/* Loaded metadata + CIS Variant Selector */}
          {loaded && (
            <div className="space-y-1.5">
              <div
                className={cn(
                  "flex items-center justify-between bg-muted/60 px-2 py-1 font-mono text-[10px] text-muted-foreground",
                  SHADCN_CONTROL_RADIUS
                )}
              >
                <span className="truncate">{formatMiddleEllipsisPath(loaded.path, 34)}</span>
                <button
                  type="button"
                  className="ml-2 shrink-0 cursor-pointer text-primary hover:underline"
                  onClick={() =>
                    void handleLoadSlot(slot, loaded.path, {
                      password: loaded.password,
                      variant: loaded.variant,
                      force: true
                    })
                  }
                >
                  重读
                </button>
              </div>
              {loaded.doc.variants.length > 0 && (
                <div className="space-y-1">
                  <div className="text-[10.5px] text-muted-foreground">CIS BOM 变体 (Variant)</div>
                  <Select
                    value={loaded.variant || DEFAULT_VARIANT_SENTINEL}
                    onValueChange={(val) => {
                      const nextVar = val === DEFAULT_VARIANT_SENTINEL ? "" : val;
                      void handleLoadSlot(slot, loaded.path, {
                        password: loaded.password,
                        variant: nextVar,
                        force: false
                      });
                    }}
                  >
                    <SelectTrigger size="sm" className="w-full text-xs">
                      <SelectValue placeholder="默认原理图" />
                    </SelectTrigger>
                    <SelectContent>
                      <SelectItem value={DEFAULT_VARIANT_SENTINEL}>默认 (全部变体组)</SelectItem>
                      {loaded.doc.variants.map((v) => (
                        <SelectItem key={v} value={v}>
                          {v}
                        </SelectItem>
                      ))}
                    </SelectContent>
                  </Select>
                </div>
              )}
            </div>
          )}

          {/* Scanned local DSN files */}
          {dsnFiles.length > 0 && (
            <>
              <Separator />
              <Input
                value={pickerSearch}
                onChange={(e) => setPickerSearch(e.target.value)}
                placeholder="筛选配置目录中的 .DSN 文件..."
                className="text-xs"
              />
              <ScrollArea viewportClassName="max-h-44 [&>div]:!block">
                <div className="space-y-1 pr-1">
                  {popoverDsnFiles.slice(0, 60).map((item) => (
                    <button
                      key={item.id}
                      type="button"
                      onClick={() => void handleLoadSlot(slot, item.path)}
                      className={cn(
                        "flex w-full cursor-pointer flex-col gap-0.5 border border-transparent px-2 py-1 text-left hover:border-border hover:bg-muted/60",
                        SHADCN_CONTROL_RADIUS
                      )}
                    >
                      <div className="flex items-center justify-between gap-1.5">
                        <span className="truncate font-mono text-[11px] font-medium">
                          {item.name}
                        </span>
                        <Badge
                          variant="secondary"
                          className="h-4 shrink-0 px-1 font-mono text-[9px]"
                        >
                          {(item.sizeBytes / 1024 / 1024).toFixed(1)}MB
                        </Badge>
                      </div>
                      <span className="truncate font-mono text-[10px] text-muted-foreground">
                        {formatMiddleEllipsisPath(item.dir, 38)}
                      </span>
                    </button>
                  ))}
                </div>
              </ScrollArea>
            </>
          )}
        </PopoverContent>
      </Popover>
    );
  };

  // ===========================================================================
  // Left Sidebar: KPI Strip + Components / Nets / Pages Explorer
  // ===========================================================================
  const changedPagesCount = diff
    ? diff.counts.pagesAdded +
      diff.counts.pagesRemoved +
      diff.counts.pagesChangedElectrical +
      (electricalOnly ? 0 : diff.counts.pagesChangedCosmetic)
    : 0;

  const leftSidebar = (
    <div className="flex min-h-0 flex-1 flex-col bg-card">
      {/* KPI Summary Strip */}
      <div className="grid grid-cols-4 gap-1 border-b border-border p-2 font-mono text-[10px] tabular-nums">
        <div
          className={cn(
            "border border-emerald-500/30 bg-emerald-500/8 px-1.5 py-1 text-center",
            SHADCN_CONTROL_RADIUS
          )}
        >
          <div className="text-xs font-bold text-emerald-600 dark:text-emerald-400">
            +{diff?.counts.compAdded ?? 0}
          </div>
          <div className="text-[9.5px] text-muted-foreground">新增</div>
        </div>
        <div
          className={cn(
            "border border-rose-500/30 bg-rose-500/8 px-1.5 py-1 text-center",
            SHADCN_CONTROL_RADIUS
          )}
        >
          <div className="text-xs font-bold text-rose-600 dark:text-rose-400">
            -{diff?.counts.compRemoved ?? 0}
          </div>
          <div className="text-[9.5px] text-muted-foreground">删除</div>
        </div>
        <div
          className={cn(
            "border border-amber-500/30 bg-amber-500/8 px-1.5 py-1 text-center",
            SHADCN_CONTROL_RADIUS
          )}
        >
          <div className="text-xs font-bold text-amber-600 dark:text-amber-400">
            ~{diff?.counts.compModified ?? 0}
          </div>
          <div className="text-[9.5px] text-muted-foreground">变更</div>
        </div>
        <div
          className={cn(
            "border border-border bg-muted/50 px-1.5 py-1 text-center",
            SHADCN_CONTROL_RADIUS
          )}
        >
          <div className="text-xs font-bold text-foreground">
            {diff ? `${changedPagesCount}/${diff.counts.pagesTotal}` : "0/0"}
          </div>
          <div className="text-[9.5px] text-muted-foreground">变化页</div>
        </div>
      </div>

      {/* Tabs */}
      <div className="border-b border-border px-2 pt-2 pb-1.5">
        <Tabs value={leftTab} onValueChange={(v) => setLeftTab(v as LeftTab)}>
          <TabsList className="grid w-full grid-cols-3">
            <TabsTrigger value="comps" className="px-1 text-[11px]">
              器件 ({diff ? diff.counts.compAdded + diff.counts.compRemoved + diff.counts.compModified : 0})
            </TabsTrigger>
            <TabsTrigger value="nets" className="px-1 text-[11px]">
              网络 (
              {diff
                ? diff.counts.netAdded +
                  diff.counts.netRemoved +
                  diff.counts.netModified +
                  diff.counts.netRenamed +
                  diff.counts.netRenamedApprox
                : 0}
              )
            </TabsTrigger>
            <TabsTrigger value="pages" className="px-1 text-[11px]">
              页面 ({diff ? diff.pages.length : 0})
            </TabsTrigger>
          </TabsList>
        </Tabs>
      </div>

      {/* Search & Status Filters */}
      <div className="space-y-1.5 border-b border-border p-2">
        <Input
          value={searchQuery}
          onChange={(e) => setSearchQuery(e.target.value)}
          placeholder={
            leftTab === "comps"
              ? "搜位号 / 数值 / 封装 / 器件..."
              : leftTab === "nets"
                ? "搜网络名 / 引脚..."
                : "搜原理图页名..."
          }
          className="text-xs"
        />
        {leftTab !== "pages" && (
          <div className="flex flex-wrap items-center justify-between gap-1">
            <div className="flex items-center gap-1">
              {(
                [
                  ["all", "全部"],
                  ["added", "新增"],
                  ["removed", "删除"],
                  ["modified", "变更"]
                ] as const
              ).map(([val, lbl]) => (
                <button
                  key={val}
                  type="button"
                  onClick={() => setStatusFilter(val)}
                  className={cn(
                    "h-5 cursor-pointer border px-1.5 text-[10px] font-medium transition-colors",
                    statusFilter === val
                      ? "border-primary bg-primary text-primary-foreground"
                      : "border-border bg-background text-muted-foreground hover:text-foreground",
                    SHADCN_CONTROL_RADIUS
                  )}
                >
                  {lbl}
                </button>
              ))}
            </div>
            <label className="flex cursor-pointer items-center gap-1 text-[10px] text-muted-foreground">
              <Checkbox
                checked={includeUnchangedList}
                onCheckedChange={(v) => setIncludeUnchangedList(v === true)}
              />
              <span>含一致</span>
            </label>
          </div>
        )}
        <label className="flex cursor-pointer items-center gap-1.5 text-[10.5px] text-muted-foreground">
          <Checkbox
            checked={electricalOnly}
            onCheckedChange={(v) => setElectricalOnly(v === true)}
          />
          <span>仅看电气/属性变更（过滤纯移位与 N 号漂移）</span>
        </label>
      </div>

      {/* Explorer List */}
      <ScrollArea className="min-h-0 flex-1 [&_[data-slot=scroll-area-viewport]>div]:!block [&_[data-slot=scroll-area-viewport]>div]:!w-full [&_[data-slot=scroll-area-viewport]>div]:!min-w-0">
        {!diff ? (
          <div className="p-4 text-center text-xs text-muted-foreground">
            请分别载入基准 A 和新版 B 两份 .DSN 原理图以生成差异清单
          </div>
        ) : leftTab === "pages" ? (
          <div className="space-y-1 p-2">
            {filteredPages.map((pg) => {
              const isAct = activePageDiff?.key === pg.key;
              return (
                <button
                  key={pg.key}
                  type="button"
                  onClick={() => {
                    setActivePageKey(pg.key);
                    if (!isWide) setNarrowPane("canvas");
                  }}
                  className={cn(
                    "flex w-full cursor-pointer flex-col gap-0.5 border px-2 py-1.5 text-left transition-colors",
                    isAct
                      ? "border-primary bg-primary/10"
                      : "border-border/70 bg-background/50 hover:border-primary/40 hover:bg-muted/40",
                    SHADCN_ITEM_RADIUS
                  )}
                >
                  <div className="flex items-center justify-between gap-1.5">
                    <span className="truncate font-mono text-[11px] font-medium">{pg.label}</span>
                    {statusBadge(pg.status)}
                  </div>
                  <div className="flex items-center justify-between font-mono text-[10px] text-muted-foreground tabular-nums">
                    <span>
                      器件 +{pg.compAdded} -{pg.compRemoved} ~{pg.compModified}
                    </span>
                    {(pg.wireAdded > 0 || pg.wireRemoved > 0) && (
                      <span>
                        线 <span className="text-emerald-500">+{pg.wireAdded}</span>{" "}
                        <span className="text-rose-500">-{pg.wireRemoved}</span>
                      </span>
                    )}
                  </div>
                </button>
              );
            })}
          </div>
        ) : leftTab === "comps" ? (
          filteredComponents.length === 0 ? (
            <div className="p-4 text-center text-xs text-muted-foreground">
              {diff.counts.compAdded + diff.counts.compRemoved + diff.counts.compModified === 0
                ? "所有器件电气属性完全一致"
                : "无匹配的器件变更"}
            </div>
          ) : (
            <div className="space-y-1 p-2">
              {filteredComponents.slice(0, 400).map((c) => {
                const isSel = selectedRef === c.refdes;
                return (
                  <button
                    key={c.refdes}
                    type="button"
                    onClick={() => {
                      setSelectedRef(c.refdes);
                      setSelectedNet(null);
                      if (c.primaryPageKey && c.primaryPageKey !== activePageDiff?.key) {
                        setActivePageKey(c.primaryPageKey);
                        window.setTimeout(() => {
                          canvasRef.current?.focusBbox(c.focusBbox);
                        }, 60);
                      } else {
                        canvasRef.current?.focusBbox(c.focusBbox);
                      }
                      if (!isWide) setNarrowPane("canvas");
                    }}
                    className={cn(
                      "flex w-full cursor-pointer flex-col gap-1 border px-2 py-1.5 text-left transition-colors",
                      isSel
                        ? "border-primary bg-primary/10"
                        : "border-border/70 bg-background/50 hover:border-primary/40 hover:bg-muted/40",
                      SHADCN_ITEM_RADIUS
                    )}
                  >
                    <div className="flex items-center justify-between gap-1.5">
                      <div className="flex min-w-0 items-center gap-1.5">
                        <span className="font-mono text-xs font-semibold">{c.refdes}</span>
                        <span className="truncate font-mono text-[10px] text-muted-foreground">
                          {c.valueB || c.valueA || ""}
                        </span>
                      </div>
                      {statusBadge(c.status)}
                    </div>
                    {c.changeKinds.length > 0 ? (
                      <div className="flex flex-wrap gap-1">
                        {c.changeKinds.map((ck) => (
                          <span
                            key={ck}
                            className="rounded-xs bg-amber-500/12 px-1 py-0.5 font-mono text-[9.5px] text-amber-600 style-lyra:rounded-none dark:text-amber-400"
                          >
                            {ck === "moved"
                              ? `移位 ${Math.round(c.moveDistMil)}mil`
                              : COMP_CHANGE_LABEL[ck] ?? ck}
                          </span>
                        ))}
                      </div>
                    ) : (
                      <div className="truncate font-mono text-[10px] text-muted-foreground">
                        {(c.footprintB || c.footprintA || "-")} · {c.primaryPageKey || "-"}
                      </div>
                    )}
                  </button>
                );
              })}
            </div>
          )
        ) : filteredNets.length === 0 ? (
          <div className="p-4 text-center text-xs text-muted-foreground">
            {diff.counts.netAdded +
              diff.counts.netRemoved +
              diff.counts.netModified +
              diff.counts.netRenamed +
              diff.counts.netRenamedApprox ===
            0
              ? "所有网络连接完全一致"
              : "无匹配的网络变更"}
          </div>
        ) : (
          <div className="space-y-1 p-2">
            {filteredNets.slice(0, 400).map((n) => {
              const isSel = selectedNet === n.name;
              return (
                <button
                  key={`${n.status}:${n.oldName}:${n.name}`}
                  type="button"
                  onClick={() => {
                    setSelectedNet(n.name);
                    setSelectedRef(null);
                    if (n.primaryPageKey && n.primaryPageKey !== activePageDiff?.key) {
                      setActivePageKey(n.primaryPageKey);
                      if (n.focusBbox) {
                        const bb = n.focusBbox;
                        window.setTimeout(() => canvasRef.current?.focusBbox(bb), 60);
                      }
                    } else if (n.focusBbox) {
                      canvasRef.current?.focusBbox(n.focusBbox);
                    }
                    if (!isWide) setNarrowPane("canvas");
                  }}
                  className={cn(
                    "flex w-full cursor-pointer flex-col gap-0.5 border px-2 py-1.5 text-left transition-colors",
                    isSel
                      ? "border-sky-500 bg-sky-500/10"
                      : "border-border/70 bg-background/50 hover:border-sky-500/40 hover:bg-muted/40",
                    SHADCN_ITEM_RADIUS
                  )}
                >
                  <div className="flex items-center justify-between gap-1.5">
                    <span className="truncate font-mono text-[11px] font-semibold">
                      {n.oldName ? `${n.oldName} → ${n.name}` : n.name}
                    </span>
                    {statusBadge(n.status)}
                  </div>
                  <div className="font-mono text-[10px] text-muted-foreground tabular-nums">
                    引脚 {n.pinCountA}→{n.pinCountB} · {n.primaryPageKey || "-"}
                  </div>
                  {(n.addedPins.length > 0 || n.removedPins.length > 0) && (
                    <div className="truncate font-mono text-[9.5px]">
                      {n.addedPins.length > 0 && (
                        <span className="mr-1.5 text-emerald-500">
                          +{n.addedPins.slice(0, 3).join(",")}
                          {n.addedPins.length > 3 ? ` +${n.addedPins.length - 3}` : ""}
                        </span>
                      )}
                      {n.removedPins.length > 0 && (
                        <span className="text-rose-500">
                          -{n.removedPins.slice(0, 3).join(",")}
                          {n.removedPins.length > 3 ? ` +${n.removedPins.length - 3}` : ""}
                        </span>
                      )}
                    </div>
                  )}
                </button>
              );
            })}
          </div>
        )}
      </ScrollArea>
    </div>
  );

  // ===========================================================================
  // Center Stage: Visual Mode Bar + Page Strip + Schematic Canvas
  // ===========================================================================
  const pageStripItems = useMemo(() => {
    if (diff) {
      return diff.pages.map((p) => ({
        key: p.key,
        label: p.label,
        shortLabel: p.shortLabel,
        status: p.status
      }));
    }
    const solo = slotA?.doc ?? slotB?.doc;
    if (!solo) return [];
    return solo.pages.map((p) => ({
      key: p.id,
      label: p.name,
      shortLabel: p.name,
      status: "unchanged"
    }));
  }, [diff, slotA, slotB]);

  const centerStage = (
    <div className="flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden">
      {/* Mode Toolbar (all native sm tier) */}
      <div className="flex flex-wrap items-center justify-between gap-2 border-b border-border bg-card px-2.5 py-1.5">
        <div className="flex flex-wrap items-center gap-1.5">
          <ToggleGroup
            type="single"
            variant="outline"
            size="sm"
            value={viewMode}
            onValueChange={(v) => {
              if (v) setViewMode(v as SchDiffViewMode);
            }}
          >
            <ToggleGroupItem value="overlay" className="text-[11px]">
              叠加差异
            </ToggleGroupItem>
            <ToggleGroupItem value="swipe" className="text-[11px]">
              卷帘滑块
            </ToggleGroupItem>
            <ToggleGroupItem value="blink" className="text-[11px]">
              闪烁对比
            </ToggleGroupItem>
            <ToggleGroupItem value="side-by-side" className="text-[11px]">
              并排同步
            </ToggleGroupItem>
          </ToggleGroup>

          {viewMode === "overlay" && (
            <Button
              type="button"
              size="sm"
              variant={!showUnchanged ? "secondary" : "outline"}
              className="px-2 text-[11px]"
              onClick={() => setShowUnchanged((p) => !p)}
            >
              {showUnchanged ? "只看差异" : "已仅看差异"}
            </Button>
          )}

          {viewMode === "blink" && (
            <div className="flex flex-wrap items-center gap-1">
              <Button
                type="button"
                size="sm"
                variant={blinkPlaying && !blinkForceSide ? "secondary" : "outline"}
                className="px-2 text-[11px]"
                onClick={() => {
                  setBlinkForceSide(null);
                  setBlinkPlaying((p) => !p);
                }}
              >
                {blinkPlaying && !blinkForceSide ? "暂停" : "播放"}
              </Button>
              {(
                [
                  [1000, "慢"],
                  [500, "中"],
                  [250, "快"]
                ] as const
              ).map(([ms, lbl]) => (
                <Button
                  key={ms}
                  type="button"
                  size="sm"
                  variant={blinkIntervalMs === ms ? "secondary" : "ghost"}
                  className="px-1.5 text-[10px]"
                  onClick={() => {
                    setBlinkForceSide(null);
                    setBlinkIntervalMs(ms);
                  }}
                >
                  {lbl}
                </Button>
              ))}
              <Button
                type="button"
                size="sm"
                variant={blinkForceSide === "A" ? "secondary" : "outline"}
                className="px-1.5 font-mono text-[10px]"
                onClick={() => setBlinkForceSide((p) => (p === "A" ? null : "A"))}
              >
                定格A
              </Button>
              <Button
                type="button"
                size="sm"
                variant={blinkForceSide === "B" ? "secondary" : "outline"}
                className="px-1.5 font-mono text-[10px]"
                onClick={() => setBlinkForceSide((p) => (p === "B" ? null : "B"))}
              >
                定格B
              </Button>
            </div>
          )}
        </div>

        <div className="flex items-center gap-1">
          <Button
            type="button"
            size="sm"
            variant="outline"
            className="px-2 text-[11px]"
            onClick={() => canvasRef.current?.zoomBy(1.25)}
            title="放大"
          >
            +
          </Button>
          <Button
            type="button"
            size="sm"
            variant="outline"
            className="px-2 text-[11px]"
            onClick={() => canvasRef.current?.zoomBy(0.8)}
            title="缩小"
          >
            -
          </Button>
          <Button
            type="button"
            size="sm"
            variant="outline"
            className="px-2 text-[11px]"
            onClick={() => canvasRef.current?.fitView()}
          >
            适配 (F)
          </Button>
        </div>
      </div>

      {/* Horizontal Schematic Page Strip */}
      {pageStripItems.length > 0 && (
        <ScrollArea
          orientation="horizontal"
          className="shrink-0 border-b border-border bg-muted/30"
          viewportClassName="[&>div]:!block"
        >
          <div className="flex w-max items-center gap-1 px-2.5 py-1.5">
            {pageStripItems.map((pg) => {
              const isAct = (activePageDiff?.key ?? activePageKey) === pg.key;
              const dotClass =
                pg.status === "added"
                  ? "bg-emerald-500"
                  : pg.status === "removed"
                    ? "bg-rose-500"
                    : pg.status === "modified"
                      ? "bg-amber-500"
                      : pg.status === "cosmetic"
                        ? "bg-sky-400"
                        : "bg-muted-foreground/35";
              return (
                <button
                  key={pg.key}
                  type="button"
                  onClick={() => setActivePageKey(pg.key)}
                  className={cn(
                    "inline-flex h-6 shrink-0 cursor-pointer items-center gap-1.5 border px-2 text-[11px] font-medium transition-colors",
                    isAct
                      ? "border-primary bg-primary text-primary-foreground"
                      : "border-border bg-card text-muted-foreground hover:text-foreground",
                    SHADCN_CONTROL_RADIUS
                  )}
                  title={pg.label}
                >
                  <span className={cn("size-1.5 rounded-full", dotClass)} />
                  <span>{pg.shortLabel}</span>
                </button>
              );
            })}
          </div>
        </ScrollArea>
      )}

      {/* Multi-mode Schematic Canvas */}
      <SchDiffCanvas
        ref={canvasRef}
        designA={diff?.designA ?? slotA?.doc ?? null}
        designB={diff?.designB ?? slotB?.doc ?? null}
        diff={diff}
        pageA={activePageA}
        pageB={activePageB}
        activePageDiff={activePageDiff}
        viewMode={viewMode}
        showUnchanged={showUnchanged}
        showChangeBoxes={showChangeBoxes}
        showMoveVectors={showMoveVectors}
        showPinLabels={showPinLabels}
        isDark={isDark}
        blinkPlaying={blinkPlaying}
        blinkIntervalMs={blinkIntervalMs}
        blinkForceSide={blinkForceSide}
        selectedRef={selectedRef}
        selectedNet={selectedNet}
        loadingLabel={loadingLabel}
        onSelectRef={(r) => {
          setSelectedRef(r);
          if (r) setSelectedNet(null);
        }}
      />
    </div>
  );

  // ===========================================================================
  // Right Inspector: Selected Component/Net Delta + Display Options + Design Meta
  // ===========================================================================
  const rightInspector = (
    <ScrollArea className="min-h-0 flex-1 bg-card [&_[data-slot=scroll-area-viewport]>div]:!block [&_[data-slot=scroll-area-viewport]>div]:!w-full [&_[data-slot=scroll-area-viewport]>div]:!min-w-0">
      <div className="space-y-3 p-3 text-xs">
        {/* Selected Component Detail */}
        {selectedCompItem && (
          <>
            <div className="space-y-2">
              <div className="flex items-center justify-between gap-1.5">
                <div className="flex items-center gap-1.5">
                  <span className="font-mono text-sm font-bold">{selectedCompItem.refdes}</span>
                  {statusBadge(selectedCompItem.status)}
                </div>
                <button
                  type="button"
                  className="cursor-pointer text-[11px] text-muted-foreground hover:text-foreground"
                  onClick={() => setSelectedRef(null)}
                >
                  关闭
                </button>
              </div>

              <div
                className={cn(
                  "space-y-1 border border-border bg-muted/30 p-2 font-mono text-[11px]",
                  SHADCN_ITEM_RADIUS
                )}
              >
                <div className="flex justify-between gap-2">
                  <span className="text-muted-foreground">页面</span>
                  <span className="truncate text-right">{selectedCompItem.primaryPageKey || "-"}</span>
                </div>
                <div className="flex justify-between gap-2">
                  <span className="text-muted-foreground">Value</span>
                  <span className="truncate text-right">
                    {selectedCompItem.valueA || "-"} → {selectedCompItem.valueB || "-"}
                  </span>
                </div>
                <div className="flex justify-between gap-2">
                  <span className="text-muted-foreground">Footprint</span>
                  <span className="truncate text-right">
                    {selectedCompItem.footprintA || "-"} → {selectedCompItem.footprintB || "-"}
                  </span>
                </div>
                <div className="flex justify-between gap-2">
                  <span className="text-muted-foreground">器件名</span>
                  <span className="truncate text-right">
                    {selectedCompItem.partNameA || "-"} → {selectedCompItem.partNameB || "-"}
                  </span>
                </div>
                {(selectedCompItem.isDnpA || selectedCompItem.isDnpB) && (
                  <div className="flex justify-between gap-2 text-amber-600 dark:text-amber-400">
                    <span>装配状态</span>
                    <span>
                      {selectedCompItem.isDnpA ? "DNP" : "贴装"} →{" "}
                      {selectedCompItem.isDnpB ? "DNP" : "贴装"}
                    </span>
                  </div>
                )}
                {selectedCompItem.moveDistMil > 25 && (
                  <div className="flex justify-between gap-2 text-muted-foreground">
                    <span>图纸位移</span>
                    <span>{Math.round(selectedCompItem.moveDistMil)} mil</span>
                  </div>
                )}
              </div>

              {/* Extra User Property Changes */}
              {selectedCompItem.propertyChanges.length > 0 && (
                <div className="space-y-1">
                  <div className="text-[11px] font-medium text-amber-600 dark:text-amber-400">
                    属性变更 ({selectedCompItem.propertyChanges.length})
                  </div>
                  <div className="space-y-1 font-mono text-[10px]">
                    {selectedCompItem.propertyChanges.slice(0, 20).map((pc) => (
                      <div
                        key={pc.field}
                        className={cn(
                          "border border-border/70 bg-background px-1.5 py-1",
                          SHADCN_CONTROL_RADIUS
                        )}
                      >
                        <div className="font-semibold text-foreground">{pc.field}</div>
                        <div className="truncate text-muted-foreground">
                          <span className="text-rose-500">{pc.oldVal || "-"}</span> →{" "}
                          <span className="text-emerald-500">{pc.newVal || "-"}</span>
                        </div>
                      </div>
                    ))}
                  </div>
                </div>
              )}

              {/* Pin-Net Connectivity Changes */}
              {selectedCompItem.pinNetChanges.length > 0 && (
                <div className="space-y-1">
                  <div className="text-[11px] font-medium text-amber-600 dark:text-amber-400">
                    引脚网络变更 ({selectedCompItem.pinNetChanges.length})
                  </div>
                  <div className="space-y-1 font-mono text-[10px]">
                    {selectedCompItem.pinNetChanges.slice(0, 30).map((pc) => (
                      <div
                        key={pc.pin}
                        className={cn(
                          "flex items-center justify-between gap-1 border border-border/70 bg-background px-1.5 py-0.5",
                          SHADCN_CONTROL_RADIUS
                        )}
                      >
                        <span className="shrink-0 font-semibold">
                          P{pc.pin}
                          {pc.pinName ? `(${pc.pinName})` : ""}
                        </span>
                        <span className="truncate text-right text-muted-foreground">
                          <span className="text-rose-500">{pc.netA || "NC"}</span> →{" "}
                          <span className="text-emerald-500">{pc.netB || "NC"}</span>
                        </span>
                      </div>
                    ))}
                  </div>
                </div>
              )}

              {captureReady && (
                <Button
                  type="button"
                  size="sm"
                  variant="outline"
                  className="w-full text-[11px]"
                  onClick={() =>
                    void handleLocateInCapturePart(
                      selectedCompItem.refdes,
                      selectedCompItem.primaryPageKey
                    )
                  }
                >
                  <IconPlaceholder
                    lucide="Crosshair"
                    hugeicons="Target01Icon"
                    remixicon="RiCrosshair2Line"
                    className="mr-1 size-3"
                  />
                  在 Capture 中定位 {selectedCompItem.refdes}
                </Button>
              )}
            </div>
            <Separator />
          </>
        )}

        {/* Selected Net Detail */}
        {selectedNetItem && (
          <>
            <div className="space-y-2">
              <div className="flex items-center justify-between gap-1.5">
                <span className="truncate font-mono text-xs font-bold text-sky-600 dark:text-sky-400">
                  {selectedNetItem.name}
                </span>
                <button
                  type="button"
                  className="cursor-pointer text-[11px] text-muted-foreground hover:text-foreground"
                  onClick={() => setSelectedNet(null)}
                >
                  关闭
                </button>
              </div>
              <div
                className={cn(
                  "space-y-1 border border-sky-500/35 bg-sky-500/6 p-2 font-mono text-[11px]",
                  SHADCN_ITEM_RADIUS
                )}
              >
                <div className="flex justify-between gap-2">
                  <span className="text-muted-foreground">状态</span>
                  {statusBadge(selectedNetItem.status)}
                </div>
                {selectedNetItem.oldName && (
                  <div className="flex justify-between gap-2">
                    <span className="text-muted-foreground">原网名</span>
                    <span className="truncate text-rose-500">{selectedNetItem.oldName}</span>
                  </div>
                )}
                <div className="flex justify-between gap-2">
                  <span className="text-muted-foreground">引脚数</span>
                  <span>
                    {selectedNetItem.pinCountA} → {selectedNetItem.pinCountB}
                  </span>
                </div>
                <div className="flex justify-between gap-2">
                  <span className="text-muted-foreground">全局电源</span>
                  <span>{selectedNetItem.isGlobal ? "是" : "否"}</span>
                </div>
              </div>

              {/* Calibrated Near-Match Rename Evidence */}
              {selectedNetItem.renameEvidence && (
                <div
                  className={cn(
                    "space-y-0.5 border border-amber-500/35 bg-amber-500/8 p-2 font-mono text-[10px]",
                    SHADCN_CONTROL_RADIUS
                  )}
                >
                  <div className="font-sans text-[10.5px] font-medium text-amber-600 dark:text-amber-400">
                    近似重命名证据 (请人工复核)
                  </div>
                  <div>
                    关键引脚重合: {selectedNetItem.renameEvidence.overlapSignificant}/
                    {selectedNetItem.renameEvidence.oldSignificant} (
                    {Math.round(selectedNetItem.renameEvidence.oldCoverageSignificant * 100)}%)
                  </div>
                  <div>
                    全部端点重合: {selectedNetItem.renameEvidence.overlap}/
                    {selectedNetItem.renameEvidence.oldEndpoints} →{" "}
                    {selectedNetItem.renameEvidence.newEndpoints}
                  </div>
                </div>
              )}

              {/* Page Jump Pills */}
              {selectedNetItem.pageKeys.length > 0 && (
                <div className="space-y-1">
                  <div className="text-[10.5px] text-muted-foreground">所在页面 (点击切换)</div>
                  <div className="flex flex-wrap gap-1">
                    {selectedNetItem.pageKeys.map((pk) => (
                      <button
                        key={pk}
                        type="button"
                        onClick={() => setActivePageKey(pk)}
                        className={cn(
                          "cursor-pointer border px-1.5 py-0.5 font-mono text-[10px] transition-colors",
                          activePageDiff?.key === pk
                            ? "border-primary bg-primary text-primary-foreground"
                            : "border-border bg-background text-muted-foreground hover:text-foreground",
                          SHADCN_CONTROL_RADIUS
                        )}
                      >
                        {pk}
                      </button>
                    ))}
                  </div>
                </div>
              )}

              {selectedNetItem.addedPins.length > 0 && (
                <div className="space-y-1">
                  <div className="text-[10.5px] font-medium text-emerald-600 dark:text-emerald-400">
                    新增连接引脚 ({selectedNetItem.addedPins.length})
                  </div>
                  <div className="flex flex-wrap gap-1 font-mono text-[10px]">
                    {selectedNetItem.addedPins.slice(0, 40).map((p) => (
                      <span
                        key={p}
                        className="rounded-xs bg-emerald-500/12 px-1 py-0.5 text-emerald-600 style-lyra:rounded-none dark:text-emerald-400"
                      >
                        +{p}
                      </span>
                    ))}
                  </div>
                </div>
              )}

              {selectedNetItem.removedPins.length > 0 && (
                <div className="space-y-1">
                  <div className="text-[10.5px] font-medium text-rose-600 dark:text-rose-400">
                    移除连接引脚 ({selectedNetItem.removedPins.length})
                  </div>
                  <div className="flex flex-wrap gap-1 font-mono text-[10px]">
                    {selectedNetItem.removedPins.slice(0, 40).map((p) => (
                      <span
                        key={p}
                        className="rounded-xs bg-rose-500/12 px-1 py-0.5 text-rose-600 style-lyra:rounded-none dark:text-rose-400"
                      >
                        -{p}
                      </span>
                    ))}
                  </div>
                </div>
              )}

              {captureReady && (
                <Button
                  type="button"
                  size="sm"
                  variant="outline"
                  className="w-full text-[11px]"
                  onClick={() =>
                    void handleLocateInCaptureNet(
                      selectedNetItem.name,
                      selectedNetItem.primaryPageKey
                    )
                  }
                >
                  <IconPlaceholder
                    lucide="Crosshair"
                    hugeicons="Target01Icon"
                    remixicon="RiCrosshair2Line"
                    className="mr-1 size-3"
                  />
                  在 Capture 中定位跨页网络
                </Button>
              )}
            </div>
            <Separator />
          </>
        )}

        {/* Display & Algorithm Options */}
        <div className="space-y-1.5 text-[11px]">
          <div className="text-xs font-medium text-foreground">视图与分析选项</div>
          <label className="flex cursor-pointer items-center gap-2">
            <Checkbox checked={showUnchanged} onCheckedChange={(v) => setShowUnchanged(v === true)} />
            <span>叠加模式显示一致区域 (灰)</span>
          </label>
          <label className="flex cursor-pointer items-center gap-2">
            <Checkbox
              checked={showChangeBoxes}
              onCheckedChange={(v) => setShowChangeBoxes(v === true)}
            />
            <span>高亮本页电气变更器件框</span>
          </label>
          <label className="flex cursor-pointer items-center gap-2">
            <Checkbox
              checked={showMoveVectors}
              onCheckedChange={(v) => setShowMoveVectors(v === true)}
            />
            <span>显示移位器件方向箭头</span>
          </label>
          <label className="flex cursor-pointer items-center gap-2">
            <Checkbox
              checked={showPinLabels}
              onCheckedChange={(v) => setShowPinLabels(v === true)}
            />
            <span>放大时显示引脚号与引脚名</span>
          </label>
          <label className="flex cursor-pointer items-center gap-2">
            <Checkbox
              checked={config.enableNearRename}
              onCheckedChange={(v) => {
                const next = { ...config, enableNearRename: v === true };
                setConfig(next);
                saveStoredConfig(next);
                if (slotA && slotB) {
                  void runCompare(slotA, slotB, next.enableNearRename, false);
                }
              }}
            />
            <span>启用近似网络重命名检测</span>
          </label>
        </div>

        {/* Design Overview */}
        {(diff || slotA || slotB) && (
          <>
            <Separator />
            <div className="space-y-1.5 font-mono text-[11px] tabular-nums">
              <div className="font-sans text-xs font-medium text-foreground">工程解析摘要</div>
              {slotA && (
                <div className="space-y-0.5 text-[10.5px]">
                  <div className="font-semibold text-rose-500">A: {slotA.doc.designName}</div>
                  <div className="text-muted-foreground">
                    v{slotA.doc.formatVersion} · {slotA.doc.pageCount} 页 · {slotA.doc.componentCount}{" "}
                    器件 · {slotA.doc.netCount} 网络
                  </div>
                </div>
              )}
              {slotB && (
                <div className="space-y-0.5 text-[10.5px]">
                  <div className="font-semibold text-emerald-500">B: {slotB.doc.designName}</div>
                  <div className="text-muted-foreground">
                    v{slotB.doc.formatVersion} · {slotB.doc.pageCount} 页 · {slotB.doc.componentCount}{" "}
                    器件 · {slotB.doc.netCount} 网络
                  </div>
                </div>
              )}
              {diff && (
                <div className="space-y-0.5 pt-1 text-[10.5px] text-muted-foreground">
                  <div>
                    网络改名: {diff.counts.netRenamed} 精确 · {diff.counts.netRenamedApprox} 疑似 ·{" "}
                    {diff.counts.netNDrift} N漂移
                  </div>
                  <div>比对耗时: {diff.elapsedMs.toFixed(0)} ms (纯 Rust 离线解析)</div>
                </div>
              )}
            </div>
          </>
        )}
      </div>
    </ScrollArea>
  );

  const isWindowResizing = windowTransition !== null;
  const showCollapseLabel =
    windowTransition === "expanding" || (windowTransition === null && isWide);

  return (
    <div
      className={cn(
        "flex h-full min-h-0 flex-1 flex-col overflow-hidden border border-border bg-background transition-opacity duration-150",
        SHADCN_PANEL_RADIUS,
        justRevealed && "animate-in fade-in-0"
      )}
    >
      {/* Top Action Header */}
      <div
        className={cn(
          "flex shrink-0 items-center justify-between gap-1.5 border-b border-border bg-card px-2.5 py-2",
          isWindowResizing ? "h-[45px] flex-nowrap overflow-hidden" : "flex-wrap"
        )}
      >
        {isWindowResizing ? (
          <div className="flex min-w-0 flex-1 items-center gap-2">
            <div className="h-6 w-28 shrink-0 rounded bg-muted/70" />
            <span className="truncate text-xs text-muted-foreground">
              {windowTransition === "expanding"
                ? "正在展开宽屏原理图对比工作台..."
                : "正在收起为侧栏视图..."}
            </span>
          </div>
        ) : (
          <div
            className={cn(
              "flex min-w-0 flex-nowrap items-center gap-1",
              isWide ? "max-w-[460px] flex-1" : "w-full"
            )}
          >
            {renderSlotPicker("A", slotA)}
            <Button
              type="button"
              variant="ghost"
              size="icon-sm"
              className="shrink-0"
              title="互换 A / B 基准与新版"
              disabled={!slotA && !slotB}
              onClick={handleSwapSlots}
            >
              <IconPlaceholder
                lucide="ArrowLeftRight"
                hugeicons="ArrowLeftRightIcon"
                remixicon="RiArrowLeftRightLine"
                className="size-3.5"
              />
            </Button>
            {renderSlotPicker("B", slotB)}
          </div>
        )}

        <div
          className={cn(
            "flex shrink-0 items-center gap-1.5",
            !isWide && !isWindowResizing && "w-full justify-between"
          )}
        >
          {!isWindowResizing && (
            <div className="flex items-center gap-1.5">
              <Button
                type="button"
                variant="outline"
                size="sm"
                className="gap-1.5 px-2.5 text-xs"
                disabled={!diff}
                onClick={() => void handleExportHtmlReport()}
              >
                <IconPlaceholder
                  lucide="FileDown"
                  hugeicons="FileExportIcon"
                  remixicon="RiFileDownloadLine"
                  className="size-3.5"
                />
                <span>导出 HTML 报告</span>
              </Button>
              <Button
                type="button"
                variant="outline"
                size="icon-sm"
                title="配置 .DSN 扫描目录与语义对比选项"
                onClick={() => setConfigOpen(true)}
              >
                <IconPlaceholder
                  lucide="FolderCog"
                  hugeicons="FolderManagementIcon"
                  remixicon="RiFolderSettingsLine"
                  className="size-3.5"
                />
              </Button>
            </div>
          )}
          <Button
            type="button"
            variant="outline"
            size="sm"
            className="gap-1 px-2 text-xs"
            onClick={() => void handleToggleWide()}
            title={showCollapseLabel ? "恢复 400px 侧栏宽度" : "展开至 1280px 宽屏工作台"}
          >
            <IconPlaceholder
              lucide={showCollapseLabel ? "Minimize2" : "Maximize2"}
              hugeicons={showCollapseLabel ? "ArrowShrink02Icon" : "ArrowExpand02Icon"}
              remixicon={showCollapseLabel ? "RiContractLeftRightLine" : "RiExpandLeftRightLine"}
              className="size-3.5"
            />
            <span>{showCollapseLabel ? "收起" : "宽屏"}</span>
          </Button>
        </div>
      </div>

      {/* Main Content Area + Transition Skeleton */}
      <div className="relative flex min-h-0 flex-1 flex-col overflow-hidden">
        {isWindowResizing && (
          <div
            aria-hidden="true"
            style={{ contain: "strict" }}
            className="absolute inset-0 z-20 flex gap-3 bg-background p-3"
          >
            {windowTransition === "expanding" ? (
              <>
                <div className={cn("w-64 shrink-0 animate-pulse bg-muted/60", SHADCN_PANEL_RADIUS)} />
                <div className={cn("min-w-0 flex-1 animate-pulse bg-muted/40", SHADCN_PANEL_RADIUS)} />
                <div className={cn("w-56 shrink-0 animate-pulse bg-muted/60", SHADCN_PANEL_RADIUS)} />
              </>
            ) : (
              <div className={cn("flex-1 animate-pulse bg-muted/45", SHADCN_PANEL_RADIUS)} />
            )}
          </div>
        )}

        <div
          style={isWindowResizing ? { contentVisibility: "hidden", contain: "strict" } : undefined}
          className="flex min-h-0 flex-1 flex-col overflow-hidden"
        >
          {isWide ? (
            <div className="flex min-h-0 flex-1 overflow-hidden">
              <aside className="flex w-72 shrink-0 flex-col border-r border-border">
                {leftSidebar}
              </aside>
              <main className="flex min-h-0 min-w-0 flex-1 flex-col">{centerStage}</main>
              <aside className="flex w-64 shrink-0 flex-col border-l border-border">
                {rightInspector}
              </aside>
            </div>
          ) : (
            <div className="flex min-h-0 flex-1 flex-col overflow-hidden">
              <div className="border-b border-border bg-card px-2 py-1.5">
                <Tabs value={narrowPane} onValueChange={(v) => setNarrowPane(v as NarrowPane)}>
                  <TabsList className="grid w-full grid-cols-3">
                    <TabsTrigger value="list" className="text-xs">
                      差异清单
                    </TabsTrigger>
                    <TabsTrigger value="canvas" className="text-xs">
                      对比画布
                    </TabsTrigger>
                    <TabsTrigger value="inspector" className="text-xs">
                      详情与选项
                    </TabsTrigger>
                  </TabsList>
                </Tabs>
              </div>
              <div className="flex min-h-0 flex-1 flex-col overflow-hidden">
                {narrowPane === "list" && leftSidebar}
                {narrowPane === "canvas" && centerStage}
                {narrowPane === "inspector" && rightInspector}
              </div>
            </div>
          )}
        </div>
      </div>

      {/* Config Dialog */}
      <SchDiffConfigDialog
        open={configOpen}
        onOpenChange={setConfigOpen}
        config={config}
        onSave={(next) => {
          const nearChanged = next.enableNearRename !== config.enableNearRename;
          setConfig(next);
          saveStoredConfig(next);
          void runScanDirs(next);
          if (nearChanged && slotA && slotB) {
            void runCompare(slotA, slotB, next.enableNearRename, false);
          }
        }}
        onClearCache={async () => {
          const removed = await boomflowApi.schDiffClearCache();
          toast.success(`已清理 ${removed} 个原理图解析缓存`);
        }}
      />

      {/* Encrypted DSN Password Dialog */}
      <Dialog
        open={Boolean(passwordPrompt)}
        onOpenChange={(open) => {
          if (!open) setPasswordPrompt(null);
        }}
      >
        <DialogContent className="sm:max-w-md">
          <DialogHeader>
            <DialogTitle>输入受保护 .DSN 密码</DialogTitle>
            <DialogDescription>{passwordPrompt?.message}</DialogDescription>
          </DialogHeader>
          <div className="space-y-2">
            <div className="truncate font-mono text-[11px] text-muted-foreground">
              {passwordPrompt?.path}
            </div>
            <Input
              type="password"
              value={passwordInput}
              onChange={(e) => setPasswordInput(e.target.value)}
              placeholder="输入 OrCAD 设计密码..."
              onKeyDown={(e) => {
                if (e.key === "Enter" && passwordPrompt && passwordInput.trim()) {
                  const p = passwordPrompt;
                  const pwd = passwordInput;
                  setPasswordPrompt(null);
                  void handleLoadSlot(p.slot, p.path, { password: pwd, variant: p.variant });
                }
              }}
            />
          </div>
          <DialogFooter>
            <Button
              type="button"
              variant="outline"
              size="sm"
              onClick={() => setPasswordPrompt(null)}
            >
              取消
            </Button>
            <Button
              type="button"
              size="sm"
              disabled={!passwordInput.trim()}
              onClick={() => {
                if (!passwordPrompt) return;
                const p = passwordPrompt;
                const pwd = passwordInput;
                setPasswordPrompt(null);
                void handleLoadSlot(p.slot, p.path, { password: pwd, variant: p.variant });
              }}
            >
              解锁并载入
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
  );
}
