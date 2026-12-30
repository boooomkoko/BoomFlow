import { startTransition, useCallback, useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { toast } from "sonner";

import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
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
import { FieldGroup, FieldSet } from "@/components/ui/field";
import { IconPlaceholder } from "@/components/ui/icons/icon-placeholder";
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
import { Switch } from "@/components/ui/switch";
import {
  boomflowApi,
  type InstalledPluginRecordDto,
  type LocalPluginInspectionDto,
  type McpGatewayStatusDto,
  type McpToolInfoDto,
  type PluginLocalizedTextDto,
  type PluginRiskLevel,
  type PluginRuntimeOverviewDto,
  type RegisteredHookDto,
} from "@/features/boomflow/api/boomflow-api";
import { useInstalledPluginsStore } from "@/features/boomflow/stores/installed-plugins-store";
import { resolveError } from "@/features/boomflow/utils";
import {
  PLUGIN_ICON_TILE_CLASS,
  resolvePluginDeveloperName,
  resolvePluginVisual,
} from "@/features/boomflow/utils/plugin-visual";
import { SHADCN_CONTROL_RADIUS } from "@/features/boomflow/constants";
import { cn } from "@/lib/utils";

interface PluginRuntimePanelProps {
  bridgeAvailable: boolean;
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

function riskBadgeVariant(risk: PluginRiskLevel): "secondary" | "outline" | "destructive" {
  if (risk === "critical_opaque" || risk === "high") return "destructive";
  if (risk === "medium") return "outline";
  return "secondary";
}

function riskLabel(
  risk: PluginRiskLevel,
  isOpaque: boolean,
  t: (key: string) => string
): string {
  if (isOpaque || risk === "critical_opaque") return t("pluginRiskOpaque");
  if (risk === "high") return t("pluginRiskHigh");
  if (risk === "medium") return t("pluginRiskMedium");
  return t("pluginRiskLow");
}

function errorMessage(err: unknown, fallback: string): string {
  const meta = resolveError(err, fallback);
  return meta.detail ? `${meta.message}: ${meta.detail}` : meta.message;
}

interface RuntimePanelCache {
  overview: PluginRuntimeOverviewDto;
  mcpStatus: McpGatewayStatusDto | null;
  mcpTools: McpToolInfoDto[];
  hooks: RegisteredHookDto[];
}

let cachedRuntimeSnapshot: RuntimePanelCache | null = null;

export function PluginRuntimePanel({ bridgeAvailable }: PluginRuntimePanelProps) {
  const { t, i18n } = useTranslation(["settings", "common"]);
  const tRef = useRef(t);
  useEffect(() => {
    tRef.current = t;
  }, [t]);
  const refreshInstalledStore = useInstalledPluginsStore((s) => s.refreshPlugins);
  const [overview, setOverview] = useState<PluginRuntimeOverviewDto | null>(
    () => cachedRuntimeSnapshot?.overview ?? null
  );
  const [mcpStatus, setMcpStatus] = useState<McpGatewayStatusDto | null>(
    () => cachedRuntimeSnapshot?.mcpStatus ?? null
  );
  const [mcpTools, setMcpTools] = useState<McpToolInfoDto[]>(
    () => cachedRuntimeSnapshot?.mcpTools ?? []
  );
  const [hooks, setHooks] = useState<RegisteredHookDto[]>(
    () => cachedRuntimeSnapshot?.hooks ?? []
  );
  const [mcpBusy, setMcpBusy] = useState(false);
  const [loading, setLoading] = useState(
    () => bridgeAvailable && cachedRuntimeSnapshot === null
  );
  const [busyPluginId, setBusyPluginId] = useState<string | null>(null);
  const [inspectDialogOpen, setInspectDialogOpen] = useState(false);
  const [inspectPath, setInspectPath] = useState<string>("");
  const [inspection, setInspection] = useState<LocalPluginInspectionDto | null>(null);
  const [installing, setInstalling] = useState(false);

  const loadOverview = useCallback(async () => {
    if (!bridgeAvailable) return;
    setLoading(true);
    try {
      const [next, mcp, tools, activeHooks] = await Promise.all([
        boomflowApi.pluginGetRuntimeOverview(),
        boomflowApi.pluginMcpStatus().catch(() => null),
        boomflowApi.pluginMcpListTools().catch(() => []),
        boomflowApi.pluginListHooks({}).catch(() => []),
      ]);
      cachedRuntimeSnapshot = {
        overview: next,
        mcpStatus: mcp,
        mcpTools: tools,
        hooks: activeHooks,
      };
      startTransition(() => {
        setOverview(next);
        setMcpStatus(mcp);
        setMcpTools(tools);
        setHooks(activeHooks);
      });
      void refreshInstalledStore();
    } catch (err) {
      toast.error(errorMessage(err, tRef.current("pluginLoadFailed")));
    } finally {
      setLoading(false);
    }
  }, [bridgeAvailable, refreshInstalledStore]);

  useEffect(() => {
    if (!bridgeAvailable) return;
    let cancelled = false;
    const rafId = window.requestAnimationFrame(() => {
      if (!cancelled) {
        void loadOverview();
      }
    });
    return () => {
      cancelled = true;
      window.cancelAnimationFrame(rafId);
    };
  }, [bridgeAvailable, loadOverview]);

  const handleToggleSafeMode = useCallback(
    async (checked: boolean) => {
      try {
        const next = await boomflowApi.pluginSetSafeMode({ enabled: checked });
        setOverview(next);
        toast.success(checked ? t("pluginSafeModeEnabled") : t("pluginSafeModeDisabled"));
      } catch (err) {
        toast.error(errorMessage(err, t("pluginActionFailed")));
      }
    },
    [t]
  );

  const handlePickAndInspect = useCallback(async () => {
    try {
      const filePath = await boomflowApi.pickBfpkgFile();
      if (!filePath) return;
      const result = await boomflowApi.pluginInspectLocalBfpkg({ path: filePath });
      setInspectPath(filePath);
      setInspection(result);
      setInspectDialogOpen(true);
    } catch (err) {
      toast.error(errorMessage(err, t("pluginInspectFailed")));
    }
  }, [t]);

  const handleConfirmInstall = useCallback(
    async (enableImmediately: boolean) => {
      if (!inspectPath) return;
      setInstalling(true);
      try {
        const installed = await boomflowApi.pluginInstallLocalBfpkg({ path: inspectPath });
        if (enableImmediately && installed.status === "pending_consent") {
          await boomflowApi.pluginEnable({
            pluginId: installed.pluginId,
            consentConfirmed: true,
          });
        }
        toast.success(t("pluginInstallSuccess", { id: installed.pluginId }));
        setInspectDialogOpen(false);
        setInspection(null);
        setInspectPath("");
        await loadOverview();
      } catch (err) {
        toast.error(errorMessage(err, t("pluginInstallFailed")));
      } finally {
        setInstalling(false);
      }
    },
    [inspectPath, loadOverview, t]
  );

  const handleTogglePlugin = useCallback(
    async (rec: InstalledPluginRecordDto, nextEnabled: boolean) => {
      setBusyPluginId(rec.pluginId);
      try {
        if (nextEnabled) {
          await boomflowApi.pluginEnable({
            pluginId: rec.pluginId,
            consentConfirmed: true,
          });
          toast.success(t("pluginEnabledToast", { id: rec.pluginId }));
        } else {
          const res = await boomflowApi.pluginDisable({ pluginId: rec.pluginId });
          if (res.needsEdaRestart) {
            toast.warning(t("pluginDisabledRestartHint", { id: rec.pluginId }));
          } else {
            toast.success(t("pluginDisabledToast", { id: rec.pluginId }));
          }
        }
        await loadOverview();
      } catch (err) {
        toast.error(errorMessage(err, t("pluginActionFailed")));
      } finally {
        setBusyPluginId(null);
      }
    },
    [loadOverview, t]
  );

  const handleToggleMcp = useCallback(
    async (rec: InstalledPluginRecordDto, nextEnabled: boolean) => {
      setBusyPluginId(rec.pluginId);
      try {
        await boomflowApi.pluginSetMcpExposure({
          pluginId: rec.pluginId,
          enabled: nextEnabled,
        });
        await loadOverview();
      } catch (err) {
        toast.error(errorMessage(err, t("pluginActionFailed")));
      } finally {
        setBusyPluginId(null);
      }
    },
    [loadOverview, t]
  );

  const handleUninstall = useCallback(
    async (rec: InstalledPluginRecordDto) => {
      setBusyPluginId(rec.pluginId);
      try {
        await boomflowApi.pluginUninstall({
          pluginId: rec.pluginId,
          deleteData: false,
        });
        toast.success(t("pluginUninstalledToast", { id: rec.pluginId }));
        await loadOverview();
      } catch (err) {
        toast.error(errorMessage(err, t("pluginActionFailed")));
      } finally {
        setBusyPluginId(null);
      }
    },
    [loadOverview, t]
  );

  const handleToggleMcpHttp = useCallback(
    async (enabled: boolean) => {
      setMcpBusy(true);
      try {
        const next = await boomflowApi.pluginMcpConfigure({ httpEnabled: enabled });
        setMcpStatus(next);
        toast.success(enabled ? t("pluginMcpHttpEnabled") : t("pluginMcpHttpDisabled"));
      } catch (err) {
        toast.error(errorMessage(err, t("pluginActionFailed")));
      } finally {
        setMcpBusy(false);
      }
    },
    [t]
  );

  const handleRotateMcpToken = useCallback(async () => {
    setMcpBusy(true);
    try {
      const res = await boomflowApi.pluginMcpRotateToken();
      setMcpStatus(res.status);
      await navigator.clipboard.writeText(res.token);
      toast.success(t("pluginMcpTokenCopied"));
    } catch (err) {
      toast.error(errorMessage(err, t("pluginActionFailed")));
    } finally {
      setMcpBusy(false);
    }
  }, [t]);

  const handleCopyMcpConfig = useCallback(async () => {
    const proxyPath = mcpStatus?.proxyExecutableHint || "boomflow-mcp-proxy.exe";
    const snippet = JSON.stringify(
      {
        mcpServers: {
          "boomflow-plugins": {
            command: proxyPath,
            args: ["--client", "claude-code"],
          },
        },
      },
      null,
      2
    );
    try {
      await navigator.clipboard.writeText(snippet);
      toast.success(t("pluginMcpConfigCopied"));
    } catch {
      toast.error(t("pluginActionFailed"));
    }
  }, [mcpStatus?.proxyExecutableHint, t]);

  const plugins = overview?.plugins ?? [];
  const unresolvedCount = overview?.unresolvedOperations.length ?? 0;

  return (
    <FieldGroup>
      <FieldSet>
        {overview?.safeMode ? (
          <Alert variant="destructive">
            <IconPlaceholder
              lucide="AlertTriangle"
              hugeicons="Alert02Icon"
              remixicon="RiAlertLine"
              aria-hidden="true"
            />
            <AlertTitle>{t("pluginSafeModeBannerTitle")}</AlertTitle>
            <AlertDescription>
              {overview.safeModeReason || t("pluginSafeModeBannerDesc")}
            </AlertDescription>
          </Alert>
        ) : null}

        {overview?.storageError ? (
          <Alert variant="destructive">
            <IconPlaceholder
              lucide="AlertTriangle"
              hugeicons="Alert02Icon"
              remixicon="RiAlertLine"
              aria-hidden="true"
            />
            <AlertTitle>{t("pluginStorageErrorTitle")}</AlertTitle>
            <AlertDescription>{overview.storageError}</AlertDescription>
          </Alert>
        ) : null}

        {unresolvedCount > 0 ? (
          <Alert>
            <IconPlaceholder
              lucide="AlertTriangle"
              hugeicons="Alert02Icon"
              remixicon="RiAlertLine"
              aria-hidden="true"
            />
            <AlertTitle>{t("pluginUnresolvedOpsTitle", { count: unresolvedCount })}</AlertTitle>
            <AlertDescription>{t("pluginUnresolvedOpsDesc")}</AlertDescription>
          </Alert>
        ) : null}

        <ItemGroup className="gap-2">
          <Item variant="outline" size="sm">
            <ItemContent className="min-w-0">
              <ItemTitle>{t("pluginSafeModeTitle")}</ItemTitle>
              <ItemDescription className="text-xs">
                {t("pluginSafeModeDesc")}
              </ItemDescription>
            </ItemContent>
            <ItemActions>
              <Switch
                checked={Boolean(overview?.safeMode)}
                disabled={!bridgeAvailable || loading}
                onCheckedChange={(checked) => void handleToggleSafeMode(checked)}
              />
            </ItemActions>
          </Item>

          <Item variant="muted" size="sm">
            <ItemContent className="min-w-0">
              <ItemTitle>{t("pluginRuntimeHealthTitle")}</ItemTitle>
              <ItemDescription className="text-xs">
                {overview?.storage
                  ? `${overview.storage.storageMode} · ${overview.storage.rootDir}`
                  : t("pluginStoragePending")}
              </ItemDescription>
              <div className="flex flex-wrap items-center gap-1.5 pt-1">
                <Badge variant={overview?.storage?.isAsciiSafe ? "secondary" : "destructive"}>
                  {overview?.storage?.isAsciiSafe ? "ASCII OK" : "Non-ASCII"}
                </Badge>
                <Badge variant="outline">
                  {t("pluginPipeV2Sessions", {
                    count: overview?.v2BridgeSessions.length ?? 0,
                  })}
                </Badge>
                {overview?.sandboxEngines.map((eng) => (
                  <Badge key={eng.runtime} variant={eng.priority === "primary" ? "secondary" : "outline"}>
                    {eng.engineName} ({eng.priority === "primary" ? t("pluginPrimary") : t("pluginReserved")})
                  </Badge>
                ))}
              </div>
            </ItemContent>
          </Item>

          {mcpStatus ? (
            <Item variant="outline" size="sm">
              <ItemContent className="min-w-0">
                <ItemTitle className="flex flex-wrap items-center gap-1.5">
                  <span>{t("pluginMcpGatewayTitle")}</span>
                  <Badge variant={mcpStatus.pipeListening ? "secondary" : "outline"}>
                    {mcpStatus.pipeListening
                      ? t("pluginMcpPipeActive")
                      : t("pluginMcpPipeStandby")}
                  </Badge>
                  <Badge variant="outline">
                    {t("pluginMcpToolsCount", { count: mcpTools.length })}
                  </Badge>
                </ItemTitle>
                <ItemDescription className="truncate font-mono text-xs">
                  {mcpStatus.pipeName}
                </ItemDescription>
                <div className="flex flex-wrap items-center gap-2 pt-1.5">
                  <Button
                    type="button"
                    size="xs"
                    variant="outline"
                    disabled={mcpBusy}
                    onClick={() => void handleCopyMcpConfig()}
                  >
                    {t("pluginMcpCopyConfig")}
                  </Button>
                  <Button
                    type="button"
                    size="xs"
                    variant="outline"
                    disabled={mcpBusy}
                    onClick={() => void handleRotateMcpToken()}
                  >
                    {t("pluginMcpRotateToken")}
                  </Button>
                  <label className="flex items-center gap-1.5 text-xs text-muted-foreground">
                    <Switch
                      checked={mcpStatus.httpEnabled}
                      disabled={mcpBusy}
                      onCheckedChange={(checked) => void handleToggleMcpHttp(checked)}
                    />
                    <span>
                      {mcpStatus.httpEnabled && mcpStatus.httpBindAddr
                        ? `HTTP ${mcpStatus.httpBindAddr}`
                        : t("pluginMcpHttpToggle")}
                    </span>
                  </label>
                </div>
              </ItemContent>
            </Item>
          ) : null}

          {hooks.length > 0 ? (
            <Item variant="muted" size="sm">
              <ItemContent className="min-w-0">
                <ItemTitle>
                  {t("pluginHooksTitle", { count: hooks.length })}
                </ItemTitle>
                <div className="flex flex-wrap items-center gap-1.5 pt-1">
                  {hooks.map((h) => (
                    <Badge
                      key={`${h.pluginId}:${h.event}:${h.command}`}
                      variant={h.tripped ? "destructive" : "outline"}
                    >
                      {h.event} · {h.pluginId}
                    </Badge>
                  ))}
                </div>
              </ItemContent>
            </Item>
          ) : null}
        </ItemGroup>

        <div className="flex flex-wrap items-center gap-2">
          <Button
            type="button"
            size="sm"
            variant="outline"
            disabled={!bridgeAvailable || loading}
            onClick={() => void handlePickAndInspect()}
          >
            <IconPlaceholder
              lucide="Plus"
              hugeicons="PlusSignIcon"
              remixicon="RiAddLine"
              aria-hidden="true"
            />
            {t("pluginImportLocal")}
          </Button>
          <Button
            type="button"
            size="sm"
            variant="ghost"
            disabled={!bridgeAvailable || loading}
            onClick={() => void loadOverview()}
          >
            <IconPlaceholder
              lucide="RefreshCw"
              hugeicons="Refresh01Icon"
              remixicon="RiRefreshLine"
              aria-hidden="true"
            />
            {t("refreshStatus")}
          </Button>
        </div>

        <Separator />

        {plugins.length === 0 ? (
          <Empty>
            <EmptyHeader>
              <EmptyMedia variant="icon">
                <IconPlaceholder
                  lucide="Package"
                  hugeicons="PackageIcon"
                  remixicon="RiArchiveLine"
                  aria-hidden="true"
                />
              </EmptyMedia>
              <EmptyTitle>{t("pluginEmptyTitle")}</EmptyTitle>
              <EmptyDescription>{t("pluginEmptyDesc")}</EmptyDescription>
            </EmptyHeader>
          </Empty>
        ) : (
          <ItemGroup className="gap-2">
            {plugins.map((rec) => {
              const title = resolveLocalized(
                rec.manifest.displayName,
                i18n.language,
                rec.pluginId
              );
              const desc = resolveLocalized(
                rec.manifest.description,
                i18n.language,
                rec.pluginId
              );
              const rowBusy = busyPluginId === rec.pluginId;
              const isRevoked = rec.status === "revoked";
              const isEnabled = rec.status === "enabled";
              const firstAssetSlot = rec.manifest.contributes?.assets?.[0]?.slot ?? null;
              const runtimes = (rec.manifest.contributes?.commands ?? []).map((c) => c.runtime);
              const hasWebui = (rec.manifest.contributes?.surfaces ?? []).some(
                (s) => s.renderer === "webui"
              );
              const visual = resolvePluginVisual({
                id: rec.pluginId,
                slot: firstAssetSlot,
                category: hasWebui ? "webui" : firstAssetSlot ? "asset" : undefined,
                runtimes,
              });
              const developerName = resolvePluginDeveloperName({
                publisher: rec.manifest.publisher,
                publisherId: rec.publisherId,
                repository: rec.manifest.repository,
                trustTier: rec.trustTier,
              });

              return (
                <Item key={rec.pluginId} variant="outline" size="sm">
                  <div
                    className={cn(
                      "flex size-8 shrink-0 items-center justify-center",
                      SHADCN_CONTROL_RADIUS,
                      PLUGIN_ICON_TILE_CLASS
                    )}
                  >
                    <IconPlaceholder
                      {...visual.icon}
                      className="size-4"
                      aria-hidden="true"
                    />
                  </div>
                  <ItemContent className="min-w-0">
                    <ItemTitle className="flex flex-wrap items-center gap-1.5">
                      <span className="truncate">{title}</span>
                      <Badge variant="outline">v{rec.version}</Badge>
                      <Badge variant="outline">{developerName}</Badge>
                      <Badge variant={riskBadgeVariant(rec.riskLevel)}>
                        {riskLabel(rec.riskLevel, rec.isOpaque, t)}
                      </Badge>
                      {isRevoked ? (
                        <Badge variant="destructive">{t("pluginStatusRevoked")}</Badge>
                      ) : null}
                    </ItemTitle>
                    <ItemDescription className="truncate text-xs">
                      {desc}
                    </ItemDescription>
                    <div className="flex flex-wrap items-center gap-3 pt-1 text-xs text-muted-foreground">
                      <label className="flex items-center gap-1.5">
                        <Switch
                          checked={rec.mcpEnabled}
                          disabled={rowBusy || isRevoked}
                          onCheckedChange={(checked) => void handleToggleMcp(rec, checked)}
                        />
                        <span>{t("pluginMcpToggle")}</span>
                      </label>
                    </div>
                  </ItemContent>
                  <ItemActions>
                    <Switch
                      checked={isEnabled}
                      disabled={rowBusy || isRevoked}
                      onCheckedChange={(checked) => void handleTogglePlugin(rec, checked)}
                    />
                    <Button
                      type="button"
                      size="icon-sm"
                      variant="ghost"
                      disabled={rowBusy}
                      aria-label={t("pluginUninstall")}
                      onClick={() => void handleUninstall(rec)}
                    >
                      <IconPlaceholder
                        lucide="Trash2"
                        hugeicons="Delete02Icon"
                        remixicon="RiDeleteBinLine"
                        aria-hidden="true"
                      />
                    </Button>
                  </ItemActions>
                </Item>
              );
            })}
          </ItemGroup>
        )}
      </FieldSet>

      <Dialog open={inspectDialogOpen} onOpenChange={setInspectDialogOpen}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>{t("pluginInspectTitle")}</DialogTitle>
            <DialogDescription>
              {inspection
                ? `${inspection.manifest.id} · v${inspection.manifest.version}`
                : ""}
            </DialogDescription>
          </DialogHeader>

          {inspection ? (
            <ScrollArea viewportClassName="max-h-64 [&>div]:!block">
              <div className="space-y-3 p-1">
                {inspection.scan.isOpaque ? (
                  <Alert variant="destructive">
                    <IconPlaceholder
                      lucide="AlertTriangle"
                      hugeicons="Alert02Icon"
                      remixicon="RiAlertLine"
                      aria-hidden="true"
                    />
                    <AlertTitle>{t("pluginOpaqueWarningTitle")}</AlertTitle>
                    <AlertDescription>{t("pluginOpaqueWarningDesc")}</AlertDescription>
                  </Alert>
                ) : null}

                <ItemGroup className="gap-1.5">
                  <Item variant="muted" size="sm">
                    <ItemContent className="min-w-0">
                      <ItemTitle>
                        {resolveLocalized(
                          inspection.manifest.displayName,
                          i18n.language,
                          inspection.manifest.id
                        )}
                      </ItemTitle>
                      <ItemDescription className="text-xs">
                        {resolveLocalized(
                          inspection.manifest.description,
                          i18n.language,
                          ""
                        )}
                      </ItemDescription>
                      <div className="flex flex-wrap items-center gap-1.5 pt-1">
                        <Badge variant={riskBadgeVariant(inspection.scan.riskLevel)}>
                          {riskLabel(inspection.scan.riskLevel, inspection.scan.isOpaque, t)}
                        </Badge>
                        <Badge variant="outline">
                          SHA-256: {inspection.packageSha256.slice(0, 12)}
                        </Badge>
                        <Badge variant="outline">
                          {inspection.entryCount} files
                        </Badge>
                      </div>
                    </ItemContent>
                  </Item>

                  {inspection.scan.inferredPermissions.length > 0 ? (
                    <Item variant="outline" size="sm">
                      <ItemContent className="min-w-0">
                        <ItemTitle>{t("pluginInferredPermissions")}</ItemTitle>
                        <div className="flex flex-wrap items-center gap-1.5 pt-1">
                          {inspection.scan.inferredPermissions.map((perm) => (
                            <Badge key={perm} variant="secondary">
                              {perm}
                            </Badge>
                          ))}
                        </div>
                      </ItemContent>
                    </Item>
                  ) : null}
                </ItemGroup>
              </div>
            </ScrollArea>
          ) : null}

          <DialogFooter>
            <Button
              type="button"
              variant="outline"
              disabled={installing}
              onClick={() => setInspectDialogOpen(false)}
            >
              {t("common:cancel")}
            </Button>
            <Button
              type="button"
              disabled={installing || !inspection || !inspection.scan.ok}
              onClick={() => void handleConfirmInstall(true)}
            >
              {t("pluginInstallAndEnable")}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </FieldGroup>
  );
}
