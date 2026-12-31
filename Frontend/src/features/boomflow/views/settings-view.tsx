import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type AnimationEvent as ReactAnimationEvent,
  type ReactNode
} from "react";
import { flushSync } from "react-dom";
import { useTheme } from "next-themes";
import { useTranslation } from "react-i18next";
import { useSearchParams } from "react-router-dom";
import { toast } from "sonner";

import {
  DEFAULT_UI_SCALE,
  UI_SCALE_OPTIONS,
  type UiScale
} from "@/components/style-options";
import { useStyle } from "@/components/style-context";
import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import {
  Card,
  CardAction,
  CardContent,
  CardDescription,
  CardFooter,
  CardHeader,
  CardTitle
} from "@/components/ui/card";
import { Field, FieldDescription, FieldLabel } from "@/components/ui/field";
import { IconPlaceholder } from "@/components/ui/icons/icon-placeholder";
import { Input } from "@/components/ui/input";
import {
  Item,
  ItemContent,
  ItemDescription,
  ItemTitle
} from "@/components/ui/item";
import {
  Select,
  SelectContent,
  SelectGroup,
  SelectItem,
  SelectTrigger,
  SelectValue
} from "@/components/ui/select";
import { Separator } from "@/components/ui/separator";
import { Switch } from "@/components/ui/switch";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { ToggleGroup, ToggleGroupItem } from "@/components/ui/toggle-group";
import { boomflowApi } from "@/features/boomflow/api/boomflow-api";
import { CommunityDialog } from "@/features/boomflow/components/community-dialog";
import { OtaChangelogCard } from "@/features/boomflow/components/ota-changelog-card";
import { PluginRuntimePanel } from "@/features/boomflow/components/plugin-runtime-panel";
import { SupportAuthorDialog } from "@/features/boomflow/components/support-author-dialog";
import { ThemeCustomizer } from "@/features/boomflow/components/theme-customizer";
import { SHADCN_CONTROL_RADIUS } from "@/features/boomflow/constants";
import { getCapturedRuntimeErrors } from "@/features/boomflow/lib/runtime-error-buffer";
import { useAppStore } from "@/features/boomflow/store";
import {
  isAntivirusBlockedUpdateError,
  useResourceUpdateStore
} from "@/features/boomflow/stores/resource-update-store";
import type {
  CloseAction,
  DiagnoseCheck,
  EdgeHideEdge,
  EdgeHideTrigger,
  InstallResult,
  ResourceUpdateStatus
} from "@/features/boomflow/types";
import { resolveError } from "@/features/boomflow/utils";
import { cn } from "@/lib/utils";

type SettingsTabId = "general" | "appearance" | "runtime" | "plugins" | "about";
type TabSlideDirection = "none" | "forward" | "backward";

const SETTINGS_TAB_ORDER: readonly SettingsTabId[] = [
  "general",
  "appearance",
  "runtime",
  "plugins",
  "about"
];

const SETTINGS_TAB_TRIGGER_CLASS =
  "z-10 data-active:bg-transparent data-active:shadow-none dark:data-active:border-transparent dark:data-active:bg-transparent";

const SETTINGS_TAB_PILL_CLASS =
  "pointer-events-none absolute top-0 left-0 z-0 border border-transparent bg-background opacity-0 shadow-xs transition-[transform,width] duration-200 ease-[cubic-bezier(0.22,1,0.36,1)] motion-reduce:transition-none style-lyra:shadow-none style-mira:shadow-none style-vega:shadow-sm style-nova:shadow-sm style-luma:shadow-xs dark:border-input dark:bg-input/30 style-luma:dark:border-transparent style-rhea:dark:border-transparent";

const EDGE_HIDE_DELAY_PRESETS = [180, 320, 600, 1000] as const;

function resolveRequestedTab(section: string | null): SettingsTabId | null {
  switch ((section || "").trim().toLowerCase()) {
    case "general":
      return "general";
    case "appearance":
    case "theme":
      return "appearance";
    case "runtime":
    case "bridge":
      return "runtime";
    case "plugins":
      return "plugins";
    case "about":
    case "update":
      return "about";
    default:
      return null;
  }
}

function formatBytes(bytes: number | undefined): string {
  const value = Number(bytes || 0);
  if (!Number.isFinite(value) || value <= 0) {
    return "0 B";
  }
  const units = ["B", "KB", "MB", "GB"];
  let size = value;
  let unitIndex = 0;
  while (size >= 1024 && unitIndex < units.length - 1) {
    size /= 1024;
    unitIndex += 1;
  }
  const fixed = size >= 100 || unitIndex === 0 ? 0 : size >= 10 ? 1 : 2;
  return `${size.toFixed(fixed)} ${units[unitIndex]}`;
}

function resolveResourceUpdatePhaseLabel(
  status: ResourceUpdateStatus | null,
  t: (key: string) => string
): string {
  switch (status?.phase) {
    case "disabled":
      return t("disabled");
    case "idle":
      return t("ready");
    case "checking":
      return t("checking");
    case "available":
      return t("updateAvailable");
    case "not-available":
      return t("upToDate");
    case "downloading":
      return t("downloading");
    case "downloaded":
      return t("readyToApply");
    case "applying":
      return t("applying");
    case "error":
      return t("error");
    default:
      return t("unknown");
  }
}

function formatInstallResult(
  result: InstallResult,
  t: (key: string) => string
): string {
  const parts = [
    `${t("installStatus")}: ${result.status ? String(result.status) : t("installStatusCompleted")}.`
  ];
  const cadenceVersions = Array.isArray(result.cadenceVersions)
    ? result.cadenceVersions
    : [];
  const ilinitPaths = Array.isArray(result.ilinitPaths)
    ? result.ilinitPaths
    : [];
  const captureAutoloadPaths = Array.isArray(result.captureAutoloadPaths)
    ? result.captureAutoloadPaths
    : [];
  const warnings = Array.isArray(result.warnings) ? result.warnings : [];
  if (cadenceVersions.length) parts.push(`Cadence: ${cadenceVersions.join(", ")}.`);
  if (ilinitPaths.length) parts.push(`Allegro patched: ${ilinitPaths.length}.`);
  else if (result.ilinitPath) parts.push(`Allegro: ${result.ilinitPath}`);
  if (captureAutoloadPaths.length) {
    parts.push(`Capture patched: ${captureAutoloadPaths.length}.`);
  } else if (result.captureAutoloadPath) {
    parts.push(`Capture: ${result.captureAutoloadPath}`);
  }
  if (warnings.length) parts.push(`Warnings: ${warnings.length}.`);
  return parts.join(" ");
}

function SettingRow({
  title,
  description,
  icon,
  control
}: {
  title: ReactNode;
  description?: ReactNode;
  icon?: ReactNode;
  control: ReactNode;
}) {
  return (
    <div className="flex items-center justify-between gap-3">
      <div className="flex min-w-0 flex-1 items-center gap-2.5">
        {icon ? (
          <div
            className={cn(
              "flex size-8 shrink-0 items-center justify-center bg-muted/70 text-muted-foreground",
              SHADCN_CONTROL_RADIUS
            )}
          >
            {icon}
          </div>
        ) : null}
        <div className="min-w-0 flex-1 space-y-0.5">
          <div className="text-sm font-medium leading-snug">{title}</div>
          {description ? (
            <p className="text-xs leading-relaxed text-muted-foreground">
              {description}
            </p>
          ) : null}
        </div>
      </div>
      <div className="shrink-0">{control}</div>
    </div>
  );
}

