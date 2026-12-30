import { useCallback, useEffect, useRef, useState } from "react";
import { flushSync } from "react-dom";
import { useTheme } from "next-themes";
import { useTranslation } from "react-i18next";
import { useSearchParams } from "react-router-dom";
import { toast } from "sonner";
import { IconPlaceholder } from "@/components/ui/icons/icon-placeholder";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
  SelectGroup,
} from "@/components/ui/select";

import {
  DEFAULT_UI_SCALE,
  UI_SCALE_OPTIONS,
  type UiScale
} from "@/components/style-options";
import {
  useStyle
} from "@/components/style-context";
import { Separator } from "@/components/ui/separator";
import { ToggleGroup, ToggleGroupItem } from "@/components/ui/toggle-group";
import { ThemeCustomizer } from "@/features/boomflow/components/theme-customizer";
import {
  Accordion,
  AccordionContent,
  AccordionItem,
  AccordionTrigger,
} from "@/components/ui/accordion";
import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Switch } from "@/components/ui/switch";
import {
  Field,
  FieldDescription,
  FieldGroup,
  FieldLabel,
  FieldSet
} from "@/components/ui/field";
import { Input } from "@/components/ui/input";
import {
  Item,
  ItemActions,
  ItemContent,
  ItemDescription,
  ItemGroup,
  ItemMedia,
  ItemTitle,
} from "@/components/ui/item";
import type { CloseAction, DiagnoseCheck, InstallResult, ResourceUpdateStatus } from "@/features/boomflow/types";
import { boomflowApi } from "@/features/boomflow/api/boomflow-api";
import { CommunityDialog } from "@/features/boomflow/components/community-dialog";
import { OtaChangelogCard } from "@/features/boomflow/components/ota-changelog-card";
import { PluginRuntimePanel } from "@/features/boomflow/components/plugin-runtime-panel";
import { SupportAuthorDialog } from "@/features/boomflow/components/support-author-dialog";
import { getCapturedRuntimeErrors } from "@/features/boomflow/lib/runtime-error-buffer";
import { useAppStore } from "@/features/boomflow/store";
import {
  isAntivirusBlockedUpdateError,
  useResourceUpdateStore,
} from "@/features/boomflow/stores/resource-update-store";
import { resolveError } from "@/features/boomflow/utils";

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

function resolveResourceUpdatePhaseLabel(status: ResourceUpdateStatus | null, t: (key: string) => string): string {
  switch (status?.phase) {
    case "disabled": return t("disabled");
    case "idle": return t("ready");
    case "checking": return t("checking");
    case "available": return t("updateAvailable");
    case "not-available": return t("upToDate");
    case "downloading": return t("downloading");
    case "downloaded": return t("readyToApply");
    case "applying": return t("applying");
    case "error": return t("error");
    default: return t("unknown");
  }
}

function formatInstallResult(result: InstallResult, t: (key: string) => string): string {
  const parts = [`${t("installStatus")}: ${result.status ? String(result.status) : t("installStatusCompleted")}.`];
  const cadenceVersions = Array.isArray(result.cadenceVersions) ? result.cadenceVersions : [];
  const ilinitPaths = Array.isArray(result.ilinitPaths) ? result.ilinitPaths : [];
  const captureAutoloadPaths = Array.isArray(result.captureAutoloadPaths) ? result.captureAutoloadPaths : [];
  const warnings = Array.isArray(result.warnings) ? result.warnings : [];
  if (cadenceVersions.length) parts.push(`Cadence: ${cadenceVersions.join(", ")}.`);
  if (ilinitPaths.length) parts.push(`Allegro patched: ${ilinitPaths.length}.`);
  else if (result.ilinitPath) parts.push(`Allegro: ${result.ilinitPath}`);
  if (captureAutoloadPaths.length) parts.push(`Capture patched: ${captureAutoloadPaths.length}.`);
  else if (result.captureAutoloadPath) parts.push(`Capture: ${result.captureAutoloadPath}`);
  if (warnings.length) parts.push(`Warnings: ${warnings.length}.`);
  return parts.join(" ");
}

