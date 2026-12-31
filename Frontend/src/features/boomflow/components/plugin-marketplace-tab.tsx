import { memo, startTransition, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { toast } from "sonner";

import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { ButtonGroup } from "@/components/ui/button-group";
import {
  Card,
  CardAction,
  CardContent,
  CardDescription,
  CardFooter,
  CardHeader,
  CardTitle,
} from "@/components/ui/card";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import {
  Empty,
  EmptyContent,
  EmptyDescription,
  EmptyHeader,
  EmptyMedia,
  EmptyTitle,
} from "@/components/ui/empty";
import { Field, FieldGroup, FieldLabel, FieldLegend, FieldSet } from "@/components/ui/field";
import { IconPlaceholder } from "@/components/ui/icons/icon-placeholder";
import { Input } from "@/components/ui/input";
import {
  Item,
  ItemActions,
  ItemContent,
  ItemDescription,
  ItemGroup,
  ItemTitle,
} from "@/components/ui/item";
import { ScrollArea } from "@/components/ui/scroll-area";
import { Separator } from "@/components/ui/separator";
import { Skeleton } from "@/components/ui/skeleton";
import { Spinner } from "@/components/ui/spinner";
import { Switch } from "@/components/ui/switch";
import { ToggleGroup, ToggleGroupItem } from "@/components/ui/toggle-group";
import {
  boomflowApi,
  type CatalogSourceDto,
  type LocalPluginInspectionDto,
  type MarketplaceItemDto,
  type MarketplaceListResponseDto,
  type PluginLocalizedTextDto,
  type PluginRiskLevel,
  type PluginTrustTier,
} from "@/features/boomflow/api/boomflow-api";
import type { SkillToolItem } from "@/features/boomflow/types";
import { SHADCN_CONTROL_RADIUS } from "@/features/boomflow/constants";
import {
  buildPluginToolRoutePath,
  buildToolRoutePath,
  navigateApp,
} from "@/features/boomflow/router";
import { preloadTool } from "@/features/boomflow/tools";
import { useResponsiveWide } from "@/features/boomflow/hooks/use-responsive-wide";
import { pluginToolRouteView } from "@/features/boomflow/views/route-views";
import { useInstalledPluginsStore } from "@/features/boomflow/stores/installed-plugins-store";
import { resolveError } from "@/features/boomflow/utils";
import {
  PLUGIN_ICON_TILE_CLASS,
  resolvePluginDeveloperName,
  resolvePluginVisual,
  resolvePresetSlotTarget,
  riskDotClass,
} from "@/features/boomflow/utils/plugin-visual";
import { cn } from "@/lib/utils";

type MarketplaceFilter = "all" | "asset" | "script" | "installed";

const MARKETPLACE_ICON: SkillToolItem["icon"] = {
  lucide: "Package",
  hugeicons: "PackageIcon",
  remixicon: "RiArchiveLine",
};

const OFFICIAL_PLUGIN_DEV_DOCS_URL = "https://flow.boooom.cn/docs/plugin-sdk/";
const TOOLBAR_WIDE_BREAKPOINT_PX = 660;

type MarketplaceLoadMode = "local-only" | "auto-refresh" | "force-refresh";

interface PluginMarketplaceTabProps {
  active: boolean;
  bridgeAvailable: boolean;
  searchQuery: string;
  refreshSignal: number;
  onRefreshingChange?: (refreshing: boolean) => void;
  onHoverPreview?: (
    preview: {
      title: string;
      description: string;
      icon: SkillToolItem["icon"];
    } | null
  ) => void;
}

function resolveLocalized(
  text: PluginLocalizedTextDto | string | undefined,
  lang: string,
  fallback: string
): string {
  if (!text) return fallback;
  if (typeof text === "string") return text || fallback;
  const isZh = lang.toLowerCase().startsWith("zh");
  return (isZh ? text.zh || text.en : text.en || text.zh) || fallback;
}

function errorMessage(err: unknown, fallback: string): string {
  const meta = resolveError(err, fallback);
  return meta.detail ? `${meta.message}: ${meta.detail}` : meta.message;
}

function riskVariant(risk: PluginRiskLevel): "secondary" | "outline" | "destructive" {
  if (risk === "critical_opaque" || risk === "high") return "destructive";
  if (risk === "medium") return "outline";
  return "secondary";
}

function riskLabel(
  risk: PluginRiskLevel,
  isOpaque: boolean,
  t: (key: string) => string
): string {
  if (isOpaque || risk === "critical_opaque") return t("marketplace.riskOpaque");
  if (risk === "high") return t("marketplace.riskHigh");
  if (risk === "medium") return t("marketplace.riskMedium");
  return t("marketplace.riskLow");
}

function riskTooltip(
  risk: PluginRiskLevel,
  isOpaque: boolean,
  t: (key: string) => string
): string {
  if (isOpaque || risk === "critical_opaque") return t("marketplace.riskOpaqueTip");
  if (risk === "high") return t("marketplace.riskHighTip");
  if (risk === "medium") return t("marketplace.riskMediumTip");
  return t("marketplace.riskLowTip");
}

function hostLabel(hosts: string[], t: (key: string) => string): string {
  const hasAllegro = hosts.includes("allegro");
  const hasCapture = hosts.includes("capture");
  if (hasAllegro && hasCapture) return t("marketplace.hostBoth");
  if (hasAllegro) return "Allegro";
  if (hasCapture) return "Capture";
  return hosts[0] ?? "BoomFlow";
}

function runtimeTagLabel(item: MarketplaceItemDto, t: (key: string) => string): string {
  if (item.category === "webui") return t("marketplace.categoryWebui");
  if (item.runtimes.includes("skill")) return t("marketplace.categorySkill");
  if (item.runtimes.includes("tcl")) return t("marketplace.categoryTcl");
  if (item.category === "asset") return t("marketplace.categoryAsset");
  return t("marketplace.categoryManaged");
}

function slotLabel(slot: string, t: (key: string) => string): string {
  switch (slot) {
    case "colorTheme":
      return t("marketplace.slotColorTheme");
    case "envShortcuts":
      return t("marketplace.slotEnvShortcuts");
    case "fabPreset":
      return t("marketplace.slotFabPreset");
    case "qaProfile":
      return t("marketplace.slotQaProfile");
    case "bomTemplate":
      return t("marketplace.slotBomTemplate");
    default:
      return slot;
  }
}

function statusLabel(
  status: string | null | undefined,
  t: (key: string) => string
): string {
  switch (status) {
    case "enabled":
      return t("marketplace.statusEnabled");
    case "disabled":
      return t("marketplace.statusDisabled");
    case "pending_consent":
      return t("marketplace.statusPendingConsent");
    case "suspended":
      return t("marketplace.statusSuspended");
    case "revoked":
      return t("marketplace.statusRevoked");
    default:
      return t("marketplace.statusInstalled");
  }
}

function sourceTypeLabel(sourceType: string, t: (key: string) => string): string {
  switch (sourceType) {
    case "official":
      return t("marketplace.sourceTypeOfficial");
    case "local_dir":
      return t("marketplace.sourceTypeLocalDir");
    case "custom_https":
      return t("marketplace.sourceTypeCustomHttps");
    default:
      return sourceType;
  }
}

function trustLabel(tier: PluginTrustTier, t: (key: string) => string): string {
  switch (tier) {
    case "official":
      return t("marketplace.trustOfficial");
    case "verified":
      return t("marketplace.trustVerified");
    case "community":
      return t("marketplace.trustCommunity");
    case "private":
      return t("marketplace.trustPrivate");
    default:
      return t("marketplace.trustLocal");
  }
}

function formatSize(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return "0 B";
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

let cachedMarketplaceData: MarketplaceListResponseDto | null = null;

function MarketplaceCardsSkeleton({
  count = 4,
  loadingLabel,
}: {
  count?: number;
  loadingLabel?: string;
}) {
  return (
    <div aria-busy="true" aria-label={loadingLabel || "Loading plugins"} className="space-y-2.5">
      {loadingLabel ? (
        <div className="flex items-center gap-2 px-0.5 text-xs text-muted-foreground">
          <Spinner className="size-3.5 shrink-0" />
          <span>{loadingLabel}</span>
        </div>
      ) : null}
      <div className="grid grid-cols-1 gap-2.5 md:grid-cols-2">
        {Array.from({ length: count }).map((_, idx) => (
          <Card key={idx} size="sm" className="h-full">
            <CardHeader>
              <div className="flex min-w-0 items-center gap-2.5">
                <Skeleton className={cn("size-9 shrink-0", SHADCN_CONTROL_RADIUS)} />
                <div className="min-w-0 flex-1 space-y-1.5">
                  <Skeleton className="h-3.5 w-2/3" />
                  <Skeleton className="h-2.5 w-1/2" />
                </div>
              </div>
              <CardAction>
                <Skeleton className="h-5 w-14 rounded-full" />
              </CardAction>
            </CardHeader>
            <CardContent className="flex-1 space-y-1.5">
              <Skeleton className="h-3 w-full" />
              <Skeleton className="h-3 w-4/5" />
            </CardContent>
            <CardFooter className="justify-between gap-2 border-t border-border/60">
              <Skeleton className="h-3 w-28" />
              <Skeleton className="h-6 w-14" />
            </CardFooter>
          </Card>
        ))}
      </div>
    </div>
  );
}

export const PluginMarketplaceTab = memo(function PluginMarketplaceTab({
  active,
  bridgeAvailable,
  searchQuery,
  refreshSignal,
  onRefreshingChange,
  onHoverPreview,
}: PluginMarketplaceTabProps) {
  const { t, i18n } = useTranslation(["home", "common", "constants"]);
  const tRef = useRef(t);
  useEffect(() => {
    tRef.current = t;
  }, [t]);

  const onRefreshingChangeRef = useRef(onRefreshingChange);
  useEffect(() => {
    onRefreshingChangeRef.current = onRefreshingChange;
  }, [onRefreshingChange]);

  useEffect(() => {
    return () => {
      onRefreshingChangeRef.current?.(false);
    };
  }, []);

  const isWideToolbar = useResponsiveWide(TOOLBAR_WIDE_BREAKPOINT_PX);
  const installedPlugins = useInstalledPluginsStore((s) => s.plugins);
  const refreshInstalledPlugins = useInstalledPluginsStore((s) => s.refreshPlugins);
  const [data, setData] = useState<MarketplaceListResponseDto | null>(
    () => cachedMarketplaceData
  );
  const [loading, setLoading] = useState(
    () => bridgeAvailable && cachedMarketplaceData === null
  );
  const [loadAttempted, setLoadAttempted] = useState(
    () => !bridgeAvailable || cachedMarketplaceData !== null
  );
  const [filter, setFilter] = useState<MarketplaceFilter>("all");
  const [selectedItem, setSelectedItem] = useState<MarketplaceItemDto | null>(null);
  const [busyId, setBusyId] = useState<string | null>(null);

  // Local .bfpkg import dialog state
  const [localInspectPath, setLocalInspectPath] = useState<string>("");
  const [localInspection, setLocalInspection] = useState<LocalPluginInspectionDto | null>(null);
  const [localDialogOpen, setLocalDialogOpen] = useState(false);

  // Custom sources dialog state
  const [sourcesDialogOpen, setSourcesDialogOpen] = useState(false);
  const [newSourceName, setNewSourceName] = useState("");
  const [newSourceUrl, setNewSourceUrl] = useState("");
  const [newSourceFallback, setNewSourceFallback] = useState("");
  const [sourceSubmitting, setSourceSubmitting] = useState(false);
  const [togglingSourceId, setTogglingSourceId] = useState<string | null>(null);

  const requestSeqRef = useRef(0);
  const activeRefreshCountRef = useRef(0);
  const wasActiveRef = useRef(false);
  const lastRefreshSignalRef = useRef(refreshSignal);

  const applyMarketplaceResponse = useCallback((res: MarketplaceListResponseDto) => {
    cachedMarketplaceData = res;
    startTransition(() => {
      setData(res);
      setSelectedItem((prev) =>
        prev
          ? res.items.find((i) => i.id === prev.id && i.sourceId === prev.sourceId) ?? null
          : null
      );
    });
  }, []);

  const loadList = useCallback(
    async (mode: MarketplaceLoadMode) => {
      if (!bridgeAvailable) return;
      if (mode === "auto-refresh" && activeRefreshCountRef.current > 0) {
        return;
      }

      const isRefresh = mode !== "local-only";
      const seq = ++requestSeqRef.current;
      setLoading(true);
      if (isRefresh) {
        activeRefreshCountRef.current += 1;
        onRefreshingChangeRef.current?.(true);
      }

      try {
        if (mode === "force-refresh") {
          const refreshed = await boomflowApi.pluginMarketplaceRefresh({});
          if (seq !== requestSeqRef.current) return;
          applyMarketplaceResponse(refreshed);
          return;
        }

        if (mode === "local-only") {
          const localRes = await boomflowApi.pluginMarketplaceList({});
          if (seq !== requestSeqRef.current) return;
          applyMarketplaceResponse(localRes);
          return;
        }

        // auto-refresh on entering the tab:
        // On cold start, hydrate from fast local/cached catalog first so cards appear immediately,
        // then run a full marketplace refresh in the background.
        let coldLocalRes: MarketplaceListResponseDto | null = null;
        if (cachedMarketplaceData === null) {
          coldLocalRes = await boomflowApi.pluginMarketplaceList({});
          if (seq !== requestSeqRef.current) return;
          if (coldLocalRes.items.length > 0) {
            applyMarketplaceResponse(coldLocalRes);
          }
        }

        try {
          const refreshed = await boomflowApi.pluginMarketplaceRefresh({});
          if (seq !== requestSeqRef.current) return;
          applyMarketplaceResponse(refreshed);
        } catch (refreshErr) {
          if (seq !== requestSeqRef.current) return;
          if (coldLocalRes && coldLocalRes.items.length === 0) {
            applyMarketplaceResponse(coldLocalRes);
          }
          if (cachedMarketplaceData === null || cachedMarketplaceData.items.length === 0) {
            toast.error(errorMessage(refreshErr, tRef.current("marketplace.loadFailed")));
          }
        }
      } catch (err) {
        if (seq === requestSeqRef.current) {
          toast.error(errorMessage(err, tRef.current("marketplace.loadFailed")));
        }
      } finally {
        if (isRefresh) {
          activeRefreshCountRef.current = Math.max(0, activeRefreshCountRef.current - 1);
          if (activeRefreshCountRef.current === 0) {
            onRefreshingChangeRef.current?.(false);
          }
        }
        if (seq === requestSeqRef.current) {
          setLoadAttempted(true);
          setLoading(false);
        }
      }
    },
    [applyMarketplaceResponse, bridgeAvailable]
  );

  // Paint the shell first, then automatically refresh once every time the user enters this tab.
  useEffect(() => {
    if (!active) {
      wasActiveRef.current = false;
      return;
    }
    if (!bridgeAvailable || wasActiveRef.current) {
      return;
    }
    let cancelled = false;
    const rafId = window.requestAnimationFrame(() => {
      if (cancelled) return;
      wasActiveRef.current = true;
      void loadList("auto-refresh");
    });
    return () => {
      cancelled = true;
      window.cancelAnimationFrame(rafId);
    };
  }, [active, bridgeAvailable, loadList]);

  // Manual refresh triggered from the HomeView header button.
  useEffect(() => {
    if (!bridgeAvailable) return;
    if (refreshSignal === lastRefreshSignalRef.current) return;
    lastRefreshSignalRef.current = refreshSignal;
    void loadList("force-refresh");
  }, [bridgeAvailable, loadList, refreshSignal]);

  const sources = data?.sources ?? [];
  const totalSourceCount = sources.length;
  const enabledSourceCount = useMemo(
    () => sources.filter((src) => src.enabled).length,
    [sources]
  );
  const hasDisabledSources = totalSourceCount > 0 && enabledSourceCount < totalSourceCount;
  const allSourcesDisabled = totalSourceCount > 0 && enabledSourceCount === 0;
  const sourcesButtonTitle =
    totalSourceCount > 0
      ? t("marketplace.sourcesCountTip", {
          enabled: enabledSourceCount,
          total: totalSourceCount,
        })
      : t("marketplace.sources");

  const installedPluginIds = useMemo(() => {
    const ids = new Set<string>();
    for (const p of installedPlugins) {
      ids.add(p.pluginId);
    }
    for (const item of data?.items ?? []) {
      if (item.installed) {
        ids.add(item.id);
      }
    }
    return ids;
  }, [data?.items, installedPlugins]);

  const replacedByMap = useMemo(() => {
    const map = new Map<string, MarketplaceItemDto>();
    for (const item of data?.items ?? []) {
      for (const legacyId of item.replaces ?? []) {
        if (!map.has(legacyId)) {
          map.set(legacyId, item);
        }
      }
    }
    return map;
  }, [data?.items]);

  const filteredItems = useMemo(() => {
    const items = data?.items ?? [];
    const q = searchQuery.trim().toLowerCase();
    return items.filter((item) => {
      if (filter === "installed" && !item.installed) return false;
      if (filter === "asset" && item.category !== "asset") return false;
      if (filter === "script" && item.category === "asset") return false;
      if (!q) return true;
      const zhName = typeof item.displayName === "string" ? item.displayName : item.displayName.zh ?? "";
      const enName = typeof item.displayName === "string" ? item.displayName : item.displayName.en ?? "";
      const zhDesc = typeof item.description === "string" ? item.description : item.description.zh ?? "";
      const enDesc = typeof item.description === "string" ? item.description : item.description.en ?? "";
      const slotTarget = resolvePresetSlotTarget(item.slot);
      const developerName = resolvePluginDeveloperName({
        publisher: item.publisher,
        publisherId: item.publisherId,
        repository: item.repository,
        trustTier: item.trustTier,
      });
      const hay = [
        item.id,
        item.publisher,
        developerName,
        zhName,
        enName,
        zhDesc,
        enDesc,
        item.slot ?? "",
        item.slot ? slotLabel(item.slot, t) : "",
        slotTarget ? t(slotTarget.toolTitleKey) : "",
        ...(item.replaces ?? []),
        ...item.tags,
        ...item.hosts,
      ]
        .join(" ")
        .toLowerCase();
      return hay.includes(q);
    });
  }, [data?.items, filter, searchQuery, t]);

  const handleInstallItem = useCallback(
    async (item: MarketplaceItemDto) => {
      setBusyId(item.id);
      try {
        await boomflowApi.pluginMarketplaceInstall({
          sourceId: item.sourceId,
          pluginId: item.id,
          version: item.version,
          consentConfirmed: true,
        });
        toast.success(t("marketplace.installSuccess", { id: item.id }));
        await Promise.all([loadList("local-only"), refreshInstalledPlugins()]);
      } catch (err) {
        toast.error(errorMessage(err, t("marketplace.installFailed")));
      } finally {
        setBusyId(null);
      }
    },
    [loadList, refreshInstalledPlugins, t]
  );

  const handleToggleEnabled = useCallback(
    async (item: MarketplaceItemDto, nextEnabled: boolean) => {
      setBusyId(item.id);
      try {
        if (nextEnabled) {
          await boomflowApi.pluginEnable({ pluginId: item.id, consentConfirmed: true });
          toast.success(t("marketplace.enabledToast", { id: item.id }));
        } else {
          const res = await boomflowApi.pluginDisable({ pluginId: item.id });
          if (res.needsEdaRestart) {
            toast.warning(t("marketplace.disabledRestartHint", { id: item.id }));
          } else {
            toast.success(t("marketplace.disabledToast", { id: item.id }));
          }
        }
        await Promise.all([loadList("local-only"), refreshInstalledPlugins()]);
      } catch (err) {
        toast.error(errorMessage(err, t("marketplace.actionFailed")));
      } finally {
        setBusyId(null);
      }
    },
    [loadList, refreshInstalledPlugins, t]
  );

  const handleToggleMcp = useCallback(
    async (item: MarketplaceItemDto, enabled: boolean) => {
      setBusyId(item.id);
      try {
        await boomflowApi.pluginSetMcpExposure({ pluginId: item.id, enabled });
        await loadList("local-only");
      } catch (err) {
        toast.error(errorMessage(err, t("marketplace.actionFailed")));
      } finally {
        setBusyId(null);
      }
    },
    [loadList, t]
  );

  const handleUninstallItem = useCallback(
    async (item: MarketplaceItemDto) => {
      setBusyId(item.id);
      try {
        const refs = await boomflowApi.pluginAssetsCheckUninstallRefs({ pluginId: item.id });
        if (refs.activeSlots.length > 0) {
          toast.info(
            t("marketplace.uninstallActiveRefsHint", {
              slots: refs.activeSlots.join(", "),
            })
          );
        }
        await boomflowApi.pluginUninstall({ pluginId: item.id, deleteData: false });
        toast.success(t("marketplace.uninstalledToast", { id: item.id }));
        setSelectedItem(null);
        await Promise.all([loadList("local-only"), refreshInstalledPlugins()]);
      } catch (err) {
        toast.error(errorMessage(err, t("marketplace.actionFailed")));
      } finally {
        setBusyId(null);
      }
    },
    [loadList, refreshInstalledPlugins, t]
  );

  const handlePickLocalPackage = useCallback(async () => {
    try {
      const picked = await boomflowApi.pickBfpkgFile();
      if (!picked) return;
      const inspected = await boomflowApi.pluginInspectLocalBfpkg({ path: picked });
      setLocalInspectPath(picked);
      setLocalInspection(inspected);
      setLocalDialogOpen(true);
    } catch (err) {
      toast.error(errorMessage(err, t("marketplace.inspectFailed")));
    }
  }, [t]);

  const handleMountLocalDevDir = useCallback(async () => {
    try {
      const pickedDir = await boomflowApi.pickPluginDevDir();
      if (!pickedDir) return;
      setBusyId("__local_dev__");
      const installed = await boomflowApi.pluginInstallDevDir({ path: pickedDir });
      if (installed.status === "pending_consent") {
        await boomflowApi.pluginEnable({ pluginId: installed.pluginId, consentConfirmed: true });
      }
      toast.success(t("marketplace.devMountSuccess", { id: installed.pluginId }));
      await Promise.all([loadList("local-only"), refreshInstalledPlugins()]);
    } catch (err) {
      toast.error(errorMessage(err, t("marketplace.devMountFailed")));
    } finally {
      setBusyId(null);
    }
  }, [loadList, refreshInstalledPlugins, t]);

  const handleConfirmLocalInstall = useCallback(async () => {
    if (!localInspectPath) return;
    setBusyId("__local__");
    try {
      const installed = await boomflowApi.pluginInstallLocalBfpkg({ path: localInspectPath });
      if (installed.status === "pending_consent") {
        await boomflowApi.pluginEnable({ pluginId: installed.pluginId, consentConfirmed: true });
      }
      toast.success(t("marketplace.installSuccess", { id: installed.pluginId }));
      setLocalDialogOpen(false);
      setLocalInspection(null);
      setLocalInspectPath("");
      await Promise.all([loadList("local-only"), refreshInstalledPlugins()]);
    } catch (err) {
      toast.error(errorMessage(err, t("marketplace.installFailed")));
    } finally {
      setBusyId(null);
    }
  }, [loadList, localInspectPath, refreshInstalledPlugins, t]);

  const handleAddSource = useCallback(async () => {
    const name = newSourceName.trim();
    const indexUrl = newSourceUrl.trim();
    if (!name || !indexUrl) {
      toast.warning(t("marketplace.sourceFieldsRequired"));
      return;
    }
    setSourceSubmitting(true);
    try {
      await boomflowApi.pluginMarketplaceAddSource({
        name,
        indexUrl,
        fallbackUrl: newSourceFallback.trim() || undefined,
      });
      setNewSourceName("");
      setNewSourceUrl("");
      setNewSourceFallback("");
      toast.success(t("marketplace.sourceAdded"));
      await loadList("force-refresh");
    } catch (err) {
      toast.error(errorMessage(err, t("marketplace.actionFailed")));
    } finally {
      setSourceSubmitting(false);
    }
  }, [loadList, newSourceFallback, newSourceName, newSourceUrl, t]);

  const handleToggleSource = useCallback(
    async (src: CatalogSourceDto, nextEnabled: boolean) => {
      setTogglingSourceId(src.id);
      try {
        const updated = await boomflowApi.pluginMarketplaceSetSourceEnabled({
          sourceId: src.id,
          enabled: nextEnabled,
        });
        setData((prev) => {
          if (!prev) return prev;
          const next = {
            ...prev,
            sources: prev.sources.map((item) =>
              item.id === updated.id ? updated : item
            ),
          };
          cachedMarketplaceData = next;
          return next;
        });
        toast.success(
          t(nextEnabled ? "marketplace.sourceEnabled" : "marketplace.sourceDisabled", {
            name: src.name,
          })
        );
        const isRemote = /^https?:\/\//i.test(src.indexUrl.trim());
        await loadList(nextEnabled && isRemote ? "force-refresh" : "local-only");
      } catch (err) {
        toast.error(errorMessage(err, t("marketplace.actionFailed")));
      } finally {
        setTogglingSourceId(null);
      }
    },
    [loadList, t]
  );

  const handleRemoveSource = useCallback(
    async (src: CatalogSourceDto) => {
      setSourceSubmitting(true);
      try {
        await boomflowApi.pluginMarketplaceRemoveSource({ sourceId: src.id });
        toast.success(t("marketplace.sourceRemoved"));
        await loadList("local-only");
      } catch (err) {
        toast.error(errorMessage(err, t("marketplace.actionFailed")));
      } finally {
        setSourceSubmitting(false);
      }
    },
    [loadList, t]
  );

  const handleOpenPluginDevDocs = useCallback(() => {
    if (bridgeAvailable) {
      void boomflowApi.openExternalUrl(OFFICIAL_PLUGIN_DEV_DOCS_URL).catch(() => {
        window.open(OFFICIAL_PLUGIN_DEV_DOCS_URL, "_blank", "noopener,noreferrer");
      });
    } else {
      window.open(OFFICIAL_PLUGIN_DEV_DOCS_URL, "_blank", "noopener,noreferrer");
    }
  }, [bridgeAvailable]);

  return (
    <div className="space-y-3" onMouseLeave={() => onHoverPreview?.(null)}>
      {data?.safeMode ? (
        <Alert variant="destructive">
          <IconPlaceholder
            lucide="AlertTriangle"
            hugeicons="Alert02Icon"
            remixicon="RiAlertLine"
            aria-hidden="true"
          />
          <AlertTitle>{t("marketplace.safeModeTitle")}</AlertTitle>
          <AlertDescription>{t("marketplace.safeModeDesc")}</AlertDescription>
        </Alert>
      ) : null}

      {/* Compact sm-tier single-row filter & actions toolbar */}
      <div className="flex flex-wrap items-center justify-between gap-2">
        <ToggleGroup
          type="single"
          variant="outline"
          size="sm"
          spacing={0}
          value={filter}
          onValueChange={(v) => {
            if (v === "all" || v === "asset" || v === "script" || v === "installed") {
              setFilter(v);
            }
          }}
        >
          <ToggleGroupItem value="all">{t("marketplace.filterAll")}</ToggleGroupItem>
          <ToggleGroupItem value="asset">{t("marketplace.filterAssets")}</ToggleGroupItem>
          <ToggleGroupItem value="script">{t("marketplace.filterScripts")}</ToggleGroupItem>
          <ToggleGroupItem value="installed">{t("marketplace.filterInstalled")}</ToggleGroupItem>
        </ToggleGroup>

        {isWideToolbar ? (
          <div className="flex shrink-0 items-center gap-1.5">
            <ButtonGroup>
              <Button
                type="button"
                size="sm"
                variant="outline"
                disabled={!bridgeAvailable}
                onClick={() => void handlePickLocalPackage()}
              >
                <IconPlaceholder
                  lucide="Plus"
                  hugeicons="PlusSignIcon"
                  remixicon="RiAddLine"
                  aria-hidden="true"
                />
                <span>{t("marketplace.importLocal")}</span>
              </Button>
              <DropdownMenu>
                <DropdownMenuTrigger asChild>
                  <Button
                    type="button"
                    size="icon-sm"
                    variant="outline"
                    disabled={!bridgeAvailable}
                    aria-label={t("marketplace.moreActions")}
                    title={t("marketplace.mountDevDir")}
                  >
                    <IconPlaceholder
                      lucide="ChevronDown"
                      hugeicons="ArrowDown01Icon"
                      remixicon="RiArrowDownSLine"
                      aria-hidden="true"
                    />
                  </Button>
                </DropdownMenuTrigger>
                <DropdownMenuContent align="end" className="w-56">
                  <DropdownMenuLabel>{t("marketplace.localSection")}</DropdownMenuLabel>
                  <DropdownMenuItem
                    disabled={!bridgeAvailable || busyId === "__local_dev__"}
                    onSelect={() => void handleMountLocalDevDir()}
                  >
                    <IconPlaceholder
                      lucide="FolderOpen"
                      hugeicons="FolderOpenIcon"
                      remixicon="RiFolderOpenLine"
                      aria-hidden="true"
                    />
                    <span>{t("marketplace.mountDevDir")}</span>
                  </DropdownMenuItem>
                </DropdownMenuContent>
              </DropdownMenu>
            </ButtonGroup>

            <Button
              type="button"
              size="sm"
              variant={allSourcesDisabled ? "secondary" : "outline"}
              disabled={!bridgeAvailable}
              aria-label={sourcesButtonTitle}
              title={sourcesButtonTitle}
              onClick={() => setSourcesDialogOpen(true)}
            >
              <IconPlaceholder
                lucide="Database"
                hugeicons="DatabaseIcon"
                remixicon="RiDatabase2Line"
                aria-hidden="true"
              />
              <span>{t("marketplace.sources")}</span>
              {hasDisabledSources ? (
                <span className="font-mono text-[11px] tabular-nums text-muted-foreground">
                  {enabledSourceCount}/{totalSourceCount}
                </span>
              ) : null}
            </Button>

            <Button
              type="button"
              size="sm"
              variant="outline"
              title={t("marketplace.pluginDevDocsTip")}
              onClick={handleOpenPluginDevDocs}
            >
              <IconPlaceholder
                lucide="ExternalLink"
                hugeicons="LinkSquare02Icon"
                remixicon="RiExternalLinkLine"
                aria-hidden="true"
              />
              <span>{t("marketplace.pluginDevDocs")}</span>
            </Button>
          </div>
        ) : (
          <ButtonGroup className="shrink-0">
            <Button
              type="button"
              size="icon-sm"
              variant="outline"
              disabled={!bridgeAvailable}
              aria-label={sourcesButtonTitle}
              title={sourcesButtonTitle}
              onClick={() => setSourcesDialogOpen(true)}
            >
              <IconPlaceholder
                lucide="Database"
                hugeicons="DatabaseIcon"
                remixicon="RiDatabase2Line"
                aria-hidden="true"
              />
            </Button>

            <Button
              type="button"
              size="icon-sm"
              variant="outline"
              aria-label={t("marketplace.pluginDevDocsMenu")}
              title={t("marketplace.pluginDevDocsTip")}
              onClick={handleOpenPluginDevDocs}
            >
              <IconPlaceholder
                lucide="ExternalLink"
                hugeicons="LinkSquare02Icon"
                remixicon="RiExternalLinkLine"
                aria-hidden="true"
              />
            </Button>

            <DropdownMenu>
              <DropdownMenuTrigger asChild>
                <Button
                  type="button"
                  size="icon-sm"
                  variant="outline"
                  aria-label={t("marketplace.moreActions")}
                  title={t("marketplace.moreActions")}
                >
                  <IconPlaceholder
                    lucide="MoreHorizontalIcon"
                    hugeicons="MoreHorizontalCircle01Icon"
                    remixicon="RiMoreLine"
                    aria-hidden="true"
                  />
                </Button>
              </DropdownMenuTrigger>
              <DropdownMenuContent align="end" className="w-56">
                <DropdownMenuLabel>{t("marketplace.localSection")}</DropdownMenuLabel>
                <DropdownMenuItem
                  disabled={!bridgeAvailable}
                  onSelect={() => void handlePickLocalPackage()}
                >
                  <IconPlaceholder
                    lucide="Plus"
                    hugeicons="PlusSignIcon"
                    remixicon="RiAddLine"
                    aria-hidden="true"
                  />
                  <span>{t("marketplace.importLocalMenu")}</span>
                </DropdownMenuItem>
                <DropdownMenuItem
                  disabled={!bridgeAvailable || busyId === "__local_dev__"}
                  onSelect={() => void handleMountLocalDevDir()}
                >
                  <IconPlaceholder
                    lucide="FolderOpen"
                    hugeicons="FolderOpenIcon"
                    remixicon="RiFolderOpenLine"
                    aria-hidden="true"
                  />
                  <span>{t("marketplace.mountDevDir")}</span>
                </DropdownMenuItem>
              </DropdownMenuContent>
            </DropdownMenu>
          </ButtonGroup>
        )}
      </div>

      {/* Plugin catalog list */}
      {!bridgeAvailable ? (
        <Empty>
          <EmptyHeader>
            <EmptyMedia variant="icon">
              <IconPlaceholder {...MARKETPLACE_ICON} aria-hidden="true" />
            </EmptyMedia>
            <EmptyTitle>{t("marketplace.desktopRequiredTitle")}</EmptyTitle>
            <EmptyDescription>{t("marketplace.desktopRequiredDesc")}</EmptyDescription>
          </EmptyHeader>
        </Empty>
      ) : data === null && (loading || !loadAttempted) ? (
        <MarketplaceCardsSkeleton loadingLabel={t("marketplace.loadingTitle")} />
      ) : filteredItems.length === 0 ? (
        <Empty>
          <EmptyHeader>
            <EmptyMedia variant="icon">
              <IconPlaceholder {...MARKETPLACE_ICON} aria-hidden="true" />
            </EmptyMedia>
            <EmptyTitle>
              {loading
                ? t("marketplace.loadingTitle")
                : allSourcesDisabled && filter !== "installed" && !searchQuery.trim()
                  ? t("marketplace.allSourcesDisabledTitle")
                  : t("marketplace.emptyTitle")}
            </EmptyTitle>
            <EmptyDescription>
              {allSourcesDisabled && filter !== "installed" && !searchQuery.trim()
                ? t("marketplace.allSourcesDisabledDesc")
                : t("marketplace.emptyDesc")}
            </EmptyDescription>
          </EmptyHeader>
          {allSourcesDisabled && filter !== "installed" && !searchQuery.trim() ? (
            <EmptyContent>
              <Button
                type="button"
                size="sm"
                variant="outline"
                onClick={() => setSourcesDialogOpen(true)}
              >
                <IconPlaceholder
                  lucide="Database"
                  hugeicons="DatabaseIcon"
                  remixicon="RiDatabase2Line"
                  aria-hidden="true"
                />
                <span>{t("marketplace.manageSources")}</span>
              </Button>
            </EmptyContent>
          ) : null}
        </Empty>
      ) : (
        <div className="home-marketplace-cards-enter grid grid-cols-1 gap-2.5 md:grid-cols-2">
          {filteredItems.map((item) => {
            const title = resolveLocalized(item.displayName, i18n.language, item.id);
            const desc = resolveLocalized(item.description, i18n.language, item.id);
            const itemBusy = busyId === item.id;
            const isRevoked = item.installedStatus === "revoked";
            const isEnabledInstalled =
              item.installed && item.installedStatus === "enabled" && !isRevoked;
            const isVerifiedTrust =
              item.trustTier === "official" || item.trustTier === "verified";
            const isHighRisk =
              item.isOpaque ||
              item.riskLevel === "high" ||
              item.riskLevel === "critical_opaque";
            const visual = resolvePluginVisual({
              id: item.id,
              category: item.category,
              slot: item.slot,
              tags: item.tags,
              runtimes: item.runtimes,
            });
            const hostText = hostLabel(item.hosts, t);
            const developerName = resolvePluginDeveloperName({
              publisher: item.publisher,
              publisherId: item.publisherId,
              repository: item.repository,
              trustTier: item.trustTier,
            });
            const slotTarget = resolvePresetSlotTarget(item.slot);
            const slotTargetToolName = slotTarget ? t(slotTarget.toolTitleKey) : null;
            const secondaryContext = slotTargetToolName
              ? t("marketplace.injectedIntoTool", { tool: slotTargetToolName })
              : item.slot
                ? hostText
                : runtimeTagLabel(item, t);

            return (
              <Card
                key={`${item.sourceId}:${item.id}:${item.version}`}
                size="sm"
                onMouseEnter={() =>
                  onHoverPreview?.({
                    title,
                    description: desc,
                    icon: visual.icon,
                  })
                }
                onClick={() => setSelectedItem(item)}
                className={cn(
                  "h-full cursor-pointer transition-[background-color,box-shadow] duration-150",
                  isEnabledInstalled
                    ? "ring-primary/35 hover:bg-accent/25 hover:ring-primary/55"
                    : "hover:bg-accent/25 hover:ring-foreground/20"
                )}
              >
                <CardHeader>
                  <div className="flex min-w-0 items-center gap-2.5">
                    <div
                      className={cn(
                        "flex size-9 shrink-0 items-center justify-center",
                        SHADCN_CONTROL_RADIUS,
                        PLUGIN_ICON_TILE_CLASS
                      )}
                    >
                      <IconPlaceholder
                        {...visual.icon}
                        className="size-[18px]"
                        aria-hidden="true"
                      />
                    </div>

                    <div className="min-w-0 flex-1 space-y-1">
                      <CardTitle className="flex min-w-0 items-center gap-1 text-[13px] leading-snug font-semibold tracking-tight">
                        <button
                          type="button"
                          className="min-w-0 cursor-pointer truncate text-left outline-none focus-visible:underline"
                          onClick={(e) => {
                            e.stopPropagation();
                            setSelectedItem(item);
                          }}
                        >
                          {title}
                        </button>
                        {isVerifiedTrust ? (
                          <span
                            className="inline-flex shrink-0 text-primary/80"
                            title={trustLabel(item.trustTier, t)}
                          >
                            <IconPlaceholder
                              lucide="BadgeCheck"
                              hugeicons="CheckmarkBadge02Icon"
                              remixicon="RiVerifiedBadgeLine"
                              className="size-3.5"
                              aria-hidden="true"
                            />
                          </span>
                        ) : null}
                      </CardTitle>

                      <CardDescription
                        className="flex min-w-0 items-center gap-1.5 text-[11px] leading-none"
                        title={`${t("marketplace.developerBy", { name: developerName })} · ${trustLabel(item.trustTier, t)}`}
                      >
                        <span className="truncate font-medium text-foreground/75">
                          {developerName}
                        </span>
                        <span aria-hidden="true" className="hidden opacity-45 sm:inline">
                          ·
                        </span>
                        <span className="hidden shrink-0 sm:inline">
                          {trustLabel(item.trustTier, t)}
                        </span>
                        <span aria-hidden="true" className="opacity-45">
                          ·
                        </span>
                        <span className="shrink-0 font-mono tabular-nums">
                          v{item.version}
                        </span>
                        <span aria-hidden="true" className="opacity-45">
                          ·
                        </span>
                        <span className="shrink-0 font-mono tabular-nums">
                          {formatSize(item.sizeBytes)}
                        </span>
                      </CardDescription>
                    </div>
                  </div>

                  <CardAction>
                    {isRevoked ? (
                      <Badge variant="destructive">{t("marketplace.statusRevoked")}</Badge>
                    ) : replacedByMap.has(item.id) ? (
                      <Badge variant="secondary">{t("marketplace.supersededBadge")}</Badge>
                    ) : item.updateAvailable ? (
                      <Badge variant="default">{t("marketplace.updateAvailableBadge")}</Badge>
                    ) : item.slot ? (
                      <Badge variant="outline" className="font-normal text-muted-foreground">
                        {slotLabel(item.slot, t)}
                      </Badge>
                    ) : (
                      <Badge
                        variant="outline"
                        className="font-mono font-normal text-muted-foreground"
                      >
                        {hostText}
                      </Badge>
                    )}
                  </CardAction>
                </CardHeader>

                <CardContent className="flex-1">
                  <p className="line-clamp-2 text-xs leading-relaxed text-muted-foreground">
                    {desc}
                  </p>
                </CardContent>

                <CardFooter
                  className="justify-between gap-2 border-t border-border/60"
                  onClick={(e) => e.stopPropagation()}
                >
                  <div className="flex min-w-0 items-center gap-2 text-[11px] text-muted-foreground">
                    <span
                      className="inline-flex shrink-0 items-center gap-1.5"
                      title={riskTooltip(item.riskLevel, item.isOpaque, t)}
                    >
                      <span
                        className={cn(
                          "size-1.5 shrink-0 rounded-full",
                          riskDotClass(item.riskLevel, item.isOpaque)
                        )}
                        aria-hidden="true"
                      />
                      <span className={cn(isHighRisk && "font-medium text-destructive")}>
                        {riskLabel(item.riskLevel, item.isOpaque, t)}
                      </span>
                    </span>
                    <span aria-hidden="true" className="opacity-40">
                      ·
                    </span>
                    <span
                      className={cn(
                        "truncate opacity-85",
                        slotTargetToolName ? "text-[11px]" : "font-mono text-[10.5px]"
                      )}
                      title={
                        slotTargetToolName
                          ? t("marketplace.injectedIntoToolDesc", { tool: slotTargetToolName })
                          : undefined
                      }
                    >
                      {secondaryContext}
                    </span>
                  </div>

                  <div className="flex shrink-0 items-center gap-1.5">
                    {item.installed ? (
                      <>
                        {item.updateAvailable ? (
                          <>
                            <Button
                              type="button"
                              size="icon-xs"
                              variant="ghost"
                              disabled={itemBusy}
                              aria-label={t("marketplace.manage")}
                              title={t("marketplace.manage")}
                              onClick={() => setSelectedItem(item)}
                            >
                              <IconPlaceholder
                                lucide="SettingsIcon"
                                hugeicons="SettingsIcon"
                                remixicon="RiSettingsLine"
                                aria-hidden="true"
                              />
                            </Button>
                            <Button
                              type="button"
                              size="xs"
                              disabled={itemBusy || isRevoked}
                              onClick={() => setSelectedItem(item)}
                            >
                              {t("marketplace.update")}
                            </Button>
                          </>
                        ) : isEnabledInstalled &&
                          (item.category !== "asset" || slotTarget !== null) ? (
                          <>
                            <Button
                              type="button"
                              size="icon-xs"
                              variant="ghost"
                              disabled={itemBusy}
                              aria-label={t("marketplace.manage")}
                              title={t("marketplace.manage")}
                              onClick={() => setSelectedItem(item)}
                            >
                              <IconPlaceholder
                                lucide="SettingsIcon"
                                hugeicons="SettingsIcon"
                                remixicon="RiSettingsLine"
                                aria-hidden="true"
                              />
                            </Button>
                            <Button
                              type="button"
                              size="xs"
                              variant="secondary"
                              disabled={itemBusy}
                              title={
                                slotTargetToolName
                                  ? t("marketplace.injectedIntoTool", {
                                      tool: slotTargetToolName,
                                    })
                                  : undefined
                              }
                              onMouseEnter={() => {
                                if (slotTarget) preloadTool(slotTarget.toolId);
                                else pluginToolRouteView.preload();
                              }}
                              onFocus={() => {
                                if (slotTarget) preloadTool(slotTarget.toolId);
                                else pluginToolRouteView.preload();
                              }}
                              onClick={() =>
                                navigateApp(
                                  slotTarget
                                    ? buildToolRoutePath(slotTarget.toolId)
                                    : buildPluginToolRoutePath(item.id)
                                )
                              }
                            >
                              <IconPlaceholder
                                lucide={slotTarget ? "ExternalLink" : "Play"}
                                hugeicons={slotTarget ? "LinkSquare02Icon" : "PlayIcon"}
                                remixicon={slotTarget ? "RiExternalLinkLine" : "RiPlayLine"}
                                aria-hidden="true"
                              />
                              <span>
                                {slotTarget
                                  ? t("marketplace.goToTool")
                                  : t("marketplace.openTool")}
                              </span>
                            </Button>
                          </>
                        ) : (
                          <Button
                            type="button"
                            size="xs"
                            variant="outline"
                            disabled={itemBusy}
                            onClick={() => setSelectedItem(item)}
                          >
                            <IconPlaceholder
                              lucide="SettingsIcon"
                              hugeicons="SettingsIcon"
                              remixicon="RiSettingsLine"
                              aria-hidden="true"
                            />
                            <span>{t("marketplace.manage")}</span>
                          </Button>
                        )}
                      </>
                    ) : (
                      <Button
                        type="button"
                        size="xs"
                        disabled={itemBusy || !item.compatible}
                        onClick={() => setSelectedItem(item)}
                      >
                        <IconPlaceholder
                          lucide="Download"
                          hugeicons="Download01Icon"
                          remixicon="RiDownloadLine"
                          aria-hidden="true"
                        />
                        <span>{t("marketplace.install")}</span>
                      </Button>
                    )}
                  </div>
                </CardFooter>
              </Card>
            );
          })}
        </div>
      )}

      {/* Detail / Consent / Manage Dialog */}
      <Dialog
        open={selectedItem !== null}
        onOpenChange={(open) => {
          if (!open) setSelectedItem(null);
        }}
      >
        <DialogContent className="sm:max-w-md">
          <DialogHeader className="text-left">
            <div className="flex items-center gap-3 pr-7">
              {selectedItem ? (() => {
                const detailVisual = resolvePluginVisual({
                  id: selectedItem.id,
                  category: selectedItem.category,
                  slot: selectedItem.slot,
                  tags: selectedItem.tags,
                  runtimes: selectedItem.runtimes,
                });
                return (
                  <div
                    className={cn(
                      "flex size-10 shrink-0 items-center justify-center",
                      SHADCN_CONTROL_RADIUS,
                      PLUGIN_ICON_TILE_CLASS
                    )}
                  >
                    <IconPlaceholder
                      {...detailVisual.icon}
                      className="size-5"
                      aria-hidden="true"
                    />
                  </div>
                );
              })() : null}
              <div className="min-w-0 flex-1 space-y-1">
                <DialogTitle className="truncate text-[15px] leading-snug">
                  {selectedItem
                    ? resolveLocalized(selectedItem.displayName, i18n.language, selectedItem.id)
                    : ""}
                </DialogTitle>
                <DialogDescription className="truncate font-mono text-[11px]">
                  {selectedItem
                    ? `${selectedItem.id} · v${selectedItem.version}`
                    : ""}
                </DialogDescription>
              </div>
            </div>
          </DialogHeader>

          {selectedItem ? (
            <ScrollArea viewportClassName="max-h-[min(66vh,540px)] [&>div]:!block">
              <div className="space-y-3 p-1 pr-2.5">
                {selectedItem.isOpaque || selectedItem.riskLevel === "high" || selectedItem.riskLevel === "critical_opaque" ? (
                  <Alert variant="destructive">
                    <IconPlaceholder
                      lucide="AlertTriangle"
                      hugeicons="Alert02Icon"
                      remixicon="RiAlertLine"
                      aria-hidden="true"
                    />
                    <AlertTitle>{t("marketplace.highRiskTitle")}</AlertTitle>
                    <AlertDescription>{t("marketplace.highRiskDesc")}</AlertDescription>
                  </Alert>
                ) : null}

                {!selectedItem.compatible && selectedItem.missingCapabilities.length > 0 ? (
                  <Alert>
                    <AlertTitle>{t("marketplace.missingCapTitle")}</AlertTitle>
                    <AlertDescription>
                      {selectedItem.missingCapabilities.join(", ")}
                    </AlertDescription>
                  </Alert>
                ) : null}

                {(() => {
                  const replacement = replacedByMap.get(selectedItem.id);
                  if (replacement) {
                    const replacementName = resolveLocalized(
                      replacement.displayName,
                      i18n.language,
                      replacement.id
                    );
                    return (
                      <Alert>
                        <IconPlaceholder
                          lucide="Info"
                          hugeicons="InformationCircleIcon"
                          remixicon="RiInformationLine"
                          aria-hidden="true"
                        />
                        <AlertTitle>{t("marketplace.supersededTitle")}</AlertTitle>
                        <AlertDescription>
                          {t("marketplace.supersededDesc", {
                            name: replacementName,
                            id: replacement.id,
                            version: replacement.version,
                          })}
                        </AlertDescription>
                      </Alert>
                    );
                  }
                  const replacedIds = selectedItem.replaces ?? [];
                  if (replacedIds.length === 0) return null;
                  const installedLegacyIds = replacedIds.filter((id) =>
                    installedPluginIds.has(id)
                  );
                  return (
                    <Alert>
                      <IconPlaceholder
                        lucide="Info"
                        hugeicons="InformationCircleIcon"
                        remixicon="RiInformationLine"
                        aria-hidden="true"
                      />
                      <AlertTitle>{t("marketplace.replacesTitle")}</AlertTitle>
                      <AlertDescription>
                        {installedLegacyIds.length > 0
                          ? t("marketplace.replacesInstalledDesc", {
                              ids: installedLegacyIds.join(", "),
                            })
                          : t("marketplace.replacesDesc", {
                              ids: replacedIds.join(", "),
                            })}
                      </AlertDescription>
                    </Alert>
                  );
                })()}

                <p className="text-xs leading-relaxed text-muted-foreground">
                  {resolveLocalized(selectedItem.description, i18n.language, "")}
                </p>

                <div className="flex flex-wrap items-center gap-1.5">
                  <Badge variant="secondary">{trustLabel(selectedItem.trustTier, t)}</Badge>
                  <Badge variant={riskVariant(selectedItem.riskLevel)}>
                    {riskLabel(selectedItem.riskLevel, selectedItem.isOpaque, t)}
                  </Badge>
                  {selectedItem.slot ? (
                    <Badge variant="outline">{slotLabel(selectedItem.slot, t)}</Badge>
                  ) : null}
                  <Badge variant="outline">{selectedItem.license}</Badge>
                  <Badge variant="outline" className="font-mono tabular-nums">
                    {formatSize(selectedItem.sizeBytes)}
                  </Badge>
                </div>

                {(() => {
                  const developerName = resolvePluginDeveloperName({
                    publisher: selectedItem.publisher,
                    publisherId: selectedItem.publisherId,
                    repository: selectedItem.repository,
                    trustTier: selectedItem.trustTier,
                  });
                  const repoUrl = (selectedItem.repository ?? "").trim();
                  const hasHttpRepo = /^https?:\/\//i.test(repoUrl);
                  const displayRepo = hasHttpRepo
                    ? repoUrl.replace(/^https?:\/\//i, "").replace(/\/+$/, "")
                    : selectedItem.publisherId || selectedItem.publisher;
                  return (
                    <ItemGroup>
                      <Item variant="muted" size="sm">
                        <ItemContent className="min-w-0">
                          <ItemTitle className="flex min-w-0 items-center gap-1.5">
                            <span className="shrink-0 text-xs font-normal text-muted-foreground">
                              {t("marketplace.developerLabel")}
                            </span>
                            <span className="truncate">{developerName}</span>
                          </ItemTitle>
                          <ItemDescription
                            className="truncate font-mono text-[11px]"
                            title={hasHttpRepo ? repoUrl : displayRepo}
                          >
                            {displayRepo}
                          </ItemDescription>
                        </ItemContent>
                        {hasHttpRepo ? (
                          <ItemActions>
                            <Button
                              type="button"
                              size="xs"
                              variant="outline"
                              onClick={() => {
                                void boomflowApi.openExternalUrl(repoUrl).catch(() => {});
                              }}
                            >
                              <IconPlaceholder
                                lucide="ExternalLink"
                                hugeicons="LinkSquare02Icon"
                                remixicon="RiExternalLinkLine"
                                aria-hidden="true"
                              />
                              <span>{t("marketplace.openRepository")}</span>
                            </Button>
                          </ItemActions>
                        ) : null}
                      </Item>
                    </ItemGroup>
                  );
                })()}

                {(() => {
                  const target = resolvePresetSlotTarget(selectedItem.slot);
                  if (!target) return null;
                  const targetName = t(target.toolTitleKey);
                  return (
                    <ItemGroup>
                      <Item variant="muted" size="sm">
                        <ItemContent className="min-w-0">
                          <ItemTitle>{t("marketplace.injectedIntoToolTitle")}</ItemTitle>
                          <ItemDescription className="text-xs">
                            {t("marketplace.injectedIntoToolDesc", { tool: targetName })}
                          </ItemDescription>
                        </ItemContent>
                        {selectedItem.installed &&
                        selectedItem.installedStatus === "enabled" ? (
                          <ItemActions>
                            <Button
                              type="button"
                              size="xs"
                              variant="outline"
                              onMouseEnter={() => preloadTool(target.toolId)}
                              onFocus={() => preloadTool(target.toolId)}
                              onClick={() => {
                                setSelectedItem(null);
                                navigateApp(buildToolRoutePath(target.toolId));
                              }}
                            >
                              <IconPlaceholder
                                lucide="ExternalLink"
                                hugeicons="LinkSquare02Icon"
                                remixicon="RiExternalLinkLine"
                                aria-hidden="true"
                              />
                              <span>{t("marketplace.openTargetTool")}</span>
                            </Button>
                          </ItemActions>
                        ) : null}
                      </Item>
                    </ItemGroup>
                  );
                })()}

                {selectedItem.permissions.length > 0 ? (
                  <ItemGroup>
                    <Item variant="muted" size="sm">
                      <ItemContent className="min-w-0">
                        <ItemTitle>{t("marketplace.permissionsTitle")}</ItemTitle>
                        <div className="flex flex-wrap items-center gap-1.5 pt-1">
                          {selectedItem.permissions.map((perm) => (
                            <Badge key={perm} variant="outline">
                              {perm}
                            </Badge>
                          ))}
                        </div>
                      </ItemContent>
                    </Item>
                  </ItemGroup>
                ) : null}

                {selectedItem.installed ? (
                  <>
                    <Separator />
                    <ItemGroup className="gap-2">
                      <Item variant="outline" size="sm">
                        <ItemContent className="min-w-0">
                          <ItemTitle>{t("marketplace.enablePlugin")}</ItemTitle>
                          <ItemDescription className="text-xs">
                            {statusLabel(selectedItem.installedStatus, t)}
                          </ItemDescription>
                        </ItemContent>
                        <ItemActions>
                          <Switch
                            checked={selectedItem.installedStatus === "enabled"}
                            disabled={
                              busyId === selectedItem.id ||
                              selectedItem.installedStatus === "revoked"
                            }
                            onCheckedChange={(checked) =>
                              void handleToggleEnabled(selectedItem, checked)
                            }
                          />
                        </ItemActions>
                      </Item>

                      <Item variant="outline" size="sm">
                        <ItemContent className="min-w-0">
                          <ItemTitle>{t("marketplace.mcpToggle")}</ItemTitle>
                          <ItemDescription className="text-xs">
                            {t("marketplace.mcpToggleDesc")}
                          </ItemDescription>
                        </ItemContent>
                        <ItemActions>
                          <Switch
                            checked={selectedItem.mcpEnabled}
                            disabled={
                              busyId === selectedItem.id ||
                              selectedItem.installedStatus === "revoked"
                            }
                            onCheckedChange={(checked) =>
                              void handleToggleMcp(selectedItem, checked)
                            }
                          />
                        </ItemActions>
                      </Item>
                    </ItemGroup>
                  </>
                ) : null}

                <div className="flex flex-wrap items-center justify-between gap-x-3 gap-y-1 px-0.5 pt-0.5 text-[11px] text-muted-foreground">
                  <span className="truncate">{selectedItem.sourceName}</span>
                  <span className="shrink-0 font-mono tabular-nums">
                    SHA-256: {selectedItem.downloadSha256.slice(0, 12)}
                  </span>
                </div>
              </div>
            </ScrollArea>
          ) : null}

          <DialogFooter className="flex-row items-center justify-between gap-2 sm:justify-between">
            <div>
              {selectedItem?.installed ? (
                <Button
                  type="button"
                  size="sm"
                  variant="destructive"
                  disabled={busyId === selectedItem.id}
                  onClick={() => void handleUninstallItem(selectedItem)}
                >
                  {t("marketplace.uninstall")}
                </Button>
              ) : null}
            </div>
            <div className="flex items-center gap-2">
              <Button
                type="button"
                size="sm"
                variant="outline"
                onClick={() => setSelectedItem(null)}
              >
                {t("common:close")}
              </Button>
              {selectedItem && (!selectedItem.installed || selectedItem.updateAvailable) ? (
                <Button
                  type="button"
                  size="sm"
                  disabled={busyId === selectedItem.id || !selectedItem.compatible}
                  onClick={() => void handleInstallItem(selectedItem)}
                >
                  {selectedItem.updateAvailable
                    ? t("marketplace.confirmUpdate")
                    : t("marketplace.confirmInstall")}
                </Button>
              ) : selectedItem &&
                selectedItem.installed &&
                selectedItem.installedStatus === "enabled" &&
                selectedItem.category !== "asset" ? (
                <Button
                  type="button"
                  size="sm"
                  onMouseEnter={() => pluginToolRouteView.preload()}
                  onFocus={() => pluginToolRouteView.preload()}
                  onClick={() => {
                    const targetId = selectedItem.id;
                    setSelectedItem(null);
                    navigateApp(buildPluginToolRoutePath(targetId));
                  }}
                >
                  <IconPlaceholder
                    lucide="Play"
                    hugeicons="PlayIcon"
                    remixicon="RiPlayLine"
                    aria-hidden="true"
                  />
                  <span>{t("marketplace.openTool")}</span>
                </Button>
              ) : null}
            </div>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      {/* Local .bfpkg Pre-Install Consent Dialog */}
      <Dialog open={localDialogOpen} onOpenChange={setLocalDialogOpen}>
        <DialogContent className="sm:max-w-md">
          <DialogHeader className="pr-7 text-left">
            <DialogTitle>{t("marketplace.localInspectTitle")}</DialogTitle>
            <DialogDescription className="truncate font-mono text-xs">
              {localInspection
                ? `${localInspection.manifest.id} · v${localInspection.manifest.version}`
                : ""}
            </DialogDescription>
          </DialogHeader>

          {localInspection ? (
            <ScrollArea viewportClassName="max-h-[min(60vh,460px)] [&>div]:!block">
              <div className="space-y-2.5 p-1 pr-2.5">
                {localInspection.scan.isOpaque ? (
                  <Alert variant="destructive">
                    <AlertTitle>{t("marketplace.highRiskTitle")}</AlertTitle>
                    <AlertDescription>{t("marketplace.highRiskDesc")}</AlertDescription>
                  </Alert>
                ) : null}
                <div className="flex flex-wrap items-center gap-1.5">
                  <Badge variant={riskVariant(localInspection.scan.riskLevel)}>
                    {riskLabel(localInspection.scan.riskLevel, localInspection.scan.isOpaque, t)}
                  </Badge>
                  <Badge variant="outline">
                    SHA-256: {localInspection.packageSha256.slice(0, 12)}
                  </Badge>
                  <Badge variant="outline">
                    {formatSize(localInspection.totalBytes)}
                  </Badge>
                </div>
                {localInspection.scan.inferredPermissions.length > 0 ? (
                  <div className="flex flex-wrap items-center gap-1.5">
                    {localInspection.scan.inferredPermissions.map((perm) => (
                      <Badge key={perm} variant="secondary">
                        {perm}
                      </Badge>
                    ))}
                  </div>
                ) : null}
              </div>
            </ScrollArea>
          ) : null}

          <DialogFooter className="flex-row items-center justify-end gap-2">
            <Button
              type="button"
              size="sm"
              variant="outline"
              disabled={busyId === "__local__"}
              onClick={() => setLocalDialogOpen(false)}
            >
              {t("common:cancel")}
            </Button>
            <Button
              type="button"
              size="sm"
              disabled={
                busyId === "__local__" || !localInspection || !localInspection.scan.ok
              }
              onClick={() => void handleConfirmLocalInstall()}
            >
              {t("marketplace.confirmInstall")}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      {/* Catalog Sources Manager Dialog */}
      <Dialog open={sourcesDialogOpen} onOpenChange={setSourcesDialogOpen}>
        <DialogContent className="sm:max-w-md">
          <DialogHeader className="pr-7 text-left">
            <DialogTitle>{t("marketplace.sourcesDialogTitle")}</DialogTitle>
            <DialogDescription>{t("marketplace.sourcesDialogDesc")}</DialogDescription>
          </DialogHeader>

          <ScrollArea viewportClassName="max-h-[min(64vh,500px)] [&>div]:!block">
            <div className="space-y-3 p-1 pr-2.5">
              {totalSourceCount > 0 ? (
                <div className="flex items-center justify-between px-0.5 text-xs text-muted-foreground">
                  <span>
                    {t("marketplace.sourcesSummary", {
                      enabled: enabledSourceCount,
                      total: totalSourceCount,
                    })}
                  </span>
                </div>
              ) : null}

              {allSourcesDisabled ? (
                <Alert>
                  <IconPlaceholder
                    lucide="Info"
                    hugeicons="InformationCircleIcon"
                    remixicon="RiInformationLine"
                    aria-hidden="true"
                  />
                  <AlertTitle>{t("marketplace.allSourcesDisabledTitle")}</AlertTitle>
                  <AlertDescription>{t("marketplace.allSourcesDisabledDesc")}</AlertDescription>
                </Alert>
              ) : null}

              <ItemGroup className="gap-1.5">
                {sources.map((src) => {
                  const sourceBusy = sourceSubmitting || togglingSourceId === src.id;
                  return (
                    <Item key={src.id} variant="outline" size="sm">
                      <ItemContent
                        className={cn(
                          "min-w-0 transition-opacity",
                          !src.enabled && "opacity-60"
                        )}
                      >
                        <ItemTitle className="flex flex-wrap items-center gap-1.5">
                          <span className="truncate">{src.name}</span>
                          <Badge variant="secondary">
                            {sourceTypeLabel(src.sourceType, t)}
                          </Badge>
                        </ItemTitle>
                        <ItemDescription
                          className="truncate font-mono text-xs"
                          title={src.indexUrl}
                        >
                          {src.indexUrl}
                        </ItemDescription>
                      </ItemContent>
                      <ItemActions className="shrink-0 items-center gap-2">
                        <Switch
                          checked={src.enabled}
                          disabled={sourceBusy}
                          aria-label={t("marketplace.toggleSource", { name: src.name })}
                          onCheckedChange={(checked) => void handleToggleSource(src, checked)}
                        />
                        {!src.isBuiltin ? (
                          <Button
                            type="button"
                            size="icon-sm"
                            variant="ghost"
                            disabled={sourceBusy}
                            aria-label={t("marketplace.removeSource")}
                            title={t("marketplace.removeSource")}
                            onClick={() => void handleRemoveSource(src)}
                          >
                            <IconPlaceholder
                              lucide="Trash2"
                              hugeicons="Delete02Icon"
                              remixicon="RiDeleteBinLine"
                              aria-hidden="true"
                            />
                          </Button>
                        ) : null}
                      </ItemActions>
                    </Item>
                  );
                })}
              </ItemGroup>

              <Separator />

              <FieldGroup>
                <FieldSet>
                  <FieldLegend variant="label">
                    {t("marketplace.addCustomSourceLegend")}
                  </FieldLegend>
                  <Field>
                    <FieldLabel>{t("marketplace.sourceNameLabel")}</FieldLabel>
                    <Input
                      value={newSourceName}
                      onChange={(e) => setNewSourceName(e.target.value)}
                      placeholder={t("marketplace.sourceNamePlaceholder")}
                    />
                  </Field>
                  <Field>
                    <FieldLabel>{t("marketplace.sourceUrlLabel")}</FieldLabel>
                    <Input
                      value={newSourceUrl}
                      onChange={(e) => setNewSourceUrl(e.target.value)}
                      placeholder={t("marketplace.sourceUrlPlaceholder")}
                    />
                  </Field>
                  <Field>
                    <FieldLabel>{t("marketplace.sourceFallbackLabel")}</FieldLabel>
                    <Input
                      value={newSourceFallback}
                      onChange={(e) => setNewSourceFallback(e.target.value)}
                      placeholder={t("marketplace.sourceFallbackPlaceholder")}
                    />
                  </Field>
                </FieldSet>
              </FieldGroup>
            </div>
          </ScrollArea>

          <DialogFooter className="flex-row items-center justify-end gap-2">
            <Button
              type="button"
              size="sm"
              variant="outline"
              onClick={() => setSourcesDialogOpen(false)}
            >
              {t("common:close")}
            </Button>
            <Button
              type="button"
              size="sm"
              disabled={sourceSubmitting || !newSourceName.trim() || !newSourceUrl.trim()}
              onClick={() => void handleAddSource()}
            >
              {t("marketplace.addSource")}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
  );
});

PluginMarketplaceTab.displayName = "PluginMarketplaceTab";