export function SettingsView() {
  const form = useAppStore((s) => s.form);
  const setForm = useAppStore((s) => s.setForm);
  const busy = useAppStore((s) => s.busy);
  const bridgeSetupBusy = useAppStore((s) => s.bridgeSetupBusy);
  const bridgeAvailable = useAppStore((s) => s.bridgeAvailable);
  const bridgeStatus = useAppStore((s) => s.bridgeStatus);
  const captureBridgeStatus = useAppStore((s) => s.captureBridgeStatus);
  const edgeHideState = useAppStore((s) => s.edgeHideState);
  const cadenceEnv = useAppStore((s) => s.cadenceEnv);
  const cadenceEnvLoading = useAppStore((s) => s.cadenceEnvLoading);
  const resourceUpdateStatus = useResourceUpdateStore(
    (s) => s.resourceUpdateStatus
  );
  const resourceUpdateBusy = useResourceUpdateStore((s) => s.resourceUpdateBusy);
  const loadResourceUpdateStatus = useResourceUpdateStore(
    (s) => s.loadResourceUpdateStatus
  );
  const checkForResourceUpdates = useResourceUpdateStore(
    (s) => s.checkForResourceUpdates
  );
  const downloadResourceUpdate = useResourceUpdateStore(
    (s) => s.downloadResourceUpdate
  );
  const applyResourceUpdate = useResourceUpdateStore(
    (s) => s.applyResourceUpdate
  );

  const [bridgeChecks, setBridgeChecks] = useState<DiagnoseCheck[]>([]);
  const [boomflowMainPath, setBoomflowMainPath] = useState<string>("");
  const [searchParams] = useSearchParams();
  const requestedSection = searchParams.get("section");
  const [activeTab, setActiveTab] = useState<SettingsTabId>(
    () => resolveRequestedTab(requestedSection) ?? "general"
  );
  const [tabSlideDir, setTabSlideDir] = useState<TabSlideDirection>("none");
  const [supportDialogOpen, setSupportDialogOpen] = useState(false);
  const [communityDialogOpen, setCommunityDialogOpen] = useState(false);
  const [diagExporting, setDiagExporting] = useState(false);

  const tabsListRef = useRef<HTMLDivElement | null>(null);
  const tabPillRef = useRef<HTMLSpanElement | null>(null);
  const pillInitializedRef = useRef(false);
  const lastMeasuredTabRef = useRef<SettingsTabId | null>(null);

  const {
    setupBridge,
    pickDirectory,
    refreshCadenceEnv,
    switchCadenceVersion,
    setCloseAction,
    setPluginMarketplaceEnabled,
    updateEdgeAutoHideSettings,
    undockEdgeHiddenWindow
  } = useAppStore.getState();

  const installations = cadenceEnv?.installations ?? [];
  const { t, i18n } = useTranslation(["settings", "common", "ota"]);
  const antivirusBlocked = isAntivirusBlockedUpdateError(resourceUpdateStatus);
  const actionDisabled = busy || bridgeSetupBusy || !bridgeAvailable;

  const {
    style: designStyle,
    radius: designRadius,
    uiScale,
    setUiScale
  } = useStyle();
  const {
    theme: colorMode,
    resolvedTheme,
    setTheme: setColorMode
  } = useTheme();
  const activeColorMode: "system" | "light" | "dark" =
    colorMode === "light" || colorMode === "dark" || colorMode === "system"
      ? colorMode
      : "system";

  const colorModeGroupRef = useRef<HTMLDivElement | null>(null);
  const activeTransitionRef = useRef<ViewTransition | null>(null);
  const transitionSeqRef = useRef(0);

  const refreshBridgeChecks = useCallback(() => {
    if (!bridgeAvailable) return;
    void boomflowApi
      .diagnose()
      .then((result) => {
        setBridgeChecks(Array.isArray(result.checks) ? result.checks : []);
        setBoomflowMainPath(
          typeof result.boomflowMainPath === "string"
            ? result.boomflowMainPath
            : ""
        );
      })
      .catch(() => {});
  }, [bridgeAvailable]);

  useEffect(() => {
    if (!bridgeAvailable || resourceUpdateStatus !== null) {
      return;
    }
    void loadResourceUpdateStatus();
  }, [bridgeAvailable, resourceUpdateStatus, loadResourceUpdateStatus]);

  useEffect(() => {
    const resolved = resolveRequestedTab(requestedSection);
    if (resolved) {
      setTabSlideDir("none");
      setActiveTab(resolved);
    }
  }, [requestedSection]);

  const syncTabPill = useCallback((animate: boolean) => {
    const listEl = tabsListRef.current;
    const pillEl = tabPillRef.current;
    if (!listEl || !pillEl) return;
    const activeEl = listEl.querySelector<HTMLElement>(
      '[data-slot="tabs-trigger"][data-state="active"]'
    );
    if (!activeEl) return;
    const width = activeEl.offsetWidth;
    const height = activeEl.offsetHeight;
    if (width <= 0 || height <= 0) {
      pillInitializedRef.current = false;
      return;
    }

    pillEl.style.transition = animate ? "" : "none";
    pillEl.style.transform = `translate3d(${activeEl.offsetLeft}px, ${activeEl.offsetTop}px, 0)`;
    pillEl.style.width = `${width}px`;
    pillEl.style.height = `${height}px`;
    pillEl.style.borderRadius = window.getComputedStyle(activeEl).borderRadius;
    pillEl.style.opacity = "1";
    pillInitializedRef.current = true;
  }, []);

  useLayoutEffect(() => {
    const tabChanged =
      pillInitializedRef.current &&
      lastMeasuredTabRef.current !== null &&
      lastMeasuredTabRef.current !== activeTab;
    syncTabPill(tabChanged);
    lastMeasuredTabRef.current = activeTab;
  }, [activeTab, i18n.language, designStyle, designRadius, syncTabPill]);

  useEffect(() => {
    const listEl = tabsListRef.current;
    if (!listEl || typeof ResizeObserver === "undefined") return;
    const ro = new ResizeObserver(() => {
      syncTabPill(false);
    });
    ro.observe(listEl);
    return () => ro.disconnect();
  }, [syncTabPill]);

  const handleTabChange = useCallback(
    (nextValue: string) => {
      const nextTab = nextValue as SettingsTabId;
      if (nextTab === activeTab) return;
      const prevIdx = SETTINGS_TAB_ORDER.indexOf(activeTab);
      const nextIdx = SETTINGS_TAB_ORDER.indexOf(nextTab);
      setTabSlideDir(nextIdx >= prevIdx ? "forward" : "backward");
      setActiveTab(nextTab);
    },
    [activeTab]
  );

  const handleTabPanelAnimationEnd = useCallback(
    (event: ReactAnimationEvent<HTMLDivElement>) => {
      if (event.target !== event.currentTarget) return;
      if (
        event.animationName === "home-tab-enter-forward" ||
        event.animationName === "home-tab-enter-backward"
      ) {
        setTabSlideDir("none");
      }
    },
    []
  );

  const getTabPanelMotionClass = (tabId: SettingsTabId): string | undefined => {
    if (activeTab !== tabId || tabSlideDir === "none") return undefined;
    return tabSlideDir === "forward"
      ? "home-tab-panel-forward"
      : "home-tab-panel-backward";
  };

  useEffect(() => {
    if (activeTab === "runtime") {
      refreshBridgeChecks();
      void refreshCadenceEnv({ silent: true });
    }
  }, [activeTab, refreshBridgeChecks, refreshCadenceEnv]);

  const handleTogglePluginMarketplace = useCallback(
    async (nextEnabled: boolean) => {
      await setPluginMarketplaceEnabled(nextEnabled);
      toast.success(
        t(
          nextEnabled
            ? "pluginMarketplaceEnabledToast"
            : "pluginMarketplaceDisabledToast"
        )
      );
    },
    [setPluginMarketplaceEnabled, t]
  );

  const handleSelectColorMode = useCallback(
    async (nextMode: "system" | "light" | "dark") => {
      if (nextMode === activeColorMode) return;

      const seq = ++transitionSeqRef.current;
      if (activeTransitionRef.current) {
        try {
          activeTransitionRef.current.skipTransition();
        } catch {
          // Ignore already-finished transition
        }
        activeTransitionRef.current = null;
      }

      const nextIsDark =
        nextMode === "dark"
          ? true
          : nextMode === "light"
            ? false
            : typeof window !== "undefined" &&
              window.matchMedia("(prefers-color-scheme: dark)").matches;
      const currentIsDark = document.documentElement.classList.contains("dark");

      const apply = () => {
        flushSync(() => {
          document.documentElement.classList.remove("light", "dark");
          document.documentElement.classList.add(nextIsDark ? "dark" : "light");
          document.documentElement.style.colorScheme = nextIsDark
            ? "dark"
            : "light";
          setColorMode(nextMode);
        });
      };

      if (
        nextIsDark === currentIsDark ||
        typeof document.startViewTransition !== "function"
      ) {
        setColorMode(nextMode);
        return;
      }

      try {
        const originEl =
          colorModeGroupRef.current?.querySelector<HTMLElement>(
            `[data-color-mode="${nextMode}"]`
          ) ?? colorModeGroupRef.current;

        const transition = document.startViewTransition(apply);
        activeTransitionRef.current = transition;
        await transition.ready;
        if (transitionSeqRef.current !== seq) return;

        if (originEl) {
          const { top, left, width, height } = originEl.getBoundingClientRect();
          const x = left + width / 2;
          const y = top + height / 2;
          const maxRadius = Math.hypot(
            Math.max(x, window.innerWidth - x),
            Math.max(y, window.innerHeight - y)
          );

          document.documentElement.animate(
            {
              clipPath: [
                `circle(0px at ${x}px ${y}px)`,
                `circle(${maxRadius}px at ${x}px ${y}px)`
              ]
            },
            {
              duration: 400,
              easing: "ease-in-out",
              pseudoElement: "::view-transition-new(root)"
            }
          );
        }
        await transition.finished.catch(() => {});
      } catch {
        apply();
      } finally {
        if (transitionSeqRef.current === seq) {
          activeTransitionRef.current = null;
        }
      }
    },
    [activeColorMode, setColorMode]
  );

  const handleSwitchCadenceVersion = async (root: string) => {
    if (!root || root === cadenceEnv?.root) return;
    try {
      const nextEnv = await switchCadenceVersion(root);
      if (nextEnv) {
        toast.success(
          t("cadenceVersionSwitched", {
            version: nextEnv.version || nextEnv.root
          })
        );
      }
    } catch (error) {
      const resolved = resolveError(error, "SWITCH_CADENCE_VERSION_ERROR");
      toast.error(t("cadenceVersionSwitchFailed"), {
        description: resolved.message || t("checkProcessLog")
      });
    } finally {
      refreshBridgeChecks();
    }
  };

  const allegroHookConfigured = bridgeChecks.some(
    (check) => check.key === "boomflowMainIl" && check.ok
  );
  const allegroRunningOffline = Boolean(
    bridgeStatus?.allegroRunning && !bridgeStatus?.bridgeReady
  );
  const manualAllegroLoadCmd = boomflowMainPath
    ? `skill load("${boomflowMainPath.replace(/\\/g, "/").replace(/"/g, '\\"')}")`
    : "";

  const handleCopyAllegroLoadCmd = async () => {
    if (!manualAllegroLoadCmd) return;
    try {
      await navigator.clipboard.writeText(manualAllegroLoadCmd);
      toast.success(t("copyAllegroLoadCmdSuccess"), {
        description: t("copyAllegroLoadCmdDesc")
      });
    } catch {
      toast.error(t("copyAllegroLoadCmdFailed"));
    }
  };

  const handleSetupBridge = async () => {
    try {
      const result = await setupBridge();
      await useAppStore.getState().refreshBridgeStatus({ silent: true });
      if (result) {
        const latestAllegroOffline = Boolean(
          result.allegroRunning &&
            !useAppStore.getState().bridgeStatus?.bridgeReady
        );
        const latestCaptureOffline = Boolean(
          result.captureRunning &&
            !useAppStore.getState().captureBridgeStatus?.bridgeReady
        );
        const baseDesc = formatInstallResult(result, t);
        const desc =
          latestAllegroOffline || latestCaptureOffline
            ? `${baseDesc} ${t("installRestartRequiredHint")}`
            : baseDesc;
        const hasWarnings =
          result.status === "completed_with_warnings" ||
          (Array.isArray(result.warnings) && result.warnings.length > 0);
        if (hasWarnings) {
          toast.warning(t("installCompletedWithWarnings"), {
            description: desc
          });
        } else {
          toast.success(t("installCompleted"), {
            description: desc
          });
        }
      }
    } catch (error) {
      const resolved = resolveError(error, "SETUP_BRIDGE_ERROR");
      toast.error(t("installFailed"), {
        description: resolved.message || t("checkProcessLog")
      });
    } finally {
      refreshBridgeChecks();
    }
  };

  const handleExportDiagnostics = async () => {
    if (!bridgeAvailable || diagExporting) return;
    const now = new Date();
    const pad = (n: number) => String(n).padStart(2, "0");
    const defaultName = `boomflow-diag-${now.getFullYear()}${pad(now.getMonth() + 1)}${pad(now.getDate())}-${pad(now.getHours())}${pad(now.getMinutes())}${pad(now.getSeconds())}.zip`;
    const outputPath = await boomflowApi.pickSaveDiagnosticZipPath(defaultName);
    if (!outputPath) return;

    setDiagExporting(true);
    try {
      const logs = useAppStore.getState().logs.map((entry) => {
        const ts = new Date(entry.timestamp).toISOString();
        return `[${ts}] [${entry.type}] ${entry.message}`;
      });
      const result = await boomflowApi.exportDiagnosticBundle({
        outputPath,
        frontendLogs: logs,
        frontendErrors: getCapturedRuntimeErrors()
      });
      toast.success(t("diagExportSuccess"), {
        description: t("diagExportSuccessDesc", {
          size: formatBytes(result.sizeBytes),
          count: result.fileCount
        })
      });
    } catch (error) {
      const resolved = resolveError(error, "DIAG_EXPORT_FAILED");
      toast.error(t("diagExportFailed"), {
        description: resolved.detail || resolved.message
      });
    } finally {
      setDiagExporting(false);
    }
  };

  const uiScaleIndex = UI_SCALE_OPTIONS.findIndex(
    (option) => option.value === uiScale
  );
  const activeUiScaleLabel =
    UI_SCALE_OPTIONS.find((option) => option.value === uiScale)?.label ??
    `${Math.round(uiScale * 100)}%`;
  const isDocked = Boolean(
    edgeHideState.phase !== "idle" && edgeHideState.edge
  );
  const dockedEdgeLabel =
    edgeHideState.edge === "left"
      ? t("edgeAutoHideEdgeLeft")
      : edgeHideState.edge === "right"
        ? t("edgeAutoHideEdgeRight")
        : edgeHideState.edge === "top"
          ? t("edgeAutoHideEdgeTop")
          : "";

  const anyBridgeOnline = Boolean(
    bridgeStatus?.bridgeReady || captureBridgeStatus?.bridgeReady
  );
  const anyBridgeOfflineRunning = Boolean(
    (bridgeStatus?.allegroRunning && !bridgeStatus?.bridgeReady) ||
      (captureBridgeStatus?.captureRunning && !captureBridgeStatus?.bridgeReady)
  );
  const hasAvailableUpdate = Boolean(
    resourceUpdateStatus?.canApply ||
      resourceUpdateStatus?.canDownload ||
      resourceUpdateStatus?.availableVersion ||
      resourceUpdateStatus?.pendingVersion
  );
  const allBridgeChecksOk =
    bridgeChecks.length > 0 && bridgeChecks.every((c) => c.ok);

  const navItems: Array<{
    id: SettingsTabId;
    shortLabel: string;
    fullLabel: string;
    lucide: string;
    hugeicons: string;
    remixicon: string;
    dot?: "online" | "warn" | "update" | null;
  }> = [
    {
      id: "general",
      shortLabel: t("navGeneral"),
      fullLabel: t("navGeneralFull"),
      lucide: "SlidersHorizontal",
      hugeicons: "SlidersHorizontalIcon",
      remixicon: "RiEqualizerLine"
    },
    {
      id: "appearance",
      shortLabel: t("navAppearance"),
      fullLabel: t("navAppearanceFull"),
      lucide: "Palette",
      hugeicons: "PaintBoardIcon",
      remixicon: "RiPaletteLine"
    },
    {
      id: "runtime",
      shortLabel: t("navRuntime"),
      fullLabel: t("navRuntimeFull"),
      lucide: "Plug",
      hugeicons: "Plug01Icon",
      remixicon: "RiPlugLine",
      dot: anyBridgeOfflineRunning
        ? "warn"
        : anyBridgeOnline
          ? "online"
          : null
    },
    {
      id: "plugins",
      shortLabel: t("navPlugins"),
      fullLabel: t("navPluginsFull"),
      lucide: "Blocks",
      hugeicons: "PuzzleIcon",
      remixicon: "RiApps2Line"
    },
    {
      id: "about",
      shortLabel: t("navAbout"),
      fullLabel: t("navAboutFull"),
      lucide: "Info",
      hugeicons: "InformationCircleIcon",
      remixicon: "RiInformationLine",
      dot: hasAvailableUpdate ? "update" : null
    }
  ];

  const renderNavDot = (dot: "online" | "warn" | "update" | null | undefined) => {
    if (!dot) return null;
    return (
      <span
        aria-hidden="true"
        className={cn(
          "inline-block size-1.5 shrink-0 rounded-full",
          dot === "online" && "bg-emerald-500",
          dot === "warn" && "bg-amber-500",
          dot === "update" && "bg-primary"
        )}
      />
    );
  };

  const supportCoffeeButton = (
    <Button
      type="button"
      size="sm"
      onClick={() => setSupportDialogOpen(true)}
    >
      <IconPlaceholder
        lucide="Coffee"
        hugeicons="Coffee01Icon"
        remixicon="RiCupLine"
      />
      {t("supportAction")}
    </Button>
  );

  return (
    <>
      <Tabs
        value={activeTab}
        onValueChange={handleTabChange}
        className="w-full"
      >
        <div className="flex flex-col gap-3 md:grid md:grid-cols-[208px_minmax(0,1fr)] md:items-start md:gap-5">
          {/* Compact Sidebar (< 768px): 5-category segmented TabsList with sliding pill */}
          <TabsList
            ref={tabsListRef}
            className="relative isolate grid w-full grid-cols-5 md:hidden"
          >
            <span
              ref={tabPillRef}
              aria-hidden="true"
              className={SETTINGS_TAB_PILL_CLASS}
            />
            {navItems.map((item) => (
              <TabsTrigger
                key={item.id}
                value={item.id}
                className={cn("gap-1 px-1.5 text-xs", SETTINGS_TAB_TRIGGER_CLASS)}
              >
                <span className="truncate">{item.shortLabel}</span>
                {renderNavDot(item.dot)}
              </TabsTrigger>
            ))}
          </TabsList>

          {/* Wide Desktop (>= 768px): Sticky vertical navigation rail + always-visible Support card */}
          <aside className="hidden md:sticky md:top-0 md:flex md:flex-col md:gap-3">
            <nav
              aria-label={t("navGeneralFull")}
              className="flex flex-col gap-1"
            >
              {navItems.map((item) => {
                const isActive = activeTab === item.id;
                return (
                  <Button
                    key={item.id}
                    type="button"
                    variant={isActive ? "secondary" : "ghost"}
                    onClick={() => handleTabChange(item.id)}
                    className="w-full justify-start gap-2.5"
                  >
                    <IconPlaceholder
                      lucide={item.lucide}
                      hugeicons={item.hugeicons}
                      remixicon={item.remixicon}
                      className="size-4 shrink-0"
                    />
                    <span className="min-w-0 flex-1 truncate text-left">
                      {item.fullLabel}
                    </span>
                    {renderNavDot(item.dot)}
                  </Button>
                );
              })}
            </nav>

            <Separator />

            <Card size="sm">
              <CardContent className="space-y-2.5">
                <div className="flex items-center gap-2.5">
                  <div
                    className={cn(
                      "flex size-8 shrink-0 items-center justify-center bg-amber-500/12 text-amber-600 dark:bg-amber-400/15 dark:text-amber-400",
                      SHADCN_CONTROL_RADIUS
                    )}
                  >
                    <IconPlaceholder
                      lucide="Coffee"
                      hugeicons="Coffee01Icon"
                      remixicon="RiCupLine"
                      className="size-4"
                    />
                  </div>
                  <div className="min-w-0">
                    <div className="truncate text-sm font-medium leading-snug">
                      {t("supportTitle")}
                    </div>
                    <p className="truncate text-xs text-muted-foreground">
                      {t("supportInlineDesc")}
                    </p>
                  </div>
                </div>
                <Button
                  type="button"
                  size="sm"
                  className="w-full"
                  onClick={() => setSupportDialogOpen(true)}
                >
                  <IconPlaceholder
                    lucide="Coffee"
                    hugeicons="Coffee01Icon"
                    remixicon="RiCupLine"
                  />
                  {t("supportAction")}
                </Button>
              </CardContent>
            </Card>

            <div className="flex flex-col gap-1">
              <Button
                type="button"
                variant="ghost"
                size="sm"
                className="w-full justify-start gap-2 text-muted-foreground hover:text-foreground"
                onClick={() => setCommunityDialogOpen(true)}
              >
                <IconPlaceholder
                  lucide="Users"
                  hugeicons="UserGroupIcon"
                  remixicon="RiGroupLine"
                  className="size-3.5 shrink-0"
                />
                <span className="truncate">{t("communityTitle")}</span>
              </Button>
              <Button
                type="button"
                variant="ghost"
                size="sm"
                className="w-full justify-start gap-2 text-muted-foreground hover:text-foreground"
                disabled={!bridgeAvailable || diagExporting}
                onClick={() => void handleExportDiagnostics()}
              >
                <IconPlaceholder
                  lucide="Download"
                  hugeicons="Download01Icon"
                  remixicon="RiDownloadLine"
                  className="size-3.5 shrink-0"
                />
                <span className="truncate">
                  {diagExporting ? t("diagExporting") : t("diagExportTitle")}
                </span>
              </Button>
            </div>
          </aside>

          {/* Active Category Content */}
          <div className="min-w-0 max-w-2xl space-y-3">
            {/* ── 1. 通用设置 ── */}
            <TabsContent
              value="general"
              onAnimationEnd={handleTabPanelAnimationEnd}
              className={cn(
                "mt-0 space-y-3",
                getTabPanelMotionClass("general")
              )}
            >
              {/* 基础偏好 */}
              <Card size="sm">
                <CardHeader>
                  <CardTitle>{t("generalPreferencesTitle")}</CardTitle>
                  <CardDescription>{t("generalPreferencesDesc")}</CardDescription>
                  {uiScale !== DEFAULT_UI_SCALE ? (
                    <CardAction>
                      <Button
                        type="button"
                        variant="ghost"
                        size="xs"
                        onClick={() => setUiScale(DEFAULT_UI_SCALE)}
                      >
                        {t("uiScaleReset")}
                      </Button>
                    </CardAction>
                  ) : null}
                </CardHeader>
                <CardContent className="space-y-3">
                  <SettingRow
                    title={t("language")}
                    control={
                      <Select
                        value={i18n.language}
                        onValueChange={(value) => void i18n.changeLanguage(value)}
                      >
                        <SelectTrigger className="w-[176px]">
                          <SelectValue />
                        </SelectTrigger>
                        <SelectContent>
                          <SelectGroup>
                            <SelectItem value="en">English</SelectItem>
                            <SelectItem value="zh">简体中文</SelectItem>
                          </SelectGroup>
                        </SelectContent>
                      </Select>
                    }
                  />

                  <Separator />

                  <SettingRow
                    title={t("uiScale")}
                    control={
                      <div className="flex items-center gap-1.5">
                        <Button
                          type="button"
                          variant="outline"
                          size="icon"
                          disabled={uiScaleIndex <= 0}
                          onClick={() => {
                            if (uiScaleIndex > 0) {
                              setUiScale(UI_SCALE_OPTIONS[uiScaleIndex - 1].value);
                            }
                          }}
                          title={t("uiScaleZoomOut")}
                          aria-label={t("uiScaleZoomOut")}
                        >
                          <IconPlaceholder
                            lucide="Minus"
                            hugeicons="MinusSignIcon"
                            remixicon="RiSubtractLine"
                          />
                        </Button>
                        <Select
                          value={String(uiScale)}
                          onValueChange={(value) => {
                            const matched = UI_SCALE_OPTIONS.find(
                              (option) => String(option.value) === value
                            );
                            if (matched) {
                              setUiScale(matched.value as UiScale);
                            }
                          }}
                        >
                          <SelectTrigger className="w-[92px]">
                            <SelectValue>{activeUiScaleLabel}</SelectValue>
                          </SelectTrigger>
                          <SelectContent>
                            <SelectGroup>
                              {UI_SCALE_OPTIONS.map((option) => (
                                <SelectItem
                                  key={option.value}
                                  value={String(option.value)}
                                >
                                  {option.value === DEFAULT_UI_SCALE
                                    ? `${option.label} (${t("uiScaleDefault")})`
                                    : option.label}
                                </SelectItem>
                              ))}
                            </SelectGroup>
                          </SelectContent>
                        </Select>
                        <Button
                          type="button"
                          variant="outline"
                          size="icon"
                          disabled={
                            uiScaleIndex < 0 ||
                            uiScaleIndex >= UI_SCALE_OPTIONS.length - 1
                          }
                          onClick={() => {
                            if (
                              uiScaleIndex >= 0 &&
                              uiScaleIndex < UI_SCALE_OPTIONS.length - 1
                            ) {
                              setUiScale(UI_SCALE_OPTIONS[uiScaleIndex + 1].value);
                            }
                          }}
                          title={t("uiScaleZoomIn")}
                          aria-label={t("uiScaleZoomIn")}
                        >
                          <IconPlaceholder
                            lucide="Plus"
                            hugeicons="PlusSignIcon"
                            remixicon="RiAddLine"
                          />
                        </Button>
                      </div>
                    }
                  />

                  <Separator />

                  <SettingRow
                    title={t("closeAction")}
                    description={t("closeActionShortDesc")}
                    control={
                      <Select
                        value={form.closeAction || "ask"}
                        onValueChange={(value) =>
                          void setCloseAction(value as CloseAction)
                        }
                        disabled={!bridgeAvailable}
                      >
                        <SelectTrigger className="w-[176px]">
                          <SelectValue />
                        </SelectTrigger>
                        <SelectContent>
                          <SelectGroup>
                            <SelectItem value="ask">{t("closeActionAsk")}</SelectItem>
                            <SelectItem value="tray">{t("closeActionTray")}</SelectItem>
                            <SelectItem value="quit">{t("closeActionQuit")}</SelectItem>
                          </SelectGroup>
                        </SelectContent>
                      </Select>
                    }
                  />
                </CardContent>
              </Card>

              {/* 贴边自动隐藏 */}
              <Card size="sm">
                <CardHeader>
                  <CardTitle className="flex flex-wrap items-center gap-1.5">
                    <span>{t("edgeAutoHideTitle")}</span>
                    {isDocked ? (
                      <Badge variant="secondary">
                        {t("edgeAutoHideDockedBadge", { edge: dockedEdgeLabel })}
                      </Badge>
                    ) : null}
                  </CardTitle>
                  <CardDescription>{t("edgeAutoHideShortDesc")}</CardDescription>
                  <CardAction>
                    <Switch
                      checked={form.edgeAutoHide}
                      disabled={!bridgeAvailable}
                      onCheckedChange={(checked) =>
                        void updateEdgeAutoHideSettings({ edgeAutoHide: checked })
                      }
                    />
                  </CardAction>
                </CardHeader>

                {form.edgeAutoHide ? (
                  <CardContent className="space-y-3">
                    <div className="space-y-2">
                      <div className="flex items-center justify-between gap-2">
                        <span className="text-sm font-medium">
                          {t("edgeAutoHideEdges")}
                        </span>
                        <span className="text-xs text-muted-foreground">
                          {form.edgeAutoHideEdges.length === 0
                            ? t("edgeAutoHideEdgesEmptyHint")
                            : t("edgeAutoHideEdgesShortHint")}
                        </span>
                      </div>
                      <ToggleGroup
                        type="multiple"
                        variant="outline"
                        spacing={0}
                        value={form.edgeAutoHideEdges}
                        disabled={!bridgeAvailable}
                        onValueChange={(values) => {
                          const nextEdges = values.filter(
                            (v): v is EdgeHideEdge =>
                              v === "left" || v === "right" || v === "top"
                          );
                          void updateEdgeAutoHideSettings({
                            edgeAutoHideEdges: nextEdges
                          });
                        }}
                        className="grid w-full grid-cols-3"
                      >
                        <ToggleGroupItem value="left" className="gap-1.5 text-xs">
                          <IconPlaceholder
                            lucide="PanelLeft"
                            hugeicons="SidebarLeftIcon"
                            remixicon="RiLayoutLeftLine"
                          />
                          <span>{t("edgeAutoHideEdgeLeft")}</span>
                        </ToggleGroupItem>
                        <ToggleGroupItem value="right" className="gap-1.5 text-xs">
                          <IconPlaceholder
                            lucide="PanelRight"
                            hugeicons="SidebarRightIcon"
                            remixicon="RiLayoutRightLine"
                          />
                          <span>{t("edgeAutoHideEdgeRight")}</span>
                        </ToggleGroupItem>
                        <ToggleGroupItem value="top" className="gap-1.5 text-xs">
                          <IconPlaceholder
                            lucide="PanelTop"
                            hugeicons="SidebarTopIcon"
                            remixicon="RiLayoutTopLine"
                          />
                          <span>{t("edgeAutoHideEdgeTop")}</span>
                        </ToggleGroupItem>
                      </ToggleGroup>
                    </div>

                    <Separator />

                    <div className="space-y-2">
                      <span className="block text-sm font-medium">
                        {t("edgeAutoHideTrigger")}
                      </span>
                      <ToggleGroup
                        type="single"
                        variant="outline"
                        spacing={0}
                        value={form.edgeAutoHideTrigger}
                        disabled={!bridgeAvailable}
                        onValueChange={(value) => {
                          if (value === "hover" || value === "click") {
                            void updateEdgeAutoHideSettings({
                              edgeAutoHideTrigger: value as EdgeHideTrigger
                            });
                          }
                        }}
                        className="grid w-full grid-cols-2"
                      >
                        <ToggleGroupItem value="hover" className="gap-1.5 text-xs">
                          <IconPlaceholder
                            lucide="MousePointer"
                            hugeicons="Cursor01Icon"
                            remixicon="RiCursorLine"
                          />
                          <span>{t("edgeAutoHideTriggerHover")}</span>
                        </ToggleGroupItem>
                        <ToggleGroupItem value="click" className="gap-1.5 text-xs">
                          <IconPlaceholder
                            lucide="MousePointerClick"
                            hugeicons="CursorPointer01Icon"
                            remixicon="RiCursorHand"
                          />
                          <span>{t("edgeAutoHideTriggerClick")}</span>
                        </ToggleGroupItem>
                      </ToggleGroup>
                    </div>

                    <Separator />

                    <SettingRow
                      title={t("edgeAutoHideDelay")}
                      control={
                        <Select
                          value={String(form.edgeAutoHideDelayMs)}
                          disabled={!bridgeAvailable}
                          onValueChange={(value) => {
                            const ms = Number(value);
                            if (Number.isFinite(ms)) {
                              void updateEdgeAutoHideSettings({
                                edgeAutoHideDelayMs: ms
                              });
                            }
                          }}
                        >
                          <SelectTrigger className="w-[176px]">
                            <SelectValue />
                          </SelectTrigger>
                          <SelectContent>
                            <SelectGroup>
                              <SelectItem value="180">
                                {t("edgeAutoHideDelayFast")}
                              </SelectItem>
                              <SelectItem value="320">
                                {t("edgeAutoHideDelayNormal")}
                              </SelectItem>
                              <SelectItem value="600">
                                {t("edgeAutoHideDelayRelaxed")}
                              </SelectItem>
                              <SelectItem value="1000">
                                {t("edgeAutoHideDelaySlow")}
                              </SelectItem>
                              {!EDGE_HIDE_DELAY_PRESETS.includes(
                                form.edgeAutoHideDelayMs as (typeof EDGE_HIDE_DELAY_PRESETS)[number]
                              ) ? (
                                <SelectItem
                                  value={String(form.edgeAutoHideDelayMs)}
                                >
                                  {form.edgeAutoHideDelayMs} ms
                                </SelectItem>
                              ) : null}
                            </SelectGroup>
                          </SelectContent>
                        </Select>
                      }
                    />

                    <Separator />

                    <SettingRow
                      title={t("edgeAutoHideOnlyCompactTitle")}
                      description={t("edgeAutoHideOnlyCompactShortDesc")}
                      control={
                        <Switch
                          checked={form.edgeAutoHideOnlyCompact}
                          disabled={!bridgeAvailable}
                          onCheckedChange={(checked) =>
                            void updateEdgeAutoHideSettings({
                              edgeAutoHideOnlyCompact: checked
                            })
                          }
                        />
                      }
                    />
                  </CardContent>
                ) : null}

                {form.edgeAutoHide && isDocked ? (
                  <CardFooter className="justify-between gap-2 border-t">
                    <span className="text-xs text-muted-foreground">
                      {t("edgeAutoHideActiveShortHint")}
                    </span>
                    <Button
                      type="button"
                      variant="outline"
                      size="sm"
                      disabled={!bridgeAvailable}
                      onClick={() => void undockEdgeHiddenWindow()}
                    >
                      {t("edgeAutoHideUndock")}
                    </Button>
                  </CardFooter>
                ) : null}
              </Card>
            </TabsContent>

            {/* ── 2. 外观主题 ── */}
            <TabsContent
              value="appearance"
              onAnimationEnd={handleTabPanelAnimationEnd}
              className={cn(
                "mt-0 space-y-3",
                getTabPanelMotionClass("appearance")
              )}
            >
              <Card size="sm">
                <CardHeader>
                  <CardTitle>{t("colorMode")}</CardTitle>
                  {activeColorMode === "system" ? (
                    <CardDescription>
                      {t("colorModeSystemDetected", {
                        mode:
                          resolvedTheme === "dark"
                            ? t("colorModeDark")
                            : t("colorModeLight")
                      })}
                    </CardDescription>
                  ) : null}
                </CardHeader>
                <CardContent>
                  <div ref={colorModeGroupRef}>
                    <ToggleGroup
                      type="single"
                      variant="outline"
                      spacing={0}
                      value={activeColorMode}
                      onValueChange={(value) => {
                        if (
                          value === "system" ||
                          value === "light" ||
                          value === "dark"
                        ) {
                          void handleSelectColorMode(value);
                        }
                      }}
                      className="grid w-full grid-cols-3"
                    >
                      <ToggleGroupItem
                        value="system"
                        data-color-mode="system"
                        className="gap-1.5 text-xs"
                      >
                        <IconPlaceholder
                          lucide="Monitor"
                          hugeicons="ComputerIcon"
                          remixicon="RiComputerLine"
                        />
                        <span>{t("colorModeSystem")}</span>
                      </ToggleGroupItem>
                      <ToggleGroupItem
                        value="light"
                        data-color-mode="light"
                        className="gap-1.5 text-xs"
                      >
                        <IconPlaceholder
                          lucide="Sun"
                          hugeicons="Sun03Icon"
                          remixicon="RiSunLine"
                        />
                        <span>{t("colorModeLight")}</span>
                      </ToggleGroupItem>
                      <ToggleGroupItem
                        value="dark"
                        data-color-mode="dark"
                        className="gap-1.5 text-xs"
                      >
                        <IconPlaceholder
                          lucide="Moon"
                          hugeicons="Moon02Icon"
                          remixicon="RiMoonLine"
                        />
                        <span>{t("colorModeDark")}</span>
                      </ToggleGroupItem>
                    </ToggleGroup>
                  </div>
                </CardContent>
              </Card>

              <Card size="sm">
                <CardHeader>
                  <CardTitle>{t("themeCustomizerTitle")}</CardTitle>
                  <CardDescription>{t("themeCustomizerDesc")}</CardDescription>
                </CardHeader>
                <CardContent>
                  <ThemeCustomizer />
                </CardContent>
              </Card>
            </TabsContent>

            {/* ── 3. Cadence 连接 ── */}
            <TabsContent
              value="runtime"
              onAnimationEnd={handleTabPanelAnimationEnd}
              className={cn(
                "mt-0 space-y-3",
                getTabPanelMotionClass("runtime")
              )}
            >
              <Card size="sm">
                <CardHeader>
                  <CardTitle>{t("cadenceEnvTitle")}</CardTitle>
                  <CardDescription>{t("cadenceEnvDesc")}</CardDescription>
                  <CardAction>
                    <Button
                      type="button"
                      variant="ghost"
                      size="xs"
                      onClick={() => void refreshCadenceEnv()}
                      disabled={actionDisabled || cadenceEnvLoading}
                    >
                      <IconPlaceholder
                        lucide="RefreshCw"
                        hugeicons="Refresh01Icon"
                        remixicon="RiRefreshLine"
                        className={cn("size-3", cadenceEnvLoading && "animate-spin")}
                      />
                      {t("cadenceVersionRescan")}
                    </Button>
                  </CardAction>
                </CardHeader>
                <CardContent className="space-y-3">
                  {!bridgeAvailable ? (
                    <p className="text-xs text-muted-foreground">
                      {t("bridgeUnavailablePreview")}
                    </p>
                  ) : null}

                  <Field>
                    <FieldLabel>{t("cadenceVersion")}</FieldLabel>
                    {installations.length > 0 ? (
                      <>
                        <Select
                          value={cadenceEnv?.root || undefined}
                          onValueChange={(value) =>
                            void handleSwitchCadenceVersion(value)
                          }
                          disabled={actionDisabled || cadenceEnvLoading}
                        >
                          <SelectTrigger className="h-auto! w-full">
                            <SelectValue
                              placeholder={t("cadenceVersionPlaceholder")}
                            />
                          </SelectTrigger>
                          <SelectContent>
                            <SelectGroup>
                              {installations.map((inst) => {
                                const caps = [
                                  inst.hasAllegro ? "Allegro" : null,
                                  inst.hasCapture ? "Capture" : null,
                                  inst.hasOlbTcl ? "OLB" : null
                                ]
                                  .filter(Boolean)
                                  .join(" · ");
                                const descText = `${inst.root}${caps ? ` (${caps})` : ""}`;
                                return (
                                  <SelectItem key={inst.root} value={inst.root}>
                                    <Item
                                      size="xs"
                                      className="w-full min-w-0 flex-nowrap border-0 p-0 text-left"
                                    >
                                      <ItemContent className="min-w-0 gap-0 overflow-hidden normal-case">
                                        <ItemTitle className="flex max-w-full min-w-0 items-center gap-1.5 font-sans">
                                          <span className="truncate">
                                            {inst.version}
                                          </span>
                                          {inst.isSystemDefault ? (
                                            <Badge variant="secondary">
                                              {t("cadenceVersionSystemDefault")}
                                            </Badge>
                                          ) : null}
                                        </ItemTitle>
                                        <ItemDescription
                                          title={descText}
                                          className="block w-full line-clamp-none truncate font-mono text-[11px] font-normal tracking-normal"
                                        >
                                          {descText}
                                        </ItemDescription>
                                      </ItemContent>
                                    </Item>
                                  </SelectItem>
                                );
                              })}
                            </SelectGroup>
                          </SelectContent>
                        </Select>
                        {installations.length > 1 ? (
                          <FieldDescription className="text-xs">
                            {t("cadenceVersionMultiHint", {
                              count: installations.length
                            })}
                          </FieldDescription>
                        ) : null}
                      </>
                    ) : (
                      <FieldDescription className="text-muted-foreground">
                        {t("cadenceVersionNone")}
                      </FieldDescription>
                    )}
                  </Field>

                  <Separator />

                  <Field>
                    <FieldLabel htmlFor="cadenceRoot">
                      {t("cadenceRoot")}
                    </FieldLabel>
                    <div className="flex min-w-0 items-center gap-2">
                      <Input
                        id="cadenceRoot"
                        className="min-w-0 flex-1"
                        value={form.cadenceRoot}
                        onChange={(event) =>
                          setForm((previous) => ({
                            ...previous,
                            cadenceRoot: event.target.value
                          }))
                        }
                        placeholder={t("cadenceRootPlaceholder")}
                        disabled={actionDisabled}
                      />
                      <Button
                        type="button"
                        variant="outline"
                        className="shrink-0"
                        onClick={async () => {
                          const dir = await pickDirectory();
                          if (dir) {
                            setForm((prev) => ({ ...prev, cadenceRoot: dir }));
                          }
                        }}
                        disabled={actionDisabled}
                      >
                        <IconPlaceholder
                          lucide="FolderOpen"
                          hugeicons="FolderOpenIcon"
                          remixicon="RiFolderOpenLine"
                        />
                        {t("common:browse")}
                      </Button>
                    </div>
                  </Field>

                  <Button
                    type="button"
                    className="w-full"
                    onClick={() => void handleSetupBridge()}
                    disabled={actionDisabled}
                  >
                    <IconPlaceholder
                      lucide="Wrench"
                      hugeicons="Wrench01Icon"
                      remixicon="RiToolsLine"
                    />
                    {t("fixBridge")}
                  </Button>
                </CardContent>
              </Card>

              <Card size="sm">
                <CardHeader>
                  <CardTitle>{t("bridgeStatus")}</CardTitle>
                  {bridgeChecks.length > 0 ? (
                    <CardAction>
                      <Badge
                        variant={allBridgeChecksOk ? "secondary" : "outline"}
                      >
                        {allBridgeChecksOk
                          ? t("bridgeHealthAllOk")
                          : t("bridgeHealthNeedsFix")}
                      </Badge>
                    </CardAction>
                  ) : null}
                </CardHeader>
                <CardContent className="space-y-3">
                  {bridgeChecks.length > 0 ? (
                    <div className="space-y-2.5">
                      {bridgeChecks.map((check) => {
                        const labelKey = {
                          allegroExe: "checkAllegroExe",
                          boomflowMainIl: "checkSkillEntry",
                          captureExe: "checkCaptureExe",
                          captureBridgeTcl: "checkCaptureBridgeTcl"
                        }[check.key];
                        const statusKey = labelKey
                          ? `${labelKey}${check.ok ? "Ok" : "Fail"}`
                          : null;
                        return (
                          <div key={check.key} className="min-w-0 space-y-0.5">
                            <div className="flex items-center justify-between gap-2 text-sm">
                              <div className="flex min-w-0 items-center gap-2">
                                <span
                                  className={cn(
                                    "inline-block size-2 shrink-0 rounded-full",
                                    check.ok
                                      ? "bg-emerald-500"
                                      : "bg-muted-foreground/40"
                                  )}
                                />
                                <span className="truncate font-medium">
                                  {labelKey ? t(labelKey) : check.key}
                                </span>
                              </div>
                              {statusKey ? (
                                <span
                                  className={cn(
                                    "shrink-0 text-xs",
                                    check.ok
                                      ? "text-muted-foreground"
                                      : "text-destructive"
                                  )}
                                >
                                  {t(statusKey)}
                                </span>
                              ) : null}
                            </div>
                            {check.message ? (
                              <div
                                title={check.message}
                                className="truncate pl-4 font-mono text-[11px] text-muted-foreground"
                              >
                                {check.message}
                              </div>
                            ) : null}
                          </div>
                        );
                      })}
                    </div>
                  ) : (
                    <p className="text-xs text-muted-foreground">
                      {t("bridgeNotInstalled")}
                    </p>
                  )}

                  {allegroHookConfigured && allegroRunningOffline ? (
                    <Alert>
                      <IconPlaceholder
                        lucide="Info"
                        hugeicons="InformationCircleIcon"
                        remixicon="RiInformationLine"
                      />
                      <AlertTitle>{t("allegroLiveReloadTitle")}</AlertTitle>
                      <AlertDescription className="space-y-2">
                        <p>{t("allegroLiveReloadDesc")}</p>
                        {manualAllegroLoadCmd ? (
                          <Button
                            type="button"
                            variant="outline"
                            size="sm"
                            className="w-full"
                            onClick={() => void handleCopyAllegroLoadCmd()}
                          >
                            <IconPlaceholder
                              lucide="Copy"
                              hugeicons="Copy01Icon"
                              remixicon="RiFileCopyLine"
                            />
                            {t("copyAllegroLoadCmd")}
                          </Button>
                        ) : null}
                      </AlertDescription>
                    </Alert>
                  ) : null}
                </CardContent>
              </Card>
            </TabsContent>

            {/* ── 4. 插件与 MCP ── */}
            <TabsContent
              value="plugins"
              onAnimationEnd={handleTabPanelAnimationEnd}
              className={cn(
                "mt-0 space-y-3",
                getTabPanelMotionClass("plugins")
              )}
            >
              <Card size="sm">
                <CardHeader>
                  <CardTitle className="flex flex-wrap items-center gap-1.5">
                    <span>{t("pluginMarketplaceEnableTitle")}</span>
                    <Badge variant="secondary">Beta</Badge>
                  </CardTitle>
                  <CardDescription>
                    {t("pluginMarketplaceEnableDesc")}
                  </CardDescription>
                  <CardAction>
                    <Switch
                      checked={form.pluginMarketplaceEnabled}
                      onCheckedChange={(checked) =>
                        void handleTogglePluginMarketplace(checked)
                      }
                    />
                  </CardAction>
                </CardHeader>
              </Card>

              {form.pluginMarketplaceEnabled ? (
                <PluginRuntimePanel bridgeAvailable={bridgeAvailable} />
              ) : null}
            </TabsContent>

            {/* ── 5. 更新与关于 ── */}
            <TabsContent
              value="about"
              onAnimationEnd={handleTabPanelAnimationEnd}
              className={cn(
                "mt-0 space-y-3",
                getTabPanelMotionClass("about")
              )}
            >
              {/* 应用身份 & 更新 */}
              <Card size="sm">
                <CardHeader>
                  <div className="col-start-1 row-span-2 flex min-w-0 items-center gap-3">
                    <img
                      src="/boomflow.svg"
                      alt="BoomFlow"
                      className="size-11 shrink-0 dark:invert"
                    />
                    <div className="min-w-0 space-y-0.5">
                      <CardTitle className="flex flex-wrap items-center gap-1.5">
                        <span>BoomFlow</span>
                        {resourceUpdateStatus?.portableMode ? (
                          <Badge variant="secondary">{t("portableBuild")}</Badge>
                        ) : null}
                        {resourceUpdateStatus?.devMode ? (
                          <Badge variant="outline">{t("devBuild")}</Badge>
                        ) : null}
                      </CardTitle>
                      <CardDescription className="flex flex-wrap items-center gap-1.5">
                        <span>
                          {t("version")}{" "}
                          {resourceUpdateStatus?.currentVersion || "-"}
                        </span>
                        {resourceUpdateStatus?.pendingVersion ||
                        resourceUpdateStatus?.availableVersion ? (
                          <span>
                            →{" "}
                            {resourceUpdateStatus?.pendingVersion ||
                              resourceUpdateStatus?.availableVersion}
                          </span>
                        ) : null}
                      </CardDescription>
                    </div>
                  </div>
                  <CardAction>
                    <Badge
                      variant={hasAvailableUpdate ? "default" : "secondary"}
                    >
                      {resolveResourceUpdatePhaseLabel(resourceUpdateStatus, t)}
                    </Badge>
                  </CardAction>
                </CardHeader>
                <CardContent className="space-y-3">
                  {resourceUpdateStatus?.message && !antivirusBlocked ? (
                    <p className="text-xs text-muted-foreground">
                      {resourceUpdateStatus.message}
                    </p>
                  ) : null}

                  {resourceUpdateStatus?.portableMode ? (
                    <p className="text-xs text-muted-foreground">
                      {t("portableUpdateHint")}
                    </p>
                  ) : null}

                  {antivirusBlocked ? (
                    <Alert variant="destructive">
                      <IconPlaceholder
                        lucide="AlertTriangle"
                        hugeicons="Alert02Icon"
                        remixicon="RiAlertLine"
                      />
                      <AlertTitle>{t("ota:antivirusBlockedTitle")}</AlertTitle>
                      <AlertDescription className="space-y-1.5">
                        <p>{t("ota:antivirusBlockedInlineDesc")}</p>
                        <p>{t("ota:antivirusBlockedStepAllow")}</p>
                        {resourceUpdateStatus?.lastError ? (
                          <p className="break-words font-mono text-[11px] opacity-80">
                            {t("ota:antivirusBlockedRawError", {
                              detail: resourceUpdateStatus.lastError
                            })}
                          </p>
                        ) : null}
                      </AlertDescription>
                    </Alert>
                  ) : resourceUpdateStatus?.lastError ? (
                    <p className="text-xs text-destructive">
                      {resourceUpdateStatus.lastError}
                    </p>
                  ) : null}

                  {resourceUpdateStatus?.phase === "downloading" ||
                  resourceUpdateStatus?.pendingVersion ? (
                    <p className="text-xs text-muted-foreground">
                      {t("downloadProgress")}:{" "}
                      {Number(resourceUpdateStatus?.downloadPercent || 0).toFixed(
                        1
                      )}
                      %
                      {resourceUpdateStatus?.totalBytes
                        ? ` · ${formatBytes(resourceUpdateStatus?.transferredBytes)} / ${formatBytes(resourceUpdateStatus?.totalBytes)}`
                        : ""}
                    </p>
                  ) : null}

                  {resourceUpdateStatus?.pendingVersion ||
                  resourceUpdateStatus?.availableVersion ||
                  resourceUpdateStatus?.releaseNotes ? (
                    <OtaChangelogCard
                      version={
                        resourceUpdateStatus?.pendingVersion ||
                        resourceUpdateStatus?.availableVersion
                      }
                      releaseNotes={resourceUpdateStatus?.releaseNotes}
                      releaseUrl={resourceUpdateStatus?.releaseUrl}
                      releaseDate={resourceUpdateStatus?.releaseDate}
                    />
                  ) : resourceUpdateStatus?.currentReleaseNotes ||
                    resourceUpdateStatus?.currentReleaseUrl ||
                    resourceUpdateStatus?.releaseUrl ? (
                    <OtaChangelogCard
                      title={t("currentVersionChangelog")}
                      emptyText={t("noCurrentVersionChangelog")}
                      version={resourceUpdateStatus?.currentVersion}
                      releaseNotes={resourceUpdateStatus?.currentReleaseNotes}
                      releaseUrl={
                        resourceUpdateStatus?.currentReleaseUrl ||
                        resourceUpdateStatus?.releaseUrl
                      }
                      releaseDate={resourceUpdateStatus?.currentReleaseDate}
                    />
                  ) : null}

                  <div className="flex items-center gap-2">
                    <Button
                      type="button"
                      variant={
                        resourceUpdateStatus?.canApply ||
                        resourceUpdateStatus?.canDownload ||
                        (resourceUpdateStatus?.portableMode &&
                          Boolean(
                            resourceUpdateStatus.availableVersion &&
                              resourceUpdateStatus.releaseUrl
                          ))
                          ? "outline"
                          : "default"
                      }
                      className="flex-1"
                      onClick={() => void checkForResourceUpdates()}
                      disabled={
                        resourceUpdateBusy ||
                        !bridgeAvailable ||
                        !resourceUpdateStatus?.canCheck
                      }
                    >
                      {t("checkForUpdates")}
                    </Button>
                    {resourceUpdateStatus?.portableMode ? (
                      resourceUpdateStatus.availableVersion &&
                      resourceUpdateStatus.releaseUrl ? (
                        <Button
                          type="button"
                          className="flex-1"
                          onClick={() => {
                            const url = resourceUpdateStatus.releaseUrl;
                            if (!url) return;
                            void boomflowApi.openExternalUrl(url).catch(() => {
                              toast.error(t("openChangelogFailed"));
                            });
                          }}
                        >
                          {t("downloadPortablePackage")}
                        </Button>
                      ) : null
                    ) : resourceUpdateStatus?.canApply ? (
                      <Button
                        type="button"
                        className="flex-1"
                        onClick={() => void applyResourceUpdate()}
                        disabled={resourceUpdateBusy || !bridgeAvailable}
                      >
                        {t("applyRestart")}
                      </Button>
                    ) : resourceUpdateStatus?.canDownload ? (
                      <Button
                        type="button"
                        className="flex-1"
                        onClick={() => void downloadResourceUpdate()}
                        disabled={resourceUpdateBusy || !bridgeAvailable}
                      >
                        {t("downloadUpdate")}
                      </Button>
                    ) : null}
                  </div>
                </CardContent>
              </Card>

              {/* 应用信息 */}
              <Card size="sm">
                <CardHeader>
                  <CardTitle>{t("aboutAppInfoTitle")}</CardTitle>
                </CardHeader>
                <CardContent className="space-y-2.5 text-sm">
                  <div className="flex items-center justify-between gap-2">
                    <span className="text-muted-foreground">
                      {t("developer")}
                    </span>
                    <span>{t("developerName")}</span>
                  </div>
                  <Separator />
                  <a
                    href="https://flow.boooom.cn"
                    target="_blank"
                    rel="noopener noreferrer"
                    className="flex items-center justify-between gap-2 hover:underline"
                  >
                    <span className="text-muted-foreground">{t("website")}</span>
                    <span className="inline-flex items-center gap-1">
                      <span>flow.boooom.cn</span>
                      <IconPlaceholder
                        lucide="ExternalLink"
                        hugeicons="LinkSquare02Icon"
                        remixicon="RiExternalLinkLine"
                        className="size-3.5 text-muted-foreground"
                      />
                    </span>
                  </a>
                  <Separator />
                  <a
                    href="https://flow.boooom.cn/privacy"
                    target="_blank"
                    rel="noopener noreferrer"
                    className="flex items-center justify-between gap-2 hover:underline"
                  >
                    <span className="text-muted-foreground">
                      {t("privacyPolicy")}
                    </span>
                    <IconPlaceholder
                      lucide="ExternalLink"
                      hugeicons="LinkSquare02Icon"
                      remixicon="RiExternalLinkLine"
                      className="size-3.5 text-muted-foreground"
                    />
                  </a>
                  <Separator />
                  <a
                    href="https://flow.boooom.cn/terms"
                    target="_blank"
                    rel="noopener noreferrer"
                    className="flex items-center justify-between gap-2 hover:underline"
                  >
                    <span className="text-muted-foreground">
                      {t("termsOfService")}
                    </span>
                    <IconPlaceholder
                      lucide="ExternalLink"
                      hugeicons="LinkSquare02Icon"
                      remixicon="RiExternalLinkLine"
                      className="size-3.5 text-muted-foreground"
                    />
                  </a>
                </CardContent>
                <CardFooter className="justify-center border-t text-xs text-muted-foreground">
                  © {new Date().getFullYear()} 小佬头. {t("copyright")}.
                </CardFooter>
              </Card>
            </TabsContent>

            {/* Compact Sidebar (< 768px): Always-visible Support card + quick community/diagnostics actions */}
            <Card size="sm" className="md:hidden">
              <CardContent>
                <div className="flex items-center justify-between gap-3">
                  <div className="flex min-w-0 flex-1 items-center gap-2.5">
                    <div
                      className={cn(
                        "flex size-8 shrink-0 items-center justify-center bg-amber-500/12 text-amber-600 dark:bg-amber-400/15 dark:text-amber-400",
                        SHADCN_CONTROL_RADIUS
                      )}
                    >
                      <IconPlaceholder
                        lucide="Coffee"
                        hugeicons="Coffee01Icon"
                        remixicon="RiCupLine"
                        className="size-4"
                      />
                    </div>
                    <div className="min-w-0 flex-1 space-y-0.5">
                      <div className="truncate text-sm font-medium leading-snug">
                        {t("supportTitle")}
                      </div>
                      <p className="truncate text-xs text-muted-foreground">
                        {t("supportInlineDesc")}
                      </p>
                    </div>
                  </div>
                  <div className="shrink-0">{supportCoffeeButton}</div>
                </div>
              </CardContent>
              <CardFooter className="grid grid-cols-2 gap-2 border-t">
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  className="w-full"
                  onClick={() => setCommunityDialogOpen(true)}
                >
                  <IconPlaceholder
                    lucide="Users"
                    hugeicons="UserGroupIcon"
                    remixicon="RiGroupLine"
                  />
                  {t("communityAction")}
                </Button>
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  className="w-full"
                  disabled={!bridgeAvailable || diagExporting}
                  onClick={() => void handleExportDiagnostics()}
                >
                  <IconPlaceholder
                    lucide="Download"
                    hugeicons="Download01Icon"
                    remixicon="RiDownloadLine"
                  />
                  {diagExporting ? t("diagExporting") : t("diagExportAction")}
                </Button>
              </CardFooter>
            </Card>
          </div>
        </div>
      </Tabs>

      <SupportAuthorDialog
        open={supportDialogOpen}
        onOpenChange={setSupportDialogOpen}
      />
      <CommunityDialog
        open={communityDialogOpen}
        onOpenChange={setCommunityDialogOpen}
      />
    </>
  );
}