export function SettingsView() {
  const form = useAppStore((s) => s.form);
  const setForm = useAppStore((s) => s.setForm);
  const busy = useAppStore((s) => s.busy);
  const bridgeSetupBusy = useAppStore((s) => s.bridgeSetupBusy);
  const bridgeAvailable = useAppStore((s) => s.bridgeAvailable);
  const bridgeStatus = useAppStore((s) => s.bridgeStatus);
  const cadenceEnv = useAppStore((s) => s.cadenceEnv);
  const cadenceEnvLoading = useAppStore((s) => s.cadenceEnvLoading);
  const resourceUpdateStatus = useResourceUpdateStore((s) => s.resourceUpdateStatus);
  const resourceUpdateBusy = useResourceUpdateStore((s) => s.resourceUpdateBusy);
  const loadResourceUpdateStatus = useResourceUpdateStore((s) => s.loadResourceUpdateStatus);
  const checkForResourceUpdates = useResourceUpdateStore((s) => s.checkForResourceUpdates);
  const downloadResourceUpdate = useResourceUpdateStore((s) => s.downloadResourceUpdate);
  const applyResourceUpdate = useResourceUpdateStore((s) => s.applyResourceUpdate);
  const [bridgeChecks, setBridgeChecks] = useState<DiagnoseCheck[]>([]);
  const [boomflowMainPath, setBoomflowMainPath] = useState<string>("");
  const [searchParams] = useSearchParams();
  const requestedSection = searchParams.get("section");
  const [openSections, setOpenSections] = useState<string[]>(() =>
    requestedSection ? [requestedSection] : []
  );
  const [supportDialogOpen, setSupportDialogOpen] = useState(false);
  const [communityDialogOpen, setCommunityDialogOpen] = useState(false);
  const [diagExporting, setDiagExporting] = useState(false);
  const {
    setupBridge,
    pickDirectory,
    refreshCadenceEnv,
    switchCadenceVersion,
    setCloseAction,
    setPluginMarketplaceEnabled
  } = useAppStore.getState();
  const installations = cadenceEnv?.installations ?? [];

  const { t, i18n } = useTranslation(["settings", "common", "ota"]);
  const antivirusBlocked = isAntivirusBlockedUpdateError(resourceUpdateStatus);

  const actionDisabled = busy || bridgeSetupBusy || !bridgeAvailable;
  const {
    style,
    uiScale,
    setUiScale,
  } = useStyle();
  const { theme: colorMode, resolvedTheme, setTheme: setColorMode } = useTheme();
  const activeColorMode: "system" | "light" | "dark" =
    colorMode === "light" || colorMode === "dark" || colorMode === "system"
      ? colorMode
      : "system";
  const colorModeGroupRef = useRef<HTMLDivElement | null>(null);
  const activeTransitionRef = useRef<ViewTransition | null>(null);
  const transitionSeqRef = useRef(0);

  const handleTogglePluginMarketplace = useCallback(
    async (nextEnabled: boolean) => {
      await setPluginMarketplaceEnabled(nextEnabled);
      toast.success(
        t(nextEnabled ? "pluginMarketplaceEnabledToast" : "pluginMarketplaceDisabledToast")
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
          document.documentElement.style.colorScheme = nextIsDark ? "dark" : "light";
          setColorMode(nextMode);
        });
      };

      if (nextIsDark === currentIsDark || typeof document.startViewTransition !== "function") {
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

  const uiScaleIndex = UI_SCALE_OPTIONS.findIndex((option) => option.value === uiScale);

  useEffect(() => {
    if (!bridgeAvailable || resourceUpdateStatus !== null) {
      return;
    }
    void loadResourceUpdateStatus();
  }, [bridgeAvailable, resourceUpdateStatus, loadResourceUpdateStatus]);

  // 刷新桥接诊断状态
  const refreshBridgeChecks = () => {
    if (!bridgeAvailable) return;
    void boomflowApi.diagnose().then((result) => {
      setBridgeChecks(Array.isArray(result.checks) ? result.checks : []);
      setBoomflowMainPath(typeof result.boomflowMainPath === "string" ? result.boomflowMainPath : "");
    }).catch(() => { });
  };

  useEffect(() => {
    if (!requestedSection) return;
    setOpenSections((prev) =>
      prev.includes(requestedSection) ? prev : [...prev, requestedSection]
    );
    if (requestedSection === "runtime") {
      refreshBridgeChecks();
      void refreshCadenceEnv({ silent: true });
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [requestedSection]);
  const handleSwitchCadenceVersion = async (root: string) => {
    if (!root || root === cadenceEnv?.root) return;
    try {
      const nextEnv = await switchCadenceVersion(root);
      if (nextEnv) {
        toast.success(t("cadenceVersionSwitched", { version: nextEnv.version || nextEnv.root }));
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
        description: t("copyAllegroLoadCmdDesc"),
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
          result.allegroRunning && !useAppStore.getState().bridgeStatus?.bridgeReady
        );
        const latestCaptureOffline = Boolean(
          result.captureRunning && !useAppStore.getState().captureBridgeStatus?.bridgeReady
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
        frontendErrors: getCapturedRuntimeErrors(),
      });
      toast.success(t("diagExportSuccess"), {
        description: t("diagExportSuccessDesc", {
          size: formatBytes(result.sizeBytes),
          count: result.fileCount,
        }),
      });
    } catch (error) {
      const resolved = resolveError(error, "DIAG_EXPORT_FAILED");
      toast.error(t("diagExportFailed"), {
        description: resolved.detail || resolved.message,
      });
    } finally {
      setDiagExporting(false);
    }
  };

  return (
    <Field>
      {/* <CardContent> */}
      {/* ── Accordion 折叠区 ── */}
      <Accordion
        key={style}
        type="multiple"
        value={openSections}
        className="[&_[data-slot=accordion-content]>div]:!h-auto style-vega:gap-2 style-nova:gap-2 style-lyra:gap-2"
        onValueChange={(value) => {
          setOpenSections(value);
          if (value.includes("runtime")) {
            refreshBridgeChecks();
            void refreshCadenceEnv({ silent: true });
          }
        }}>

        {/* ── Cadence 连接设置 ── */}
        <AccordionItem value="runtime" className="style-vega:rounded-lg style-vega:border style-nova:rounded-lg style-nova:border style-lyra:border">
          <AccordionTrigger className="font-semibold hover:no-underline style-vega:px-4 style-nova:px-2.5 style-lyra:px-2">{t("runtimeBridge")}</AccordionTrigger>
          <AccordionContent className="style-vega:px-4 style-nova:px-2.5 style-lyra:px-2">
            <FieldGroup>
              <FieldSet>
                {!bridgeAvailable ? (
                  <FieldDescription className="text-muted-foreground">
                    {t("bridgeUnavailablePreview")}
                  </FieldDescription>
                ) : null}

                {/* 桥接状态 */}
                <Field>
                  <FieldLabel>{t("bridgeStatus")}</FieldLabel>
                  {bridgeChecks.length > 0 ? (
                    <div className="space-y-1">
                      {bridgeChecks.map((check) => {
                        const labelKey = {
                          allegroExe: "checkAllegroExe",
                          boomflowMainIl: "checkSkillEntry",
                          captureExe: "checkCaptureExe",
                          captureBridgeTcl: "checkCaptureBridgeTcl",
                        }[check.key];
                        const statusKey = labelKey
                          ? `${labelKey}${check.ok ? "Ok" : "Fail"}`
                          : null;
                        return (
                          <div key={check.key} className="min-w-0 space-y-0.5 text-sm">
                            <div className="flex items-center gap-2">
                              <span
                                className={`inline-block size-2 shrink-0 rounded-full ${check.ok ? "bg-green-500" : "bg-muted-foreground/40"}`}
                              />
                              <span className="truncate">
                                {labelKey ? t(labelKey) : check.key}
                                {statusKey ? ` · ${t(statusKey)}` : ""}
                              </span>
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
                    <FieldDescription className="text-muted-foreground">
                      {t("bridgeNotInstalled")}
                    </FieldDescription>
                  )}
                </Field>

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

                {/* Cadence 多版本自动识别与切换 */}
                <Field>
                  <div className="flex min-w-0 items-center justify-between gap-2">
                    <FieldLabel className="min-w-0 truncate">{t("cadenceVersion")}</FieldLabel>
                    <Button
                      type="button"
                      variant="ghost"
                      size="xs"
                      className="shrink-0 px-2 text-xs"
                      onClick={() => void refreshCadenceEnv()}
                      disabled={actionDisabled || cadenceEnvLoading}
                    >
                      <IconPlaceholder
                        lucide="RefreshCw"
                        hugeicons="Refresh01Icon"
                        remixicon="RiRefreshLine"
                        className={`size-3 ${cadenceEnvLoading ? "animate-spin" : ""}`}
                      />
                      {t("cadenceVersionRescan")}
                    </Button>
                  </div>
                  {installations.length > 0 ? (
                    <>
                      <Select
                        value={cadenceEnv?.root || undefined}
                        onValueChange={(value) => void handleSwitchCadenceVersion(value)}
                        disabled={actionDisabled || cadenceEnvLoading}
                      >
                        <SelectTrigger className="h-auto! w-full">
                          <SelectValue placeholder={t("cadenceVersionPlaceholder")} />
                        </SelectTrigger>
                        <SelectContent>
                          <SelectGroup>
                            {installations.map((inst) => {
                              const caps = [
                                inst.hasAllegro ? "Allegro" : null,
                                inst.hasCapture ? "Capture" : null,
                                inst.hasOlbTcl ? "OLB" : null,
                              ]
                                .filter(Boolean)
                                .join(" · ");
                              const descText = `${inst.root}${caps ? ` (${caps})` : ""}`;
                              return (
                                <SelectItem key={inst.root} value={inst.root}>
                                  <Item size="xs" className="w-full min-w-0 flex-nowrap border-0 p-0 text-left">
                                    <ItemContent className="min-w-0 gap-0 overflow-hidden normal-case">
                                      <ItemTitle className="flex max-w-full min-w-0 items-center gap-1.5 font-sans">
                                        <span className="truncate">{inst.version}</span>
                                        {inst.isSystemDefault ? (
                                          <Badge variant="secondary" className="h-4 shrink-0 px-1 text-[10px] font-normal">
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
                          {t("cadenceVersionMultiHint", { count: installations.length })}
                        </FieldDescription>
                      ) : null}
                    </>
                  ) : (
                    <FieldDescription className="text-muted-foreground">
                      {t("cadenceVersionNone")}
                    </FieldDescription>
                  )}
                </Field>

                {/* Cadence 安装路径 */}
                <Field>
                  <FieldLabel htmlFor="cadenceRoot">{t("cadenceRoot")}</FieldLabel>
                  <div className="flex min-w-0 items-center gap-2">
                    <Input
                      id="cadenceRoot"
                      className="flex-1 min-w-0"
                      value={form.cadenceRoot}
                      onChange={(event) =>
                        setForm((previous) => ({ ...previous, cadenceRoot: event.target.value }))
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
                        if (dir) setForm((prev) => ({ ...prev, cadenceRoot: dir }));
                      }}
                      disabled={actionDisabled}
                    >
                      <IconPlaceholder lucide="FolderOpen" hugeicons="FolderOpenIcon" remixicon="RiFolderOpenLine" />
                      {t("common:browse")}
                    </Button>
                  </div>
                  <Button
                    type="button"
                    className="w-full"
                    onClick={() => void handleSetupBridge()}
                    disabled={actionDisabled}
                  >
                    <IconPlaceholder lucide="Wrench" hugeicons="Wrench01Icon" remixicon="RiToolsLine" />
                    {t("fixBridge")}
                  </Button>
                </Field>
              </FieldSet>
            </FieldGroup>
          </AccordionContent>
        </AccordionItem>

        {/* ── 界面设置 ── */}
        <AccordionItem value="theme" className="style-vega:rounded-lg style-vega:border style-nova:rounded-lg style-nova:border style-lyra:border">
          <AccordionTrigger className="font-semibold hover:no-underline style-vega:px-4 style-nova:px-2.5 style-lyra:px-2">{t("theme")}</AccordionTrigger>
          <AccordionContent className="style-vega:px-4 style-nova:px-2.5 style-lyra:px-2">
            <FieldGroup>
              <Field>
                <FieldLabel>{t("colorMode")}</FieldLabel>
                <div ref={colorModeGroupRef}>
                  <ToggleGroup
                    type="single"
                    variant="outline"
                    spacing={0}
                    value={activeColorMode}
                    onValueChange={(value) => {
                      if (value === "system" || value === "light" || value === "dark") {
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
                {activeColorMode === "system" ? (
                  <FieldDescription className="text-xs">
                    {t("colorModeSystemDetected", {
                      mode:
                        resolvedTheme === "dark"
                          ? t("colorModeDark")
                          : t("colorModeLight")
                    })}
                  </FieldDescription>
                ) : null}
              </Field>
              <Separator />
              <ThemeCustomizer />
              <Separator />
              <Field>
                <FieldLabel>{t("language")}</FieldLabel>
                <Select
                  value={i18n.language}
                  onValueChange={(value) => void i18n.changeLanguage(value)}
                >
                  <SelectTrigger className="w-full">
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    <SelectGroup>
                      <SelectItem value="en">English</SelectItem>
                      <SelectItem value="zh">简体中文</SelectItem>
                    </SelectGroup>
                  </SelectContent>
                </Select>
              </Field>
              <Field>
                <FieldLabel>{t("closeAction")}</FieldLabel>
                <Select
                  value={form.closeAction || "ask"}
                  onValueChange={(value) => void setCloseAction(value as CloseAction)}
                  disabled={!bridgeAvailable}
                >
                  <SelectTrigger className="w-full">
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
                <FieldDescription>{t("closeActionDesc")}</FieldDescription>
              </Field>
              <Field>
                <div className="flex items-center justify-between gap-2">
                  <FieldLabel>{t("uiScale")}</FieldLabel>
                  {uiScale !== DEFAULT_UI_SCALE ? (
                    <Button
                      type="button"
                      variant="ghost"
                      size="xs"
                      className="px-2 text-xs text-muted-foreground hover:text-foreground"
                      onClick={() => setUiScale(DEFAULT_UI_SCALE)}
                    >
                      {t("uiScaleReset")}
                    </Button>
                  ) : null}
                </div>
                <div className="flex items-center gap-2">
                  <Button
                    type="button"
                    variant="outline"
                    size="icon"
                    className="shrink-0"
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
                    <SelectTrigger className="min-w-0 flex-1">
                      <SelectValue />
                    </SelectTrigger>
                    <SelectContent>
                      <SelectGroup>
                        {UI_SCALE_OPTIONS.map((option) => (
                          <SelectItem key={option.value} value={String(option.value)}>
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
                    className="shrink-0"
                    disabled={uiScaleIndex < 0 || uiScaleIndex >= UI_SCALE_OPTIONS.length - 1}
                    onClick={() => {
                      if (uiScaleIndex >= 0 && uiScaleIndex < UI_SCALE_OPTIONS.length - 1) {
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
              </Field>
            </FieldGroup>
          </AccordionContent>
        </AccordionItem>

        {/* ── 应用更新 ── */}
        <AccordionItem value="update" className="style-vega:rounded-lg style-vega:border style-nova:rounded-lg style-nova:border style-lyra:border">
          <AccordionTrigger className="font-semibold hover:no-underline style-vega:px-4 style-nova:px-2.5 style-lyra:px-2">{t("appUpdate")}</AccordionTrigger>
          <AccordionContent className="style-vega:px-4 style-nova:px-2.5 style-lyra:px-2">
            <FieldGroup>
              <FieldSet>
                <Field>
                  <FieldDescription>
                    {resolveResourceUpdatePhaseLabel(resourceUpdateStatus, t)}
                    {resourceUpdateStatus?.devMode ? ` · ${t("devBuild")}` : ""}
                    {resourceUpdateStatus?.portableMode ? ` · ${t("portableBuild")}` : ""}
                    {antivirusBlocked
                      ? ` · ${t("ota:antivirusBlockedTitle")}`
                      : resourceUpdateStatus?.message
                        ? ` · ${resourceUpdateStatus.message}`
                        : ""}
                  </FieldDescription>
                  {resourceUpdateStatus?.portableMode ? (
                    <FieldDescription className="text-xs">
                      {t("portableUpdateHint")}
                    </FieldDescription>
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
                              detail: resourceUpdateStatus.lastError,
                            })}
                          </p>
                        ) : null}
                      </AlertDescription>
                    </Alert>
                  ) : resourceUpdateStatus?.lastError ? (
                    <FieldDescription className="text-xs text-destructive">
                      {resourceUpdateStatus.lastError}
                    </FieldDescription>
                  ) : null}
                </Field>

                <div className="flex items-baseline gap-6 text-sm">
                  <span>
                    <span className="text-muted-foreground">{t("currentApp")}:</span>{" "}
                    {resourceUpdateStatus?.currentVersion || "-"}
                  </span>
                  {(resourceUpdateStatus?.pendingVersion || resourceUpdateStatus?.availableVersion) ? (
                    <span>
                      <span className="text-muted-foreground">{t("pendingLatest")}:</span>{" "}
                      {resourceUpdateStatus?.pendingVersion || resourceUpdateStatus?.availableVersion}
                    </span>
                  ) : null}
                </div>

                {resourceUpdateStatus?.phase === "downloading" || resourceUpdateStatus?.pendingVersion ? (
                  <FieldDescription className="text-xs">
                    {t("downloadProgress")}: {Number(resourceUpdateStatus?.downloadPercent || 0).toFixed(1)}%
                    {resourceUpdateStatus?.totalBytes
                      ? ` · ${formatBytes(resourceUpdateStatus?.transferredBytes)} / ${formatBytes(resourceUpdateStatus?.totalBytes)}`
                      : ""}
                  </FieldDescription>
                ) : null}

                {(resourceUpdateStatus?.pendingVersion ||
                  resourceUpdateStatus?.availableVersion ||
                  resourceUpdateStatus?.releaseNotes) ? (
                  <OtaChangelogCard
                    version={resourceUpdateStatus?.pendingVersion || resourceUpdateStatus?.availableVersion}
                    releaseNotes={resourceUpdateStatus?.releaseNotes}
                    releaseUrl={resourceUpdateStatus?.releaseUrl}
                    releaseDate={resourceUpdateStatus?.releaseDate}
                  />
                ) : (resourceUpdateStatus?.currentReleaseNotes ||
                  resourceUpdateStatus?.currentReleaseUrl ||
                  resourceUpdateStatus?.releaseUrl) ? (
                  <OtaChangelogCard
                    title={t("currentVersionChangelog")}
                    emptyText={t("noCurrentVersionChangelog")}
                    version={resourceUpdateStatus?.currentVersion}
                    releaseNotes={resourceUpdateStatus?.currentReleaseNotes}
                    releaseUrl={resourceUpdateStatus?.currentReleaseUrl || resourceUpdateStatus?.releaseUrl}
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
                        Boolean(resourceUpdateStatus.availableVersion && resourceUpdateStatus.releaseUrl))
                        ? "outline"
                        : "default"
                    }
                    className="flex-1"
                    onClick={() => void checkForResourceUpdates()}
                    disabled={resourceUpdateBusy || !bridgeAvailable || !resourceUpdateStatus?.canCheck}
                  >
                    {t("checkForUpdates")}
                  </Button>
                  {resourceUpdateStatus?.portableMode ? (
                    resourceUpdateStatus.availableVersion && resourceUpdateStatus.releaseUrl ? (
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
              </FieldSet>
            </FieldGroup>
          </AccordionContent>
        </AccordionItem>

        {/* ── 插件市场与运行时 (Beta) ── */}
        <AccordionItem value="plugins" className="style-vega:rounded-lg style-vega:border style-nova:rounded-lg style-nova:border style-lyra:border">
          <AccordionTrigger className="font-semibold hover:no-underline style-vega:px-4 style-nova:px-2.5 style-lyra:px-2">
            <span className="flex items-center gap-2">
              <span>{t("pluginRuntimeSection")}</span>
              <Badge variant="secondary" className="font-normal">
                Beta
              </Badge>
            </span>
          </AccordionTrigger>
          <AccordionContent className="style-vega:px-4 style-nova:px-2.5 style-lyra:px-2">
            <div className="space-y-3">
              <ItemGroup>
                <Item variant="outline" size="sm">
                  <ItemContent className="min-w-0">
                    <ItemTitle className="flex flex-wrap items-center gap-1.5">
                      <span>{t("pluginMarketplaceEnableTitle")}</span>
                      <Badge variant="secondary">Beta</Badge>
                    </ItemTitle>
                    <ItemDescription className="text-xs">
                      {t("pluginMarketplaceEnableDesc")}
                    </ItemDescription>
                  </ItemContent>
                  <ItemActions>
                    <Switch
                      checked={form.pluginMarketplaceEnabled}
                      onCheckedChange={(checked) => void handleTogglePluginMarketplace(checked)}
                    />
                  </ItemActions>
                </Item>
              </ItemGroup>

              {form.pluginMarketplaceEnabled ? (
                <>
                  <Separator />
                  <PluginRuntimePanel bridgeAvailable={bridgeAvailable} />
                </>
              ) : null}
            </div>
          </AccordionContent>
        </AccordionItem>

        {/* ── 关于 ── */}
        <AccordionItem value="about" className="style-vega:rounded-lg style-vega:border style-nova:rounded-lg style-nova:border style-lyra:border">
          <AccordionTrigger className="font-semibold hover:no-underline style-vega:px-4 style-nova:px-2.5 style-lyra:px-2">{t("about")}</AccordionTrigger>
          <AccordionContent className="style-vega:px-4 style-nova:px-2.5 style-lyra:px-2">
            <FieldGroup>
              <FieldSet>
                {/* App Info */}
                <div className="flex items-center gap-4">
                  <img
                    src="/boomflow.svg"
                    alt="BoomFlow"
                    className="size-16"
                  />
                  <div>
                    <div className="text-lg font-semibold">BoomFlow</div>
                    <div className="flex items-center gap-1.5 text-muted-foreground text-sm">
                      <span>{t("version")} {resourceUpdateStatus?.currentVersion || "-"}</span>
                      {resourceUpdateStatus?.portableMode ? (
                        <Badge variant="secondary" className="h-4 px-1.5 text-[10px] font-normal">
                          {t("portableBuild")}
                        </Badge>
                      ) : null}
                    </div>
                  </div>
                </div>

                {/* Links */}
                <div className="space-y-1 text-sm">
                  <div className="flex items-center justify-between py-2">
                    <span className="text-muted-foreground">{t("developer")}</span>
                    <span>{t("developerName")}</span>
                  </div>
                  <a
                    href="https://flow.boooom.cn"
                    target="_blank"
                    rel="noopener noreferrer"
                    className="flex items-center justify-between py-2 hover:underline"
                  >
                    <span className="text-muted-foreground">{t("website")}</span>
                    <span>flow.boooom.cn</span>
                  </a>
                  <a
                    href="https://flow.boooom.cn/privacy"
                    target="_blank"
                    rel="noopener noreferrer"
                    className="flex items-center justify-between py-2 hover:underline"
                  >
                    <span className="text-muted-foreground">{t("privacyPolicy")}</span>
                    <span>›</span>
                  </a>
                  <a
                    href="https://flow.boooom.cn/terms"
                    target="_blank"
                    rel="noopener noreferrer"
                    className="flex items-center justify-between py-2 hover:underline"
                  >
                    <span className="text-muted-foreground">{t("termsOfService")}</span>
                    <span>›</span>
                  </a>
                  <button
                    type="button"
                    onClick={() => setCommunityDialogOpen(true)}
                    className="flex w-full cursor-pointer items-center justify-between py-2 text-left hover:underline"
                  >
                    <span className="text-muted-foreground">{t("contactUs")}</span>
                    <span>{t("communityAction")} ›</span>
                  </button>
                  <button
                    type="button"
                    onClick={() => setSupportDialogOpen(true)}
                    className="flex w-full cursor-pointer items-center justify-between py-2 text-left hover:underline"
                  >
                    <span className="text-muted-foreground">{t("supportTitle")}</span>
                    <span>{t("supportAction")} ›</span>
                  </button>
                </div>

                {/* Copyright */}
                <div className="text-muted-foreground pt-2 text-center text-xs">
                  © {new Date().getFullYear()} 小佬头. {t("copyright")}.
                </div>
              </FieldSet>
            </FieldGroup>
          </AccordionContent>
        </AccordionItem>

      </Accordion>

      <ItemGroup className="gap-2">
        <Item variant="outline" size="sm" className="flex-nowrap">
          <ItemMedia variant="icon">
            <IconPlaceholder
              lucide="Download"
              hugeicons="Download01Icon"
              remixicon="RiDownloadLine"
              aria-hidden="true"
            />
          </ItemMedia>
          <ItemContent className="min-w-0">
            <ItemTitle className="truncate">{t("diagExportTitle")}</ItemTitle>
            <ItemDescription className="truncate text-xs">
              {t("diagExportInlineDesc")}
            </ItemDescription>
          </ItemContent>
          <ItemActions>
            <Button
              type="button"
              variant="outline"
              disabled={!bridgeAvailable || diagExporting}
              onClick={() => void handleExportDiagnostics()}
            >
              {diagExporting ? t("diagExporting") : t("diagExportAction")}
            </Button>
          </ItemActions>
        </Item>

        <Item variant="outline" size="sm" className="flex-nowrap">
          <ItemMedia variant="icon">
            <IconPlaceholder
              lucide="Users"
              hugeicons="UserGroupIcon"
              remixicon="RiGroupLine"
              aria-hidden="true"
            />
          </ItemMedia>
          <ItemContent className="min-w-0">
            <ItemTitle className="truncate">{t("communityTitle")}</ItemTitle>
            <ItemDescription className="truncate text-xs">
              {t("communityInlineDesc")}
            </ItemDescription>
          </ItemContent>
          <ItemActions>
            <Button
              type="button"
              variant="outline"
              onClick={() => setCommunityDialogOpen(true)}
            >
              {t("communityAction")}
            </Button>
          </ItemActions>
        </Item>

        <Item variant="outline" size="sm" className="flex-nowrap">
          <ItemMedia variant="icon">
            <IconPlaceholder
              lucide="Coffee"
              hugeicons="Coffee01Icon"
              remixicon="RiCupLine"
              aria-hidden="true"
            />
          </ItemMedia>
          <ItemContent className="min-w-0">
            <ItemTitle className="truncate">{t("supportTitle")}</ItemTitle>
            <ItemDescription className="truncate text-xs">
              {t("supportInlineDesc")}
            </ItemDescription>
          </ItemContent>
          <ItemActions>
            <Button
              type="button"
              variant="outline"
              onClick={() => setSupportDialogOpen(true)}
            >
              {t("supportAction")}
            </Button>
          </ItemActions>
        </Item>
      </ItemGroup>

      <SupportAuthorDialog
        open={supportDialogOpen}
        onOpenChange={setSupportDialogOpen}
      />
      <CommunityDialog
        open={communityDialogOpen}
        onOpenChange={setCommunityDialogOpen}
      />
      {/* </CardContent> */}
    </Field>
  );
}
